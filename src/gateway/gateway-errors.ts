/**
 * Structured HTTP errors and upstream fault translation for the mobile gateway.
 *
 * @module dsh-phone-access/gateway/gateway-errors
 */
import { DshLoopbackError } from './dsh-loopback-client.ts'
import type { MobileGatewayError } from './types.ts'

/** Domain error raised by mobile gateway route validators and security guards. */
export class GatewayHttpError extends Error {
  readonly code: MobileGatewayError['code']

  constructor(code: MobileGatewayError['code'], message: string) {
    super(message)
    this.code = code
  }
}

/**
 * Translate any caught error into a wire-safe mobile gateway error payload.
 *
 * @param error - Caught exception.
 * @returns Structured mobile error code and localized message.
 */
export function toGatewayError(error: unknown): MobileGatewayError {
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
