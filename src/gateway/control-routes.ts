/**
 * HTTP route handlers for desktop settings, LLM providers/models, agent presets,
 * account read-only endpoints, schedules, session goals, and workspace management.
 *
 * @module dsh-phone-access/gateway/control-routes
 */
import type { ServerResponse } from 'node:http'
import { DshLoopbackError } from './dsh-loopback-client.ts'
import { GatewayHttpError } from './gateway-errors.ts'
import {
  decodePathSegment,
  optionalRevision,
  optionalText,
  requireAccountClient,
  requireArray,
  requireGoalRef,
  requireObject,
  requirePositiveInteger,
  requireText,
  writeJson,
} from './http-codec.ts'
import type { MobileWireClient } from './mobile-gateway.ts'
import {
  DIRECTORY_DENIED,
  guardDelegatedReach,
  guardPermissionCommand,
  guardPermissionSetting,
  MOBILE_WRITABLE_SETTINGS,
} from './security-guards.ts'
import type { MobileResponse } from './types.ts'

/** Context passed from `MobileGateway` into stateless control-plane route handlers. */
export interface ControlRouteContext {
  readonly dsh: MobileWireClient
  readonly allowFullAccess: boolean
  readonly workspacePaths: readonly string[]
  wrapResponse: <T>(data: T) => MobileResponse<T>
}

/**
 * Attempt to handle a control-plane route (settings, models, presets, account,
 * schedules, goals, or workspaces). Returns `true` when handled.
 */
