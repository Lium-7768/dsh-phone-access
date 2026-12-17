/**
 * Pending tool-approval and user-question waterfall tracker, including continued
 * timed-out question projection reconciliation and mobile response settlement.
 *
 * @module dsh-phone-access/gateway/interaction-tracker
 */
import { DshLoopbackError } from './dsh-loopback-client.ts'
import type { EventStreamHub } from './event-stream-hub.ts'
import { GatewayHttpError } from './gateway-errors.ts'
import type { MobileWireClient } from './mobile-gateway.ts'
import { isExpectedInteractionResponse, type PendingInteraction } from './session-projection-helpers.ts'

/** Wire frame arriving on `openEvents()` from the DSH Host. */
export type DshEventFrame =
  | { type: 'ready'; clientId?: string }
  | { type: 'emit'; event?: string; args?: unknown[] }
  | { type: 'waterfall'; event?: string; eventId?: string; agentId?: string; request?: Record<string, unknown> }
  | { type: 'cancel'; eventId?: string }

/** Owns pending mobile approvals and user questions across live waterfalls and projections. */
export class InteractionTracker {
  readonly #dsh: MobileWireClient
  readonly #streamHub: EventStreamHub
  readonly #getProjections: (sessionId: string) => Record<string, unknown> | undefined
  #clientId: string | undefined
  readonly #pending = new Map<string, PendingInteraction>()
  readonly #dismissedContinued = new Set<string>()

  constructor(options: {
    dsh: MobileWireClient
    streamHub: EventStreamHub
    getProjections: (sessionId: string) => Record<string, unknown> | undefined
  }) {
    this.#dsh = options.dsh
    this.#streamHub = options.streamHub
    this.#getProjections = options.getProjections
  }

  /** Record or clear the active Host event-stream `clientId`. */
  setClientId(clientId: string | undefined): void {
    this.#clientId = clientId
  }

  /** Clear all pending state on gateway shutdown. */
  clear(): void {
    this.#clientId = undefined
    this.#pending.clear()
    this.#dismissedContinued.clear()
  }

  /** List pending interactions targeting `sessionId`. */
  forSession(sessionId: string): PendingInteraction[] {
    return [...this.#pending.values()].filter(item => item.sessionId === sessionId)
  }

  /** Return `true` when `sessionId` currently has at least one pending interaction. */
  hasPendingForSession(sessionId: string): boolean {
    for (const item of this.#pending.values()) {
      if (item.sessionId === sessionId) return true
    }
    return false
  }

  /** Ask the Host to permanently disable a blocking question timeout while keeping it answerable. */
  async holdTimeout(rpcId: string): Promise<{ held: boolean }> {
    const interaction = this.#pending.get(rpcId)
    if (interaction === undefined || interaction.type !== 'question/requested' || interaction.timeoutId === undefined) {
      return { held: false }
    }
    const held = await this.#dsh.call<boolean>('userQuestions/holdTimeout', {
      agentId: interaction.sessionId,
      id: interaction.timeoutId,
    })
    return { held: held === true }
  }

  /** Validate, forward, and resolve a `/v1/interactions/respond` submission. */
  async respond(rpcId: string, result: unknown): Promise<unknown> {
    const interaction = this.#pending.get(rpcId)
    if (interaction === undefined || !isExpectedInteractionResponse(interaction, result)) {
      throw new GatewayHttpError('bad-request', '响应与当前的权限或问题请求不匹配。')
    }
    const receipt = await this.#answerInteraction(interaction, result)
    this.#pending.delete(rpcId)
    this.#streamHub.broadcast(
      interaction.type === 'approval/requested'
        ? {
            contractVersion: 1,
            eventId: this.#streamHub.nextStreamEventId(),
            type: 'approval/resolved',
            payload: { approvalId: rpcId },
            rpcId,
            sessionId: interaction.sessionId,
          }
        : {
            contractVersion: 1,
            eventId: this.#streamHub.nextStreamEventId(),
            type: 'question/resolved',
            payload: { questionRpcId: rpcId },
            rpcId,
            sessionId: interaction.sessionId,
          },
    )
    return receipt
  }

  /** Register one Host waterfall delivery as a pending mobile interaction. */
  rememberWaterfall(frame: DshEventFrame): void {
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
      const rawTimeout =
        request.timeout !== null && typeof request.timeout === 'object' && !Array.isArray(request.timeout)
          ? (request.timeout as Record<string, unknown>)
          : undefined
      const timeoutId = typeof rawTimeout?.id === 'string' ? rawTimeout.id : undefined
      pending = {
        rpcId: eventId,
        type: 'question/requested',
        sessionId,
        ...(typeof request.callId === 'string' ? { waterfallCallId: request.callId } : {}),
        ...(timeoutId === undefined ? {} : { timeoutId }),
        payload: {
          type: 'question/requested',
          sessionId,
          ...(typeof request.callId === 'string' ? { callId: request.callId } : {}),
          ...(timeoutId === undefined ? {} : { timeoutId }),
          questions: request.questions,
        },
        receivedAt: new Date().toISOString(),
      }
    } else {
      void this.#dsh
        .answerEvent({ clientId: this.#clientId, eventId, outcome: { kind: 'next' } })
        .catch((error: unknown) => {
          void error
        })
      return
    }
    this.#pending.set(eventId, pending)
    this.#streamHub.broadcast({
      contractVersion: 1,
      eventId: this.#streamHub.nextStreamEventId(),
      type: pending.type,
      payload: pending.payload,
      rpcId: eventId,
      sessionId,
    })
  }

  /** Drop the pending interaction for one Host cancellation and notify devices. */
  resolveCancellation(eventId: string | undefined): void {
    if (typeof eventId !== 'string') return
    const interaction = this.#pending.get(eventId)
    if (interaction === undefined) return
    this.#pending.delete(eventId)
    this.#streamHub.broadcast(
      interaction.type === 'approval/requested'
        ? {
            contractVersion: 1,
            eventId: this.#streamHub.nextStreamEventId(),
            type: 'approval/resolved',
            payload: { approvalId: eventId },
            rpcId: eventId,
            sessionId: interaction.sessionId,
          }
        : {
            contractVersion: 1,
            eventId: this.#streamHub.nextStreamEventId(),
            type: 'question/resolved',
            payload: { questionRpcId: eventId },
            rpcId: eventId,
            sessionId: interaction.sessionId,
          },
    )
    this.reconcileContinuedQuestions(interaction.sessionId)
  }

  /** Keep timed-out (`continued`) `ask_user_question` rows answerable from the phone. */
  reconcileContinuedQuestions(sessionId: string): void {
    const values = this.#getProjections(sessionId)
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
      this.#streamHub.broadcast({
        contractVersion: 1,
        eventId: this.#streamHub.nextStreamEventId(),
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
      this.#streamHub.broadcast({
        contractVersion: 1,
        eventId: this.#streamHub.nextStreamEventId(),
        type: 'question/requested',
        payload: pending.payload,
        rpcId,
        sessionId,
      })
    }
  }

  async #answerInteraction(interaction: PendingInteraction, result: unknown): Promise<unknown> {
    const response = result as { ok?: boolean; value?: Record<string, unknown>; error?: Record<string, unknown> }
    if (interaction.continuedCallId !== undefined) {
      this.#dismissedContinued.add(interaction.rpcId)
      if (response.ok !== true) {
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
}
