import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import { DshLoopbackClient, DshLoopbackError } from './dsh-loopback-client.ts'
import { MobileDeviceRegistry } from './device-registry.ts'
import type {
  MobileDevice,
  MobileDeviceCredential,
  MobileGatewayError,
  MobileReferenceFileCandidate,
  MobileReferenceSessionCandidate,
  MobileResponse,
} from './types.ts'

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
// Supports up to four compressed image blocks while still bounding one paired-device request.
const MAX_BODY_BYTES = 12 * 1024 * 1024
// The unauthenticated pairing route only ever receives two short strings.
const MAX_PAIRING_BODY_BYTES = 16 * 1024
const MAX_PROMPT_IMAGES = 4
const MAX_PROMPT_TEXT_CHARS = 100_000
const MAX_IMAGE_BASE64_CHARS = 3 * 1024 * 1024
const MAX_SESSION_SEARCH_CHARS = 500
const IMAGE_MEDIA_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])
const PAIRING_TTL_MS = 5 * 60 * 1_000
const MAX_SUBSCRIPTION_BUFFER_EVENTS = 256
/** Paired devices allowed at once, matching the password route's limit. */
const MAX_ACTIVE_DEVICES = 20
/**
 * Unsent SSE bytes one phone may hold. A phone on a slow link that falls this far
 * behind is disconnected; it reconnects and resynchronises instead of growing the
 * desktop's memory without bound.
 */
const MAX_SSE_BUFFERED_BYTES = 4 * 1024 * 1024
/** Permission presets a phone may always choose; anything else needs `allowFullAccess`. */
const PHONE_SAFE_PERMISSIONS = new Set(['read-only', 'workspace-write'])
/** Shown when the desktop has not allowed the phone to widen its reach. */
const FULL_ACCESS_DENIED =
  '桌面端没有允许手机开启「完全访问」。如需使用，请在桌面端「设置 → 手机访问 → 连接方式」里打开「允许手机提升权限」。'
/** Shown when the phone asks for a directory the desktop has not opened as a workspace. */
const DIRECTORY_DENIED =
  '手机只能在已有工作区里新建会话。如需使用其他目录，请先在桌面端添加工作区，或在「手机访问」里打开「允许手机提升权限」。'
/** Shown when the phone tries to rewrite an agent preset instead of choosing one. */
const AGENT_PRESET_DENIED =
  '手机只能切换默认 Agent 模式，不能修改预设内容。如需修改，请在桌面端操作，或在「手机访问」里打开「允许手机提升权限」。'
/** Keys that name a working directory inside a forwarded request; each must be an existing workspace. */
const DIRECTORY_KEYS = new Set(['cwd', 'path', 'directory', 'workingDirectory', 'workspacePath'])

type PendingPairing = {
  label: string
  secretHash: Uint8Array
  expiresAt: number
}

type PendingInteraction = {
  rpcId: string
  type: 'approval/requested' | 'question/requested'
  sessionId: string
  payload: Record<string, unknown>
  receivedAt: string
  /** Tool call id of a live `user-questions/request` waterfall delivery. */
  waterfallCallId?: string
  /** Tool call id of a timed-out question answered through `userQuestions/answer`. */
  continuedCallId?: string
}

/** Wire views of the DSH Remote surface; JSON-safe values pass through unmodified. */
type DshSessionSummary = {
  sessionId: string
  updatedAt?: number
  running?: boolean
  blank?: boolean
  title?: string
  projections?: { asOfSeq?: number; values?: Record<string, unknown> }
  [key: string]: unknown
}
type DshSessionList = { items?: DshSessionSummary[] }
/** One row of the mobile sub-agent roster; diagnostics keep the row visible. */
type MobileSubagentEntry =
  | {
      kind: 'child'
      id: string
      mode: 'one-shot' | 'continuable'
      activity: 'running' | 'inactive'
      label?: string
    }
  | { kind: 'diagnostic'; id: string; reason: 'corrupt' | 'unsupported' | 'unavailable' }
type DshWorkspace = { workspaceId: string; title?: string; path?: string; sessionIds?: string[] }
type DshWorkspaceList = { items?: DshWorkspace[]; archivedSessionIds?: string[] }
type DshHistoryRecord = { type?: 'event'; event?: Record<string, unknown> }
type DshPage = { records?: DshHistoryRecord[]; hasMore?: boolean }
type DshFollowSnapshot = {
  type?: 'snapshot'
  cursor?: number
  records?: DshHistoryRecord[]
  hasMore?: boolean
  projections?: { asOfSeq?: number; values?: Record<string, unknown> }
}
/** One streamed Session event after the opening snapshot. */
type DshFollowEvent = { type?: 'event'; event?: unknown }
type DshModelSelection = { provider: string; model: string; reasoningEffort?: string }
type DshModelCatalog = {
  default?: DshModelSelection
  routableProviders?: string[]
  groups?: unknown
  failures?: unknown
}
// The Host control stream publishes one baseline and one `projection` frame per
// committed event. Each frame carries every projection key that event changed;
// a key absent from `changes` is unchanged rather than removed.
type DshControlFrame =
  | {
      type: 'baseline'
      value?: { projections?: Record<string, { asOfSeq?: number; values?: Record<string, unknown> }> }
    }
  | {
      type: 'projection'
      sessionId?: string
      seq?: number
      changes?: readonly { key?: string; val?: unknown }[]
    }
type DshWorkspaceBaseline = {
  items?: DshWorkspace[]
  archivedSessionIds?: string[]
  pinnedSessionIds?: string[]
}
type DshWorkspaceFrame =
  | { type: 'baseline'; value?: DshWorkspaceBaseline }
  | { type: 'replace'; value?: DshWorkspaceBaseline }
  | { type: 'upsert'; workspace?: DshWorkspace }
  | { type: 'remove'; workspaceId?: string }
  | { type: 'order'; workspaceIds?: string[] }
  | { type: 'archived'; archivedSessionIds?: string[] }
  | { type: 'pinned'; pinnedSessionIds?: string[] }
type DshEventFrame =
  | { type: 'ready'; clientId?: string }
  | { type: 'emit'; event?: string; args?: unknown[] }
  | { type: 'waterfall'; event?: string; eventId?: string; agentId?: string; request?: Record<string, unknown> }
  | { type: 'cancel'; eventId?: string }

type MobileHistoryItem = { seq?: number; event: Record<string, unknown> }
type MobileStreamEvent = {
  contractVersion: 1
  eventId: string
  type: string
  payload: Record<string, unknown>
  rpcId?: string
  sessionId?: string
  seq?: number
  snapshot?: true
}

type SessionSubscription = {
  subscriptionId: string
  activationToken: string
  deviceId: string
  sessionId: string
  address: SessionAddress
  cutoverEventId: number
  snapshotSeq: number
  state: 'hydrating' | 'live'
  bufferedEvents: MobileStreamEvent[]
  needsResync: boolean
}

type MobileEventClient = {
  response: ServerResponse
  deviceId: string
  subscriptions: Map<string, SessionSubscription>
}

type SessionAddress =
  | { kind: 'session'; sessionId: string }
  | { kind: 'subagent'; parentSessionId: string; childSessionId: string; mode: 'one-shot' | 'continuable' }

type UpstreamStream = 'events' | 'control' | 'read-state' | 'workspace'

/** One Host reading record, before the gateway derives the unread flag. */
interface HostReadState {
  readonly sessionId: string
  readonly completedTurn: number
  readonly failed: boolean
  readonly readTurn: number
  readonly manualUnread: boolean
}

/** A baseline of every record, or one that changed. */
type ReadStateFrame =
  | { readonly type: 'baseline'; readonly items: readonly HostReadState[] }
  | { readonly type: 'changed'; readonly state: HostReadState }

/**
 * What the phone needs to know about one Session's reading state.
 *
 * The Host reports the turns; whether that leaves the Session unread is the same
 * derivation its own clients make, so both clients agree without the phone counting.
 *
 * @param state - The Host record for one Session.
 * @returns The unread flag and whether the unacknowledged turn failed.
 */
function viewOf(state: HostReadState): { completionFailed?: boolean; completionUnread: boolean } {
  const unread = state.manualUnread || state.readTurn < state.completedTurn
  return unread ? { completionUnread: true, completionFailed: state.failed } : { completionUnread: false }
}

// `ui-chat` holds the transcript presentation the phone's settings page edits; without
// it those saves were refused with "only on the desktop".
const MOBILE_WRITABLE_SETTINGS = new Set([
  'ui-theme',
  'locale',
  'ui-conversation',
  'ui-chat',
  'agent-presets',
  'agent-default-model',
  'permission',
  'agent-loop',
  'bash-sandbox',
  'pwsh-sandbox',
  'subagent',
  'subagent-model-selection-settings',
  'web',
  'web-deepseek-api',
  'web-search-deepseek',
  'session-log-deepseek',
])

/** Cap per-request binary file reads over the mobile JSON envelope to 8 MiB. */
const MAX_MOBILE_FILE_DOWNLOAD_BYTES = 8 * 1024 * 1024
/** Default lines per mobile file preview page. */
const DEFAULT_MOBILE_FILE_PREVIEW_LINES = 400
/** Maximum lines per mobile file preview page. */
const MAX_MOBILE_FILE_PREVIEW_LINES = 2_000
/** Maximum retained job output bytes returned in a single mobile job log snapshot. */
const MAX_MOBILE_JOB_OUTPUT_BYTES = 256 * 1024

/** Provides a narrow HTTP API for paired native clients over one local DSH runtime. */
export class MobileGateway {
  readonly #dsh: MobileWireClient
  readonly #devices: MobileDeviceRegistry
  readonly #allowFullAccess: () => boolean
  readonly #host: string
  readonly #port: number
  #server: Server | undefined
  #status: MobileGatewayStatus | undefined
  #eventsAbort: AbortController | undefined
  #eventsRetry: ReturnType<typeof setTimeout> | undefined
  /** Consecutive failed opens per upstream, driving the retry backoff. */
  #streamFailures: Record<UpstreamStream, number> = { events: 0, control: 0, 'read-state': 0, workspace: 0 }
  #controlAbort: AbortController | undefined
  #controlRetry: ReturnType<typeof setTimeout> | undefined
  #workspaceAbort: AbortController | undefined
  #workspaceRetry: ReturnType<typeof setTimeout> | undefined
  #readStateAbort: AbortController | undefined
  #readStateRetry: ReturnType<typeof setTimeout> | undefined
  /** The Host rejected the reading-record subscription; this desktop has no such service. */
  #readStateUnsupported = false
  /**
   * Host reading records, keyed by Session: whether the desktop has acknowledged the
   * latest completed turn. The Host owns this state; the gateway only mirrors it so a
   * phone shows the same unread marks the desktop does instead of counting its own.
   */
  readonly #readState = new Map<string, { completionFailed?: boolean; completionUnread: boolean }>()
  /** The turn each Session last completed, which an acknowledgement is measured against. */
  readonly #readCompletedTurn = new Map<string, number>()
  readonly #follows = new Map<string, { controller: AbortController; address: SessionAddress }>()
  #clientId: string | undefined
  #nextEventId = 0
  #eventHeartbeat: ReturnType<typeof setInterval> | undefined
  readonly #eventClients = new Map<ServerResponse, MobileEventClient>()
  readonly #subscriptions = new Map<string, SessionSubscription>()
  readonly #pairings = new Map<string, PendingPairing>()
  readonly #pending = new Map<string, PendingInteraction>()
  /** Continued question keys answered or dismissed locally while waiting for projection settlement. */
  readonly #dismissedContinued = new Set<string>()
  // `session/queue` and `session/jobs` are authoritative live snapshots carried
  // by the DSH control stream. They are never reconstructed from durable
  // history or written back by the mobile client.
  readonly #queues = new Map<string, unknown[]>()
  readonly #jobs = new Map<string, unknown[]>()
  // Per-session projection hints cached from control baselines, projection
  // updates, and one-shot follow snapshots. Backs model reads and titles.
  readonly #projections = new Map<string, Record<string, unknown>>()
  // Workspaces cached from the DSH workspace follow stream.
  #workspaces: DshWorkspaceList = { items: [], archivedSessionIds: [] }
  /** Sessions the desktop pinned; carried through for the drawer's ordering. */
  #pinnedSessionIds: readonly string[] = []

  /** @param options - Loopback DSH and local listener configuration. */
  constructor(options: MobileGatewayOptions) {
    this.#devices = options.devices ?? new MobileDeviceRegistry()
    this.#allowFullAccess = options.allowFullAccess ?? (() => false)
    this.#dsh =
      options.wireClient ?? new DshLoopbackClient(requireDshUrl(options), options.cookie, options.cookieProvider)
    this.#host = options.host ?? LOOPBACK_HOST
    this.#port = options.port ?? 0
    if (this.#host !== LOOPBACK_HOST && this.#host !== 'localhost') {
      throw new Error('The Mobile Gateway only permits a loopback listener.')
    }
  }

