import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tryHandleControlRoute } from './control-routes.ts'
import { MobileDeviceRegistry } from './device-registry.ts'
import { EventStreamHub, type SessionAddress } from './event-stream-hub.ts'
import { DshLoopbackClient, DshLoopbackError } from './dsh-loopback-client.ts'
import { GatewayHttpError, toGatewayError } from './gateway-errors.ts'
import { InteractionTracker } from './interaction-tracker.ts'
import {
  decodePathSegment,
  decodePathSegmentAt,
  MAX_PAIRING_BODY_BYTES,
  optionalNonnegativeInteger,
  optionalPositiveInteger,
  pairingSecretHash,
  readJson,
  recordAcceptEncoding,
  requireSubagentMode,
  requireText,
  writeBinaryAttachment,
  writeError,
  writeJson,
} from './http-codec.ts'
import {
  type DshHistoryRecord,
  type DshSessionList,
  formatSubagentCatalog,
  inferSessionStatus,
  type MobileHistoryItem,
  mobileWorkspaces,
  toMobileHistoryItems,
  trimHistoryPage,
  withVisibleSessionMetadata,
} from './session-projection-helpers.ts'
import { tryHandleSessionRoute } from './session-routes.ts'
import { UpstreamFollowManager } from './upstream-follow-manager.ts'
import type { MobileDevice, MobileDeviceCredential, MobileResponse } from './types.ts'

/** Configuration for one loopback-only Mobile Gateway instance. */
export interface MobileGatewayOptions {
  /**
   * Base URL of the local desktop DSH runtime.
   *
   * Omitted when {@link MobileGatewayOptions.wireClient} is supplied, because the
   * client then reaches the runtime without a listener.
   */
  dshUrl?: string
  /**
   * Wire client that reaches the runtime.
   *
   * Supplied by an embedder that already holds an authenticated in-process peer;
   * omitting it keeps the loopback HTTP client.
   */
  wireClient?: MobileWireClient
  /**
   * Cookie the loopback client authenticates with.
   *
   * The current release admits `/api` only for an authenticated peer, so the
   * embedder exchanges the host launch token for this cookie and hands it over.
   */
  cookie?: string
  /**
   * Mints a cookie per stream.
   *
   * A host peer owns one socket, so streams cannot share a credential.
   */
  cookieProvider?: () => Promise<string | undefined>
  /** Durable paired-device registry; a new registry is created when omitted. */
  devices?: MobileDeviceRegistry
  /**
   * Whether a phone may raise its own reach: choose 完全访问 (as a default or per
   * session), start a session in an arbitrary directory, or add a workspace.
   *
   * Read on every request so the desktop owner's choice applies immediately.
   * Omitted means never: a stolen phone credential then reaches only what the
   * desktop already exposed.
   */
  allowFullAccess?: () => boolean
  /** Listener host; only loopback addresses are accepted. */
  host?: string
  /** Listener port; `0` selects an available local port. */
  port?: number
}

/** Bound listener address available after the Gateway starts. */
export interface MobileGatewayStatus {
  /** Authenticated mobile API base URL on the local listener. */
  url: string
}

/** The surface the gateway needs from a wire client. */
export interface MobileWireClient {
  /**
   * Invoke one unary endpoint.
   *
   * @param endpoint - `namespace/method` forwarded from the mobile route.
   * @param args - Named wire arguments.
   * @returns The business result.
   */
  call<T = unknown>(endpoint: string, args: Record<string, unknown>): Promise<T>
  /**
   * Open one streaming endpoint.
   *
   * @param endpoint - `namespace/method`.
   * @param args - Named wire arguments.
   * @param signal - Aborts the stream.
   * @returns The stream's items.
   */
  open(endpoint: string, args: Record<string, unknown>, signal: AbortSignal): AsyncIterable<unknown>
  /**
   * Open the Host's forwarded-event stream.
   *
   * @param signal - Aborts the stream.
   * @returns The stream's control frames.
   */
  openEvents(signal: AbortSignal): AsyncIterable<Record<string, unknown>>
  /**
   * Answer one forwarded Host event.
   *
   * @param result - The client event result, including its opening `clientId`.
   * @returns The gateway's acceptance value.
   */
  answerEvent<T = unknown>(result: Record<string, unknown>): Promise<T>
}

