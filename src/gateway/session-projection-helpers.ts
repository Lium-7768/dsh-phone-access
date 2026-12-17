/**
 * Pure session history paging, status derivation, interaction response validation,
 * and workspace/session list metadata projection helpers.
 *
 * @module dsh-phone-access/gateway/session-projection-helpers
 */

/** Pending approval or user-question tracked by the mobile gateway. */
export type PendingInteraction = {
  rpcId: string
  type: 'approval/requested' | 'question/requested'
  sessionId: string
  payload: Record<string, unknown>
  receivedAt: string
  /** Tool call id of a live `user-questions/request` waterfall delivery. */
  waterfallCallId?: string
  /** Tool call id of a timed-out question answered through `userQuestions/answer`. */
  continuedCallId?: string
  /** Timeout handle id of a blocking `user-questions/request` deadline. */
  timeoutId?: string
}

/** Wire summary of one DSH Session. */
export type DshSessionSummary = {
  sessionId: string
  updatedAt?: number
  running?: boolean
  blank?: boolean
  title?: string
  projections?: { asOfSeq?: number; values?: Record<string, unknown> }
  [key: string]: unknown
}

/** Wire view of one DSH workspace entry. */
export type DshWorkspace = { workspaceId: string; title?: string; path?: string; sessionIds?: string[] }
/** Wire view of one DSH history record. */
export type DshHistoryRecord = { type?: 'event'; event?: Record<string, unknown> }
/** Normalized mobile history item. */
export type MobileHistoryItem = { seq?: number; event: Record<string, unknown> }
/** Host reading state record for one session. */
export interface HostReadState {
  readonly sessionId: string
  readonly completedTurn: number
  readonly failed: boolean
  readonly readTurn: number
  readonly manualUnread: boolean
}

const MOBILE_MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** Derive unread badge state for a session from its Host reading record. */
export function viewOfReadState(state: HostReadState): { completionFailed?: boolean; completionUnread: boolean } {
  const unread = state.manualUnread || state.readTurn < state.completedTurn
  return unread ? { completionUnread: true, completionFailed: state.failed } : { completionUnread: false }
}

/**
 * Cut an older history page down to the requested message budget on message boundaries.
 */
export function trimHistoryPage(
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

/** Convert raw DSH history records into mobile history items with integer `seq`. */
export function toMobileHistoryItems(records: readonly DshHistoryRecord[]): MobileHistoryItem[] {
  return records.flatMap(entry => {
    const event = entry.event
    if (event === undefined) return []
    const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : undefined
    return [{ ...(seq === undefined ? {} : { seq }), event }]
  })
}

/** Validate that an interaction response matches the pending approval or question contract. */
export function isExpectedInteractionResponse(interaction: PendingInteraction, result: unknown): boolean {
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

/** Infer live session status from a slice of history items. */
export function inferSessionStatus(items: Array<{ event?: Record<string, unknown> }>): 'running' | 'waiting' | 'idle' {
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

/** Project desktop workspace items for the mobile drawer. */
export function mobileWorkspaces(
  items: readonly DshWorkspace[] | undefined,
): Array<{ workspaceId: string; title: string; path?: string; sessionIds: string[] }> {
  return (items ?? []).map(workspace => ({
    workspaceId: workspace.workspaceId,
    title: workspace.title ?? '',
    ...(workspace.path === undefined ? {} : { path: workspace.path }),
    sessionIds: workspace.sessionIds ?? [],
  }))
}

/** Apply cached projection hints (title, blank state, continuation cursor) onto a session row. */
export function withVisibleSessionMetadata(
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

/** Wire view of `session/list` response. */
export type DshSessionList = { items?: DshSessionSummary[] }

/** One row of the mobile sub-agent roster; diagnostics keep the row visible. */
export type MobileSubagentEntry =
  | {
      kind: 'child'
      id: string
      mode: 'one-shot' | 'continuable'
      activity: 'running' | 'inactive'
      label?: string
    }
  | { kind: 'diagnostic'; id: string; reason: 'corrupt' | 'unsupported' | 'unavailable' }

/** Project the `subagentCatalog` session projection and live `session/list` running flags. */
export function formatSubagentCatalog(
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
