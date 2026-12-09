/**
 * The listener the phone reaches: it answers the password sign-in itself and
 * forwards every other request to the loopback gateway.
 *
 * Keeping the gateway on loopback and proxying here means the upstream package
 * keeps its own security assumption, and the one route it does not implement
 * lives in this project instead of a patched copy.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { MobileDeviceRegistry } from './gateway/device-registry.ts'
import { AuthRateLimit, type PasswordStore } from './password.ts'

/** Paired devices allowed at once; a password guesser must not fill the list. */
export const MAX_ACTIVE_DEVICES = 20

/** Largest sign-in body; the phone posts one short JSON object. */
const AUTH_BODY_LIMIT = 16 * 1024

/** A sign-in body must arrive within this long, so a slow sender cannot hold sockets open. */
const AUTH_BODY_TIMEOUT_MS = 10_000

/** Idle timeout for unary forwarded gateway calls (SSE `/v1/events` stays unbounded). */
const UPSTREAM_RPC_TIMEOUT_MS = 45_000

/** Options for {@link startFront}. */
export interface FrontOptions {
  /** Loopback origin of the DSH host and its gateway listener. */
  gatewayUrl: string
  /** Device registry that issues the credential. */
  devices: MobileDeviceRegistry
  /** Password the sign-in accepts. */
  password: PasswordStore
  /** Port to listen on; `0` picks a free one. */
  port: number
  /** Host to listen on; the tunnel reaches it over loopback. */
  host: string
  /** Reports a sign-in and rotation so the caller can log it. */
  log: (message: string) => void
  /**
   * Failure tracker shared across rebinds, so toggling LAN access does not reset a
   * guesser's lock. A fresh one is created when omitted.
   */
  limit?: AuthRateLimit
  /**
   * Which forwarding header names the real client behind a loopback peer.
   *
   * `cloudflare` (default) trusts only `cf-connecting-ip`, which the Cloudflare edge
   * overwrites. `proxy` is for a tunnel outside this plugin, whose headers are not
   * known: only the last `x-forwarded-for` hop, the one that proxy appended, is used.
   * The first hop is whatever the client wrote and is never trusted.
   */
  forwardedFor?: 'cloudflare' | 'proxy'
}

/** A running front listener. */
export interface FrontHandle {
  /** Port actually bound. */
  port: number
  /** Stop the listener, closing open streams instead of waiting for them. */
  close: () => Promise<void>
}

/** Headers that describe one connection and must not be forwarded. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization', 'host'])

/** Placeholder origin used only to parse a request target. */
const PARSE_BASE = 'http://front.invalid'

/**
 * Start the front listener.
 *
 * @param options - Gateway address, credential source, and listener bounds.
 * @returns The bound port and a disposer.
 */
export async function startFront(options: FrontOptions): Promise<FrontHandle> {
  const limit = options.limit ?? new AuthRateLimit()
  const server = createServer((request, response) => {
    void handle(options, limit, request, response).catch(() => {
      if (!response.headersSent) writeJson(response, 500, failure('upstream', '桌面端运行时暂不可用。'))
      else response.destroy()
    })
  })
  // Agent sessions stream over SSE; disable the default request timeout so a long
  // turn is not cut off mid-stream. The sign-in route bounds its own body read.
  server.requestTimeout = 0
  server.headersTimeout = 30_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => resolve())
  })
  const address = server.address() as AddressInfo
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error === undefined ? resolve() : reject(error)))
        // An open SSE stream never ends by itself, so `close` alone would wait for the
        // phone to hang up. Rebinding for a LAN toggle must not hang on that.
        server.closeAllConnections()
      }),
  }
}

/**
 * Route one request.
 *
 * @param options - Front configuration.
 * @param limit - Failure tracker.
 * @param request - Incoming request.
 * @param response - Response to write.
 */
