/**
 * Downstream Server-Sent Events (SSE) client hub, per-session subscription
 * hydration buffering, cutover activation, heartbeat framing, and backpressure.
 *
 * @module dsh-phone-access/gateway/event-stream-hub
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { GatewayHttpError } from './gateway-errors.ts'
import { pairingSecretHash } from './http-codec.ts'

const MAX_SUBSCRIPTION_BUFFER_EVENTS = 256
const MAX_SSE_BUFFERED_BYTES = 4 * 1024 * 1024

/** Durable session or direct-child subagent address followed on behalf of a device. */
export type SessionAddress =
  | { kind: 'session'; sessionId: string }
  | { kind: 'subagent'; parentSessionId: string; childSessionId: string; mode: 'one-shot' | 'continuable' }

/** One SSE frame broadcast to connected mobile devices. */
export type MobileStreamEvent = {
  contractVersion: 1
  eventId: string
  type: string
  payload: Record<string, unknown>
  rpcId?: string
  sessionId?: string
  seq?: number
  snapshot?: true
}

/** Per-device session subscription tracking hydration cutover and live delivery. */
export type SessionSubscription = {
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

/** Manages live mobile SSE connections, heartbeats, and session subscriptions. */
export class EventStreamHub {
  #nextEventId = 0
  #eventHeartbeat: ReturnType<typeof setInterval> | undefined
  readonly #eventClients = new Map<ServerResponse, MobileEventClient>()
  readonly #subscriptions = new Map<string, SessionSubscription>()
  readonly #onReleaseSession: (sessionId: string) => void

  constructor(options: { onReleaseSession: (sessionId: string) => void }) {
    this.#onReleaseSession = options.onReleaseSession
  }

  /** Monotonically allocate the next SSE event id string. */
  nextStreamEventId(): string {
    this.#nextEventId += 1
    return this.#nextEventId.toString()
  }

  /** Current monotonic event id counter used as subscription cutover watermark. */
  currentEventId(): number {
    return this.#nextEventId
  }

  /** Return an active subscription for `sessionId` if any device still holds one. */
  findActiveSubscriptionForSession(sessionId: string): SessionSubscription | undefined {
    for (const item of this.#subscriptions.values()) {
      if (item.sessionId === sessionId) return item
    }
    return undefined
  }

  /** Disconnect SSE streams belonging to devices that are no longer active. */
  disconnectInactive(isDeviceActive: (deviceId: string) => boolean): void {
    for (const client of [...this.#eventClients.values()]) {
      if (!isDeviceActive(client.deviceId)) this.#closeClient(client)
    }
  }

  /** Close all open SSE clients, subscriptions, and the heartbeat timer on shutdown. */
  closeAll(): void {
    for (const client of this.#eventClients.values()) client.response.end()
    this.#eventClients.clear()
    this.#subscriptions.clear()
    this.#stopHeartbeat()
  }

  /** Open an authenticated `/v1/events` SSE response stream for `deviceId`. */
  openStream(response: ServerResponse, deviceId: string): void {
    for (const existing of [...this.#eventClients.values()]) {
      if (existing.deviceId === deviceId) this.#closeClient(existing)
    }
    response.writeHead(200, {
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'content-type': 'text/event-stream; charset=utf-8',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    })
    const client: MobileEventClient = { response, deviceId, subscriptions: new Map() }
    this.#eventClients.set(response, client)
    this.#startHeartbeat()
    this.#writeStreamEvent(response, {
      contractVersion: 1,
      eventId: this.nextStreamEventId(),
      type: 'gateway/ready',
      payload: {},
      snapshot: true,
    })
    response.once('close', () => this.#releaseClient(client))
  }

  /** Register a new hydrating subscription on the open SSE stream of `deviceId`. */
  registerSubscription(
    deviceId: string,
    sessionId: string,
    address: SessionAddress,
    lastSeenSeq: number,
  ): SessionSubscription {
    const client = this.#findClient(deviceId)
    if (client === undefined) throw new GatewayHttpError('bad-request', '建立会话订阅前必须先连接移动实时事件流。')
    const previous = client.subscriptions.get(sessionId)
    if (previous !== undefined) {
      this.#subscriptions.delete(previous.subscriptionId)
      this.#onReleaseSession(sessionId)
    }
    const subscription: SessionSubscription = {
      subscriptionId: randomBytes(18).toString('base64url'),
      activationToken: randomBytes(24).toString('base64url'),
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
    return subscription
  }

  /** Transition a hydrating subscription to live delivery and flush buffered events. */
  activateSubscription(
    deviceId: string,
    subscriptionId: string,
    activationToken: string,
    appliedSnapshotSeq: number,
  ): { activated: true } {
    const subscription = this.#subscriptions.get(subscriptionId)
    if (subscription === undefined || subscription.deviceId !== deviceId)
      throw new GatewayHttpError('not-found', '会话订阅不存在或已失效。')
    if (!timingSafeEqual(pairingSecretHash(subscription.activationToken), pairingSecretHash(activationToken)))
      throw new GatewayHttpError('bad-request', '会话订阅激活令牌无效。')
    if (subscription.snapshotSeq !== appliedSnapshotSeq)
      throw new GatewayHttpError('bad-request', '会话订阅快照水位线不匹配，请重新同步。')
    if (subscription.needsResync)
      throw new GatewayHttpError('upstream-unavailable', '实时事件缓冲已过期，请重新同步会话。')
    subscription.state = 'live'
    const client = this.#findClient(deviceId)
    if (client !== undefined) {
      for (const event of subscription.bufferedEvents) {
        if (this.#shouldDeliver(subscription, event)) this.#writeStreamEvent(client.response, event)
      }
    }
    subscription.bufferedEvents.length = 0
    return { activated: true }
  }

  /** Broadcast a host-wide or session-scoped event to matching connected devices. */
  broadcast(event: MobileStreamEvent): void {
    const global = event.type.startsWith('host/')
    for (const client of this.#eventClients.values()) {
      if (global || event.sessionId === undefined) {
        this.#writeStreamEvent(client.response, event)
        continue
      }
      const subscription = client.subscriptions.get(event.sessionId)
      if (subscription === undefined) continue
      if (subscription.state === 'hydrating') {
        if (Number(event.eventId) > subscription.cutoverEventId) this.#bufferEvent(subscription, event)
        continue
      }
      if (this.#shouldDeliver(subscription, event)) this.#writeStreamEvent(client.response, event)
    }
  }

  #findClient(deviceId: string): MobileEventClient | undefined {
    for (const client of this.#eventClients.values()) {
      if (client.deviceId === deviceId) return client
    }
    return undefined
  }

  #releaseClient(client: MobileEventClient): void {
    if (this.#eventClients.get(client.response) !== client) return
    this.#eventClients.delete(client.response)
    for (const subscription of client.subscriptions.values()) {
      if (this.#subscriptions.get(subscription.subscriptionId) === subscription) {
        this.#subscriptions.delete(subscription.subscriptionId)
      }
    }
    for (const sessionId of new Set([...client.subscriptions.keys()])) {
      this.#onReleaseSession(sessionId)
    }
    if (this.#eventClients.size === 0) this.#stopHeartbeat()
  }

  #closeClient(client: MobileEventClient): void {
    this.#releaseClient(client)
    client.response.destroy()
  }

  #bufferEvent(subscription: SessionSubscription, event: MobileStreamEvent): void {
    if (subscription.bufferedEvents.length >= MAX_SUBSCRIPTION_BUFFER_EVENTS) {
      subscription.needsResync = true
      subscription.bufferedEvents.length = 0
      return
    }
    subscription.bufferedEvents.push(event)
  }

  #shouldDeliver(subscription: SessionSubscription, event: MobileStreamEvent): boolean {
    if (event.sessionId !== subscription.sessionId) return false
    if (event.seq !== undefined) return event.seq > subscription.snapshotSeq
    return Number(event.eventId) > subscription.cutoverEventId
  }

  #startHeartbeat(): void {
    if (this.#eventHeartbeat !== undefined) return
    const heartbeat = setInterval(() => {
      for (const client of [...this.#eventClients.values()]) this.#writeRaw(client.response, ': heartbeat\n\n')
    }, 2_500)
    heartbeat.unref()
    this.#eventHeartbeat = heartbeat
  }

  #stopHeartbeat(): void {
    if (this.#eventHeartbeat === undefined) return
    clearInterval(this.#eventHeartbeat)
    this.#eventHeartbeat = undefined
  }

  #writeStreamEvent(response: ServerResponse, event: MobileStreamEvent): void {
    this.#writeRaw(response, `id: ${event.eventId}\nevent: message\ndata: ${JSON.stringify(event)}\n\n`)
  }

  #writeRaw(response: ServerResponse, text: string): void {
    if (response.destroyed || response.writableEnded) return
    response.write(text)
    if (response.writableLength <= MAX_SSE_BUFFERED_BYTES) return
    const client = this.#eventClients.get(response)
    if (client !== undefined) this.#closeClient(client)
    else response.destroy()
  }
}