  /**
   * Starts the loopback HTTP listener once.
   * @returns The existing or newly bound listener URL.
   * @throws {Error} When the listener cannot bind a TCP address.
   */
  async start(): Promise<MobileGatewayStatus> {
    if (this.#status !== undefined) return this.#status
    const server = createServer((request, response) => {
      const acceptEncoding = request.headers['accept-encoding']
      if (typeof acceptEncoding === 'string' && acceptEncoding !== '') {
        responseAcceptEncoding.set(response, acceptEncoding)
      }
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
    this.#startUpstream()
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
    this.#stopUpstream()
    for (const client of this.#eventClients.values()) client.response.end()
    this.#eventClients.clear()
    this.#subscriptions.clear()
    this.#stopEventHeartbeat()
    this.#pairings.clear()
    this.#pending.clear()
    this.#queues.clear()
    this.#jobs.clear()
    this.#projections.clear()
    this.#workspaces = { items: [], archivedSessionIds: [] }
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
    for (const client of [...this.#eventClients.values()]) {
      if (!this.#devices.isActive(client.deviceId)) this.#closeEventClient(client)
    }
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
      await writeJson(response, 200, await this.#response(this.redeemPairing(pairingId, pairingSecret)))
      return
    }
    const device = this.#devices.authenticate(request.headers.authorization)
    if (device === undefined) {
      await writeError(response, { code: 'unauthorized', message: '需要已配对的移动设备凭据。' })
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/events') {
      this.#ensureUpstream()
      this.#openEventStream(response, device.deviceId)
      return
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/json') {
      await writeError(response, { code: 'bad-request', message: '移动端 API 请求必须使用 JSON POST。' })
      return
    }
    const body = await readJson(request)
    if (url.pathname === '/v1/devices/self/revoke') {
      // "Forget this desktop" on the phone: the credential stops working here too,
      // so a lost or reset phone does not leave a live token behind.
      const revoked = this.#devices.revoke(device.deviceId)
      await writeJson(response, 200, await this.#response({ revoked }))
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
      await writeJson(response, 200, await this.#response(created))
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
      await writeJson(response, 200, await this.#response(created))
      return
    }
    const activation = url.pathname.match(/^\/v1\/subscriptions\/([^/]+)\/activate$/)
    if (activation !== null) {
      const subscriptionId = decodePathSegment(activation)
      const activationToken = requireText(body.activationToken, '缺少订阅激活令牌。')
      const appliedSnapshotSeq = optionalNonnegativeInteger(body.appliedSnapshotSeq, '快照水位线必须是非负整数。')
      if (appliedSnapshotSeq === undefined) throw new GatewayHttpError('bad-request', '缺少快照水位线。')
      const subscription = this.#activateSessionSubscription(
        device.deviceId,
        subscriptionId,
        activationToken,
        appliedSnapshotSeq,
      )
      await writeJson(response, 200, await this.#response(subscription))
      return
    }
    const pending = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/interactions$/)
    if (pending !== null) {
      this.#ensureUpstream()
      const sessionId = decodePathSegment(pending)
      const items = [...this.#pending.values()].filter(item => item.sessionId === sessionId)
      await writeJson(response, 200, await this.#response({ items }))
      return
    }
    if (url.pathname === '/v1/sessions/search') {
      const query = requireText(body.query, '搜索词不能为空。')
      if (query.length > MAX_SESSION_SEARCH_CHARS || query.includes('\0'))
        throw new GatewayHttpError('bad-request', '搜索词无效或过长。')
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('session/search', { request: { query } })),
      )
      return
    }
    if (url.pathname === '/v1/sessions/running') {
      const summary = await this.#dsh.call<DshSessionList>('session/list', { _request: {} })
      await writeJson(
        response,
        200,
        await this.#response({
          sessionIds: (summary.items ?? []).filter(item => item.running === true).map(item => item.sessionId),
        }),
      )
      return
    }
    if (url.pathname === '/v1/sessions/list') {
      this.#ensureUpstream()
      const [summary, sessionList] = await Promise.all([
        this.#dsh.call<DshSessionList>('session/list', { _request: {} }),
        Promise.resolve(this.#workspaces),
      ])
      await writeJson(
        response,
        200,
        await this.#response({
          ...summary,
          items: (summary.items ?? []).map(item => {
            const read = this.#readState.get(item.sessionId)
            return {
              ...withVisibleSessionMetadata(item, this.#projections.get(item.sessionId)),
              // The Host owns whether this Session's latest turn was acknowledged, so a
              // phone shows the same mark the desktop does instead of counting its own.
              ...(read === undefined ? {} : read),
            }
          }),
          workspaces: mobileWorkspaces(sessionList.items),
          archivedSessionIds: sessionList.archivedSessionIds ?? [],
          pinnedSessionIds: this.#pinnedSessionIds,
          allowFullAccess: this.#allowFullAccess(),
        }),
      )
      return
    }
    if (url.pathname === '/v1/sessions/read-state') {
      // The phone acknowledging a conversation it opened writes the Host's own record, so
      // the desktop clears the same mark rather than keeping a second opinion.
      const sessionId = requireText(body.sessionId, '缺少会话标识。')
      const read = body.read !== false
      await this.#markRead(sessionId, read)
      await writeJson(response, 200, await this.#response({ sessionId, completionUnread: !read }))
      return
    }
    if (url.pathname === '/v1/sessions/create') {
      const workspaceId = optionalText(body.workspaceId)
      const cwd = optionalText(body.cwd)
      if (workspaceId !== undefined && cwd !== undefined)
        throw new GatewayHttpError('bad-request', '新会话只能指定工作区或目录。')
      if (cwd !== undefined && !this.#allowFullAccess() && !this.#isWorkspacePath(cwd))
        throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
      const agentPreset = optionalText(body.agentPreset)
      const value = await this.#dsh.call<{ sessionId: string; agentPreset?: string }>('session/create', {
        request: {
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(agentPreset === undefined ? {} : { agentPreset }),
        },
      })
      await writeJson(response, 200, await this.#response(value))
      return
    }
    if (url.pathname === '/v1/settings/describe') {
      await writeJson(response, 200, await this.#response(await this.#dsh.call('settings/describe', {})))
      return
    }
    if (url.pathname === '/v1/settings/web-providers') {
      const providers = await this.#dsh
        .call<{ search?: unknown[]; fetch?: unknown[] }>('web/listProviders', {})
        .catch((cause: unknown) => {
          if (cause instanceof DshLoopbackError) return { search: [], fetch: [] }
          throw cause
        })
      await writeJson(
        response,
        200,
        await this.#response({
          search: Array.isArray(providers.search) ? providers.search : [],
          fetch: Array.isArray(providers.fetch) ? providers.fetch : [],
        }),
      )
      return
    }
    if (url.pathname === '/v1/settings/update') {
      const ns = requireText(body.ns, '设置命名空间不能为空。')
      if (!MOBILE_WRITABLE_SETTINGS.has(ns)) throw new GatewayHttpError('bad-request', '此设置只能在桌面端修改。')
      const patch = requireObject(body.patch, '设置修改必须是 JSON 对象。')
      this.#guardPermissionSetting(ns, patch)
      const expectedRevision = optionalRevision(body.expectedRevision)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('settings/update', {
            ns,
            patch,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
          }),
        ),
      )
      return
    }
    if (url.pathname === '/v1/settings/mutate') {
      const ns = requireText(body.ns, '设置命名空间不能为空。')
      if (!MOBILE_WRITABLE_SETTINGS.has(ns)) throw new GatewayHttpError('bad-request', '此设置只能在桌面端修改。')
      const ops = requireArray(body.ops, '设置修改操作必须是数组。')
      this.#guardPermissionSetting(ns, ops)
      const expectedRevision = optionalRevision(body.expectedRevision)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('settings/mutate', {
            ns,
            ops,
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
          }),
        ),
      )
      return
    }
    if (url.pathname === '/v1/llm/providers') {
      const providers = await this.#dsh.call('llm/listConfigurableProviders', {})
      await writeJson(response, 200, await this.#response({ providers }))
      return
    }
    if (url.pathname === '/v1/llm/models') {
      const catalog = await this.#dsh.call<DshModelCatalog>('session/modelCatalog', {})
      await writeJson(
        response,
        200,
        await this.#response({ groups: catalog.groups ?? [], failures: catalog.failures ?? [] }),
      )
      return
    }
    if (url.pathname === '/v1/agent-presets/list') {
      const roster = await this.#dsh.call<{ presets?: unknown; authorable?: boolean }>('agentPresets/list', {})
      await writeJson(
        response,
        200,
        await this.#response({
          presets: roster.presets ?? [],
          authorable: roster.authorable === true,
          hasDocument: false,
        }),
      )
      return
    }
    if (url.pathname === '/v1/agent-presets/read') {
      const agentPreset = requireText(body.agentPreset, 'Agent 预设不能为空。')
      // The host descriptor names its argument `agentPreset` and answers with the
      // document itself, so the route forwards the composed content unchanged.
      const document = await this.#dsh.call<{
        agentPreset?: unknown
        content?: unknown
        name?: unknown
        description?: unknown
      }>('agentPresets/read', { agentPreset })
      const content = typeof document.content === 'string' ? document.content : ''
      await writeJson(
        response,
        200,
        await this.#response({
          agentPreset,
          content,
          ...(typeof document.name === 'string' ? { name: document.name } : {}),
          ...(typeof document.description === 'string' ? { description: document.description } : {}),
        }),
      )
      return
    }
    const queueSnapshot = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue$/)
    if (queueSnapshot !== null) {
      this.#ensureUpstream()
      const sessionId = decodePathSegment(queueSnapshot)
      await writeJson(response, 200, await this.#response({ items: await this.#readQueue(sessionId) }))
      return
    }
    const jobs = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/jobs$/)
    if (jobs !== null) {
      this.#ensureUpstream()
      const sessionId = decodePathSegment(jobs)
      await writeJson(response, 200, await this.#response({ items: await this.#readJobs(sessionId) }))
      return
    }
    // A job that shows up in the activity panel must also be stoppable from it.
    const killJob = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/jobs\/([^/]+)\/kill$/)
    if (killJob !== null) {
      const sessionId = decodePathSegment(killJob)
      const jobId = decodePathSegmentAt(killJob, 2, '后台任务路径无效。')
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('job/kill', { request: { sessionId, jobId } })),
      )
      return
    }
    const jobOutput = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/jobs\/([^/]+)\/output$/)
    if (jobOutput !== null) {
      const sessionId = decodePathSegment(jobOutput)
      const jobId = decodePathSegmentAt(jobOutput, 2, '后台任务路径无效。')
      const from = optionalNonnegativeInteger(body.from, '输出起始偏移必须是非负整数。')
      const payload = await this.#readJobOutput(sessionId, jobId, from)
      await writeJson(response, 200, await this.#response(payload))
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
      await writeJson(response, 200, await this.#response(value))
      return
    }
    const promptSubagent = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents\/([^/]+)\/messages$/)
    if (promptSubagent !== null) {
      const parentSessionId = decodePathSegment(promptSubagent)
      const childSessionId = decodePathSegmentAt(promptSubagent, 2, '子 Agent 路径无效。')
      if (requireSubagentMode(body.mode) !== 'continuable')
        throw new GatewayHttpError('bad-request', '只有可继续的子 Agent 可以接收消息。')
      const content = readPromptContent(body)
      this.#guardPermissionCommand(content)
      const clientTimeZone = optionalText(body.clientTimeZone)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('subagents/prompt', {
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
      return
    }
    const interruptSubagent = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents\/([^/]+)\/interrupt$/)
    if (interruptSubagent !== null) {
      // The parent segment stays in the path for the device's benefit only.
      // The Host authorizes the interrupt on the child's own session, so the
      // new Remote needs nothing else.
      decodePathSegment(interruptSubagent)
      const childSessionId = decodePathSegmentAt(interruptSubagent, 2, '子 Agent 路径无效。')
      if (requireSubagentMode(body.mode) !== 'continuable')
        throw new GatewayHttpError('bad-request', '只有可继续的子 Agent 可以停止。')
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('subagents/interruptByUser', { childSessionId })),
      )
      return
    }
    const subagents = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/subagents$/)
    if (subagents !== null) {
      // No `subagents/list` Remote exists in rc.1. The direct-child catalog is
      // the `subagentCatalog` projection the control stream already caches,
      // so read it through `session/projections` and add the two facts the
      // projection does not carry.
      const parentSessionId = decodePathSegment(subagents)
      const payload = await this.#readSubagentCatalog(parentSessionId)
      await writeJson(response, 200, await this.#response(payload))
      return
    }
    // Account reads stay read-only on purpose: the gateway has one bearer token
    // with no scope, so sign-in, sign-out and bonus acknowledgement never cross
    // it. Both reads forward the client metadata the Host requires.
    if (url.pathname === '/v1/account/profile' || url.pathname === '/v1/account/balance') {
      const client = requireAccountClient(body.client)
      const endpoint = url.pathname.endsWith('/profile') ? 'account/getProfile' : 'account/getBalance'
      await writeJson(response, 200, await this.#response(await this.#dsh.call(endpoint, { client })))
      return
    }
    // The `/` trigger menu needs the command descriptors the Host publishes for
    // one Session; without this the native client cannot discover commands.
    const commands = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/commands$/)
    if (commands !== null) {
      await writeJson(
        response,
        200,
        await this.#response({
          items: await this.#dsh.call('commands/list', { agentId: decodePathSegment(commands) }),
        }),
      )
      return
    }
    const executeCommand = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/commands\/execute$/)
    if (executeCommand !== null) {
      const sessionId = decodePathSegment(executeCommand)
      const line = requireText(body.line, '命令内容不能为空。')
      if (!line.startsWith('/')) throw new GatewayHttpError('bad-request', '斜杠命令必须以 / 开头。')
      if (line.length > MAX_PROMPT_TEXT_CHARS)
        throw new GatewayHttpError('bad-request', `命令文本不得超过 ${MAX_PROMPT_TEXT_CHARS} 个字符。`)
      this.#guardPermissionCommand(line)
      const submittedAttachments = readCommandAttachments(body.attachments)
      const execution = await this.#dsh.call<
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
        await this.#response(
          execution === undefined
            ? { executed: false }
            : { executed: true, commandId: execution.commandId, result: execution.result },
        ),
      )
      return
    }
    // The `/` menu shows the desktop's user-invocable skills beside its
    // commands; both insert the same `/name ` text and the Host decides which
    // one a prompt line means.
    const skills = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/skills$/)
    if (skills !== null) {
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('skills/list', { request: { sessionId: decodePathSegment(skills) } }),
        ),
      )
      return
    }
    // The `@` trigger menu needs both discovery sources the desktop combines:
    // workspace paths from the file-reference provider and other Sessions from
    // the session-reference resolver. Neither failure may empty the other list,
    // so each lookup degrades on its own.
    const references = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/references$/)
    if (references !== null) {
      const agentId = decodePathSegment(references)
      const query = typeof body.query === 'string' ? body.query : ''
      const [files, sessions] = await Promise.all([
        this.#dsh
          .call<MobileReferenceFileCandidate[]>('fileReferences/list', { agentId, query })
          .catch((cause: unknown) => {
            // An unavailable file provider costs the workspace rows only.
            if (cause instanceof DshLoopbackError) return []
            throw cause
          }),
        this.#dsh
          .call<MobileReferenceSessionCandidate[]>('sessionReferenceResolver/candidates', { agentId, query })
          .catch((cause: unknown) => {
            // An unavailable session resolver costs the Session rows only.
            if (cause instanceof DshLoopbackError) return []
            throw cause
          }),
      ])
      await writeJson(response, 200, await this.#response({ files, sessions }))
      return
    }
    if (url.pathname === '/v1/schedules/catalog') {
      await writeJson(response, 200, await this.#response({ items: await this.#dsh.call('schedule/catalog', {}) }))
      return
    }
    // Creating a task forwards the Host's own ScheduleCreateRequest: the gateway
    // only checks the two strings a client cannot omit, then lets the Host
    // validate the timing/target union and report its structured input errors.
    if (url.pathname === '/v1/schedules/delete-inactive') {
      await writeJson(response, 200, await this.#response(await this.#dsh.call('schedule/deleteInactive', {})))
      return
    }
    if (url.pathname === '/v1/schedules/create') {
      const request = requireObject(body.request, '缺少任务内容。')
      const title = requireText(request.title, '任务名称不能为空。')
      const prompt = requireText(request.prompt, '任务指令不能为空。')
      if (request.timing === undefined) throw new GatewayHttpError('bad-request', '缺少任务时间规则。')
      this.#guardPermissionCommand(prompt)
      this.#guardDelegatedReach({ ...request, title: undefined, prompt: undefined })
      const forwarded = { ...request, title, prompt }
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('schedule/create', { request: forwarded })),
      )
      return
    }
    const scheduleRun = url.pathname.match(/^\/v1\/schedules\/([^/]+)\/run$/)
    if (scheduleRun !== null) {
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('schedule/run', { request: { id: decodePathSegment(scheduleRun) } })),
      )
      return
    }
    const scheduleView = url.pathname.match(/^\/v1\/schedules\/([^/]+)\/view$/)
    if (scheduleView !== null) {
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('schedule/view', { request: { id: decodePathSegment(scheduleView) } }),
        ),
      )
      return
    }
    const scheduleHistory = url.pathname.match(/^\/v1\/schedules\/([^/]+)\/history$/)
    if (scheduleHistory !== null) {
      const request = requireObject(body.request, '缺少历史查询参数。')
      const limit = requirePositiveInteger(request.limit, '历史条数必须是正整数。')
      const before = optionalText(request.before)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('schedule/history', {
            request: { id: decodePathSegment(scheduleHistory), limit, ...(before === undefined ? {} : { before }) },
          }),
        ),
      )
      return
    }
    const scheduleEdit = url.pathname.match(/^\/v1\/schedules\/([^/]+)\/edit$/)
    if (scheduleEdit !== null) {
      const id = decodePathSegment(scheduleEdit)
      const expectedUpdatedAt = body.expectedUpdatedAt
      if (expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string')
        throw new GatewayHttpError('bad-request', '缺少任务版本，请刷新后重试。')
      const rawPatch = requireObject(body.patch, '缺少任务修改内容。')
      const patch: Record<string, unknown> = {}
      if (rawPatch.title !== undefined) patch.title = requireText(rawPatch.title, '任务名称不能为空。')
      if (rawPatch.prompt !== undefined) patch.prompt = requireText(rawPatch.prompt, '任务指令不能为空。')
      this.#guardPermissionCommand(patch.prompt)
      if (rawPatch.timing !== undefined) patch.timing = requireObject(rawPatch.timing, '任务时间规则无效。')
      if (rawPatch.target !== undefined) patch.target = requireObject(rawPatch.target, '任务执行位置无效。')
      this.#guardDelegatedReach(patch.target)
      if (rawPatch.active !== undefined) {
        if (typeof rawPatch.active !== 'boolean') throw new GatewayHttpError('bad-request', '任务状态参数无效。')
        patch.active = rawPatch.active
      }
      if (Object.keys(patch).length === 0) throw new GatewayHttpError('bad-request', '至少需要修改一项任务内容。')
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('schedule/edit', { request: { id, action: 'update', patch, expectedUpdatedAt } }),
        ),
      )
      return
    }
    const schedule = url.pathname.match(/^\/v1\/schedules\/([^/]+)\/(pause|resume|delete)$/)
    if (schedule !== null) {
      const id = decodePathSegment(schedule)
      const expectedUpdatedAt = body.expectedUpdatedAt
      if (expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string')
        throw new GatewayHttpError('bad-request', '缺少任务版本，请刷新后重试。')
      const request =
        schedule[2] === 'delete'
          ? { id, action: 'delete', expectedUpdatedAt }
          : { id, action: 'update', patch: { active: schedule[2] === 'resume' }, expectedUpdatedAt }
      await writeJson(response, 200, await this.#response(await this.#dsh.call('schedule/edit', { request })))
      return
    }
    const readGoal = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/goal\/read$/)
    if (readGoal !== null) {
      const current = await this.#dsh.call('goals/get', { agentId: decodePathSegment(readGoal) })
      await writeJson(response, 200, await this.#response({ goal: current ?? null }))
      return
    }
    const createGoal = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/goal\/create$/)
    if (createGoal !== null) {
      const objective = requireText(body.objective, '目标内容不能为空。')
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('goals/create', {
            agentId: decodePathSegment(createGoal),
            request: { objective },
          }),
        ),
      )
      return
    }
    const goal = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/goal\/(edit|pause|resume|clear)$/)
    if (goal !== null) {
      const sessionId = decodePathSegment(goal)
      const action = goal[2]
      const ref = requireGoalRef(body.ref)
      const scopedArgs = { agentId: sessionId, ref } as Record<string, unknown>
      if (action === 'edit') {
        const objective = requireText(body.objective, '目标内容不能为空。')
        await writeJson(
          response,
          200,
          await this.#response(await this.#dsh.call('goals/edit', { ...scopedArgs, request: { objective } })),
        )
        return
      }
      if (action === 'pause' || action === 'resume' || action === 'clear') {
        await writeJson(response, 200, await this.#response(await this.#dsh.call(`goals/${action}`, scopedArgs)))
        return
      }
      throw new GatewayHttpError('not-found', '未找到请求的移动端操作。')
    }
    const renameWorkspace = url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/rename$/)
    if (renameWorkspace !== null) {
      const title = requireText(body.title, '工作区名称不能为空。')
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('workspace/rename', {
            request: { workspaceId: decodePathSegment(renameWorkspace), title },
          }),
        ),
      )
      return
    }
    const deleteWorkspace = url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/delete$/)
    if (deleteWorkspace !== null) {
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('workspace/delete', { request: { workspaceId: decodePathSegment(deleteWorkspace) } }),
        ),
      )
      return
    }
    // Pinning is registry-global, so both routes carry only the Session id; the
    // Host answers with the complete pinned set, which the follow stream also
    // broadcasts and `/v1/sessions/list` now reports.
    const pin = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/(pin|unpin)$/)
    if (pin !== null) {
      const endpoint = pin[2] === 'pin' ? 'workspace/pinSession' : 'workspace/unpinSession'
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call(endpoint, { request: { sessionId: decodePathSegment(pin) } })),
      )
      return
    }
    // Creating a Workspace needs a directory the Host can open; the phone
    // supplies its path and the Host validates that it exists and is readable.
    if (url.pathname === '/v1/workspaces/create') {
      if (!this.#allowFullAccess()) throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
      const path = requireText(body.path, '工作区路径不能为空。')
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('workspace/create', { request: { path } })),
      )
      return
    }
    if (url.pathname === '/v1/workspaces/reorder') {
      const workspaceId = requireText(body.workspaceId, '工作区标识不能为空。')
      const beforeWorkspaceId = optionalText(body.beforeWorkspaceId)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('workspace/insertBefore', {
            request: {
              workspaceId,
              ...(beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId }),
            },
          }),
        ),
      )
      return
    }
    const reorderWorkspaceSession = url.pathname.match(/^\/v1\/workspaces\/([^/]+)\/sessions\/reorder$/)
    if (reorderWorkspaceSession !== null) {
      const workspaceId = decodePathSegment(reorderWorkspaceSession)
      const sessionId = requireText(body.sessionId, '会话标识不能为空。')
      const beforeSessionId = optionalText(body.beforeSessionId)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('workspace/insertSessionBefore', {
            request: {
              workspaceId,
              sessionId,
              ...(beforeSessionId === undefined ? {} : { beforeSessionId }),
            },
          }),
        ),
      )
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
      await writeJson(response, 200, await this.#response(value))
      return
    }
    const bootstrap = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/bootstrap$/)
    if (bootstrap !== null) {
      this.#ensureUpstream()
      const sessionId = decodePathSegment(bootstrap)
      const since = optionalNonnegativeInteger(body.since, '事件水位线必须是非负整数。') ?? 0
      const maxMessages = optionalPositiveInteger(body.maxMessages, '历史消息数量必须是正整数。')
      const payload = await this.#readSessionBootstrap(sessionId, since, maxMessages)
      await writeJson(response, 200, await this.#response(payload))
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
      const status = [...this.#pending.values()].some(item => item.sessionId === sessionId)
        ? 'waiting'
        : running
          ? 'running'
          : inferSessionStatus(items)
      await writeJson(response, 200, await this.#response({ since, items, status }))
      return
    }
    const rename = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/rename$/)
    if (rename !== null) {
      const title = requireText(body.title, '会话标题不能为空。')
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('session/rename', { request: { sessionId: decodePathSegment(rename), title } }),
        ),
      )
      return
    }
    const fork = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/fork$/)
    if (fork !== null) {
      const atSeq = optionalNonnegativeInteger(body.atSeq, '分叉位置必须是非负整数。')
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('session/fork', {
            request: {
              sessionId: decodePathSegment(fork),
              ...(atSeq === undefined ? {} : { atSeq }),
            },
          }),
        ),
      )
      return
    }
    const unarchive = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/unarchive$/)
    if (unarchive !== null) {
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('workspace/unarchiveSession', {
            request: { sessionId: decodePathSegment(unarchive) },
          }),
        ),
      )
      return
    }
    const archive = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/archive$/)
    if (archive !== null) {
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('workspace/archiveSession', { request: { sessionId: decodePathSegment(archive) } }),
        ),
      )
      return
    }
    const attachment = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/attachments\/([^/]+)$/)
    if (attachment !== null) {
      const sessionId = decodeSegment(attachment[1] ?? '', '附件路径无效。')
      const attachmentId = decodeSegment(attachment[2] ?? '', '附件路径无效。')
      if (sessionId === '' || attachmentId === '') throw new GatewayHttpError('bad-request', '附件路径无效。')
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('session/attachment', { request: { sessionId, attachmentId } })),
      )
      return
    }
    const fileRead = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/files\/read$/)
    if (fileRead !== null) {
      const sessionId = decodePathSegment(fileRead)
      const path = requireText(body.path, '文件路径不能为空。')
      if (path.includes('\0')) throw new GatewayHttpError('bad-request', '文件路径无效。')
      await this.#guardSessionFileRead(sessionId, path)
      const offset = optionalPositiveInteger(body.offset, '起始行号必须是正整数。') ?? 1
      const requestedLimit =
        optionalPositiveInteger(body.limit, '读取行数必须是正整数。') ?? DEFAULT_MOBILE_FILE_PREVIEW_LINES
      const limit = Math.min(requestedLimit, MAX_MOBILE_FILE_PREVIEW_LINES)
      const page = await this.#dsh.call<Record<string, unknown>>('workspaceFiles/read', {
        workspaceFileScopeId: sessionId,
        path,
        range: { offset, limit },
      })
      await writeJson(response, 200, await this.#response(page))
      return
    }
    const fileBytes = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/files\/bytes$/)
    if (fileBytes !== null) {
      const sessionId = decodePathSegment(fileBytes)
      const path = requireText(body.path, '文件路径不能为空。')
      if (path.includes('\0')) throw new GatewayHttpError('bad-request', '文件路径无效。')
      await this.#guardSessionFileRead(sessionId, path)
      const offset = optionalNonnegativeInteger(body.offset, '字节偏移必须是非负整数。') ?? 0
      const requestedLength =
        optionalPositiveInteger(body.maxBytes, '读取字节上限必须是正整数。') ?? MAX_MOBILE_FILE_DOWNLOAD_BYTES
      const length = Math.min(requestedLength, MAX_MOBILE_FILE_DOWNLOAD_BYTES)
      const raw = await this.#dsh.call<{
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
        await this.#response({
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
      return
    }
    const updateQueue = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue\/([^/]+)$/)
    if (updateQueue !== null) {
      const sessionId = decodeSegment(updateQueue[1] ?? '', '队列路径无效。')
      const itemId = decodeSegment(updateQueue[2] ?? '', '队列路径无效。')
      if (sessionId === '' || itemId === '') throw new GatewayHttpError('bad-request', '队列路径无效。')
      const action = requireObject(body.action, '队列操作不能为空。')
      this.#guardPermissionCommand(action)
      await writeJson(
        response,
        200,
        await this.#response(await this.#dsh.call('session/updateQueue', { request: { sessionId, itemId, action } })),
      )
      return
    }
    const models = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/models$/)
    if (models !== null) {
      const sessionId = decodePathSegment(models)
      const catalog = await this.#dsh.call<DshModelCatalog>('session/modelCatalog', {})
      await writeJson(
        response,
        200,
        await this.#response({
          current: this.#projectedModelSelection(sessionId) ?? catalog.default,
          routable: catalog.routableProviders ?? [],
          groups: catalog.groups ?? [],
          failures: catalog.failures ?? [],
        }),
      )
      return
    }
    const selectModel = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/model$/)
    if (selectModel !== null) {
      const provider = requireText(body.provider, '模型提供方不能为空。')
      const model = requireText(body.model, '模型不能为空。')
      const reasoningEffort = optionalText(body.reasoningEffort)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('session/selectModel', {
            request: {
              sessionId: decodePathSegment(selectModel),
              provider,
              model,
              ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            },
          }),
        ),
      )
      return
    }
    const selectPreset = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/agent-preset$/)
    if (selectPreset !== null) {
      const agentPreset = requireText(body.agentPreset, 'Agent 预设不能为空。')
      const selected = await this.#dsh.call<string>('agentPresets/select', {
        agentId: decodePathSegment(selectPreset),
        agentPreset,
      })
      await writeJson(response, 200, await this.#response({ agentPreset: selected }))
      return
    }
    const prompt = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/messages$/)
    if (prompt !== null) {
      const content = readPromptContent(body)
      this.#guardPermissionCommand(content)
      const clientTimeZone = optionalText(body.clientTimeZone)
      // `queue` waits for the running Turn; `steer` interrupts it. The phone chooses the
      // same behavior its composer setting names, and the desktop's own default is queue.
      const mode = body.mode === 'steer' ? 'steer' : 'queue'
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('session/prompt', {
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
      return
    }
    const continuation = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/continue$/)
    if (continuation !== null) {
      const clientTimeZone = optionalText(body.clientTimeZone)
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('session/prompt', {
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
      return
    }
    const cancellation = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/cancel$/)
    if (cancellation !== null) {
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('session/cancel', { request: { sessionId: decodePathSegment(cancellation) } }),
        ),
      )
      return
    }
    if (url.pathname === '/v1/interactions/respond') {
      const rpcId = typeof body.rpcId === 'string' ? body.rpcId : ''
      const interaction = this.#pending.get(rpcId)
      if (interaction === undefined || !isExpectedInteractionResponse(interaction, body.result)) {
        throw new GatewayHttpError('bad-request', '响应与当前的权限或问题请求不匹配。')
      }
      const receipt = await this.#answerInteraction(interaction, body.result)
      this.#pending.delete(rpcId)
      this.#broadcast(
        interaction.type === 'approval/requested'
          ? {
              contractVersion: 1,
              eventId: this.#nextStreamEventId(),
              type: 'approval/resolved',
              payload: { approvalId: rpcId },
              rpcId,
              sessionId: interaction.sessionId,
            }
          : {
              contractVersion: 1,
              eventId: this.#nextStreamEventId(),
              type: 'question/resolved',
              payload: { questionRpcId: rpcId },
              rpcId,
              sessionId: interaction.sessionId,
            },
      )
      await writeJson(response, 200, await this.#response(receipt))
      return
    }
    const feedback = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/feedback\/(list|put|delete)$/)
    if (feedback !== null) {
      const action = feedback[2]
      if (action === 'list') {
        await writeJson(
          response,
          200,
          await this.#response(
            await this.#dsh.call('messageFeedback/list', { request: { sessionId: decodePathSegment(feedback) } }),
          ),
        )
        return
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
          await this.#response(
            await this.#dsh.call('messageFeedback/put', {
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
        return
      }
      const messageId = requireText(body.messageId, '消息标识不能为空。')
      const ifVersion = typeof body.ifVersion === 'string' ? body.ifVersion : undefined
      if (ifVersion === undefined) throw new GatewayHttpError('bad-request', '缺少反馈版本。')
      await writeJson(
        response,
        200,
        await this.#response(
          await this.#dsh.call('messageFeedback/delete', {
            request: { sessionId: decodePathSegment(feedback), messageId, ifVersion },
          }),
        ),
      )
      return
    }
    await writeError(response, { code: 'not-found', message: '未找到请求的移动端操作。' })
  }

  /**
   * Reads one message-aligned history page for a durable address without a
   * live follow. The one-shot follow snapshot supplies the log cursor, and
   * backward pages read through `session/page`.
   * @param address - Durable session or subagent address.
   * @param beforeSeq - Exclusive upper bound for older pages, when given.
   * @param maxMessages - Message-aligned window budget, when given.
   * @returns Mobile history items with pagination metadata.
   */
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
      this.#readQueue(sessionId),
      this.#readJobs(sessionId),
      this.#dsh.call<DshModelCatalog>('session/modelCatalog', {}),
      this.#dsh
        .call('goals/get', { agentId: sessionId })
        .then(current => ({ ok: true as const, goal: current ?? null }))
        .catch((cause: unknown) => {
          if (cause instanceof DshLoopbackError) return { ok: false as const }
          throw cause
        }),
    ])
    const interactions = [...this.#pending.values()].filter(item => item.sessionId === sessionId)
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
    const subagents = this.#formatSubagentCatalog(projections ?? history.projections, summary)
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
    const values = this.#projections.get(sessionId) ?? fallbackValues
    const selection = values?.modelSelection
    if (selection !== null && typeof selection === 'object' && !Array.isArray(selection)) {
      const view = selection as { lastUsed?: DshModelSelection | null; next?: DshModelSelection | null }
      return view.next ?? view.lastUsed ?? undefined
    }
    return undefined
  }

  #formatSubagentCatalog(
    value: { values?: Record<string, unknown> } | null | undefined,
    summary: DshSessionList,
  ): { entries: MobileSubagentEntry[]; parentAvailable: boolean } {
    if (value === null || value === undefined) return { entries: [], parentAvailable: false }
    const catalog = value.values?.subagentCatalog
    if (!Array.isArray(catalog)) return { entries: [], parentAvailable: false }
    const runningById = new Map<string, boolean>()
    for (const item of summary.items ?? []) runningById.set(item.sessionId, item.running === true)
    const entries: MobileSubagentEntry[] = []
    for (const raw of catalog) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const row = raw as Record<string, unknown>
      const id = typeof row.id === 'string' ? row.id : undefined
      if (id === undefined) continue
      const mode = row.mode
      if (mode !== 'one-shot' && mode !== 'continuable') {
        entries.push({ kind: 'diagnostic', id, reason: 'unsupported' })
        continue
      }
      const label = typeof row.label === 'string' ? row.label : undefined
      entries.push({
        kind: 'child',
        id,
        mode,
        activity: runningById.get(id) === true ? 'running' : 'inactive',
        ...(label === undefined ? {} : { label }),
      })
    }
    return { entries, parentAvailable: true }
  }

  /**
   * Reads one parent's direct-child catalog through `session/projections`.
   *
   * The catalog carries only identity; running state comes from the session
   * list, matching the desktop header that derives activity the same way.
   * @param parentSessionId - Session whose children are listed.
   * @returns The mobile catalog payload with `parentAvailable` false when
   * the parent has no projection block at all.
   */
  async #readSubagentCatalog(
    parentSessionId: string,
  ): Promise<{ entries: MobileSubagentEntry[]; parentAvailable: boolean }> {
    const value = await this.#dsh.call<{
      kind?: string
      values?: Record<string, unknown>
    }>('session/projections', { request: { sessionId: parentSessionId } })
    if (value === null || value === undefined) return { entries: [], parentAvailable: false }
    if (!Array.isArray(value.values?.subagentCatalog)) return { entries: [], parentAvailable: false }
    const summary = await this.#dsh.call<DshSessionList>('session/list', { _request: {} })
    return this.#formatSubagentCatalog(value, summary)
  }

  #startUpstream(): void {
    if (this.#status === undefined) return
    if (this.#eventsAbort === undefined) {
      const controller = new AbortController()
      this.#eventsAbort = controller
      void this.#captureEvents(controller)
    }
    if (this.#controlAbort === undefined) {
      const controller = new AbortController()
      this.#controlAbort = controller
      void this.#captureControl(controller)
    }
    if (this.#workspaceAbort === undefined) {
      const controller = new AbortController()
      this.#workspaceAbort = controller
      void this.#captureWorkspaces(controller)
    }
    if (this.#readStateAbort === undefined && !this.#readStateUnsupported) {
      const controller = new AbortController()
      this.#readStateAbort = controller
      void this.#captureReadState(controller)
    }
  }

  /** Re-arms any upstream stream that is not currently capturing. */
  #ensureUpstream(): void {
    this.#startUpstream()
  }

  #stopUpstream(): void {
    this.#eventsAbort?.abort()
    this.#eventsAbort = undefined
    if (this.#eventsRetry !== undefined) clearTimeout(this.#eventsRetry)
    this.#eventsRetry = undefined
    this.#controlAbort?.abort()
    this.#controlAbort = undefined
    if (this.#controlRetry !== undefined) clearTimeout(this.#controlRetry)
    this.#controlRetry = undefined
    this.#workspaceAbort?.abort()
    this.#workspaceAbort = undefined
    if (this.#workspaceRetry !== undefined) clearTimeout(this.#workspaceRetry)
    this.#workspaceRetry = undefined
    this.#readStateAbort?.abort()
    this.#readStateAbort = undefined
    if (this.#readStateRetry !== undefined) clearTimeout(this.#readStateRetry)
    this.#readStateRetry = undefined
    for (const follow of this.#follows.values()) follow.controller.abort()
    this.#follows.clear()
    this.#clientId = undefined
  }

  async #captureEvents(controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.openEvents(controller.signal)) {
        this.#streamFailures.events = 0
        this.#handleEventFrame(frame)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('[mobile-gateway] DSH event subscription ended:', error)
    } finally {
      if (this.#eventsAbort === controller) {
        this.#eventsAbort = undefined
        this.#clientId = undefined
        this.#scheduleUpstreamRestart('events', controller.signal.aborted)
      }
    }
  }

  async #captureControl(controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('session/control', {}, controller.signal)) {
        this.#streamFailures.control = 0
        this.#handleControlFrame(frame as DshControlFrame)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('[mobile-gateway] DSH control subscription ended:', error)
    } finally {
      if (this.#controlAbort === controller) {
        this.#controlAbort = undefined
        this.#scheduleUpstreamRestart('control', controller.signal.aborted)
      }
    }
  }

  async #captureWorkspaces(controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('workspace/follow', {}, controller.signal)) {
        this.#streamFailures.workspace = 0
        this.#handleWorkspaceFrame(frame as DshWorkspaceFrame)
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('[mobile-gateway] DSH workspace subscription ended:', error)
    } finally {
      if (this.#workspaceAbort === controller) {
        this.#workspaceAbort = undefined
        this.#scheduleUpstreamRestart('workspace', controller.signal.aborted)
      }
    }
  }

  /**
   * Mirrors the Host's reading records for the duration of this gateway.
   *
   * The Host owns whether a Session's latest completed turn has been acknowledged; the
   * phone must show that record rather than count completions of its own, or the same
   * conversation reads differently on the two clients. `follow` opens with a baseline, so
   * a reconnect restates the whole table instead of leaving stale marks behind.
   *
   * @param controller - Cancels the subscription when the gateway stops.
   */
  async #captureReadState(controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('sessionStatus/follow', {}, controller.signal)) {
        this.#streamFailures['read-state'] = 0
        this.#handleReadStateFrame(frame as ReadStateFrame)
      }
    } catch (error) {
      if (controller.signal.aborted) return
      // A Host without the reading service is a supported combination: a desktop that
      // predates rc.3 answers the subscription with an unknown-method rejection. Retrying
      // that on a backoff forever would fill the log with the same line and keep minting
      // credentials for a stream that can never open, so it is reported once and left off.
      if (error instanceof DshLoopbackError && error.upstreamCode !== undefined) {
        this.#readStateUnsupported = true
        console.warn('[mobile-gateway] this desktop has no reading records; unread marks stay local:', error.message)
        return
      }
      console.error('[mobile-gateway] DSH sessionStatus subscription ended:', error)
    } finally {
      if (this.#readStateAbort === controller) {
        this.#readStateAbort = undefined
        if (!this.#readStateUnsupported) this.#scheduleUpstreamRestart('read-state', controller.signal.aborted)
      }
    }
  }

  /**
   * Applies one reading-record frame, replacing the table on a baseline.
   *
   * @param frame - Baseline of every record, or one record that changed.
   */
  #handleReadStateFrame(frame: ReadStateFrame): void {
    if (frame.type === 'baseline') {
      this.#readState.clear()
      for (const state of frame.items) {
        this.#readState.set(state.sessionId, viewOf(state))
        this.#readCompletedTurn.set(state.sessionId, state.completedTurn)
      }
      this.#broadcastReadState()
      return
    }
    this.#readState.set(frame.state.sessionId, viewOf(frame.state))
    this.#readCompletedTurn.set(frame.state.sessionId, frame.state.completedTurn)
    this.#broadcastReadState()
  }

  /** Tells every connected device that the unread marks changed. */
  /**
   * Writes one Session's reading record on the Host.
   *
   * Acknowledging is a read *through* the turn the Host recorded as completed; marking
   * unread is the explicit manual reminder. Sending the wrong action would either leave
   * the mark stuck or clear a reminder the reader set on purpose.
   *
   * @param sessionId - Session to mark.
   * @param read - True to acknowledge everything completed, false to mark unread.
   */
  async #markRead(sessionId: string, read: boolean): Promise<void> {
    const completedTurn = this.#readCompletedTurn.get(sessionId) ?? 0
    // `read` rather than `acknowledge`: opening a conversation has to clear a reminder the
    // desktop set by hand, which is what the Host does when its own main view switches to
    // that Session. `acknowledge` only advances the read position and keeps the manual
    // mark, so a Session marked unread on the desktop would stay unread on the phone.
    // The Host publishes the result on its follow stream, which updates `#readState` and
    // broadcasts; nothing is written locally, so a rejected mark leaves the old value.
    await this.#dsh.call(
      'sessionStatus/mark',
      read
        ? { sessionId, action: { type: 'read', throughTurn: completedTurn } }
        : { sessionId, action: { type: 'unread' } },
    )
  }

  #broadcastReadState(): void {
    this.#broadcast({
      contractVersion: 1,
      eventId: this.#nextStreamEventId(),
      type: 'host/read-state-changed',
      payload: { items: [...this.#readState.entries()].map(([sessionId, state]) => ({ sessionId, ...state })) },
    })
  }

  #scheduleUpstreamRestart(stream: UpstreamStream, aborted: boolean): void {
    if (aborted || this.#status === undefined) return
    const slot = this.#retrySlots(stream)
    if (slot.get() !== undefined) return
    // A fixed one-second retry re-minted a credential per attempt, and every
    // credential is a host peer that outlives the attempt. Backing off keeps a
    // failing stream from filling the host's peer table.
    const attempt = this.#streamFailures[stream] + 1
    this.#streamFailures[stream] = attempt
    const delay = Math.min(1_000 * 2 ** (attempt - 1), 30_000)
    const retry = setTimeout(() => {
      slot.set(undefined)
      this.#startUpstream()
    }, delay)
    retry.unref()
    slot.set(retry)
  }

  /**
   * The retry handle for one upstream stream.
   *
   * Named per stream rather than selected inline: the three-way conditional it replaced
   * silently treated every unknown stream as `workspace`, which is how a fourth stream
   * would have cleared another stream's retry.
   *
   * @param stream - Which upstream to address.
   * @returns Accessors for that stream's pending retry timer.
   */
  #retrySlots(stream: UpstreamStream): {
    get(): ReturnType<typeof setTimeout> | undefined
    set(value: ReturnType<typeof setTimeout> | undefined): void
  } {
    const read = (): ReturnType<typeof setTimeout> | undefined =>
      stream === 'events'
        ? this.#eventsRetry
        : stream === 'control'
          ? this.#controlRetry
          : stream === 'read-state'
            ? this.#readStateRetry
            : this.#workspaceRetry
    return {
      get: read,
      set: value => {
        if (stream === 'events') this.#eventsRetry = value
        else if (stream === 'control') this.#controlRetry = value
        else if (stream === 'read-state') this.#readStateRetry = value
        else this.#workspaceRetry = value
      },
    }
  }

  #handleEventFrame(value: Record<string, unknown>): void {
    const frame = value as DshEventFrame
    if (frame.type === 'ready') {
      this.#clientId = typeof frame.clientId === 'string' ? frame.clientId : undefined
      return
    }
    if (frame.type === 'emit') this.#handleForwardedEmit(frame.event, frame.args ?? [])
    else if (frame.type === 'waterfall') this.#rememberWaterfall(frame)
    else this.#resolveWaterfallCancellation(frame.eventId)
  }

  /** Projects one forwarded Host emit onto the mobile SSE contract. */
  #handleForwardedEmit(event: string | undefined, args: unknown[]): void {
    if (event === 'api-session/added') {
      const summary = args[0]
      if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) return
      const record = summary as DshSessionSummary
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
      if (sessionId === undefined) return
      if (record.projections?.values !== undefined) {
        this.#projections.set(sessionId, record.projections.values)
        this.#reconcileContinuedQuestions(sessionId)
      }
      this.#broadcast({
        contractVersion: 1,
        eventId: this.#nextStreamEventId(),
        type: 'host/session-added',
        payload: { sessionId },
        sessionId,
      })
      return
    }
    if (event === 'api-session/removed') {
      const sessionId = typeof args[0] === 'string' ? args[0] : undefined
      if (sessionId === undefined) return
      this.#projections.delete(sessionId)
      this.#reconcileContinuedQuestions(sessionId)
      this.#broadcast({
        contractVersion: 1,
        eventId: this.#nextStreamEventId(),
        type: 'host/session-removed',
        payload: { sessionId },
        sessionId,
      })
      return
    }
    if (event === 'api-session/status') {
      const sessionId = typeof args[0] === 'string' ? args[0] : undefined
      const running = args[1] === true
      if (sessionId === undefined) return
      this.#broadcast({
        contractVersion: 1,
        eventId: this.#nextStreamEventId(),
        type: 'host/session-status',
        payload: { running },
        sessionId,
      })
      return
    }
    // Remaining forwarded emits (cordis/*, settings, commands, credentials,
    // llm, preset selection) have no mobile consumer; the bridge's default
    // invalidation covers them through the events above.
  }

  /** Registers one Host waterfall delivery as a pending mobile interaction. */
  #rememberWaterfall(frame: DshEventFrame): void {
    if (frame.type !== 'waterfall') return
    const eventId = frame.eventId
    const sessionId = frame.agentId
    if (typeof eventId !== 'string' || typeof sessionId !== 'string') return
    const request = frame.request ?? {}
    let pending: PendingInteraction
    if (frame.event === 'approval/request') {
      const toolName = typeof request.toolName === 'string' ? request.toolName : ''
      pending = {
        rpcId: eventId,
        type: 'approval/requested',
        sessionId,
        payload: {
          type: 'approval/requested',
          sessionId,
          approvalId: eventId,
          toolName,
          ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
          ...(typeof request.reason === 'string' ? { reason: request.reason } : {}),
        },
        receivedAt: new Date().toISOString(),
      }
    } else if (frame.event === 'user-questions/request') {
      pending = {
        rpcId: eventId,
        type: 'question/requested',
        sessionId,
        ...(typeof request.callId === 'string' ? { waterfallCallId: request.callId } : {}),
        payload: {
          type: 'question/requested',
          sessionId,
          ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
          questions: request.questions,
        },
        receivedAt: new Date().toISOString(),
      }
    } else {
      // Other waterfall events have no mobile claimant; delegating releases
      // the Host chain exactly like a web client without a listener.
      void this.#dsh.answerEvent({ clientId: this.#clientId, eventId, outcome: { kind: 'next' } }).catch(() => {})
      return
    }
    this.#pending.set(eventId, pending)
    this.#broadcast({
      contractVersion: 1,
      eventId: this.#nextStreamEventId(),
      type: pending.type,
      payload: pending.payload,
      rpcId: eventId,
      sessionId,
    })
  }

  /** Drops the pending interaction for one Host cancellation and notifies devices. */
  #resolveWaterfallCancellation(eventId: string | undefined): void {
    if (typeof eventId !== 'string') return
    const interaction = this.#pending.get(eventId)
    if (interaction === undefined) return
    this.#pending.delete(eventId)
    this.#broadcast(
      interaction.type === 'approval/requested'
        ? {
            contractVersion: 1,
            eventId: this.#nextStreamEventId(),
            type: 'approval/resolved',
            payload: { approvalId: eventId },
            rpcId: eventId,
            sessionId: interaction.sessionId,
          }
        : {
            contractVersion: 1,
            eventId: this.#nextStreamEventId(),
            type: 'question/resolved',
            payload: { questionRpcId: eventId },
            rpcId: eventId,
            sessionId: interaction.sessionId,
          },
    )
    // A timed question whose foreground wait expired immediately becomes answerable
    // through `userQuestions/answer` when its projection has transitioned to `continued`.
    this.#reconcileContinuedQuestions(interaction.sessionId)
  }

  /**
   * Translates one validated mobile interaction response into a Host Remote
   * event result (or `userQuestions/answer` for a timed-out continued question).
   * @param interaction - The pending interaction being answered.
   * @param result - The mobile `respond` result envelope.
   * @returns The Host's acceptance receipt.
   */
  async #answerInteraction(interaction: PendingInteraction, result: unknown): Promise<unknown> {
    const response = result as { ok?: boolean; value?: Record<string, unknown>; error?: Record<string, unknown> }
    if (interaction.continuedCallId !== undefined) {
      this.#dismissedContinued.add(interaction.rpcId)
      if (response.ok !== true) {
        // Returning from a continued plan-review card to the composer withdraws the
        // card locally so the user can send a normal revision prompt.
        return { accepted: true }
      }
      const accepted = await this.#dsh.call<boolean>('userQuestions/answer', {
        agentId: interaction.sessionId,
        callId: interaction.continuedCallId,
        answer: response.value?.answer,
      })
      if (!accepted) {
        this.#dismissedContinued.delete(interaction.rpcId)
        throw new GatewayHttpError('bad-request', '该提问已结束或已在其他窗口提交。')
      }
      return { accepted: true }
    }
    const clientId = this.#clientId
    if (typeof clientId !== 'string')
      throw new DshLoopbackError('upstream-unavailable', 'DSH 事件流尚未就绪，请稍后重试。')
    const outcome =
      response.ok === true
        ? {
            kind: 'result' as const,
            value:
              interaction.type === 'approval/requested'
                ? typeof response.value?.outcome === 'string'
                  ? response.value.outcome
                  : undefined
                : response.value?.answer,
          }
        : {
            kind: 'rejected' as const,
            error: {
              name: typeof response.error?.name === 'string' ? response.error.name : 'Error',
              message:
                typeof response.error?.message === 'string'
                  ? response.error.message
                  : 'the client rejected the request',
              ...(typeof response.error?.code === 'string' ? { code: response.error.code } : {}),
              ...(response.error?.details === undefined ? {} : { details: response.error.details }),
            },
          }
    return this.#dsh.answerEvent({ clientId, eventId: interaction.rpcId, outcome })
  }

  #handleControlFrame(frame: DshControlFrame): void {
    if (frame.type === 'baseline') {
      const projections = frame.value?.projections ?? {}
      const previousIds = new Set(this.#projections.keys())
      this.#projections.clear()
      for (const [sessionId, block] of Object.entries(projections)) {
        if (block?.values !== undefined) this.#projections.set(sessionId, block.values)
      }
      for (const sessionId of new Set([...previousIds, ...this.#projections.keys()])) {
        this.#reconcileContinuedQuestions(sessionId)
      }
      return
    }
    if (frame.type !== 'projection' || frame.sessionId === undefined) return
    const values = this.#projections.get(frame.sessionId) ?? {}
    const next: Record<string, unknown> = { ...values }
    let changed = false
    for (const change of frame.changes ?? []) {
      if (change.key === undefined) continue
      next[change.key] = change.val
      changed = true
    }
    // A frame with no readable change must not replace the cached block with an
    // empty copy, which would drop every value the baseline established.
    if (changed) {
      this.#projections.set(frame.sessionId, next)
      this.#reconcileContinuedQuestions(frame.sessionId)
    }
  }

  /**
   * Keeps timed-out (`continued`) `ask_user_question` rows answerable from the phone
   * after their foreground waterfall expired, mirroring desktop `publishContinuedQuestions`.
   */
  #reconcileContinuedQuestions(sessionId: string): void {
    const values = this.#projections.get(sessionId)
    const queued = new Set<string>()
    const inbox =
      values?.inbox !== null && typeof values?.inbox === 'object' && !Array.isArray(values?.inbox)
        ? (values.inbox as Record<string, unknown>)
        : undefined
    for (const lane of [inbox?.['next-step'], inbox?.['next-turn']]) {
      if (!Array.isArray(lane)) continue
      for (const message of lane) {
        if (message === null || typeof message !== 'object' || Array.isArray(message)) continue
        const source = (message as Record<string, unknown>).source
        if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
        const sourceRecord = source as Record<string, unknown>
        if (sourceRecord.kind === 'user-question-reply' && typeof sourceRecord.callId === 'string') {
          queued.add(sourceRecord.callId)
        }
      }
    }
    const projected =
      values?.userQuestions !== null &&
      typeof values?.userQuestions === 'object' &&
      !Array.isArray(values?.userQuestions)
        ? (values.userQuestions as { active?: unknown })
        : undefined
    const activeRows = Array.isArray(projected?.active) ? projected.active : []
    const openWaterfalls = new Set<string>()
    for (const pending of this.#pending.values()) {
      if (pending.sessionId === sessionId && pending.waterfallCallId !== undefined) {
        openWaterfalls.add(pending.waterfallCallId)
      }
    }
    const presentProjectionKeys = new Set<string>()
    const desired = new Map<string, { callId: string; questions: unknown[] }>()
    for (const raw of activeRows) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
      const row = raw as Record<string, unknown>
      const callId = typeof row.callId === 'string' ? row.callId : undefined
      if (callId === undefined || !Array.isArray(row.questions)) continue
      const rpcId = `continued:${sessionId}:${callId}`
      presentProjectionKeys.add(rpcId)
      if (row.state !== 'continued' || queued.has(callId) || openWaterfalls.has(callId)) continue
      if (this.#dismissedContinued.has(rpcId)) continue
      desired.set(rpcId, { callId, questions: row.questions })
    }
    for (const key of [...this.#dismissedContinued]) {
      if (key.startsWith(`continued:${sessionId}:`) && !presentProjectionKeys.has(key)) {
        this.#dismissedContinued.delete(key)
      }
    }
    for (const existing of [...this.#pending.values()]) {
      if (existing.sessionId !== sessionId || existing.continuedCallId === undefined) continue
      if (desired.has(existing.rpcId)) continue
      this.#pending.delete(existing.rpcId)
      this.#broadcast({
        contractVersion: 1,
        eventId: this.#nextStreamEventId(),
        type: 'question/resolved',
        payload: { questionRpcId: existing.rpcId },
        rpcId: existing.rpcId,
        sessionId,
      })
    }
    for (const [rpcId, row] of desired) {
      if (this.#pending.has(rpcId)) continue
      const pending: PendingInteraction = {
        rpcId,
        type: 'question/requested',
        sessionId,
        continuedCallId: row.callId,
        payload: {
          type: 'question/requested',
          sessionId,
          callId: row.callId,
          continued: true,
          questions: row.questions,
        },
        receivedAt: new Date().toISOString(),
      }
      this.#pending.set(rpcId, pending)
      this.#broadcast({
        contractVersion: 1,
        eventId: this.#nextStreamEventId(),
        type: 'question/requested',
        payload: pending.payload,
        rpcId,
        sessionId,
      })
    }
  }

  #broadcastWorkspacesChanged(): void {
    this.#broadcast({
      contractVersion: 1,
      eventId: this.#nextStreamEventId(),
      type: 'host/workspace-changed',
      payload: {},
    })
  }

  #handleWorkspaceFrame(frame: DshWorkspaceFrame): void {
    // The baseline and a replace both carry the whole admitted list under
    // `value`; reading `frame.items` left `#workspaces` empty, so the drawer had
    // no folders to group by and fell back to a flat list.
    if (frame.type === 'baseline' || frame.type === 'replace') {
      const value = frame.value
      const items = value?.items ?? []
      this.#workspaces = {
        items,
        archivedSessionIds: value?.archivedSessionIds ?? [],
      }
      const pinned = value?.pinnedSessionIds
      this.#pinnedSessionIds = Array.isArray(pinned) ? pinned : []
      if (frame.type === 'replace') this.#broadcastWorkspacesChanged()
      return
    }
    if (frame.type === 'upsert') {
      const workspace = frame.workspace
      const workspaceId = workspace?.workspaceId
      if (workspace === undefined || workspaceId === undefined) return
      const current = this.#workspaces.items ?? []
      const index = current.findIndex(item => item.workspaceId === workspaceId)
      const items =
        index === -1
          ? [...current, workspace]
          : current.map((item, position) => (position === index ? workspace : item))
      this.#workspaces = { ...this.#workspaces, items }
      this.#broadcastWorkspacesChanged()
      return
    }
    if (frame.type === 'remove') {
      const removed = frame.workspaceId
      if (removed === undefined) return
      this.#workspaces = {
        ...this.#workspaces,
        items: (this.#workspaces.items ?? []).filter(item => item.workspaceId !== removed),
      }
      this.#broadcastWorkspacesChanged()
      return
    }
    if (frame.type === 'archived') {
      this.#workspaces = {
        ...this.#workspaces,
        archivedSessionIds: (frame.archivedSessionIds ?? []).filter(id => typeof id === 'string'),
      }
      this.#broadcastWorkspacesChanged()
      return
    }
    if (frame.type === 'pinned') {
      this.#pinnedSessionIds = (frame.pinnedSessionIds ?? []).filter(id => typeof id === 'string')
      this.#broadcastWorkspacesChanged()
      return
    }
    if (frame.type === 'order') {
      const order = frame.workspaceIds ?? []
      const rank = new Map(order.map((id, index) => [id, index]))
      const items = [...(this.#workspaces.items ?? [])].sort(
        (a, b) =>
          (rank.get(a.workspaceId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.workspaceId) ?? Number.MAX_SAFE_INTEGER),
      )
      this.#workspaces = { ...this.#workspaces, items }
      this.#broadcastWorkspacesChanged()
    }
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
    const client = this.#findEventClient(deviceId)
    if (client === undefined) throw new GatewayHttpError('bad-request', '建立会话订阅前必须先连接移动实时事件流。')
    const previous = client.subscriptions.get(sessionId)
    if (previous !== undefined) {
      this.#subscriptions.delete(previous.subscriptionId)
      this.#releaseFollowIfUnused(sessionId)
    }
    const subscription: SessionSubscription = {
      subscriptionId: randomBytes(18).toString('base64url'),
      activationToken: randomBytes(18).toString('base64url'),
      deviceId,
      sessionId,
      address,
      cutoverEventId: this.#nextEventId,
      snapshotSeq: lastSeenSeq,
      state: 'hydrating',
      bufferedEvents: [],
      needsResync: false,
    }
    client.subscriptions.set(sessionId, subscription)
    this.#subscriptions.set(subscription.subscriptionId, subscription)
    this.#ensureFollow(sessionId, address)
    let items: MobileHistoryItem[] = []
    if (lastSeenSeq > 0) {
      try {
        const page = await this.#readHistoryPage(address, undefined, undefined)
        items = page.items.filter(item => typeof item.seq === 'number' && item.seq > lastSeenSeq)
        for (const item of items) {
          if (item.seq !== undefined && item.seq > subscription.snapshotSeq) subscription.snapshotSeq = item.seq
        }
      } catch {
        // Filling the gap is best effort: the phone still refreshes history after
        // activation, and the live stream continues from the old watermark.
        items = []
      }
    }
    const status = [...this.#pending.values()].some(item => item.sessionId === sessionId) ? 'waiting' : 'idle'
    return {
      subscriptionId: subscription.subscriptionId,
      activationToken: subscription.activationToken,
      snapshotSeq: subscription.snapshotSeq,
      cutoverEventId: subscription.cutoverEventId.toString(),
      snapshot: {
        items,
        status,
        interactions: [...this.#pending.values()].filter(item => item.sessionId === sessionId),
        queue: { items: this.#queues.get(sessionId) ?? [] },
        jobs: { items: this.#jobs.get(sessionId) ?? [] },
      },
    }
  }

  /** Opens the per-session DSH follow stream that feeds subscribed devices. */
  #ensureFollow(sessionId: string, address: SessionAddress = { kind: 'session', sessionId }): void {
    if (this.#follows.has(sessionId)) return
    const controller = new AbortController()
    this.#follows.set(sessionId, { controller, address })
    void this.#captureFollow(sessionId, address, controller)
    if (address.kind === 'session') {
      void this.#captureState(sessionId, controller)
      void this.#captureJobList(sessionId, controller)
    }
  }

  /**
   * Reads the queued items for one session.
   * @param sessionId - Session whose queue is required.
   * @returns The live snapshot, or a fresh passive state read when no follow stream has cached one.
   */
  async #readQueue(sessionId: string): Promise<unknown[]> {
    const cached = this.#queues.get(sessionId)
    if (cached !== undefined) return cached
    const state = await this.#dsh.call<{ queue?: unknown[] | null }>('session/state', { request: { sessionId } })
    const items = Array.isArray(state.queue) ? state.queue : []
    this.#queues.set(sessionId, items)
    return items
  }

  /**
   * Reads the background-job rows one session can see.
   * @param sessionId - Session whose job roster is required.
   * @returns The live snapshot, or the opening frame of a one-shot `job/list` stream.
   */
  async #readJobs(sessionId: string): Promise<unknown[]> {
    const cached = this.#jobs.get(sessionId)
    if (cached !== undefined) return cached
    const controller = new AbortController()
    try {
      for await (const frame of this.#dsh.open('job/list', { request: { sessionId } }, controller.signal)) {
        const list = frame as { type?: string; jobs?: unknown[] }
        if (list.type !== 'rows' || !Array.isArray(list.jobs)) continue
        this.#jobs.set(sessionId, list.jobs)
        return list.jobs
      }
      return []
    } finally {
      controller.abort()
    }
  }

  /** Streams passive session state to keep the queue snapshot live. */
  async #captureState(sessionId: string, controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('session/observeState', { request: { sessionId } }, controller.signal)) {
        const state = frame as { queue?: unknown[] | null }
        const items = Array.isArray(state.queue) ? (state.queue as unknown[]) : []
        this.#queues.set(sessionId, items)
        this.#broadcast({
          contractVersion: 1,
          eventId: this.#nextStreamEventId(),
          type: 'session/queue',
          payload: { items },
          sessionId,
          snapshot: true,
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('[mobile-gateway] DSH session state ended:', error)
    }
  }

  /** Streams the session's background-job rows to keep the list live. */
  async #captureJobList(sessionId: string, controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('job/list', { request: { sessionId } }, controller.signal)) {
        const list = frame as { type?: string; jobs?: unknown[] }
        if (list.type !== 'rows' || !Array.isArray(list.jobs)) continue
        this.#jobs.set(sessionId, list.jobs)
        this.#broadcast({
          contractVersion: 1,
          eventId: this.#nextStreamEventId(),
          type: 'session/jobs',
          payload: { jobs: list.jobs },
          sessionId,
          snapshot: true,
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('[mobile-gateway] DSH session jobs ended:', error)
    }
  }

  async #captureFollow(sessionId: string, address: SessionAddress, controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open(
        'session/follow',
        { request: { address, assistantStream: true } },
        controller.signal,
      )) {
        const follow = frame as
          DshFollowSnapshot | DshFollowEvent | { type: 'assistant-stream'; frame?: Record<string, unknown> }
        if (follow.type === 'snapshot') {
          const snapshot = follow as DshFollowSnapshot & { assistantStream?: Record<string, unknown> }
          const projections = snapshot.projections
          if (projections?.values !== undefined) {
            this.#projections.set(sessionId, projections.values)
            this.#reconcileContinuedQuestions(sessionId)
          }
          if (snapshot.assistantStream !== undefined && typeof snapshot.assistantStream === 'object') {
            this.#broadcast({
              contractVersion: 1,
              eventId: this.#nextStreamEventId(),
              type: 'session/assistant-stream',
              payload: { baseline: snapshot.assistantStream },
              sessionId,
              snapshot: true,
            })
          }
          continue
        }
        if (follow.type === 'assistant-stream') {
          if (follow.frame !== undefined && typeof follow.frame === 'object' && follow.frame !== null) {
            this.#broadcast({
              contractVersion: 1,
              eventId: this.#nextStreamEventId(),
              type: 'session/assistant-stream',
              payload: { frame: follow.frame },
              sessionId,
            })
          }
          continue
        }
        if (follow.type !== 'event' || follow.event === null || typeof follow.event !== 'object') continue
        const event = follow.event as Record<string, unknown>
        const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : undefined
        this.#broadcast({
          contractVersion: 1,
          eventId: this.#nextStreamEventId(),
          type: 'session/event',
          payload: { event },
          sessionId,
          ...(seq === undefined ? {} : { seq }),
        })
      }
    } catch (error) {
      if (!controller.signal.aborted) console.error('[mobile-gateway] DSH session follow ended:', error)
    } finally {
      const follow = this.#follows.get(sessionId)
      if (follow !== undefined && follow.controller === controller) {
        this.#follows.delete(sessionId)
        const activeSub = [...this.#subscriptions.values()].find(item => item.sessionId === sessionId)
        // The queue and job streams share this controller, so abort it before a
        // retry: otherwise each retry stacks a second state/job pair on the ones
        // still attached to the ended follow stream.
        controller.abort()
        if (activeSub !== undefined && this.#status !== undefined) {
          const nextAddress = activeSub.address
          const retry = setTimeout(() => {
            this.#ensureFollow(sessionId, nextAddress)
          }, 1_000)
          retry.unref()
        }
      }
    }
  }

  #activateSessionSubscription(
    deviceId: string,
    subscriptionId: string,
    activationToken: string,
    appliedSnapshotSeq: number,
  ): { activated: true } {
    const subscription = this.#subscriptions.get(subscriptionId)
    if (subscription === undefined || subscription.deviceId !== deviceId)
      throw new GatewayHttpError('not-found', '会话订阅不存在或已失效。')
    // Compare digests: `timingSafeEqual` throws on unequal lengths, which turned a
    // malformed token into a 502 instead of a rejection.
    // Not `unauthorized`: that code (401) tells the phone its device credential is gone,
    // and a stale activation token only means this one subscription must be redone.
    if (!timingSafeEqual(pairingSecretHash(subscription.activationToken), pairingSecretHash(activationToken)))
      throw new GatewayHttpError('bad-request', '会话订阅激活令牌无效。')
    if (subscription.snapshotSeq !== appliedSnapshotSeq)
      throw new GatewayHttpError('bad-request', '会话订阅快照水位线不匹配，请重新同步。')
    if (subscription.needsResync)
      throw new GatewayHttpError('upstream-unavailable', '实时事件缓冲已过期，请重新同步会话。')
    subscription.state = 'live'
    const client = this.#findEventClient(deviceId)
    if (client !== undefined) {
      for (const event of subscription.bufferedEvents)
        if (this.#shouldDeliverSubscriptionEvent(subscription, event)) this.#writeStreamEvent(client.response, event)
    }
    subscription.bufferedEvents.length = 0
    return { activated: true }
  }

  #findEventClient(deviceId: string): MobileEventClient | undefined {
    for (const client of this.#eventClients.values()) if (client.deviceId === deviceId) return client
    return undefined
  }

  #openEventStream(response: ServerResponse, deviceId: string): void {
    // One live stream per device. A phone that reconnects before the tunnel noticed
    // the old socket die would otherwise have new subscriptions attached to the dead
    // stream, showing "connected" while those sessions never update.
    for (const existing of [...this.#eventClients.values()])
      if (existing.deviceId === deviceId) this.#closeEventClient(existing)
    response.writeHead(200, {
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'content-type': 'text/event-stream; charset=utf-8',
      'x-accel-buffering': 'no',
    })
    const client: MobileEventClient = { response, deviceId, subscriptions: new Map() }
    this.#eventClients.set(response, client)
    this.#startEventHeartbeat()
    this.#writeStreamEvent(response, {
      contractVersion: 1,
      eventId: this.#nextStreamEventId(),
      type: 'gateway/ready',
      payload: {},
      snapshot: true,
    })
    response.once('close', () => this.#releaseEventClient(client))
  }

  /**
   * Forgets one event client and the subscriptions it owned. Safe to call twice.
   * @param client - The client whose stream ended or is being closed.
   */
  #releaseEventClient(client: MobileEventClient): void {
    if (this.#eventClients.get(client.response) !== client) return
    this.#eventClients.delete(client.response)
    for (const subscription of client.subscriptions.values())
      if (this.#subscriptions.get(subscription.subscriptionId) === subscription)
        this.#subscriptions.delete(subscription.subscriptionId)
    for (const sessionId of new Set([...client.subscriptions.keys()])) this.#releaseFollowIfUnused(sessionId)
    if (this.#eventClients.size === 0) this.#stopEventHeartbeat()
  }

  /**
   * Ends one event client's stream now, releasing its state first.
   * @param client - The client to close.
   */
  #closeEventClient(client: MobileEventClient): void {
    this.#releaseEventClient(client)
    client.response.destroy()
  }

  /** Aborts one session follow stream when no subscription still needs it. */
  #releaseFollowIfUnused(sessionId: string): void {
    const stillSubscribed = [...this.#subscriptions.values()].some(item => item.sessionId === sessionId)
    if (stillSubscribed) return
    const follow = this.#follows.get(sessionId)
    if (follow === undefined) return
    this.#follows.delete(sessionId)
    follow.controller.abort()
  }

  #broadcast(event: MobileStreamEvent): void {
    // Host-wide events (host/*) reach every connected device exactly like the
    // old desktop host channel; session-scoped events (approval and question
    // waterfalls, session/event, session/queue, session/jobs) only reach
    // devices subscribed to that session.
    const global = event.type.startsWith('host/')
    for (const client of this.#eventClients.values()) {
      if (global || event.sessionId === undefined) {
        this.#writeStreamEvent(client.response, event)
        continue
      }
      const subscription = client.subscriptions.get(event.sessionId)
      if (subscription === undefined) continue
      if (subscription.state === 'hydrating') {
        if (Number(event.eventId) > subscription.cutoverEventId) this.#bufferSubscriptionEvent(subscription, event)
        continue
      }
      if (this.#shouldDeliverSubscriptionEvent(subscription, event)) this.#writeStreamEvent(client.response, event)
    }
  }

  #bufferSubscriptionEvent(subscription: SessionSubscription, event: MobileStreamEvent): void {
    if (subscription.bufferedEvents.length >= MAX_SUBSCRIPTION_BUFFER_EVENTS) {
      subscription.needsResync = true
      subscription.bufferedEvents.length = 0
      return
    }
    subscription.bufferedEvents.push(event)
  }

  #shouldDeliverSubscriptionEvent(subscription: SessionSubscription, event: MobileStreamEvent): boolean {
    if (event.sessionId !== subscription.sessionId) return false
    if (event.seq !== undefined) return event.seq > subscription.snapshotSeq
    return Number(event.eventId) > subscription.cutoverEventId
  }

  #nextStreamEventId(): string {
    this.#nextEventId += 1
    return this.#nextEventId.toString()
  }

  #startEventHeartbeat(): void {
    if (this.#eventHeartbeat !== undefined) return
    const heartbeat = setInterval(() => {
      for (const client of [...this.#eventClients.values()]) this.#writeRaw(client.response, ': heartbeat\n\n')
    }, 2_500)
    heartbeat.unref()
    this.#eventHeartbeat = heartbeat
  }

  #stopEventHeartbeat(): void {
    if (this.#eventHeartbeat === undefined) return
    clearInterval(this.#eventHeartbeat)
    this.#eventHeartbeat = undefined
  }

  #writeStreamEvent(response: ServerResponse, event: MobileStreamEvent): void {
    this.#writeRaw(response, `id: ${event.eventId}\nevent: message\ndata: ${JSON.stringify(event)}\n\n`)
  }

  /**
   * Writes to one SSE stream, dropping a client that has fallen too far behind.
   * @param response - The stream to write.
   * @param text - One complete SSE frame or comment.
   */
  #writeRaw(response: ServerResponse, text: string): void {
    if (response.destroyed || response.writableEnded) return
    response.write(text)
    if (response.writableLength <= MAX_SSE_BUFFERED_BYTES) return
    const client = this.#eventClients.get(response)
    if (client !== undefined) this.#closeEventClient(client)
    else response.destroy()
  }

  /**
   * Refuses a phone's attempt to make 完全访问 the default permission preset,
   * unless the desktop owner allowed it.
   *
   * @param ns - Settings namespace being written.
   * @param change - The patch object or mutate operations.
   * @throws {GatewayHttpError} When the change names a preset the phone may not choose.
   */
  #guardPermissionSetting(ns: string, change: unknown): void {
    if (this.#allowFullAccess()) return
    if (ns !== 'permission' && ns !== 'agent-presets') return
    // Allowlist, not denylist: the phone's own settings page writes exactly one key in
    // each of these namespaces. Rules, preset bodies and mutate operations have no
    // fixed shape the gateway could vet, so they stay a desktop-only change.
    const denied = ns === 'permission' ? FULL_ACCESS_DENIED : AGENT_PRESET_DENIED
    if (change === null || typeof change !== 'object' || Array.isArray(change))
      throw new GatewayHttpError('bad-request', denied)
    const record = change as Record<string, unknown>
    const allowedKey = ns === 'permission' ? 'defaultPreset' : 'default'
    if (Object.keys(record).some(key => key !== allowedKey)) throw new GatewayHttpError('bad-request', denied)
    const value = record[allowedKey]
    if (value === undefined) return
    if (typeof value !== 'string') throw new GatewayHttpError('bad-request', denied)
    if (ns === 'permission' && !PHONE_SAFE_PERMISSIONS.has(value))
      throw new GatewayHttpError('bad-request', FULL_ACCESS_DENIED)
  }

  /**
   * Refuses a forwarded request that would run somewhere the phone may not choose:
   * a directory that is not already a workspace, or the 完全访问 preset. Used for
   * schedule requests, whose target shape the Host owns and the gateway forwards.
   *
   * @param value - The request or target object, already stripped of free text.
   * @throws {GatewayHttpError} When it names an unknown directory or the full-access preset.
   */
  #guardDelegatedReach(value: unknown): void {
    if (value === undefined || this.#allowFullAccess()) return
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        node.forEach(visit)
        return
      }
      if (node === null || typeof node !== 'object') {
        if (typeof node === 'string' && node.toLowerCase() === 'danger-full-access')
          throw new GatewayHttpError('bad-request', FULL_ACCESS_DENIED)
        return
      }
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (DIRECTORY_KEYS.has(key) && child !== undefined) {
          if (typeof child !== 'string' || !this.#isWorkspacePath(child))
            throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
        }
        visit(child)
      }
    }
    visit(value)
  }

  /**
   * Refuses a `/permission <preset>` command that would widen the session's
   * permissions, unless the desktop owner allowed it. Reading the current preset
   * (`/permission` alone) and the two safe presets always pass.
   *
   * @param value - Prompt content, a queue action, or a task prompt.
   * @throws {GatewayHttpError} When the text switches to a preset the phone may not choose.
   */
  #guardPermissionCommand(value: unknown): void {
    if (this.#allowFullAccess()) return
    for (const text of stringsIn(value)) {
      for (const match of text.matchAll(/(?:^|\n)[ \t]*\/permission\b[ \t]*(\S*)/gi)) {
        const preset = (match[1] ?? '').toLowerCase()
        if (preset !== '' && !PHONE_SAFE_PERMISSIONS.has(preset))
          throw new GatewayHttpError('bad-request', FULL_ACCESS_DENIED)
      }
    }
  }

  /**
   * Whether a directory is already one of the desktop's workspaces.
   *
   * @param path - Directory the phone named.
   * @returns `true` when the desktop already opened it as a workspace.
   */
  /**
   * Reads the currently retained output snapshot of one background job without waiting
   * for future live appends.
   */
  async #readJobOutput(sessionId: string, jobId: string, from: number | undefined): Promise<Record<string, unknown>> {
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
      for await (const raw of this.#dsh.open(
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

  /**
   * Confines mobile file previews and downloads when full access is off: relative paths
   * without `..` traversal stay inside the Session workspace, and absolute paths are
   * permitted only inside a registered desktop workspace or DSH spill output directory.
   */
  async #guardSessionFileRead(sessionId: string, rawPath: string): Promise<void> {
    if (this.#allowFullAccess()) return
    const trimmed = rawPath.trim()
    if (trimmed === '') throw new GatewayHttpError('bad-request', '文件路径不能为空。')
    const segments = trimmed.split(/[\\/]+/)
    if (segments.includes('..')) {
      throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
    }
    const isAbsolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)
    if (!isAbsolute) return
    if (isSpillFilePath(trimmed)) return
    if (this.#isWithinWorkspacePath(trimmed)) return
    const summary = await this.#dsh
      .call<DshSessionList>('session/list', { _request: {} })
      .catch(() => ({ items: [] as DshSessionSummary[] }))
    const session = (summary.items ?? []).find(item => item.sessionId === sessionId)
    const sessionDir =
      typeof (session as Record<string, unknown> | undefined)?.cwd === 'string'
        ? ((session as Record<string, unknown>).cwd as string)
        : typeof (session as Record<string, unknown> | undefined)?.directory === 'string'
          ? ((session as Record<string, unknown>).directory as string)
          : undefined
    if (sessionDir !== undefined && isSubpathOrEqual(sessionDir, trimmed)) return
    throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
  }

  #isWithinWorkspacePath(candidate: string): boolean {
    return (this.#workspaces.items ?? []).some(
      workspace => workspace.path !== undefined && isSubpathOrEqual(workspace.path, candidate),
    )
  }

  #isWorkspacePath(path: string): boolean {
    const normalized = trimTrailingSeparators(path)
    return (this.#workspaces.items ?? []).some(
      workspace => workspace.path !== undefined && trimTrailingSeparators(workspace.path) === normalized,
    )
  }

  #prunePairings(): void {
    const now = Date.now()
    for (const [pairingId, pairing] of this.#pairings) {
      if (pairing.expiresAt <= now) this.#pairings.delete(pairingId)
    }
  }

  // Every caller awaits this wrapper, and typescript/await-thenable rejects returning the value bare.
  // oxlint-disable-next-line typescript/require-await
  async #response<T>(data: T): Promise<MobileResponse<T>> {
    return { contractVersion: 1, data }
  }
}