async function handle(
  options: FrontOptions,
  limit: AuthRateLimit,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const target = requestTarget(request.url)
  if (target === undefined) {
    // Only origin-form targets (`/path?query`) are routed. An absolute-form
    // (`http://other/…`) or scheme-relative (`//other/…`) target would otherwise
    // name the host this listener forwards to, before any credential is checked.
    writeJson(response, 400, failure('invalid-request', '请求格式无效。'))
    return
  }
  if (target.pathname === '/v1/auth' && request.method === 'POST') {
    await handleAuth(options, limit, request, response)
    return
  }
  if (target.pathname === '/v1/pairing/redeem') {
    // The listener has no request timeout (SSE streams must stay open), and this route
    // needs no credential, so it bounds its own body: a sender that trickles bytes
    // must not hold a socket open indefinitely.
    boundBodyTime(request)
    // A pairing secret is long and random, but the route needs no credential, so it
    // shares the sign-in lock: a client that keeps presenting bad codes waits too.
    const client = clientKey(request, options.forwardedFor)
    // Per client only: see RateLimitScope for why pairing skips the endpoint-wide pause.
    if (limit.blocked(client, { global: false })) {
      writeJson(response, 429, failure('rate-limited', '尝试过于频繁，请稍后再试。'))
      return
    }
    forward(options, request, response, target.path, status => {
      if (status >= 400 && status < 500) limit.fail(client, { global: false })
      else if (status < 300) limit.succeed(client)
    })
    return
  }
  forward(options, request, response, target.path)
}

/**
 * Parse a request target, accepting only the origin form.
 *
 * @param raw - `request.url` as Node received it.
 * @returns The path and query to forward, or undefined for any other target form.
 */
