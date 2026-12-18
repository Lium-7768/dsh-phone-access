/**
 * In-process loopback Peer authentication for `dsh-phone-access`.
 *
 * Registers an ephemeral per-fiber credential verifier on `ctx.connection.authentication`
 * paired with an owner `Peer` that can answer forwarded host waterfalls (`interactions: answer`).
 * Because this verifier does not depend on `webserver/entry-url` or `/connect`, it works
 * immediately in Desktop (headless `--no-open`) and Web modes without waiting for launch tokens
 * and lets all HTTP calls and WebSocket streams reuse one owner Peer without 409 conflicts.
 *
 * @module dsh-phone-access/loopback-peer-auth
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { HostAuthRequest, HostPeerScope } from './host-context.ts'

const LOOPBACK_COOKIE_NAME = 'dsh-mobile-bridge'
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/u

/** Minimal host context slice required to register in-process loopback Peer authentication. */
export interface LoopbackPeerAuthHostContext {
  readonly connection: {
    createPeer?: (options: {
      readonly principal: { readonly kind: 'owner' }
      readonly interactions?: 'answer' | 'none'
    }) => HostPeerScope
    readonly authentication?: {
      register?: (provider: {
        authenticate(request: HostAuthRequest): HostPeerScope | undefined
      }) => () => Promise<void> | void
    }
  }
  effect: (fn: () => () => Promise<void> | void, description?: string) => unknown
}

/** Ephemeral loopback cookie paired with a fiber-scoped owner Peer. */
export interface LoopbackPeerAuth {
  /** Cookie header value sent by `DshLoopbackClient` on `/api/*` and `/api/remote.mux`. */
  readonly cookie: string
  /** Withdraws the authenticator registration and disposes the Peer. */
  readonly dispose: () => Promise<void>
}

function readCookieHeader(headers: HostAuthRequest['headers']): string | undefined {
  if (headers instanceof Headers) return headers.get('cookie') ?? undefined
  const raw = headers.cookie
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw.join('; ')
  return undefined
}

function extractBridgeCookie(cookieHeader: string): string | undefined {
  let found: string | undefined
  for (const part of cookieHeader.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0 || part.slice(0, equals).trim() !== LOOPBACK_COOKIE_NAME) continue
    if (found !== undefined) return undefined
    found = part.slice(equals + 1).trim()
  }
  return found
}

/**
 * Register an ephemeral loopback credential verifier and owner Peer on `hostCtx`,
 * or return `undefined` when running against an older Connection service without `createPeer`.
 */
export function createLoopbackPeerAuth(hostCtx: LoopbackPeerAuthHostContext): LoopbackPeerAuth | undefined {
  const createPeer = hostCtx.connection.createPeer
  const registerAuth = hostCtx.connection.authentication?.register
  if (typeof createPeer !== 'function' || typeof registerAuth !== 'function') return undefined

  const secret = randomBytes(32).toString('base64url')
  const expected = Buffer.from(secret, 'ascii')
  const peer = createPeer.call(hostCtx.connection, { principal: { kind: 'owner' }, interactions: 'answer' })
  let disposed = false
  let disposePromise: Promise<void> | undefined

  const unregister = registerAuth.call(hostCtx.connection.authentication, {
    authenticate(request) {
      if (disposed || peer.signal.aborted || request.signal?.aborted || request.socket?.destroyed) return undefined
      const cookieHeader = readCookieHeader(request.headers)
      if (cookieHeader === undefined) return undefined
      const value = extractBridgeCookie(cookieHeader)
      if (value === undefined || !SECRET_PATTERN.test(value)) return undefined
      const actual = Buffer.from(value, 'ascii')
      return actual.length === expected.length && timingSafeEqual(actual, expected) ? peer : undefined
    },
  })

  const dispose = (): Promise<void> => {
    if (disposePromise !== undefined) return disposePromise
    disposed = true
    disposePromise = Promise.allSettled([
      Promise.resolve().then(() => unregister()),
      Promise.resolve().then(() => peer.dispose()),
    ]).then(() => undefined)
    return disposePromise
  }

  hostCtx.effect(() => dispose, 'mobile-bridge: loopback peer auth')
  return { cookie: `${LOOPBACK_COOKIE_NAME}=${secret}`, dispose }
}