class GatewayHttpError extends Error {
  readonly code: MobileGatewayError['code']

  constructor(code: MobileGatewayError['code'], message: string) {
    super(message)
    this.code = code
  }
}

async function readJson(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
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
  } catch {
    throw new GatewayHttpError('bad-request', '请求体必须是 JSON 对象。')
  }
}

function pairingSecretHash(value: string): Uint8Array {
  return createHash('sha256').update(value).digest()
}

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)
/** Payloads below 2 KiB cost more in headers and zlib framing than compression saves. */
const MIN_JSON_COMPRESS_BYTES = 2048
const responseAcceptEncoding = new WeakMap<ServerResponse, string>()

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

async function writeJson(response: ServerResponse, status: number, body: unknown): Promise<void> {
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
          vary: 'Accept-Encoding',
        })
        response.end(compressed)
        return
      }
    } catch {
      if (response.destroyed || response.writableEnded) return
    }
  }
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-length': String(raw.byteLength),
    'content-type': 'application/json; charset=utf-8',
    vary: 'Accept-Encoding',
  })
  response.end(raw)
}

async function writeError(response: ServerResponse, error: MobileGatewayError): Promise<void> {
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
              // The desktop answered and refused: retrying will not help, so this is
              // not reported as "desktop unavailable".
              error.code === 'upstream-rejected'
            ? 400
            : 502
  await writeJson(response, status, { error })
}

