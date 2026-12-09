import { DshLoopbackError } from './dsh-loopback-client.ts'
import type { EventStreamHub, SessionAddress } from './event-stream-hub.ts'
import type { DshEventFrame, InteractionTracker } from './interaction-tracker.ts'
import type { MobileWireClient } from './mobile-gateway.ts'
import {
  type DshHistoryRecord,
  type DshSessionSummary,
  type DshWorkspace,
  type HostReadState,
  viewOfReadState,
} from './session-projection-helpers.ts'

export type DshWorkspaceList = { items?: DshWorkspace[]; archivedSessionIds?: string[] }

type DshFollowSnapshot = {
  type?: 'snapshot'
  cursor?: number
  records?: DshHistoryRecord[]
  hasMore?: boolean
  projections?: { asOfSeq?: number; values?: Record<string, unknown> }
}
type DshFollowEvent = { type?: 'event'; event?: unknown }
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

type UpstreamStream = 'events' | 'control' | 'read-state' | 'workspace'

type ReadStateFrame =
  | { readonly type: 'baseline'; readonly items: readonly HostReadState[] }
  | { readonly type: 'changed'; readonly state: HostReadState }

export interface UpstreamFollowManagerOptions {
  readonly dsh: MobileWireClient
  readonly streamHub: EventStreamHub
  readonly interactions: InteractionTracker
  readonly isRunning: () => boolean
}

/** Mirrors long-lived Host control, workspace, read-state, and per-session follow streams. */
export class UpstreamFollowManager {
  readonly #dsh: MobileWireClient
  readonly #streamHub: EventStreamHub
  readonly #interactions: InteractionTracker
  readonly #isRunning: () => boolean
  #eventsAbort: AbortController | undefined
  #eventsRetry: ReturnType<typeof setTimeout> | undefined
  #streamFailures: Record<UpstreamStream, number> = { events: 0, control: 0, 'read-state': 0, workspace: 0 }
  #controlAbort: AbortController | undefined
  #controlRetry: ReturnType<typeof setTimeout> | undefined
  #workspaceAbort: AbortController | undefined
  #workspaceRetry: ReturnType<typeof setTimeout> | undefined
  #readStateAbort: AbortController | undefined
  #readStateRetry: ReturnType<typeof setTimeout> | undefined
  #readStateUnsupported = false
  readonly #readState = new Map<string, { completionFailed?: boolean; completionUnread: boolean }>()
  readonly #readCompletedTurn = new Map<string, number>()
  readonly #follows = new Map<string, { controller: AbortController; address: SessionAddress }>()
  readonly #followRetries = new Map<string, ReturnType<typeof setTimeout>>()
  readonly #queues = new Map<string, unknown[]>()
  readonly #jobs = new Map<string, unknown[]>()
  readonly #projections = new Map<string, Record<string, unknown>>()
  #workspaces: DshWorkspaceList = { items: [], archivedSessionIds: [] }
  #pinnedSessionIds: readonly string[] = []

  constructor(options: UpstreamFollowManagerOptions) {
    this.#dsh = options.dsh
    this.#streamHub = options.streamHub
    this.#interactions = options.interactions
    this.#isRunning = options.isRunning
  }

  get workspaces(): DshWorkspaceList {
    return this.#workspaces
  }

  get pinnedSessionIds(): readonly string[] {
    return this.#pinnedSessionIds
  }

  getProjections(sessionId: string): Record<string, unknown> | undefined {
    return this.#projections.get(sessionId)
  }

  getReadState(sessionId: string): { completionFailed?: boolean; completionUnread: boolean } | undefined {
    return this.#readState.get(sessionId)
  }

  getCachedQueue(sessionId: string): unknown[] {
    return this.#queues.get(sessionId) ?? []
  }

  getCachedJobs(sessionId: string): unknown[] {
    return this.#jobs.get(sessionId) ?? []
  }

