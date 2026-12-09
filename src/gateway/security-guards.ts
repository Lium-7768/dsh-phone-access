/**
 * Permission, workspace boundary, and symlink-aware file path confinement guards.
 *
 * When the desktop owner has not enabled `allowFullAccess`, paired mobile devices
 * cannot escalate to `danger-full-access`, create workspaces outside desktop-registered
 * roots, or read files that escape the workspace via `..` or filesystem symlinks.
 *
 * @module dsh-phone-access/gateway/security-guards
 */
import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute as isNodeAbsolute, relative, resolve } from 'node:path'
import { GatewayHttpError } from './gateway-errors.ts'

/** Presets a paired phone may choose while `allowFullAccess` is off. */
export const PHONE_SAFE_PERMISSIONS = new Set(['read-only', 'workspace-write'])

/** Rejection message when a phone attempts to select `danger-full-access`. */
export const FULL_ACCESS_DENIED =
  '桌面端没有允许手机开启「完全访问」。如需使用，请在桌面端「设置 → 手机访问 → 连接方式」里打开「允许手机提升权限」。'

/** Rejection message when a phone targets a directory outside registered workspaces. */
export const DIRECTORY_DENIED =
  '手机只能在已有工作区里新建会话。如需使用其他目录，请先在桌面端添加工作区，或在「手机访问」里打开「允许手机提升权限」。'

/** Rejection message when a phone edits preset definitions directly. */
export const AGENT_PRESET_DENIED =
  '手机只能切换默认 Agent 模式，不能修改预设内容。如需修改，请在桌面端操作，或在「手机访问」里打开「允许手机提升权限」。'

const DIRECTORY_KEYS = new Set(['cwd', 'path', 'directory', 'workingDirectory', 'workspacePath'])

/**Settings namespaces writable from the mobile settings UI. */
export const MOBILE_WRITABLE_SETTINGS = new Set([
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

/** Drop trailing path separators while preserving a lone root separator. */
export function trimTrailingSeparators(path: string): string {
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  return trimmed === '' ? path.trim().slice(0, 1) : trimmed
}

/** Lexical check whether `candidatePath` equals or sits inside `rootPath`. */
export function isSubpathOrEqual(rootPath: string, candidatePath: string): boolean {
  const root = trimTrailingSeparators(rootPath)
  const candidate = trimTrailingSeparators(candidatePath)
  if (candidate === root) return true
  return candidate.startsWith(`${root}/`) || candidate.startsWith(`${root}\\`)
}

/** Match DSH temporary tool-output spill files (`.../dsh-spill-<id>/session-<id>/<file>`). */
export function isSpillFilePath(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/g, '/')
  if (normalized.includes('/..')) return false
  return /(?:^|\/)dsh-spill-[A-Za-z0-9_-]+\/session-[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/.test(normalized)
}

/** Collect every string inside a decoded JSON value depth-first. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(stringsIn)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringsIn)
  return []
}

/** Check whether `candidate` matches one of the desktop workspace root paths. */
export function isWorkspacePath(workspacePaths: readonly string[], candidate: string): boolean {
  const normalized = trimTrailingSeparators(candidate)
  return workspacePaths.some(root => trimTrailingSeparators(root) === normalized)
}

/** Guard writes to `permission` and `agent-presets` settings when full access is off. */
export function guardPermissionSetting(allowFullAccess: boolean, ns: string, change: unknown): void {
  if (allowFullAccess) return
  if (ns !== 'permission' && ns !== 'agent-presets') return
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

/** Guard schedule/task targets from choosing unknown directories or `danger-full-access`. */
export function guardDelegatedReach(allowFullAccess: boolean, workspacePaths: readonly string[], value: unknown): void {
  if (value === undefined || allowFullAccess) return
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
        if (typeof child !== 'string' || !isWorkspacePath(workspacePaths, child))
          throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
      }
      visit(child)
    }
  }
  visit(value)
}