function requestTarget(raw: string | undefined): { pathname: string; path: string } | undefined {
  if (raw === undefined || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return undefined
  try {
    const parsed = new URL(raw, PARSE_BASE)
    // A backslash or encoded slash that still moved the host is not a path.
    if (parsed.origin !== PARSE_BASE) return undefined
    return { pathname: parsed.pathname, path: `${parsed.pathname}${parsed.search}` }
  } catch {
    return undefined
  }
}

/**
 * Answer one password sign-in.
 *
 * @param options - Front configuration.
 * @param limit - Failure tracker.
 * @param request - Incoming request.
 * @param response - Response to write.
 */
async function handleAuth(
  options: FrontOptions,
  limit: AuthRateLimit,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const client = clientKey(request, options.forwardedFor)
  if (limit.blocked(client)) {
    writeJson(response, 429, failure('rate-limited', '尝试过于频繁，请稍后再试。'))
    return
  }
  let body: unknown
  try {
    body = JSON.parse(await readBody(request))
  } catch {
    writeJson(response, 400, failure('invalid-request', '请求格式无效。'))
    return
  }
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const candidate = typeof record.password === 'string' ? record.password : ''
  if (!options.password.matches(candidate)) {
    limit.fail(client)
    writeJson(response, 401, failure('credentials', '访问密码不正确。'))
    return
  }
  limit.succeed(client)
  if (options.devices.activeCount() >= MAX_ACTIVE_DEVICES) {
    writeJson(response, 400, failure('bad-request', '已配对的设备太多，请先在桌面端「手机访问」里移除不用的设备。'))
    return
  }
  const label = deviceLabel(request, record.deviceLabel)
  const credential = options.devices.create(label)
  options.log(`issued a device credential for ${label}`)
  writeJson(response, 200, { contractVersion: 1, data: credential })
}

/**
 * Forward one request to the gateway and stream the answer back.
 *
 * The upstream host and port always come from the gateway address; only the path
 * and query come from the phone.
 *
 * @param options - Front configuration.
 * @param request - Incoming request.
 * @param response - Response to write.
 * @param path - Validated origin-form path and query.
 * @param onStatus - Observes the upstream status, for the pairing lock.
 */
function forward(
  options: FrontOptions,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  onStatus?: (status: number) => void,
): void {
  const gateway = new URL(options.gatewayUrl)
  const headers: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue
    headers[name] = value
  }
  headers.host = gateway.host
  const upstream = httpRequest(
    {
      hostname: gateway.hostname,
      port: gateway.port,
      path,
      method: request.method,
      headers,
    },
    upstreamResponse => {
      const status = upstreamResponse.statusCode ?? 502
      onStatus?.(status)
      const outHeaders: Record<string, string | string[]> = {}
      for (const [name, value] of Object.entries(upstreamResponse.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue
        outHeaders[name] = value
      }
      outHeaders['x-content-type-options'] = 'nosniff'
      response.writeHead(status, outHeaders)
      upstreamResponse.pipe(response)
    },
  )
  const isEventStream = path === '/v1/events' || path.startsWith('/v1/events?')
  if (!isEventStream) {
    upstream.setTimeout(UPSTREAM_RPC_TIMEOUT_MS, () => {
      upstream.destroy(new Error('upstream timed out'))
    })
  }
  upstream.on('error', () => {
    if (!response.headersSent) writeJson(response, 502, failure('upstream', '桌面端运行时暂不可用。'))
    else response.end()
  })
  request.on('error', () => upstream.destroy())
  // A phone that hangs up mid-stream must release the gateway's side as well.
  response.on('close', () => upstream.destroy())
  request.pipe(upstream)
}

/**
 * Destroy a request whose body has not fully arrived within the sign-in bound.
 *
 * @param request - Incoming request on an unauthenticated route.
 */
function boundBodyTime(request: IncomingMessage): void {
  if (request.complete) return
  const timer = setTimeout(() => {
    if (!request.complete) request.destroy()
  }, AUTH_BODY_TIMEOUT_MS)
  timer.unref()
  const clear = (): void => clearTimeout(timer)
  request.once('end', clear)
  request.once('close', clear)
}

/**
 * Read a request body with a size and time bound, so a large or slow payload
 * cannot exhaust memory or hold the socket.
 *
 * @param request - Incoming request.
 * @returns The body as text.
 */
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => {
      reject(new Error('body timed out'))
      request.destroy()
    }, AUTH_BODY_TIMEOUT_MS)
    timer.unref()
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > AUTH_BODY_LIMIT) {
        clearTimeout(timer)
        reject(new Error('body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      clearTimeout(timer)
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

/**
 * Identify a client for the rate limit.
 *
 * Behind the tunnel every request arrives from the tunnel client, so the
 * forwarded address header is preferred and the socket address is the fallback.
 *
 * @param request - Incoming request.
 * @returns A stable client key.
 */
function clientKey(request: IncomingMessage, mode: FrontOptions['forwardedFor'] = 'cloudflare'): string {
  const peer = request.socket.remoteAddress ?? 'unknown'
  // The forwarding headers are only believable when the peer is the tunnel, which
  // dials loopback. A LAN peer can send `x-forwarded-for: <anything>`, so trusting
  // them there would let one host answer as thousands and defeat the per-client
  // limit that keeps a password guesser out.
  const fromTunnel = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1'
  if (!fromTunnel) return peer
  const header = (name: string): string | undefined => {
    const value = request.headers[name]
    const joined = Array.isArray(value) ? value.join(',') : value
    return typeof joined === 'string' && joined.trim() !== '' ? joined : undefined
  }
  if (mode === 'cloudflare') {
    const edge = header('cf-connecting-ip')?.trim()
    if (edge !== undefined && edge !== '') return edge
  }
  // The nearest proxy appends the address it saw; earlier hops came from the client.
  const hops = header('x-forwarded-for')
    ?.split(',')
    .map(hop => hop.trim())
    .filter(hop => hop !== '')
  return hops?.at(-1) ?? peer
}

/**
 * Name a device from the request that created it.
 *
 * The phone may name itself (`deviceLabel`); otherwise the user agent decides. A
 * creation time is appended so two phones of the same kind stay distinguishable.
 *
 * @param request - Incoming request.
 * @param requested - Label the phone sent, when it sent one.
 * @returns A label the desktop settings can show.
 */
function deviceLabel(request: IncomingMessage, requested: unknown): string {
  const named =
    typeof requested === 'string'
      ? requested
          .replace(/[\u0000-\u001f\u007f]/g, '')
          .trim()
          .slice(0, 60)
      : ''
  if (named !== '') return named
  const agent = request.headers['user-agent']
  const platform =
    typeof agent === 'string' && agent.includes('iPhone')
      ? 'iPhone'
      : typeof agent === 'string' && /android|okhttp/i.test(agent)
        ? 'Android'
        : '手机'
  return `${platform} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`
}

/**
 * Build one error envelope.
 *
 * @param code - Stable error code.
 * @param message - Chinese text the phone shows.
 * @returns The response body.
 */
function failure(code: string, message: string): { contractVersion: 1; error: { code: string; message: string } } {
  return { contractVersion: 1, error: { code, message } }
}

/**
 * Write one JSON response.
 *
 * @param response - Response to write.
 * @param status - HTTP status.
 * @param payload - Body to serialise.
 */
function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

export type { Server }