  start(): void {
    if (!this.#isRunning()) return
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

  ensure(): void {
    this.start()
  }

  stop(): void {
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
    for (const retry of this.#followRetries.values()) clearTimeout(retry)
    this.#followRetries.clear()
    for (const follow of this.#follows.values()) follow.controller.abort()
    this.#follows.clear()
    this.#interactions.setClientId(undefined)
    this.#queues.clear()
    this.#jobs.clear()
    this.#projections.clear()
    this.#workspaces = { items: [], archivedSessionIds: [] }
  }

  async markRead(sessionId: string, read: boolean): Promise<void> {
    const completedTurn = this.#readCompletedTurn.get(sessionId) ?? 0
    await this.#dsh.call(
      'sessionStatus/mark',
      read
        ? { sessionId, action: { type: 'read', throughTurn: completedTurn } }
        : { sessionId, action: { type: 'unread' } },
    )
  }

  async readQueue(sessionId: string): Promise<unknown[]> {
    const cached = this.#queues.get(sessionId)
    if (cached !== undefined) return cached
    const state = await this.#dsh.call<{ queue?: unknown[] | null }>('session/state', { request: { sessionId } })
    const items = Array.isArray(state.queue) ? state.queue : []
    this.#queues.set(sessionId, items)
    return items
  }

  async readJobs(sessionId: string): Promise<unknown[]> {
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

  ensureFollow(sessionId: string, address: SessionAddress = { kind: 'session', sessionId }): void {
    if (!this.#isRunning() || this.#follows.has(sessionId)) return
    const pendingRetry = this.#followRetries.get(sessionId)
    if (pendingRetry !== undefined) {
      clearTimeout(pendingRetry)
      this.#followRetries.delete(sessionId)
    }
    const controller = new AbortController()
    this.#follows.set(sessionId, { controller, address })
    void this.#captureFollow(sessionId, address, controller)
    if (address.kind === 'session') {
      void this.#captureState(sessionId, controller)
      void this.#captureJobList(sessionId, controller)
    }
  }

  releaseFollowIfUnused(sessionId: string): void {
    if (this.#streamHub.findActiveSubscriptionForSession(sessionId) !== undefined) return
    const pendingRetry = this.#followRetries.get(sessionId)
    if (pendingRetry !== undefined) {
      clearTimeout(pendingRetry)
      this.#followRetries.delete(sessionId)
    }
    const follow = this.#follows.get(sessionId)
    if (follow === undefined) return
    this.#follows.delete(sessionId)
    follow.controller.abort()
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
        this.#interactions.setClientId(undefined)
        this.#scheduleRestart('events', controller.signal.aborted)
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
        this.#scheduleRestart('control', controller.signal.aborted)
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
        this.#scheduleRestart('workspace', controller.signal.aborted)
      }
    }
  }

  async #captureReadState(controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('sessionStatus/follow', {}, controller.signal)) {
        this.#streamFailures['read-state'] = 0
        this.#handleReadStateFrame(frame as ReadStateFrame)
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof DshLoopbackError && error.upstreamCode !== undefined) {
        this.#readStateUnsupported = true
        console.warn('[mobile-gateway] this desktop has no reading records; unread marks stay local:', error.message)
        return
      }
      console.error('[mobile-gateway] DSH sessionStatus subscription ended:', error)
    } finally {
      if (this.#readStateAbort === controller) {
        this.#readStateAbort = undefined
        if (!this.#readStateUnsupported) this.#scheduleRestart('read-state', controller.signal.aborted)
      }
    }
  }

  #handleReadStateFrame(frame: ReadStateFrame): void {
    if (frame.type === 'baseline') {
      this.#readState.clear()
      for (const state of frame.items) {
        this.#readState.set(state.sessionId, viewOfReadState(state))
        this.#readCompletedTurn.set(state.sessionId, state.completedTurn)
      }
      this.#broadcastReadState()
      return
    }
    this.#readState.set(frame.state.sessionId, viewOfReadState(frame.state))
    this.#readCompletedTurn.set(frame.state.sessionId, frame.state.completedTurn)
    this.#broadcastReadState()
  }

  #broadcastReadState(): void {
    this.#streamHub.broadcast({
      contractVersion: 1,
      eventId: this.#streamHub.nextStreamEventId(),
      type: 'host/read-state-changed',
      payload: { items: [...this.#readState.entries()].map(([sessionId, state]) => ({ sessionId, ...state })) },
    })
  }