/** Client metadata the account reads require; every field is validated on arrival. */
function requireAccountClient(value: unknown): { version: string; locale: string; timezoneOffsetSeconds: number } {
  const record = requireObject(value, '缺少客户端信息。')
  const version = requireText(record.version, '客户端版本无效。')
  const locale = requireText(record.locale, '客户端语言无效。')
  const timezoneOffsetSeconds = record.timezoneOffsetSeconds
  if (typeof timezoneOffsetSeconds !== 'number' || !Number.isFinite(timezoneOffsetSeconds))
    throw new GatewayHttpError('bad-request', '客户端时区无效。')
  return { locale, timezoneOffsetSeconds, version }
}

function requireText(value: unknown, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new GatewayHttpError('bad-request', message)
  return value.trim()
}

function optionalText(value: unknown): string | undefined {
  if (value === undefined) return undefined
  return requireText(value, '设置字段必须是非空字符串。')
}

function requireObject(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayHttpError('bad-request', message)
  return value as Record<string, unknown>
}

function requireArray(value: unknown, message: string): unknown[] {
  if (!Array.isArray(value)) throw new GatewayHttpError('bad-request', message)
  return value
}

type GatewayImageContent = { type: 'image'; mediaType: string; data: string; name?: string }
type GatewayPromptContent = { type: 'text'; text: string } | GatewayImageContent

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