/** Guard `/permission <preset>` slash commands inside prompts, queues, and scheduled tasks. */
export function guardPermissionCommand(allowFullAccess: boolean, value: unknown): void {
  if (allowFullAccess) return
  for (const text of stringsIn(value)) {
    for (const match of text.matchAll(/(?:^|\n)[ \t]*\/permission\b[ \t]*(\S*)/gi)) {
      const preset = (match[1] ?? '').toLowerCase()
      if (preset !== '' && !PHONE_SAFE_PERMISSIONS.has(preset))
        throw new GatewayHttpError('bad-request', FULL_ACCESS_DENIED)
    }
  }
}

/**
 * Resolve the deepest existing ancestor of `targetPath` via `fs.realpath` so symlinks
 * inside a workspace cannot escape outside the workspace root.
 */
async function resolveCanonicalPath(targetPath: string): Promise<string | undefined> {
  let current = resolve(targetPath)
  const tailSegments: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const realBase = await realpath(current)
      return tailSegments.length === 0 ? realBase : resolve(realBase, ...tailSegments.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
      const parent = dirname(current)
      if (parent === current) return undefined
      tailSegments.push(current.slice(parent.length).replace(/^[\\/]+/, ''))
      current = parent
    }
  }
  return undefined
}

async function isCanonicalSubpath(rootPath: string, candidatePath: string): Promise<boolean> {
  if (!isNodeAbsolute(rootPath) || !isNodeAbsolute(candidatePath)) {
    return isSubpathOrEqual(rootPath, candidatePath)
  }
  const [realRoot, realCandidate] = await Promise.all([
    resolveCanonicalPath(rootPath),
    resolveCanonicalPath(candidatePath),
  ])
  if (realRoot === undefined || realCandidate === undefined) {
    // In synthetic tests where workspace paths do not exist on disk, fall back to lexical confinement.
    return isSubpathOrEqual(rootPath, candidatePath)
  }
  const rel = relative(realRoot, realCandidate)
  return rel === '' || (!rel.startsWith('..') && !isNodeAbsolute(rel))
}

/**
 * Confine mobile file reads/downloads to registered desktop workspaces, the active
 * Session directory, or DSH spill output files, rejecting both `..` traversal and
 * filesystem symlink escapes.
 *
 * @param options - Confinement inputs for the requested file read.
 */
export async function guardSessionFileRead(options: {
  allowFullAccess: boolean
  rawPath: string
  workspacePaths: readonly string[]
  resolveSessionDir: () => Promise<string | undefined>
}): Promise<void> {
  if (options.allowFullAccess) return
  const trimmed = options.rawPath.trim()
  if (trimmed === '') throw new GatewayHttpError('bad-request', '文件路径不能为空。')
  const segments = trimmed.split(/[\\/]+/)
  if (segments.includes('..')) {
    throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
  }
  const isAbsolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed)
  if (!isAbsolute) {
    // Resolve relative paths against the session directory when known to block symlink escapes.
    const sessionDir = await options.resolveSessionDir()
    if (sessionDir !== undefined && isNodeAbsolute(sessionDir)) {
      const candidate = resolve(sessionDir, trimmed)
      const allowedRoots = [sessionDir, ...options.workspacePaths]
      for (const root of allowedRoots) {
        if (await isCanonicalSubpath(root, candidate)) return
      }
      throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
    }
    return
  }
  if (isSpillFilePath(trimmed)) {
    const realCandidate = await resolveCanonicalPath(trimmed)
    if (realCandidate !== undefined && !isSpillFilePath(realCandidate)) {
      throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
    }
    return
  }
  for (const workspaceRoot of options.workspacePaths) {
    if (await isCanonicalSubpath(workspaceRoot, trimmed)) return
  }
  const sessionDir = await options.resolveSessionDir()
  if (sessionDir !== undefined && (await isCanonicalSubpath(sessionDir, trimmed))) return
  throw new GatewayHttpError('bad-request', DIRECTORY_DENIED)
}

/** Infer an HTTP MIME type from a file extension for mobile previews and shares. */
export function guessFileMediaType(filePath: string): string {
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