  #scheduleRestart(stream: UpstreamStream, aborted: boolean): void {
    if (aborted || !this.#isRunning()) return
    const slot = this.#retrySlots(stream)
    if (slot.get() !== undefined) return
    const attempt = this.#streamFailures[stream] + 1
    this.#streamFailures[stream] = attempt
    const delay = Math.min(1_000 * 2 ** (attempt - 1), 30_000)
    const retry = setTimeout(() => {
      slot.set(undefined)
      this.start()
    }, delay)
    retry.unref()
    slot.set(retry)
  }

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
      this.#interactions.setClientId(typeof frame.clientId === 'string' ? frame.clientId : undefined)
      return
    }
    if (frame.type === 'emit') this.#handleForwardedEmit(frame.event, frame.args ?? [])
    else if (frame.type === 'waterfall') this.#interactions.rememberWaterfall(frame)
    else this.#interactions.resolveCancellation(frame.eventId)
  }

  #handleForwardedEmit(event: string | undefined, args: unknown[]): void {
    if (event === 'api-session/added') {
      const summary = args[0]
      if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) return
      const record = summary as DshSessionSummary
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : undefined
      if (sessionId === undefined) return
      if (record.projections?.values !== undefined) {
        this.#projections.set(sessionId, record.projections.values)
        this.#interactions.reconcileContinuedQuestions(sessionId)
      }
      this.#streamHub.broadcast({
        contractVersion: 1,
        eventId: this.#streamHub.nextStreamEventId(),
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
      this.#interactions.reconcileContinuedQuestions(sessionId)
      this.#streamHub.broadcast({
        contractVersion: 1,
        eventId: this.#streamHub.nextStreamEventId(),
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
      this.#streamHub.broadcast({
        contractVersion: 1,
        eventId: this.#streamHub.nextStreamEventId(),
        type: 'host/session-status',
        payload: { running },
        sessionId,
      })
    }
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
        this.#interactions.reconcileContinuedQuestions(sessionId)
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
    if (changed) {
      this.#projections.set(frame.sessionId, next)
      this.#interactions.reconcileContinuedQuestions(frame.sessionId)
    }
  }

  #broadcastWorkspacesChanged(): void {
    this.#streamHub.broadcast({
      contractVersion: 1,
      eventId: this.#streamHub.nextStreamEventId(),
      type: 'host/workspace-changed',
      payload: {},
    })
  }

  #handleWorkspaceFrame(frame: DshWorkspaceFrame): void {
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

  async #captureState(sessionId: string, controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('session/observeState', { request: { sessionId } }, controller.signal)) {
        const state = frame as { queue?: unknown[] | null }
        const items = Array.isArray(state.queue) ? (state.queue as unknown[]) : []
        this.#queues.set(sessionId, items)
        this.#streamHub.broadcast({
          contractVersion: 1,
          eventId: this.#streamHub.nextStreamEventId(),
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

  async #captureJobList(sessionId: string, controller: AbortController): Promise<void> {
    try {
      for await (const frame of this.#dsh.open('job/list', { request: { sessionId } }, controller.signal)) {
        const list = frame as { type?: string; jobs?: unknown[] }
        if (list.type !== 'rows' || !Array.isArray(list.jobs)) continue
        this.#jobs.set(sessionId, list.jobs)
        this.#streamHub.broadcast({
          contractVersion: 1,
          eventId: this.#streamHub.nextStreamEventId(),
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
            this.#interactions.reconcileContinuedQuestions(sessionId)
          }
          if (snapshot.assistantStream !== undefined && typeof snapshot.assistantStream === 'object') {
            this.#streamHub.broadcast({
              contractVersion: 1,
              eventId: this.#streamHub.nextStreamEventId(),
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
            this.#streamHub.broadcast({
              contractVersion: 1,
              eventId: this.#streamHub.nextStreamEventId(),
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
        this.#streamHub.broadcast({
          contractVersion: 1,
          eventId: this.#streamHub.nextStreamEventId(),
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
        const activeSub = this.#streamHub.findActiveSubscriptionForSession(sessionId)
        controller.abort()
        if (activeSub !== undefined && this.#isRunning()) {
          const nextAddress = activeSub.address
          const retry = setTimeout(() => {
            this.#followRetries.delete(sessionId)
            this.ensureFollow(sessionId, nextAddress)
          }, 1_000)
          retry.unref()
          this.#followRetries.set(sessionId, retry)
        }
      }
    }
  }
}
