/**
 * Bounded JSON request decoding, Brotli/Gzip response compression, and input validators.
 *
 * @module dsh-phone-access/gateway/http-codec
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import { GatewayHttpError } from './gateway-errors.ts'
import type { MobileGatewayError } from './types.ts'

/** Largest authenticated JSON request body accepted by the gateway (12 MiB). */
export const MAX_BODY_BYTES = 12 * 1024 * 1024
/** Largest unauthenticated pairing redeem body (16 KiB). */
export const MAX_PAIRING_BODY_BYTES = 16 * 1024
/** Maximum images attached to a single prompt or slash command. */
export const MAX_PROMPT_IMAGES = 4
/** Maximum UTF-16 code units in a single prompt text block. */
export const MAX_PROMPT_TEXT_CHARS = 100_000
/** Maximum base64 length for one image attachment (~2.25 MiB binary). */
export const MAX_IMAGE_BASE64_CHARS = 3 * 1024 * 1024
/** Maximum length of a session search query. */
export const MAX_SESSION_SEARCH_CHARS = 500

const IMAGE_MEDIA_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)
/** Payloads below 2 KiB cost more in headers and zlib framing than compression saves. */
const MIN_JSON_COMPRESS_BYTES = 2048
const responseAcceptEncoding = new WeakMap<ServerResponse, string>()

/** Image attachment validated for DSH prompt/command wire transport. */
export type GatewayImageContent = { type: 'image'; mediaType: string; data: string; name?: string }
/** Prompt content block validated for DSH prompt transport. */
export type GatewayPromptContent = { type: 'text'; text: string } | GatewayImageContent

/**
 * Remember the client `Accept-Encoding` header for opportunistic JSON compression.
 *
 * @param request - Incoming HTTP request.
 * @param response - Outgoing HTTP response.
 */
export function recordAcceptEncoding(request: IncomingMessage, response: ServerResponse): void {
  const acceptEncoding = request.headers['accept-encoding']
  if (typeof acceptEncoding === 'string' && acceptEncoding !== '') {
    responseAcceptEncoding.set(response, acceptEncoding)
  }
}

/**
 * Read and validate one JSON object request body within `limit` bytes.
 *
 * @param request - Incoming HTTP request.
 * @param limit - Maximum byte length.
 * @returns Decoded JSON object.
 */
export async function readJson(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request as AsyncIterable<unknown>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string | Uint8Array)
    total += buffer.byteLength
    if (total > limit) throw new GatewayHttpError('bad-request', '请求体过大。')
    chunks.push(buffer)
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error('not an object')
    return parsed as Record<string, unknown>
  } catch (error) {
    void error
    throw new GatewayHttpError('bad-request', '请求体必须是 JSON 对象。')
  }
}

/** Hash a pairing secret with SHA-256 for constant-time comparison. */
export function pairingSecretHash(value: string): Uint8Array {
  return createHash('sha256').update(value).digest()
}

function negotiateJsonEncoding(acceptEncoding: string | undefined): 'br' | 'gzip' | undefined {
  if (acceptEncoding === undefined) return undefined
  let brQuality = 0
  let gzipQuality = 0
  for (const part of acceptEncoding.split(',')) {
    const [rawName, ...params] = part.trim().split(';')
    const name = rawName?.trim().toLowerCase()
    if (name !== 'br' && name !== 'gzip') continue
    let quality = 1
    for (const param of params) {
      const [key, value] = param.trim().split('=')
      if (key?.trim().toLowerCase() === 'q' && value !== undefined) {
        const parsed = Number(value.trim())
        quality = Number.isFinite(parsed) ? parsed : 0
      }
    }
    if (name === 'br') brQuality = Math.max(brQuality, quality)
    if (name === 'gzip') gzipQuality = Math.max(gzipQuality, quality)
  }
  if (brQuality > 0 && brQuality >= gzipQuality) return 'br'
  if (gzipQuality > 0) return 'gzip'
  return undefined
}

/**
 * Serialize and send a JSON response, compressing payloads >= 2 KiB when supported.
 *
 * @param response - Outgoing HTTP response.
 * @param status - HTTP status code.
 * @param body - JSON-serializable payload.
 */