/**
 * Read the runtime URL an HTTP wire client needs.
 *
 * @param options - Gateway options.
 * @returns The runtime base URL.
 * @throws {Error} When neither a URL nor a wire client was supplied.
 */
function requireDshUrl(options: MobileGatewayOptions): string {
  if (options.dshUrl === undefined) {
    throw new Error('The Mobile Gateway needs either dshUrl or wireClient.')
  }
  return options.dshUrl
}

const LOOPBACK_HOST = '127.0.0.1'
const PAIRING_TTL_MS = 5 * 60 * 1_000
/** Paired devices allowed at once, matching the password route limit. */
const MAX_ACTIVE_DEVICES = 20

type PendingPairing = {
  label: string
  secretHash: Uint8Array
  expiresAt: number
}

type DshPage = { records?: DshHistoryRecord[]; hasMore?: boolean }
type DshFollowSnapshot = {
  type?: 'snapshot'
  cursor?: number
  records?: DshHistoryRecord[]
  hasMore?: boolean
  projections?: { asOfSeq?: number; values?: Record<string, unknown> }
}
type DshModelSelection = { provider: string; model: string; reasoningEffort?: string }
type DshModelCatalog = {
  default?: DshModelSelection
  routableProviders?: string[]
  groups?: unknown
  failures?: unknown
}

/** Provides a narrow HTTP API for paired native clients over one local DSH runtime. */
export class MobileGateway {
  readonly #dsh: MobileWireClient
  readonly #devices: MobileDeviceRegistry
  readonly #allowFullAccess: () => boolean
  readonly #host: string
  readonly #port: number
  #server: Server | undefined
  #status: MobileGatewayStatus | undefined
  readonly #streamHub: EventStreamHub
  readonly #interactions: InteractionTracker
  readonly #upstream: UpstreamFollowManager
  readonly #pairings = new Map<string, PendingPairing>()