export async function tryHandleControlRoute(
  ctx: ControlRouteContext,
  pathname: string,
  body: Record<string, unknown>,
  response: ServerResponse,
): Promise<boolean> {
  if (pathname === '/v1/settings/describe') {
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('settings/describe', {})))
    return true
  }
  if (pathname === '/v1/settings/web-providers') {
    const providers = await ctx.dsh
      .call<{ search?: unknown[]; fetch?: unknown[] }>('web/listProviders', {})
      .catch((cause: unknown) => {
        if (cause instanceof DshLoopbackError) return { search: [], fetch: [] }
        throw cause
      })
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        search: Array.isArray(providers.search) ? providers.search : [],
        fetch: Array.isArray(providers.fetch) ? providers.fetch : [],
      }),
    )
    return true
  }
  if (pathname === '/v1/settings/update') {
    const ns = requireText(body.ns, '设置命名空间不能为空。')
    if (!MOBILE_WRITABLE_SETTINGS.has(ns)) throw new GatewayHttpError('bad-request', '此设置只能在桌面端修改。')
    const patch = requireObject(body.patch, '设置修改必须是 JSON 对象。')
    guardPermissionSetting(ctx.allowFullAccess, ns, patch)
    const expectedRevision = optionalRevision(body.expectedRevision)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('settings/update', {
          ns,
          patch,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
        }),
      ),
    )
    return true
  }
  if (pathname === '/v1/settings/mutate') {
    const ns = requireText(body.ns, '设置命名空间不能为空。')
    if (!MOBILE_WRITABLE_SETTINGS.has(ns)) throw new GatewayHttpError('bad-request', '此设置只能在桌面端修改。')
    const ops = requireArray(body.ops, '设置修改操作必须是数组。')
    guardPermissionSetting(ctx.allowFullAccess, ns, ops)
    const expectedRevision = optionalRevision(body.expectedRevision)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('settings/mutate', {
          ns,
          ops,
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
        }),
      ),
    )
    return true
  }
  if (pathname === '/v1/llm/providers') {
    const providers = await ctx.dsh.call('llm/listConfigurableProviders', {})
    await writeJson(response, 200, ctx.wrapResponse({ providers }))
    return true
  }
  if (pathname === '/v1/llm/models') {
    const catalog = await ctx.dsh.call<{ groups?: unknown; failures?: unknown }>('session/modelCatalog', {})
    await writeJson(response, 200, ctx.wrapResponse({ groups: catalog.groups ?? [], failures: catalog.failures ?? [] }))
    return true
  }
  if (pathname === '/v1/agent-presets/list') {
    const roster = await ctx.dsh.call<{ presets?: unknown; authorable?: boolean }>('agentPresets/list', {})
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        presets: roster.presets ?? [],
        authorable: roster.authorable === true,
        hasDocument: false,
      }),
    )
    return true
  }
  if (pathname === '/v1/agent-presets/read') {
    const agentPreset = requireText(body.agentPreset, 'Agent 预设不能为空。')
    const document = await ctx.dsh.call<{
      agentPreset?: unknown
      content?: unknown
      name?: unknown
      description?: unknown
    }>('agentPresets/read', { agentPreset })
    const content = typeof document.content === 'string' ? document.content : ''
    await writeJson(
      response,
      200,
      ctx.wrapResponse({
        agentPreset,
        content,
        ...(typeof document.name === 'string' ? { name: document.name } : {}),
        ...(typeof document.description === 'string' ? { description: document.description } : {}),
      }),
    )
    return true
  }
  if (pathname === '/v1/account/profile' || pathname === '/v1/account/balance') {
    const client = requireAccountClient(body.client)
    const endpoint = pathname.endsWith('/profile') ? 'account/getProfile' : 'account/getBalance'
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call(endpoint, { client })))
    return true
  }
  if (pathname === '/v1/schedules/catalog') {
    await writeJson(response, 200, ctx.wrapResponse({ items: await ctx.dsh.call('schedule/catalog', {}) }))
    return true
  }
  if (pathname === '/v1/schedules/delete-inactive') {
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('schedule/deleteInactive', {})))
    return true
  }
  if (pathname === '/v1/schedules/create') {
    const request = requireObject(body.request, '缺少任务内容。')
    const title = requireText(request.title, '任务名称不能为空。')
    const prompt = requireText(request.prompt, '任务指令不能为空。')
    if (request.timing === undefined) throw new GatewayHttpError('bad-request', '缺少任务时间规则。')
    guardPermissionCommand(ctx.allowFullAccess, prompt)
    guardDelegatedReach(ctx.allowFullAccess, ctx.workspacePaths, { ...request, title: undefined, prompt: undefined })
    const forwarded = { ...request, title, prompt }
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('schedule/create', { request: forwarded })))
    return true
  }
  const scheduleRun = pathname.match(/^\/v1\/schedules\/([^/]+)\/run$/)
  if (scheduleRun !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call('schedule/run', { request: { id: decodePathSegment(scheduleRun) } })),
    )
    return true
  }
  const scheduleView = pathname.match(/^\/v1\/schedules\/([^/]+)\/view$/)
  if (scheduleView !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call('schedule/view', { request: { id: decodePathSegment(scheduleView) } })),
    )
    return true
  }
  const scheduleHistory = pathname.match(/^\/v1\/schedules\/([^/]+)\/history$/)
  if (scheduleHistory !== null) {
    const request = requireObject(body.request, '缺少历史查询参数。')
    const limit = requirePositiveInteger(request.limit, '历史条数必须是正整数。')
    const before = optionalText(request.before)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('schedule/history', {
          request: { id: decodePathSegment(scheduleHistory), limit, ...(before === undefined ? {} : { before }) },
        }),
      ),
    )
    return true
  }
  const scheduleEdit = pathname.match(/^\/v1\/schedules\/([^/]+)\/edit$/)
  if (scheduleEdit !== null) {
    const id = decodePathSegment(scheduleEdit)
    const expectedUpdatedAt = body.expectedUpdatedAt
    if (expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string')
      throw new GatewayHttpError('bad-request', '缺少任务版本，请刷新后重试。')
    const rawPatch = requireObject(body.patch, '缺少任务修改内容。')
    const patch: Record<string, unknown> = {}
    if (rawPatch.title !== undefined) patch.title = requireText(rawPatch.title, '任务名称不能为空。')
    if (rawPatch.prompt !== undefined) patch.prompt = requireText(rawPatch.prompt, '任务指令不能为空。')
    guardPermissionCommand(ctx.allowFullAccess, patch.prompt)
    if (rawPatch.timing !== undefined) patch.timing = requireObject(rawPatch.timing, '任务时间规则无效。')
    if (rawPatch.target !== undefined) patch.target = requireObject(rawPatch.target, '任务执行位置无效。')
    guardDelegatedReach(ctx.allowFullAccess, ctx.workspacePaths, patch.target)
    if (rawPatch.active !== undefined) {
      if (typeof rawPatch.active !== 'boolean') throw new GatewayHttpError('bad-request', '任务状态参数无效。')
      patch.active = rawPatch.active
    }
    if (Object.keys(patch).length === 0) throw new GatewayHttpError('bad-request', '至少需要修改一项任务内容。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('schedule/edit', { request: { id, action: 'update', patch, expectedUpdatedAt } }),
      ),
    )
    return true
  }
  const schedule = pathname.match(/^\/v1\/schedules\/([^/]+)\/(pause|resume|delete)$/)
  if (schedule !== null) {
    const id = decodePathSegment(schedule)
    const expectedUpdatedAt = body.expectedUpdatedAt
    if (expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string')
      throw new GatewayHttpError('bad-request', '缺少任务版本，请刷新后重试。')
    const request =
      schedule[2] === 'delete'
        ? { id, action: 'delete', expectedUpdatedAt }
        : { id, action: 'update', patch: { active: schedule[2] === 'resume' }, expectedUpdatedAt }
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('schedule/edit', { request })))
    return true
  }
  const readGoal = pathname.match(/^\/v1\/sessions\/([^/]+)\/goal\/read$/)
  if (readGoal !== null) {
    const current = await ctx.dsh.call('goals/get', { agentId: decodePathSegment(readGoal) })
    await writeJson(response, 200, ctx.wrapResponse({ goal: current ?? null }))
    return true
  }
  const createGoal = pathname.match(/^\/v1\/sessions\/([^/]+)\/goal\/create$/)
  if (createGoal !== null) {
    const objective = requireText(body.objective, '目标内容不能为空。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('goals/create', {
          agentId: decodePathSegment(createGoal),
          request: { objective },
        }),
      ),
    )
    return true
  }
  const goal = pathname.match(/^\/v1\/sessions\/([^/]+)\/goal\/(edit|pause|resume|clear)$/)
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
        ctx.wrapResponse(await ctx.dsh.call('goals/edit', { ...scopedArgs, request: { objective } })),
      )
      return true
    }
    if (action === 'pause' || action === 'resume' || action === 'clear') {
      await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call(`goals/${action}`, scopedArgs)))
      return true
    }
    throw new GatewayHttpError('not-found', '未找到请求的移动端操作。')
  }
  const renameWorkspace = pathname.match(/^\/v1\/workspaces\/([^/]+)\/rename$/)
  if (renameWorkspace !== null) {
    const title = requireText(body.title, '工作区名称不能为空。')
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('workspace/rename', {
          request: { workspaceId: decodePathSegment(renameWorkspace), title },
        }),
      ),
    )
    return true
  }
  const deleteWorkspace = pathname.match(/^\/v1\/workspaces\/([^/]+)\/delete$/)
  if (deleteWorkspace !== null) {
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('workspace/delete', { request: { workspaceId: decodePathSegment(deleteWorkspace) } }),
      ),
    )
    return true
  }
  const pin = pathname.match(/^\/v1\/sessions\/([^/]+)\/(pin|unpin)$/)
  if (pin !== null) {
    const endpoint = pin[2] === 'pin' ? 'workspace/pinSession' : 'workspace/unpinSession'
    await writeJson(
      response,
      200,
      ctx.wrapResponse(await ctx.dsh.call(endpoint, { request: { sessionId: decodePathSegment(pin) } })),
    )
    return true
  }
  if (pathname === '/v1/workspaces/create') {
    if (!ctx.allowFullAccess) throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
    const path = requireText(body.path, '工作区路径不能为空。')
    await writeJson(response, 200, ctx.wrapResponse(await ctx.dsh.call('workspace/create', { request: { path } })))
    return true
  }
  if (pathname === '/v1/workspaces/reorder') {
    const workspaceId = requireText(body.workspaceId, '工作区标识不能为空。')
    const beforeWorkspaceId = optionalText(body.beforeWorkspaceId)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('workspace/insertBefore', {
          request: {
            workspaceId,
            ...(beforeWorkspaceId === undefined ? {} : { beforeWorkspaceId }),
          },
        }),
      ),
    )
    return true
  }
  const reorderWorkspaceSession = pathname.match(/^\/v1\/workspaces\/([^/]+)\/sessions\/reorder$/)
  if (reorderWorkspaceSession !== null) {
    const workspaceId = decodePathSegment(reorderWorkspaceSession)
    const sessionId = requireText(body.sessionId, '会话标识不能为空。')
    const beforeSessionId = optionalText(body.beforeSessionId)
    await writeJson(
      response,
      200,
      ctx.wrapResponse(
        await ctx.dsh.call('workspace/insertSessionBefore', {
          request: {
            workspaceId,
            sessionId,
            ...(beforeSessionId === undefined ? {} : { beforeSessionId }),
          },
        }),
      ),
    )
    return true
  }
  return false
}