function readCommandAttachments(value: unknown): GatewayImageContent[] {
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

function readPromptContent(body: Record<string, unknown>): GatewayPromptContent[] {
  // Keep the old text body shape for an already-paired app that has not yet
  // updated, while all current native clients use the content-array contract.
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
      const mediaType = requireText(item.mediaType, '图片类型不能为空。')
      const data = requireText(item.data, '图片数据不能为空。')
      if (!IMAGE_MEDIA_TYPES.has(mediaType))
        throw new GatewayHttpError('bad-request', '图片格式必须为 GIF、JPEG、PNG 或 WebP。')
      if (data.length > MAX_IMAGE_BASE64_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
        throw new GatewayHttpError('bad-request', '图片数据无效或过大。')
      imageCount += 1
      if (imageCount > MAX_PROMPT_IMAGES)
        throw new GatewayHttpError('bad-request', `一条消息最多包含 ${MAX_PROMPT_IMAGES} 张图片。`)
      const name = item.name === undefined ? undefined : requireText(item.name, '图片文件名不能为空。')
      if (name !== undefined && name.length > 255) throw new GatewayHttpError('bad-request', '图片文件名过长。')
      return { type: 'image', mediaType, data, ...(name === undefined ? {} : { name }) }
    }
    throw new GatewayHttpError('bad-request', '消息内容类型仅支持文本或图片。')
  })
}