  /** @param options - Loopback DSH and local listener configuration. */
  constructor(options: MobileGatewayOptions) {
    this.#devices = options.devices ?? new MobileDeviceRegistry()
    this.#streamHub = new EventStreamHub({
      onReleaseSession: sessionId => this.#upstream.releaseFollowIfUnused(sessionId),
    })
    this.#allowFullAccess = options.allowFullAccess ?? (() => false)
    this.#dsh =
      options.wireClient ?? new DshLoopbackClient(requireDshUrl(options), options.cookie, options.cookieProvider)
    this.#interactions = new InteractionTracker({
      dsh: this.#dsh,
      streamHub: this.#streamHub,
      getProjections: sessionId => this.#upstream.getProjections(sessionId),
    })
    this.#upstream = new UpstreamFollowManager({
      dsh: this.#dsh,
      streamHub: this.#streamHub,
      interactions: this.#interactions,
      isRunning: () => this.#status !== undefined,
    })
    this.#host = options.host ?? LOOPBACK_HOST
    this.#port = options.port ?? 0
    if (this.#host !== LOOPBACK_HOST && this.#host !== 'localhost') {
      throw new Error('The Mobile Gateway only permits a loopback listener.')
    }
  }

  /**
   * Starts the loopback HTTP listener once.
   * @returns The existing or newly bound listener URL.
   */
  async start(): Promise<MobileGatewayStatus> {
    if (this.#status !== undefined) return this.#status
    const server = createServer((request, response) => {
      recordAcceptEncoding(request, response)
      void this.#handle(request, response).catch((error: unknown) => {
        void writeError(response, toGatewayError(error))
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.#port, this.#host, () => {
        resolve()
      })
    })
    const address = server.address()
    if (address === null || typeof address === 'string') {
      await new Promise<void>((resolve, reject) =>
        server.close(error => {
          if (error === undefined) resolve()
          else reject(error)
        }),
      )
      throw new Error('The Mobile Gateway did not receive a TCP listener address.')
    }
    this.#server = server
    const status = { url: `http://${this.#host}:${address.port}` }
    this.#status = status
    this.#upstream.start()
    return status
  }

  /**
   * Stops the listener, ends live event streams, and clears transient device state.
   * @returns A promise fulfilled after the HTTP server closes.
   */
  async stop(): Promise<void> {
    const server = this.#server
    this.#server = undefined
    this.#status = undefined
    this.#upstream.stop()
    this.#streamHub.closeAll()
    this.#pairings.clear()
    this.#interactions.clear()
    if (server === undefined) return
    await new Promise<void>((resolve, reject) =>
      server.close(error => {
        if (error === undefined) resolve()
        else reject(error)
      }),
    )
  }

  /**
   * Creates a durable credential after desktop pairing confirms a device label.
   * @param label - Human-readable device label shown in desktop settings.
   * @returns The new device credential, including its bearer token.
   */
  pairDevice(label: string): MobileDeviceCredential {
    return this.#devices.create(label)
  }

  /**
   * Creates a short-lived, single-use secret that a mobile QR scan exchanges for a device credential.
   * @param label - Human-readable device label reserved for the redeemed credential.
   * @returns Pairing identifier, secret, and expiry timestamp for the QR payload.
   * @throws {Error} When the label is empty or exceeds the allowed length.
   */
  createPairing(label: string): { pairingId: string; pairingSecret: string; expiresAt: string } {
    const normalizedLabel = label.trim()
    if (normalizedLabel.length === 0 || normalizedLabel.length > 120)
      throw new Error('A paired device label must contain between 1 and 120 characters.')
    this.#prunePairings()
    const pairingId = randomBytes(18).toString('base64url')
    const pairingSecret = randomBytes(32).toString('base64url')
    const expiresAt = Date.now() + PAIRING_TTL_MS
    this.#pairings.set(pairingId, { label: normalizedLabel, secretHash: pairingSecretHash(pairingSecret), expiresAt })
    return { pairingId, pairingSecret, expiresAt: new Date(expiresAt).toISOString() }
  }

  /**
   * Exchanges one unexpired pairing secret for a durable paired-device credential.
   * @param pairingId - Identifier issued with the QR pairing payload.
   * @param pairingSecret - Single-use secret supplied by the scanned QR payload.
   * @returns The new device credential, including its bearer token.
   * @throws {GatewayHttpError} When the pairing is absent, expired, used, or invalid.
   */
  redeemPairing(pairingId: string, pairingSecret: string): MobileDeviceCredential {
    this.#prunePairings()
    const pairing = this.#pairings.get(pairingId)
    if (pairing === undefined)
      throw new GatewayHttpError('pairing-not-found', '配对码无效或已被使用，请重新扫描桌面端二维码。')
    const candidate = pairingSecretHash(pairingSecret)
    if (candidate.byteLength !== pairing.secretHash.byteLength || !timingSafeEqual(candidate, pairing.secretHash))
      throw new GatewayHttpError('unauthorized', '配对码无效，请重新扫描桌面端二维码。')
    if (this.#devices.activeCount() >= MAX_ACTIVE_DEVICES)
      throw new GatewayHttpError('bad-request', '已配对的设备太多，请先在桌面端「手机访问」里移除不用的设备。')
    this.#pairings.delete(pairingId)
    return this.#devices.create(pairing.label)
  }

  /**
   * Lists paired devices for the desktop settings surface.
   * @returns Immutable device records without bearer tokens.
   */
  pairedDevices(): readonly MobileDevice[] {
    return this.#devices.list()
  }

  /**
   * Revokes a paired device immediately.
   * @param deviceId - Durable identifier of the device to revoke.
   * @returns `true` when an existing device was revoked.
   */
  revokeDevice(deviceId: string): boolean {
    const revoked = this.#devices.revoke(deviceId)
    this.disconnectInactiveDevices()
    return revoked
  }

  /**
   * Ends the live streams of every device whose credential no longer works.
   *
   * Authentication is checked per request, so a revoked phone's open SSE stream
   * would otherwise keep receiving events until it reconnected on its own.
   */
  disconnectInactiveDevices(): void {
    this.#streamHub.disconnectInactive(deviceId => this.#devices.isActive(deviceId))
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === 'GET' && request.url === '/v1/health') {
      await writeJson(response, 200, { contractVersion: 1, status: 'ok' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://mobile-gateway.local')
    if (request.method === 'POST' && url.pathname === '/v1/pairing/redeem') {
      if (request.headers['content-type'] !== 'application/json')
        throw new GatewayHttpError('bad-request', '配对请求必须使用 JSON。')
      const body = await readJson(request, MAX_PAIRING_BODY_BYTES)
      const pairingId = requireText(body.pairingId, '缺少配对标识。')
      const pairingSecret = requireText(body.pairingSecret, '缺少配对密钥。')
      await writeJson(response, 200, this.#wrapResponse(this.redeemPairing(pairingId, pairingSecret)))
      return
    }
    const device = this.#devices.authenticate(request.headers.authorization)
    if (device === undefined) {
      await writeError(response, { code: 'unauthorized', message: '需要已配对的移动设备凭据。' })
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/events') {
      this.#upstream.ensure()
      this.#streamHub.openStream(response, device.deviceId)
      return
    }
    if (request.method === 'GET') {
      const rawAttachment = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/attachments\/([^/]+)\/raw$/)
      if (rawAttachment !== null) {
        this.#upstream.ensure()
        const sessionId = decodePathSegment(rawAttachment)
        const attachmentId = decodePathSegmentAt(rawAttachment, 2, '附件路径无效。')
        if (sessionId === '' || attachmentId === '') throw new GatewayHttpError('bad-request', '附件路径无效。')
        const payload = await this.#dsh.call<{
          attachment?: { mediaType?: string }
          data?: string
        }>('session/attachment', { request: { sessionId, attachmentId } })
        const data = typeof payload?.data === 'string' ? payload.data : ''
        const mediaType =
          typeof payload?.attachment?.mediaType === 'string' ? payload.attachment.mediaType : 'application/octet-stream'
        writeBinaryAttachment(response, mediaType, Buffer.from(data, 'base64'))
        return
      }
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
      await writeError(response, { code: 'bad-request', message: '移动端 API 请求必须使用 JSON POST。' })
      return
    }
    const body = await readJson(request)
    if (url.pathname === '/v1/devices/self/revoke') {
      const revoked = this.#devices.revoke(device.deviceId)
      await writeJson(response, 200, this.#wrapResponse({ revoked }))
      this.disconnectInactiveDevices()
      return
    }
    const subscription = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/subscriptions$/)
    if (subscription !== null) {
      const sessionId = decodePathSegment(subscription)
      const created = await this.#createSessionSubscription(
        device.deviceId,
        sessionId,
        { kind: 'session', sessionId },
        body,
      )
      await writeJson(response, 200, this.#wrapResponse(created))
      return
    }
    const subagentSubscription = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents\/([^/]+)\/subscriptions$/)
    if (subagentSubscription !== null) {
      const parentSessionId = decodePathSegment(subagentSubscription)
      const childSessionId = decodePathSegmentAt(subagentSubscription, 2, '子 Agent 路径无效。')
      const mode = requireSubagentMode(body.mode)
      const created = await this.#createSessionSubscription(
        device.deviceId,
        childSessionId,
        { kind: 'subagent', parentSessionId, childSessionId, mode },
        body,
      )
      await writeJson(response, 200, this.#wrapResponse(created))
      return
    }
    const activation = url.pathname.match(/^\/v1\/subscriptions\/([^/]+)\/activate$/)
    if (activation !== null) {
      const subscriptionId = decodePathSegment(activation)
      const activationToken = requireText(body.activationToken, '缺少订阅激活令牌。')
      const appliedSnapshotSeq = optionalNonnegativeInteger(body.appliedSnapshotSeq, '快照水位线必须是非负整数。')
      if (appliedSnapshotSeq === undefined) throw new GatewayHttpError('bad-request', '缺少快照水位线。')
      const active = this.#streamHub.activateSubscription(
        device.deviceId,
        subscriptionId,
        activationToken,
        appliedSnapshotSeq,
      )
      await writeJson(response, 200, this.#wrapResponse(active))
      return
    }
    const pending = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/interactions$/)
    if (pending !== null) {
      this.#upstream.ensure()
      const sessionId = decodePathSegment(pending)
      const items = this.#interactions.forSession(sessionId)
      await writeJson(response, 200, this.#wrapResponse({ items }))
      return
    }
    if (url.pathname === '/v1/sessions/list') {
      this.#upstream.ensure()
      const [summary, sessionList] = await Promise.all([
        this.#dsh.call<DshSessionList>('session/list', { _request: {} }),
        Promise.resolve(this.#upstream.workspaces),
      ])
      await writeJson(
        response,
        200,
        this.#wrapResponse({
          ...summary,
          items: (summary.items ?? []).map(item => {
            const read = this.#upstream.getReadState(item.sessionId)
            const pendingInteractions = this.#interactions.forSession(item.sessionId).length
            return {
              ...withVisibleSessionMetadata(item, this.#upstream.getProjections(item.sessionId)),
              ...(read === undefined ? {} : read),
              ...(pendingInteractions > 0 ? { pendingInteractions } : {}),
            }
          }),
          workspaces: mobileWorkspaces(sessionList.items),
          archivedSessionIds: sessionList.archivedSessionIds ?? [],
          pinnedSessionIds: this.#upstream.pinnedSessionIds,
          allowFullAccess: this.#allowFullAccess(),
        }),
      )
      return
    }
    if (url.pathname === '/v1/sessions/read-state') {
      const sessionId = requireText(body.sessionId, '缺少会话标识。')
      const read = body.read !== false
      await this.#upstream.markRead(sessionId, read)
      await writeJson(response, 200, this.#wrapResponse({ sessionId, completionUnread: !read }))
      return
    }
    const queueSnapshot = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue$/)
    if (queueSnapshot !== null) {
      this.#upstream.ensure()
      const sessionId = decodePathSegment(queueSnapshot)
      await writeJson(response, 200, this.#wrapResponse({ items: await this.#upstream.readQueue(sessionId) }))
      return
    }
    const jobs = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/jobs$/)
    if (jobs !== null) {
      this.#upstream.ensure()
      const sessionId = decodePathSegment(jobs)
      await writeJson(response, 200, this.#wrapResponse({ items: await this.#upstream.readJobs(sessionId) }))
      return
    }
    const subagentHistory = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents\/([^/]+)\/history$/)
    if (subagentHistory !== null) {
      const parentSessionId = decodePathSegment(subagentHistory)
      const childSessionId = decodePathSegmentAt(subagentHistory, 2, '子 Agent 路径无效。')
      const mode = requireSubagentMode(body.mode)
      const beforeSeq = optionalNonnegativeInteger(body.beforeSeq, '历史游标必须是非负整数。')
      const maxMessages = optionalPositiveInteger(body.maxMessages, '历史消息数量必须是正整数。')
      const value = await this.#readHistoryPage(
        { kind: 'subagent', parentSessionId, childSessionId, mode },
        beforeSeq,
        maxMessages,
      )
      await writeJson(response, 200, this.#wrapResponse(value))
      return
    }
    const history = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/history$/)
    if (history !== null) {
      const beforeSeq = optionalNonnegativeInteger(body.beforeSeq, '历史游标必须是非负整数。')
      const maxMessages = optionalPositiveInteger(body.maxMessages, '历史消息数量必须是正整数。')
      const value = await this.#readHistoryPage(
        { kind: 'session', sessionId: decodePathSegment(history) },
        beforeSeq,
        maxMessages,
      )
      await writeJson(response, 200, this.#wrapResponse(value))
      return
    }
    const bootstrap = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/bootstrap$/)
    if (bootstrap !== null) {
      this.#upstream.ensure()
      const sessionId = decodePathSegment(bootstrap)
      const since = optionalNonnegativeInteger(body.since, '事件水位线必须是非负整数。') ?? 0
      const maxMessages = optionalPositiveInteger(body.maxMessages, '历史消息数量必须是正整数。')
      const payload = await this.#readSessionBootstrap(sessionId, since, maxMessages)
      await writeJson(response, 200, this.#wrapResponse(payload))
      return
    }
    const events = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/events$/)
    if (events !== null) {
      const since = typeof body.since === 'number' && Number.isInteger(body.since) && body.since >= 0 ? body.since : 0
      const sessionId = decodePathSegment(events)
      const value = await this.#readHistoryPage({ kind: 'session', sessionId }, undefined, undefined)
      const items = value.items.filter(item => typeof item.seq !== 'number' || item.seq > since)
      const summary = await this.#dsh.call<DshSessionList>('session/list', { _request: {} })
      const running = summary.items?.some(item => item.sessionId === sessionId && item.running === true) === true
      const status = this.#interactions.hasPendingForSession(sessionId)
        ? 'waiting'
        : running
          ? 'running'
          : inferSessionStatus(items)
      await writeJson(response, 200, this.#wrapResponse({ since, items, status }))
      return
    }
    if (url.pathname === '/v1/interactions/respond') {
      const rpcId = typeof body.rpcId === 'string' ? body.rpcId : ''
      const receipt = await this.#interactions.respond(rpcId, body.result)
      await writeJson(response, 200, this.#wrapResponse(receipt))
      return
    }
    if (url.pathname === '/v1/interactions/hold') {
      const rpcId = typeof body.rpcId === 'string' ? body.rpcId : ''
      const receipt = await this.#interactions.holdTimeout(rpcId)
      await writeJson(response, 200, this.#wrapResponse(receipt))
      return
    }
    const workspacePaths = (this.#upstream.workspaces.items ?? []).flatMap(item =>
      item.path === undefined ? [] : [item.path],
    )
    const allowFullAccess = this.#allowFullAccess()
    if (
      await tryHandleControlRoute(
        {
          dsh: this.#dsh,
          allowFullAccess,
          workspacePaths,
          wrapResponse: data => this.#wrapResponse(data),
        },
        url.pathname,
        body,
        response,
      )
    ) {
      return
    }
    if (
      await tryHandleSessionRoute(
        {
          dsh: this.#dsh,
          allowFullAccess,
          workspacePaths,
          projectedModelSelection: sessionId => this.#projectedModelSelection(sessionId),
          wrapResponse: data => this.#wrapResponse(data),
        },
        url.pathname,
        body,
        response,
      )
    ) {
      return
    }
    await writeError(response, { code: 'not-found', message: '未找到请求的移动端操作。' })
  }

  async #readHistoryPage(
    address: SessionAddress,
    beforeSeq: number | undefined,
    maxMessages: number | undefined,
  ): Promise<{
    hasMore?: boolean
    projections?: { asOfSeq?: number; values?: Record<string, unknown> }
    items: MobileHistoryItem[]
  }> {
    const controller = new AbortController()
    try {
      for await (const frame of this.#dsh.open(
        'session/follow',
        { request: { address, ...(maxMessages === undefined ? {} : { maxMessages }) } },
        controller.signal,
      )) {
        const snapshot = frame as DshFollowSnapshot
        if (snapshot.type !== 'snapshot') break
        const cursor = snapshot.cursor
        if (beforeSeq === undefined || typeof cursor !== 'number') {
          const opening = trimHistoryPage(snapshot.records ?? [], maxMessages)
          return {
            hasMore: opening.hasMore ?? snapshot.hasMore,
            ...(snapshot.projections === undefined ? {} : { projections: snapshot.projections }),
            items: toMobileHistoryItems(opening.records),
          }
        }
        const page = await this.#dsh.call<DshPage>('session/page', {
          request: { address, throughSeq: cursor, beforeSeq, ...(maxMessages === undefined ? {} : { maxMessages }) },
        })
        const trimmed = trimHistoryPage(page.records ?? [], maxMessages)
        return {
          hasMore: trimmed.hasMore ?? page.hasMore,
          ...(snapshot.projections === undefined ? {} : { projections: snapshot.projections }),
          items: toMobileHistoryItems(trimmed.records),
        }
      }
    } finally {
      controller.abort()
    }
    throw new DshLoopbackError('upstream-unavailable', 'DSH 会话流在返回快照前已关闭。')
  }

  /**
   * Reads the initial state one mobile conversation screen needs in a single round-trip,
   * sharing one `session/follow` snapshot and one `session/list` lookup across slices.
   */
  async #readSessionBootstrap(
    sessionId: string,
    since: number,
    maxMessages: number | undefined,
  ): Promise<Record<string, unknown>> {
    const [history, summary, projections, queueItems, jobItems, catalog, goalResult] = await Promise.all([
      this.#readHistoryPage({ kind: 'session', sessionId }, undefined, maxMessages),
      this.#dsh.call<DshSessionList>('session/list', { _request: {} }),
      this.#dsh
        .call<{ kind?: string; values?: Record<string, unknown> }>('session/projections', {
          request: { sessionId },
        })
        .catch((cause: unknown) => {
          if (cause instanceof DshLoopbackError) return null
          throw cause
        }),
      this.#upstream.readQueue(sessionId),
      this.#upstream.readJobs(sessionId),
      this.#dsh.call<DshModelCatalog>('session/modelCatalog', {}),
      this.#dsh
        .call('goals/get', { agentId: sessionId })
        .then(current => ({ ok: true as const, goal: current ?? null }))
        .catch((cause: unknown) => {
          if (cause instanceof DshLoopbackError) return { ok: false as const }
          throw cause
        }),
    ])
    const interactions = this.#interactions.forSession(sessionId)
    const running = summary.items?.some(item => item.sessionId === sessionId && item.running === true) === true
    const status = interactions.length > 0 ? 'waiting' : running ? 'running' : inferSessionStatus(history.items)
    const latestSeq = history.items.reduce(
      (max, item) => (typeof item.seq === 'number' && item.seq > max ? item.seq : max),
      since,
    )
    const oldestWindowSeq = history.items.reduce<number | undefined>((min, item) => {
      if (typeof item.seq !== 'number') return min
      return min === undefined || item.seq < min ? item.seq : min
    }, undefined)
    // When the caller already holds up to `since` and the opening window overlaps
    // `since`, send only newer items (`delta: true`) so foreground resume stays tiny.
    // If the opening window starts strictly after `since + 1` (a large gap), send the
    // full opening window (`delta: false`) so the caller replaces cleanly without holes.
    const canDelta =
      since > 0 && (history.items.length === 0 || (oldestWindowSeq !== undefined && oldestWindowSeq <= since + 1))
    const returnedHistory = canDelta
      ? {
          ...history,
          delta: true as const,
          items: history.items.filter(item => typeof item.seq !== 'number' || item.seq > since),
        }
      : history
    const subagents = formatSubagentCatalog(projections ?? history.projections, summary)
    const models = {
      current: this.#projectedModelSelection(sessionId, history.projections?.values) ?? catalog.default,
      routable: catalog.routableProviders ?? [],
      groups: catalog.groups ?? [],
      failures: catalog.failures ?? [],
    }
    return {
      history: returnedHistory,
      events: { since: latestSeq, status },
      interactions: { items: interactions },
      queue: { items: queueItems },
      jobs: { items: jobItems },
      subagents,
      models,
      ...(goalResult.ok ? { goal: { goal: goalResult.goal } } : {}),
    }
  }

  /**
   * Reads the durable model-selection projection for one session, falling back
   * to a one-shot follow snapshot when the control cache has no entry.
   * @param sessionId - Session whose selection is read.
   * @param fallbackValues - Snapshot projection values when the control cache is cold.
   * @returns The current selection, or `undefined` when the log has none.
   */
  #projectedModelSelection(sessionId: string, fallbackValues?: Record<string, unknown>): DshModelSelection | undefined {
    const values = this.#upstream.getProjections(sessionId) ?? fallbackValues
    const selection = values?.modelSelection
    if (selection !== null && typeof selection === 'object' && !Array.isArray(selection)) {
      const view = selection as { lastUsed?: DshModelSelection | null; next?: DshModelSelection | null }
      return view.next ?? view.lastUsed ?? undefined
    }
    return undefined
  }

  /**
   * Opens one session subscription for a device and returns its snapshot.
   *
   * When the phone reports the last sequence it applied, the snapshot carries the
   * events after it, so a reconnect fills the gap instead of waiting for a history
   * refresh. Live events that arrive while the snapshot is read are buffered and
   * filtered against the snapshot's own watermark on activation.
   */
  async #createSessionSubscription(
    deviceId: string,
    sessionId: string,
    address: SessionAddress,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const lastSeenSeq = optionalNonnegativeInteger(body.lastSeenSeq, '上次事件水位线必须是非负整数。') ?? 0
    const subscription = this.#streamHub.registerSubscription(deviceId, sessionId, address, lastSeenSeq)
    this.#upstream.ensureFollow(sessionId, address)
    const waiting = this.#interactions.hasPendingForSession(sessionId)
    const [pageResult, running] = await Promise.all([
      lastSeenSeq > 0
        ? this.#readHistoryPage(address, undefined, undefined).catch((error: unknown) => {
            void error
            return undefined
          })
        : Promise.resolve(undefined),
      waiting
        ? Promise.resolve(false)
        : this.#dsh
            .call<DshSessionList>('session/list', { _request: {} })
            .then(
              summary => summary.items?.some(item => item.sessionId === sessionId && item.running === true) === true,
            )
            .catch((error: unknown) => {
              if (error instanceof DshLoopbackError) return false
              throw error
            }),
    ])
    const items: MobileHistoryItem[] = pageResult
      ? pageResult.items.filter(item => typeof item.seq === 'number' && item.seq > lastSeenSeq)
      : []
    for (const item of items) {
      if (item.seq !== undefined && item.seq > subscription.snapshotSeq) subscription.snapshotSeq = item.seq
    }
    const status = waiting ? 'waiting' : running ? 'running' : inferSessionStatus(items)
    return {
      subscriptionId: subscription.subscriptionId,
      activationToken: subscription.activationToken,
      snapshotSeq: subscription.snapshotSeq,
      cutoverEventId: subscription.cutoverEventId.toString(),
      snapshot: {
        items,
        status,
        interactions: this.#interactions.forSession(sessionId),
        queue: { items: this.#upstream.getCachedQueue(sessionId) },
        jobs: { items: this.#upstream.getCachedJobs(sessionId) },
      },
    }
  }

  #prunePairings(): void {
    const now = Date.now()
    for (const [pairingId, pairing] of this.#pairings) {
      if (pairing.expiresAt <= now) this.#pairings.delete(pairingId)
    }
  }

  #wrapResponse<T>(data: T): MobileResponse<T> {
    return { contractVersion: 1, data }
  }
}