export async function writeJson(response: ServerResponse, status: number, body: unknown): Promise<void> {
  if (response.destroyed || response.writableEnded) return
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const encoding =
    raw.byteLength >= MIN_JSON_COMPRESS_BYTES ? negotiateJsonEncoding(responseAcceptEncoding.get(response)) : undefined
  if (encoding !== undefined) {
    try {
      const compressed =
        encoding === 'br'
          ? await brotliCompressAsync(raw, {
              params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : await gzipAsync(raw, { level: 6 })
      if (response.destroyed || response.writableEnded) return
      if (compressed.byteLength < raw.byteLength) {
        response.writeHead(status, {
          'cache-control': 'no-store',
          'content-encoding': encoding,
          'content-length': String(compressed.byteLength),
          'content-type': 'application/json; charset=utf-8',
          'x-content-type-options': 'nosniff',
          vary: 'Accept-Encoding',
        })
        response.end(compressed)
        return
      }
    } catch (error) {
      void error
      if (response.destroyed || response.writableEnded) return
    }
  }
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-length': String(raw.byteLength),
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    vary: 'Accept-Encoding',
  })
  response.end(raw)
}

/**
 * Send a structured mobile error response with the mapped HTTP status code.
 *
 * @param response - Outgoing HTTP response.
 * @param error - Mobile gateway error payload.
 */
export async function writeError(response: ServerResponse, error: MobileGatewayError): Promise<void> {
  if (response.headersSent) {
    response.destroy()
    return
  }
  const status =
    error.code === 'unauthorized'
      ? 401
      : error.code === 'not-found' || error.code === 'session-not-found' || error.code === 'pairing-not-found'
        ? 404
        : error.code === 'settings-conflict'
          ? 409
          : error.code === 'bad-request' ||
              error.code === 'forbidden' ||
              error.code === 'agent-preset-locked' ||
              error.code === 'upstream-rejected'
            ? 400
            : 502
  await writeJson(response, status, { error })
}

/** Validate client metadata required by account endpoints. */
export function requireAccountClient(value: unknown): {
  version: string
  locale: string
  timezoneOffsetSeconds: number
} {
  const record = requireObject(value, '缺少客户端信息。')
  const version = requireText(record.version, '客户端版本无效。')
  const locale = requireText(record.locale, '客户端语言无效。')
  const timezoneOffsetSeconds = record.timezoneOffsetSeconds
  if (typeof timezoneOffsetSeconds !== 'number' || !Number.isFinite(timezoneOffsetSeconds))
    throw new GatewayHttpError('bad-request', '客户端时区无效。')
  return { locale, timezoneOffsetSeconds, version }
}

/** Require a non-empty trimmed string. */
export function requireText(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new GatewayHttpError('bad-request', message)
  return value.trim()
}

/** Allow `undefined` or a non-empty trimmed string. */
export function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return requireText(value, '设置字段必须是非空字符串。')
}

/** Require a non-null plain JSON object. */
export function requireObject(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayHttpError('bad-request', message)
  return value as Record<string, unknown>
}

/** Require a JSON array. */
export function requireArray(value: unknown, message: string): unknown[] {
  if (!Array.isArray(value)) throw new GatewayHttpError('bad-request', message)
  return value
}