function optionalNonnegativeInteger(value: unknown, message: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new GatewayHttpError('bad-request', message)
  return value
}
function optionalPositiveInteger(value: unknown, message: string): number | undefined {
  if (value === undefined) return undefined
  return requirePositiveInteger(value, message)
}

function requirePositiveInteger(value: unknown, message: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)
    throw new GatewayHttpError('bad-request', message)
  return value
}
function optionalRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new GatewayHttpError('bad-request', '设置版本号必须是非负整数。')
  return value
}
/**
 * The event types the desktop counts as one message when it sizes a history page.
 * A page's message budget therefore bounds how many of these an older page carries,
 * not how many events reach the phone.
 */
const MOBILE_MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/**
 * Cut one older page down to the message budget the phone asked for.
 *
 * The desktop sizes a page by messages but returns every event behind them, so a
 * single assistant message can bring thousands of chunk and tool events with it.
 * Forwarding that whole prefix repeats rows the phone already holds, and the phone's
 * dedupe then reports no change, so paging appears to do nothing. Cutting on message
 * boundaries keeps one page small enough to advance the cursor, and reports `hasMore`
 * so the next press asks for the page before this one.
 *
 * @param records - The page the desktop returned, oldest first.
 * @param maxMessages - The message budget the phone requested, when it set one.
 * @returns The trimmed page and whether records remain before it.
 */
