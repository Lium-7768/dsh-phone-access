/**
 * HTTP route handlers for stateless and RPC-forwarded Session actions: search, create,
 * prompt, continue, cancel, rename, fork, archive, attachments, file preview/download,
 * queue updates, model/preset selection, commands, skills, references, subagents,
 * background job control/output, and message feedback.
 *
 * @module dsh-phone-access/gateway/session-routes
 */
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { DshLoopbackError } from './dsh-loopback-client.ts'
import { GatewayHttpError } from './gateway-errors.ts'
import {
  decodePathSegment,
  decodePathSegmentAt,
  decodeSegment,
  MAX_PROMPT_TEXT_CHARS,
  MAX_SESSION_SEARCH_CHARS,
  optionalNonnegativeInteger,
  optionalPositiveInteger,
  optionalText,
  readCommandAttachments,
  readPromptContent,
  requireObject,
  requireSubagentMode,
  requireText,
  writeJson,
} from './http-codec.ts'
import type { MobileWireClient } from './mobile-gateway.ts'
import {
  DIRECTORY_DENIED,
  guardPermissionCommand,
  guardSessionFileRead,
  guessFileMediaType,
  isWorkspacePath,
} from './security-guards.ts'
import { type DshSessionList, type DshSessionSummary, formatSubagentCatalog } from './session-projection-helpers.ts'
import type { MobileReferenceFileCandidate, MobileReferenceSessionCandidate, MobileResponse } from './types.ts'

/** Cap per-request binary file reads over the mobile JSON envelope to 8 MiB. */
const MAX_MOBILE_FILE_DOWNLOAD_BYTES = 8 * 1024 * 1024
/** Default lines per mobile file preview page. */
const DEFAULT_MOBILE_FILE_PREVIEW_LINES = 400
/** Maximum lines per mobile file preview page. */
const MAX_MOBILE_FILE_PREVIEW_LINES = 2_000
/** Maximum retained job output bytes returned in a single mobile job log snapshot. */
const MAX_MOBILE_JOB_OUTPUT_BYTES = 256 * 1024

/** Context passed from `MobileGateway` into stateless session route handlers. */
export interface SessionRouteContext {
  readonly dsh: MobileWireClient
  readonly allowFullAccess: boolean
  readonly workspacePaths: readonly string[]
  projectedModelSelection: (
    sessionId: string,
  ) => { provider: string; model: string; reasoningEffort?: string } | undefined
  wrapResponse: <T>(data: T) => MobileResponse<T>
}

/**
 * Read the direct-child subagent catalog of `parentSessionId` via `session/projections`.
 */
export async function readSubagentCatalog(dsh: MobileWireClient, parentSessionId: string) {
  const value = await dsh.call<{
    kind?: string
    values?: Record<string, unknown>
  }>('session/projections', { request: { sessionId: parentSessionId } })
  if (value === null || value === undefined) return { entries: [], parentAvailable: false }
  if (!Array.isArray(value.values?.subagentCatalog)) return { entries: [], parentAvailable: false }
  const summary = await dsh.call<DshSessionList>('session/list', { _request: {} })
  return formatSubagentCatalog(value, summary)
}

/**
 * Read the retained output snapshot of one background job without blocking on live appends.
 */