function readImageContent(item: Record<string, unknown>): GatewayImageContent {
  const mediaType = requireText(item.mediaType, '图片类型不能为空。')
  const data = requireText(item.data, '图片数据不能为空。')
  if (!IMAGE_MEDIA_TYPES.has(mediaType))
    throw new GatewayHttpError('bad-request', '图片格式必须为 GIF、JPEG、PNG 或 WebP。')
  if (data.length > MAX_IMAGE_BASE64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
    throw new GatewayHttpError('bad-request', '图片数据无效或过大。')
  const name = item.name === undefined ? undefined : requireText(item.name, '图片文件名不能为空。')
  if (name !== undefined && name.length > 255) throw new GatewayHttpError('bad-request', '图片文件名过长。')
  return { type: 'image', mediaType, data, ...(name === undefined ? {} : { name }) }
}

/** Validate slash-command image attachments. */
export function readCommandAttachments(value: unknown): GatewayImageContent[] {
  if (value === undefined) return []
  const parts = requireArray(value, '命令附件必须是数组。')
  if (parts.length > MAX_PROMPT_IMAGES)
    throw new GatewayHttpError('bad-request', `一条命令最多包含 ${MAX_PROMPT_IMAGES} 张图片。`)
  return parts.map((part, index) => {
    const item = requireObject(part, `第 ${index + 1} 项命令附件无效。`)
    if (item.type !== 'image') throw new GatewayHttpError('bad-request', '命令附件仅支持图片。')
    return readImageContent(item)
  })
}

/** Validate prompt text and image blocks. */
export function readPromptContent(body: Record<string, unknown>): GatewayPromptContent[] {
  const parts =
    body.content === undefined
      ? [{ type: 'text', text: body.text }]
      : requireArray(body.content, '消息内容必须是数组。')
  if (parts.length === 0 || parts.length > MAX_PROMPT_IMAGES + 1)
    throw new GatewayHttpError('bad-request', `消息最多包含一段文本和 ${MAX_PROMPT_IMAGES} 张图片。`)

  let imageCount = 0
  let textCount = 0
  return parts.map((part, index) => {
    const item = requireObject(part, `第 ${index + 1} 项消息内容无效。`)
    if (item.type === 'text') {
      const text = requireText(item.text, '消息文本不能为空。')
      if (text.length > MAX_PROMPT_TEXT_CHARS)
        throw new GatewayHttpError('bad-request', `消息文本不得超过 ${MAX_PROMPT_TEXT_CHARS} 个字符。`)
      textCount += 1
      if (textCount > 1) throw new GatewayHttpError('bad-request', '一条消息只能包含一段文本。')
      return { type: 'text', text }
    }
    if (item.type === 'image') {
      const image = readImageContent(item)
      imageCount += 1
      if (imageCount > MAX_PROMPT_IMAGES)
        throw new GatewayHttpError('bad-request', `一条消息最多包含 ${MAX_PROMPT_IMAGES} 张图片。`)
      return image
    }
    throw new GatewayHttpError('bad-request', '消息内容类型仅支持文本或图片。')
  })
}

/** Allow `undefined` or a non-negative integer. */
export function optionalNonnegativeInteger(value: unknown, message: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new GatewayHttpError('bad-request', message)
  return value
}

/** Allow `undefined` or a positive integer. */
export function optionalPositiveInteger(value: unknown, message: string): number | undefined {
  if (value === undefined) return undefined
  return requirePositiveInteger(value, message)
}

/** Require a positive integer (> 0). */
export function requirePositiveInteger(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)
    throw new GatewayHttpError('bad-request', message)
  return value
}

/** Allow `undefined` or a non-negative settings revision integer. */
export function optionalRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new GatewayHttpError('bad-request', '设置版本号必须是非负整数。')
  return value
}

/** Decode the first captured URL path segment. */
export function decodePathSegment(match: RegExpMatchArray): string {
  return decodePathSegmentAt(match, 1, '会话路径无效。')
}

/** Decode captured URL path segment at `index`. */
export function decodePathSegmentAt(match: RegExpMatchArray, index: number, message: string): string {
  const segment = match[index]
  if (segment === undefined || segment === '') throw new GatewayHttpError('bad-request', message)
  return decodeSegment(segment, message)
}

/** Decode one percent-encoded URL segment or throw a 400 error. */
export function decodeSegment(segment: string, message: string): string {
  try {
    return decodeURIComponent(segment)
  } catch (error) {
    void error
    throw new GatewayHttpError('bad-request', message)
  }
}

/** Validate a goal optimistic-concurrency reference. */
export function requireGoalRef(value: unknown): { id: string; revision: number } {
  const ref = requireObject(value, '目标版本信息无效。')
  return {
    id: requireText(ref.id, '目标标识不能为空。'),
    revision: requirePositiveInteger(ref.revision, '目标版本必须是正整数。'),
  }
}

/** Validate subagent execution mode. */
export function requireSubagentMode(value: unknown): 'one-shot' | 'continuable' {
  if (value === 'one-shot' || value === 'continuable') return value
  throw new GatewayHttpError('bad-request', '子 Agent 模式无效。')
}

/**
 * Stream raw binary attachment bytes with immutable cache headers so native image loaders
 * (SDWebImage / Glide) decode off the JS heap and cache deterministically.
 *
 * @param response - Outgoing HTTP response.
 * @param mediaType - Validated image MIME type.
 * @param bytes - Decoded binary buffer.
 */
export function writeBinaryAttachment(response: ServerResponse, mediaType: string, bytes: Buffer): void {
  const mime = IMAGE_MEDIA_TYPES.has(mediaType) ? mediaType : 'application/octet-stream'
  response.writeHead(200, {
    'cache-control': 'private, max-age=31536000, immutable',
    'content-length': String(bytes.byteLength),
    'content-type': mime,
    'x-content-type-options': 'nosniff',
  })
  response.end(bytes)
}