function trimHistoryPage(
  records: readonly DshHistoryRecord[],
  maxMessages: number | undefined,
): { records: DshHistoryRecord[]; hasMore?: boolean } {
  if (maxMessages === undefined) return { records: [...records] }
  let seen = 0
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const type = records[index]?.event?.type
    if (typeof type !== 'string' || !MOBILE_MESSAGE_TYPES.has(type)) continue
    seen += 1
    if (seen > maxMessages) return { records: records.slice(index + 1), hasMore: true }
  }
  return { records: [...records] }
}

function toMobileHistoryItems(records: readonly DshHistoryRecord[]): MobileHistoryItem[] {
  return records.flatMap(entry => {
    const event = entry.event
    if (event === undefined) return []
    const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : undefined
    return [{ ...(seq === undefined ? {} : { seq }), event }]
  })
}

function decodePathSegment(match: RegExpMatchArray): string {
  return decodePathSegmentAt(match, 1, '会话路径无效。')
}

function decodePathSegmentAt(match: RegExpMatchArray, index: number, message: string): string {
  const segment = match[index]
  if (segment === undefined || segment === '') throw new GatewayHttpError('bad-request', message)
  return decodeSegment(segment, message)
}

/**
 * Decode one path segment, treating a malformed escape as a bad request.
 *
 * @param segment - Raw segment from the request path.
 * @param message - Text for the rejection.
 * @returns The decoded segment.
 * @throws {GatewayHttpError} When the segment is not valid percent-encoding.
 */