export async function readJobOutput(
  dsh: MobileWireClient,
  sessionId: string,
  jobId: string,
  from: number | undefined,
): Promise<Record<string, unknown>> {
  const controller = new AbortController()
  let job: Record<string, unknown> | undefined
  let openedFrom = from ?? 0
  let nextCursor = openedFrom
  let lossy = false
  let settled = false
  const chunks: Array<{ stream?: string; text: string; at?: number }> = []
  let accumulatedBytes = 0
  const timer = setTimeout(() => controller.abort(), 350)
  timer.unref()
  try {
    for await (const raw of dsh.open(
      'job/follow',
      { request: { sessionId, jobId, ...(from === undefined ? {} : { from }) } },
      controller.signal,
    )) {
      const frame = raw as {
        type?: string
        job?: Record<string, unknown>
        from?: number
        next?: number
        lossy?: boolean
        chunks?: ReadonlyArray<{ stream?: string; text?: string; at?: number }>
      }
      if (frame.type === 'opened') {
        job = frame.job
        if (typeof frame.from === 'number') {
          openedFrom = frame.from
          nextCursor = frame.from
        }
        const outputMeta = (frame.job?.output ?? undefined) as { total?: number } | undefined
        if (typeof outputMeta?.total === 'number' && nextCursor >= outputMeta.total) {
          break
        }
        continue
      }
      if (frame.type === 'output') {
        if (frame.lossy === true) lossy = true
        for (const chunk of frame.chunks ?? []) {
          if (typeof chunk.text !== 'string') continue
          chunks.push({
            ...(typeof chunk.stream === 'string' ? { stream: chunk.stream } : {}),
            text: chunk.text,
            ...(typeof chunk.at === 'number' ? { at: chunk.at } : {}),
          })
          accumulatedBytes += Buffer.byteLength(chunk.text, 'utf8')
        }
        if (typeof frame.next === 'number') nextCursor = frame.next
        const outputMeta = (job?.output ?? undefined) as { total?: number } | undefined
        if (
          accumulatedBytes >= MAX_MOBILE_JOB_OUTPUT_BYTES ||
          (typeof outputMeta?.total === 'number' && nextCursor >= outputMeta.total)
        ) {
          break
        }
        continue
      }
      if (frame.type === 'status') {
        if (frame.job !== undefined) job = frame.job
        settled = true
        break
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
  if (chunks.length > 0 && accumulatedBytes > MAX_MOBILE_JOB_OUTPUT_BYTES) {
    while (chunks.length > 1 && accumulatedBytes > MAX_MOBILE_JOB_OUTPUT_BYTES) {
      const dropped = chunks.shift()
      if (dropped !== undefined) accumulatedBytes -= Buffer.byteLength(dropped.text, 'utf8')
      lossy = true
    }
  }
  return {
    jobId,
    ...(job === undefined ? {} : { job }),
    from: openedFrom,
    next: nextCursor,
    lossy,
    settled,
    chunks,
  }
}

async function resolveSessionDirectory(dsh: MobileWireClient, sessionId: string): Promise<string | undefined> {
  const summary = await dsh.call<DshSessionList>('session/list', { _request: {} }).catch((error: unknown) => {
    void error
    return { items: [] as DshSessionSummary[] }
  })
  const session = (summary.items ?? []).find(item => item.sessionId === sessionId)
  const record = session as Record<string, unknown> | undefined
  if (typeof record?.cwd === 'string') return record.cwd
  if (typeof record?.directory === 'string') return record.directory
  return undefined
}

/**
 * Attempt to handle a stateless Session RPC route. Returns `true` when handled.
 */
export async function tryHandleSessionRoute(
  ctx: SessionRouteContext,
  pathname: string,
  body: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (pathname === '/v1/sessions/search') {
    const query = requireText(body.query, '搜索词不能为空。')
    if (query.length > MAX_SESSION_SEARCH_CHARS || query.includes('\0'))
      throw new GatewayHttpError('bad-request', '搜索词无效或过长。')
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('session/search', { request: { query } })))
    return true
  }
  if (pathname === '/v1/sessions/running') {
    const summary = await ctx.dsh.call<DshSessionList>('session/list', { _request: {} })
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        sessionIds: (summary.items ?? []).filter(item => item.running === true).map(item => item.sessionId),
      }),
    )
    return true
  }
  if (pathname === '/v1/sessions/create') {
    const workspaceId = optionalText(body.workspaceId)
    const cwd = optionalText(body.cwd)
    if (workspaceId !== undefined && cwd !== undefined)
      throw new GatewayHttpError('bad-request', '新会话只能指定工作区或目录。')
    if (cwd !== undefined && !ctx.allowFullAccess && !isWorkspacePath(ctx.workspacePaths, cwd))
      throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
    const agentPreset = optionalText(body.agentPreset)
    const value = await ctx.dsh.call<{ sessionId: string; agentPreset?: string }>('session/create', {
      request: {
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(cwd === undefined ? {} : { cwd }),
        ...(agentPreset === undefined ? {} : { agentPreset }),
      },
    })
    await writeJson(response, 200, ctx.wrapResponse(value))
    return true
  }
  const killJob = pathname.match(/^\/v1\/sessions\/([^/]+)\/jobs\/([^/]+)\/kill$/)
  if (killJob !== null) {
    const sessionId = decodePathSegment(killJob)
    const jobId = decodePathSegmentAt(killJob, 2, '后台任务路径无效。')
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('job/kill', { request: { sessionId, jobId } })))
    return true
  }
  const jobOutput = pathname.match(/^\/v1\/sessions\/([^/]+)\/jobs\/([^/]+)\/output$/)
  if (jobOutput !== null) {
    const sessionId = decodePathSegment(jobOutput)
    const jobId = decodePathSegmentAt(jobOutput, 2, '后台任务路径无效。')
    const from = optionalNonnegativeInteger(body.from, '输出起始偏移必须是非负整数。')
    const payload = await readJobOutput(ctx.dsh, sessionId, jobId, from)
    await writeJson(response, 200, ctx.wrapResponse(payload))
    return true
  }
  const promptSubagent = pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents\/([^/]+)\/messages$/)
  if (promptSubagent !== null) {
    const parentSessionId = decodePathSegment(promptSubagent)
    const childSessionId = decodePathSegmentAt(promptSubagent, 2, '子 Agent 路径无效。')
    if (requireSubagentMode(body.mode) !== 'continuable')
      throw new GatewayHttpError('bad-request', '只有可继续的子 Agent 可以接收消息。')
    const content = readPromptContent(body)
    guardPermissionCommand(ctx.allowFullAccess, content)
    const clientTimeZone = optionalText(body.clientTimeZone)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('subagents/prompt', {
          request: {
            requestId: randomUUID(),
            parentSessionId,
            childSessionId,
            mode: 'continuable',
            delivery: 'queue',
            content,
            ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
          },
        }),
      ),
    )
    return true
  }
  const interruptSubagent = pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents\/([^/]+)\/interrupt$/)
  if (interruptSubagent !== null) {
    decodePathSegment(interruptSubagent)
    const childSessionId = decodePathSegmentAt(interruptSubagent, 2, '子 Agent 路径无效。')
    if (requireSubagentMode(body.mode) !== 'continuable')
      throw new GatewayHttpError('bad-request', '只有可继续的子 Agent 可以停止。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call('subagents/interruptByUser', { childSessionId })),
    )
    return true
  }
  const subagents = pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents$/)
  if (subagents !== null) {
    const parentSessionId = decodePathSegment(subagents)
    const payload = await readSubagentCatalog(ctx.dsh, parentSessionId)
    await writeJson(response, 200, ctx.wrapResponse(payload))
    return true
  }
  const commands = pathname.match(/^\/v1\/sessions\/([^/]+)\/commands$/)
  if (commands !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        items: await ctx.dsh.call('commands/list', { agentId: decodePathSegment(commands) }),
      }),
    )
    return true
  }
  const executeCommand = pathname.match(/^\/v1\/sessions\/([^/]+)\/commands\/execute$/)
  if (executeCommand !== null) {
    const sessionId = decodePathSegment(executeCommand)
    const line = requireText(body.line, '命令内容不能为空。')
    if (!line.startsWith('/')) throw new GatewayHttpError('bad-request', '斜杠命令必须以 / 开头。')
    if (line.length > MAX_PROMPT_TEXT_CHARS)
      throw new GatewayHttpError('bad-request', `命令文本不得超过 ${MAX_PROMPT_TEXT_CHARS} 个字符。`)
    guardPermissionCommand(ctx.allowFullAccess, line)
    const submittedAttachments = readCommandAttachments(body.attachments)
    const execution = await ctx.dsh.call<
      | {
          commandId: string
          result: { kind: 'success' | 'error'; text?: string; sourceEventSeq?: number }
        }
      | undefined
    >('commands/execute', {
      agentId: sessionId,
      line,
      submittedAttachments,
    })
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        execution === undefined
          ? { executed: false }
          : { executed: true, commandId: execution.commandId, result: execution.result },
      ),
    )
    return true
  }
  const skills = pathname.match(/^\/v1\/sessions\/([^/]+)\/skills$/)
  if (skills !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call('skills/list', { request: { sessionId: decodePathSegment(skills) } })),
    )
    return true
  }
  const references = pathname.match(/^\/v1\/sessions\/([^/]+)\/references$/)
  if (references !== null) {
    const agentId = decodePathSegment(references)
    const query = typeof body.query === 'string' ? body.query : ''
    const [files, sessions] = await Promise.all([
      ctx.dsh
        .call<MobileReferenceFileCandidate[]>('fileReferences/list', { agentId, query })
        .catch((cause: unknown) => {
          if (cause instanceof DshLoopbackError) return []
          throw cause
        }),
      ctx.dsh
        .call<MobileReferenceSessionCandidate[]>('sessionReferenceResolver/candidates', { agentId, query })
        .catch((cause: unknown) => {
          if (cause instanceof DshLoopbackError) return []
          throw cause
        }),
    ])
    await writeJson(response, 200, ctx.wrapResponse({ files, sessions }))
    return true
  }
  const rename = pathname.match(/^\/v1\/sessions\/([^/]+)\/rename$/)
  if (rename !== null) {
    const title = requireText(body.title, '会话标题不能为空。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('session/rename', { request: { sessionId: decodePathSegment(rename), title } }),
      ),
    )
    return true
  }
  const fork = pathname.match(/^\/v1\/sessions\/([^/]+)\/fork$/)
  if (fork !== null) {
    const atSeq = optionalNonnegativeInteger(body.atSeq, '分叉位置必须是非负整数。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('session/fork', {
          request: {
            sessionId: decodePathSegment(fork),
            ...(atSeq === undefined ? {} : { atSeq }),
          },
        }),
      ),
    )
    return true
  }
  const unarchive = pathname.match(/^\/v1\/sessions\/([^/]+)\/unarchive$/)
  if (unarchive !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('workspace/unarchiveSession', {
          request: { sessionId: decodePathSegment(unarchive) },
        }),
      ),
    )
    return true
  }
  const archive = pathname.match(/^\/v1\/sessions\/([^/]+)\/archive$/)
  if (archive !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('workspace/archiveSession', { request: { sessionId: decodePathSegment(archive) } }),
      ),
    )
    return true
  }
  const attachment = pathname.match(/^\/v1\/sessions\/([^/]+)\/attachments\/([^/]+)$/)
  if (attachment !== null) {
    const sessionId = decodeSegment(attachment[1] ?? '', '附件路径无效。')
    const attachmentId = decodeSegment(attachment[2] ?? '', '附件路径无效。')
    if (sessionId === '' || attachmentId === '') throw new GatewayHttpError('bad-request', '附件路径无效。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call('session/attachment', { request: { sessionId, attachmentId } })),
    )
    return true
  }
  const fileRead = pathname.match(/^\/v1\/sessions\/([^/]+)\/files\/read$/)
  if (fileRead !== null) {
    const sessionId = decodePathSegment(fileRead)
    const path = requireText(body.path, '文件路径不能为空。')
    if (path.includes('\0')) throw new GatewayHttpError('bad-request', '文件路径无效。')
    await guardSessionFileRead({
      allowFullAccess: ctx.allowFullAccess,
      rawPath: path,
      workspacePaths: ctx.workspacePaths,
      resolveSessionDir: () => resolveSessionDirectory(ctx.dsh, sessionId),
    })
    const offset = optionalPositiveInteger(body.offset, '起始行号必须是正整数。') ?? 1
    const requestedLimit =
      optionalPositiveInteger(body.limit, '读取行数必须是正整数。') ?? DEFAULT_MOBILE_FILE_PREVIEW_LINES
    const limit = Math.min(requestedLimit, MAX_MOBILE_FILE_PREVIEW_LINES)
    const page = await ctx.dsh.call<Record<string, unknown>>('workspaceFiles/read', {
      workspaceFileScopeId: sessionId,
      path,
      range: { offset, limit },
    })
    await writeJson(response, 200, ctx.wrapResponse(page))
    return true
  }
  const fileBytes = pathname.match(/^\/v1\/sessions\/([^/]+)\/files\/bytes$/)
  if (fileBytes !== null) {
    const sessionId = decodePathSegment(fileBytes)
    const path = requireText(body.path, '文件路径不能为空。')
    if (path.includes('\0')) throw new GatewayHttpError('bad-request', '文件路径无效。')
    await guardSessionFileRead({
      allowFullAccess: ctx.allowFullAccess,
      rawPath: path,
      workspacePaths: ctx.workspacePaths,
      resolveSessionDir: () => resolveSessionDirectory(ctx.dsh, sessionId),
    })
    const offset = optionalNonnegativeInteger(body.offset, '字节偏移必须是非负整数。') ?? 0
    const requestedLength =
      optionalPositiveInteger(body.maxBytes, '读取字节上限必须是正整数。') ?? MAX_MOBILE_FILE_DOWNLOAD_BYTES
    const length = Math.min(requestedLength, MAX_MOBILE_FILE_DOWNLOAD_BYTES)
    const raw = await ctx.dsh.call<{
      absolutePath?: string
      version?: string
      size?: number
      offset?: number
      data?: Uint8Array | Buffer | string
      eof?: boolean
    }>('workspaceFiles/readBytes', {
      workspaceFileScopeId: sessionId,
      path,
      options: { range: { offset, length } },
    })
    const encoded =
      typeof raw.data === 'string'
        ? raw.data
        : raw.data instanceof Uint8Array
          ? Buffer.from(raw.data).toString('base64')
          : ''
    const byteLength =
      typeof raw.data === 'string'
        ? Buffer.byteLength(raw.data, 'base64')
        : raw.data instanceof Uint8Array
          ? raw.data.byteLength
          : 0
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        absolutePath: raw.absolutePath ?? path,
        ...(raw.version === undefined ? {} : { version: raw.version }),
        ...(raw.size === undefined ? {} : { size: raw.size }),
        offset: raw.offset ?? offset,
        byteLength,
        mediaType: guessFileMediaType(raw.absolutePath ?? path),
        data: encoded,
        eof: raw.eof !== false,
      }),
    )
    return true
  }
  const updateQueue = pathname.match(/^\/v1\/sessions\/([^/]+)\/queue\/([^/]+)$/)
  if (updateQueue !== null) {
    const sessionId = decodeSegment(updateQueue[1] ?? '', '队列路径无效。')
    const itemId = decodeSegment(updateQueue[2] ?? '', '队列路径无效。')
    if (sessionId === '' || itemId === '') throw new GatewayHttpError('bad-request', '队列路径无效。')
    const action = requireObject(body.action, '队列操作不能为空。')
    guardPermissionCommand(ctx.allowFullAccess, action)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call('session/updateQueue', { request: { sessionId, itemId, action } })),
    )
    return true
  }
  const models = pathname.match(/^\/v1\/sessions\/([^/]+)\/models$/)
  if (models !== null) {
    const sessionId = decodePathSegment(models)
    const catalog = await ctx.dsh.call<{
      default?: { provider: string; model: string; reasoningEffort?: string }
      routableProviders?: string[]
      groups?: unknown
      failures?: unknown
    }>('session/modelCatalog', {})
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        current: ctx.projectedModelSelection(sessionId) ?? catalog.default,
        routable: catalog.routableProviders ?? [],
        groups: catalog.groups ?? [],
        failures: catalog.failures ?? [],
      }),
    )
    return true
  }
  const selectModel = pathname.match(/^\/v1\/sessions\/([^/]+)\/model$/)
  if (selectModel !== null) {
    const provider = requireText(body.provider, '模型提供方不能为空。')
    const model = requireText(body.model, '模型不能为空。')
    const reasoningEffort = optionalText(body.reasoningEffort)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('session/selectModel', {
          request: {
            sessionId: decodePathSegment(selectModel),
            provider,
            model,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          },
        }),
      ),
    )
    return true
  }
  const selectPreset = pathname.match(/^\/v1\/sessions\/([^/]+)\/agent-preset$/)
  if (selectPreset !== null) {
    const agentPreset = requireText(body.agentPreset, 'Agent 预设不能为空。')
    const selected = await ctx.dsh.call<string>('agentPresets/select', {
      agentId: decodePathSegment(selectPreset),
      agentPreset,
    })
    await writeJson(response, 200, ctx.wrapResponse({ agentPreset: selected }))
    return true
  }
  const prompt = pathname.match(/^\/v1\/sessions\/([^/]+)\/messages$/)
  if (prompt !== null) {
    const content = readPromptContent(body)
    guardPermissionCommand(ctx.allowFullAccess, content)
    const clientTimeZone = optionalText(body.clientTimeZone)
    const mode = body.mode === 'steer' ? 'steer' : 'queue'
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('session/prompt', {
          request: {
            requestId: randomUUID(),
            sessionId: decodePathSegment(prompt),
            mode,
            content,
            ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
          },
        }),
      ),
    )
    return true
  }
  const continuation = pathname.match(/^\/v1\/sessions\/([^/]+)\/continue$/)
  if (continuation !== null) {
    const clientTimeZone = optionalText(body.clientTimeZone)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('session/prompt', {
          request: {
            requestId: randomUUID(),
            sessionId: decodePathSegment(continuation),
            mode: 'queue',
            content: [],
            ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
          },
        }),
      ),
    )
    return true
  }
  const cancellation = pathname.match(/^\/v1\/sessions\/([^/]+)\/cancel$/)
  if (cancellation !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('session/cancel', { request: { sessionId: decodePathSegment(cancellation) } }),
      ),
    )
    return true
  }
  const feedback = pathname.match(/^\/v1\/sessions\/([^/]+)\/feedback\/(list|put|delete)$/)
  if (feedback !== null) {
    const action = feedback[2]
    if (action === 'list') {
      await writeJson(
        response,
        200,
        ctx.wrapResponse(
          await ctx.dsh.call('messageFeedback/list', { request: { sessionId: decodePathSegment(feedback) } }),
        ),
      )
      return true
    }
    if (action === 'put') {
      const messageId = requireText(body.messageId, '消息标识不能为空。')
      const rating =
        body.rating === 'positive' || body.rating === 'negative' || typeof body.rating === 'string'
          ? body.rating
          : undefined
      if (rating === undefined) throw new GatewayHttpError('bad-request', '反馈评级无效。')
      const note = optionalText(body.note)
      const ifVersion = body.ifVersion === null || typeof body.ifVersion === 'string' ? body.ifVersion : undefined
      await writeJson(
        response,
        200,
        ctx.wrapResponse(
          await ctx.dsh.call('messageFeedback/put', {
            request: {
              sessionId: decodePathSegment(feedback),
              messageId,
              rating,
              ...(note === undefined ? {} : { note }),
              ifVersion: ifVersion ?? null,
            },
          }),
        ),
      )
      return true
    }
    const messageId = requireText(body.messageId, '消息标识不能为空。')
    const ifVersion = typeof body.ifVersion === 'string' ? body.ifVersion : undefined
    if (ifVersion === undefined) throw new GatewayHttpError('bad-request', '缺少反馈版本。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('messageFeedback/delete', {
          request: { sessionId: decodePathSegment(feedback), messageId, ifVersion },
        }),
      ),
    )
    return true
  }
  return false
}