function decodeSegment(segment: string, message: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new GatewayHttpError('bad-request', message)
  }
}

/**
 * Every string inside a JSON value, depth-first.
 *
 * @param value - Any decoded JSON value.
 * @returns The strings it contains, including object values and array items.
 */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(stringsIn)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsIn)
  return []
}

/**
 * Drop trailing path separators so `/a/b/` and `/a/b` compare equal.
 *
 * @param path - A directory path.
 * @returns The path without trailing separators, keeping a lone root.
 */
function trimTrailingSeparators(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  return trimmed === '' ? path.trim().slice(0, 1) : trimmed
}

function requireGoalRef(value: unknown): { id: string; revision: number } {
  const ref = requireObject(value, '目标版本信息无效。')
  return {
    id: requireText(ref.id, '目标标识不能为空。'),
    revision: requirePositiveInteger(ref.revision, '目标版本必须是正整数。'),
  }
}

function requireSubagentMode(value: unknown): 'one-shot' | 'continuable' {
  if (value === 'one-shot' || value === 'continuable') return value
  throw new GatewayHttpError('bad-request', '子 Agent 模式无效。')
}

function isExpectedInteractionResponse(interaction: PendingInteraction, result: unknown): boolean {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return false
  const response = result as Record<string, unknown>
  if (
    interaction.type === 'question/requested' &&
    isPlanReviewRequest(interaction.payload.questions) &&
    isPlanReviewCancellation(response)
  )
    return true
  if (
    response.ok !== true ||
    response.value === null ||
    typeof response.value !== 'object' ||
    Array.isArray(response.value)
  )
    return false
  const value = response.value as Record<string, unknown>
  if (interaction.type === 'approval/requested') {
    return (
      value.sessionId === interaction.sessionId &&
      value.approvalId === interaction.payload.approvalId &&
      (value.outcome === 'allowed-once' || value.outcome === 'rejected')
    )
  }
  if (
    value.sessionId !== interaction.sessionId ||
    value.answer === null ||
    typeof value.answer !== 'object' ||
    Array.isArray(value.answer)
  )
    return false
  const answers = (value.answer as Record<string, unknown>).answers
  if (!Array.isArray(answers) || answers.length !== (interaction.payload.questions as unknown[]).length) return false
  const expectedIds = new Set(
    (interaction.payload.questions as Array<{ id?: unknown }>)
      .map(question => question.id)
      .filter((id): id is string => typeof id === 'string'),
  )
  return (
    expectedIds.size === answers.length &&
    answers.every(answer => {
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return false
      const item = answer as Record<string, unknown>
      return (
        typeof item.id === 'string' &&
        expectedIds.delete(item.id) &&
        Array.isArray(item.selected) &&
        item.selected.every(selected => typeof selected === 'string') &&
        (item.custom === undefined || typeof item.custom === 'string')
      )
    })
  )
}

function isPlanReviewRequest(questions: unknown): boolean {
  if (!Array.isArray(questions) || questions.length !== 1) return false
  const question = questions[0] as unknown
  if (question === null || typeof question !== 'object' || Array.isArray(question)) return false
  const value = question as Record<string, unknown>
  if (value.detail === undefined || value.multiSelect === true) return false
  const intent = value.intent
  if (intent === null || typeof intent !== 'object' || Array.isArray(intent)) return false
  const approve = (intent as Record<string, unknown>).approve
  if ((intent as Record<string, unknown>).kind !== 'plan-review' || typeof approve !== 'string') return false
  const options = value.options
  if (!Array.isArray(options) || options.length > 2) return false
  return options.some(
    option => option !== null && typeof option === 'object' && (option as Record<string, unknown>).label === approve,
  )
}

function isPlanReviewCancellation(response: Record<string, unknown>): boolean {
  if (
    response.ok !== false ||
    response.error === null ||
    typeof response.error !== 'object' ||
    Array.isArray(response.error)
  )
    return false
  const error = response.error as Record<string, unknown>
  return (
    error.code === 'cancelled' &&
    typeof error.message === 'string' &&
    error.details !== null &&
    typeof error.details === 'object'
  )
}

function inferSessionStatus(items: Array<{ event?: Record<string, unknown> }>): 'running' | 'waiting' | 'idle' {
  const openTurns = new Set<number>()
  for (const item of items) {
    const event = item.event
    if (event === undefined) continue
    if (event.type === 'approval/requested' || event.type === 'question/requested') return 'waiting'
    const data =
      event.data !== null && typeof event.data === 'object' && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : event
    const turn = typeof data.turn === 'number' && Number.isInteger(data.turn) ? data.turn : undefined
    if (turn === undefined) continue
    if (event.type === 'turn/start') openTurns.add(turn)
    else if (event.type === 'turn/end' || event.type === 'turn/error') openTurns.delete(turn)
  }
  return openTurns.size > 0 ? 'running' : 'idle'
}

function toGatewayError(error: unknown): MobileGatewayError {
  if (error instanceof GatewayHttpError) return { code: error.code, message: error.message }
  if (error instanceof DshLoopbackError) {
    if (error.code === 'upstream-rejected') return upstreamRejectedError(error.upstreamCode)
    return { code: error.code, message: upstreamMessage(error.code) }
  }
  return { code: 'upstream-unavailable', message: upstreamMessage('upstream-unavailable') }
}

function upstreamRejectedError(code: string | undefined): MobileGatewayError {
  switch (code) {
    case 'session-not-found':
      return { code, message: '未找到请求的会话。' }
    case 'model-unavailable':
      return { code, message: '所选模型当前不可用，请重新选择。' }
    case 'agent-preset-locked':
      return { code, message: '会话已经开始，无法切换 Agent 模式。' }
    case 'agent-preset-not-found':
      return { code, message: '未找到所选 Agent 预设。' }
    case 'agent-preset-invalid':
      return { code, message: '所选 Agent 预设当前不可用。' }
    case 'settings-rejected':
      return { code, message: '设置未被桌面端接受，请检查输入。' }
    case 'settings-conflict':
      return { code, message: '设置已被其他窗口修改，请重新加载后再试。' }
    default:
      return { code: 'upstream-rejected', message: upstreamMessage('upstream-rejected') }
  }
}

function upstreamMessage(code: DshLoopbackError['code']): string {
  return code === 'upstream-rejected' ? '桌面端拒绝了此次请求。' : '桌面端 DeepSeek Harness 当前不可用。'
}

/** Selects the workspace fields required by the mobile drawer's project and session tree. */
function mobileWorkspaces(
  items: readonly DshWorkspace[] | undefined,
): Array<{ workspaceId: string; title: string; path?: string; sessionIds: string[] }> {
  return (items ?? []).map(workspace => ({
    workspaceId: workspace.workspaceId,
    title: workspace.title ?? '',
    ...(workspace.path === undefined ? {} : { path: workspace.path }),
    sessionIds: workspace.sessionIds ?? [],
  }))
}

/** Applies projection hints (durable title, blank state, continuation cursor) onto one list row. */
function withVisibleSessionMetadata(
  item: DshSessionSummary,
  cached: Record<string, unknown> | undefined,
): DshSessionSummary {
  const values = item.projections?.values ?? cached ?? {}
  const projectedTitle = typeof values.title === 'string' && values.title.trim() !== '' ? values.title : undefined
  const metadata = values.sessionListMetadata
  const blank =
    metadata !== null && typeof metadata === 'object' && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>).blank
      : item.blank
  const continuationSeq =
    typeof values.conversationContinuation === 'number' && Number.isInteger(values.conversationContinuation)
      ? values.conversationContinuation
      : null
  return {
    ...item,
    ...(projectedTitle === undefined ? {} : { title: projectedTitle }),
    ...(typeof blank === 'boolean' ? { blank } : {}),
    continuationSeq,
  }
}

function isSubpathOrEqual(rootPath: string, candidatePath: string): boolean {
  const root = trimTrailingSeparators(rootPath)
  const candidate = trimTrailingSeparators(candidatePath)
  if (candidate === root) return true
  return candidate.startsWith(`${root}/`) || candidate.startsWith(`${root}\\`)
}

function isSpillFilePath(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/g, '/')
  if (normalized.includes('/..')) return false
  return /(?:^|\/)dsh-spill-[A-Za-z0-9_-]+\/session-[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(normalized)
}

function guessFileMediaType(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  switch (ext) {
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'svg':
      return 'image/svg+xml'
    case 'pdf':
      return 'application/pdf'
    case 'json':
      return 'application/json'
    case 'md':
    case 'markdown':
      return 'text/markdown'
    case 'html':
    case 'htm':
      return 'text/html'
    case 'csv':
      return 'text/csv'
    case 'txt':
    case 'log':
      return 'text/plain'
    case 'zip':
      return 'application/zip'
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case 'xlsx':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case 'pptx':
      return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    default:
      return 'application/octet-stream'
  }
}
