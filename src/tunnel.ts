/**
 * Cloudflare quick tunnel in front of the front listener.
 *
 * A quick tunnel needs no account and no DNS: cloudflared opens an outbound
 * connection and prints one `https://<random>.trycloudflare.com` address. The
 * address changes every start, which is why the plugin publishes it instead of
 * the user configuring it.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Where versions up to 0.1.12 downloaded a binary; still used when it is the only copy. */
const CACHE_PATH = join(homedir(), '.dsh', 'mobile-bridge', 'cloudflared')

/** Install locations a desktop app's trimmed PATH often misses. */
const COMMON_LOCATIONS = ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared']

/** What the settings page shows when no binary exists. */
export const CLOUDFLARED_MISSING =
  '未找到 cloudflared。请先安装（macOS：brew install cloudflared；其他系统见 Cloudflare 官方文档），再点「重新连接隧道」。'

/** Official quick-tunnel host pattern. */
const PUBLIC_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/

/** How many trailing cloudflared lines a failure report keeps. */
const TAIL_LINES = 6

/**
 * Keeps the last few lines cloudflared printed.
 *
 * A tunnel can fail before it ever reports an address — a proxy that drops the
 * edge connection, a tunnel that no longer exists in the account, a blocked REST
 * call. The message that says which one is in cloudflared's own output, so the
 * thrown error carries it instead of a generic timeout.
 */
class OutputTail {
  readonly #lines: string[] = []

  /** @param chunk - One stdout or stderr chunk. */
  push(chunk: Buffer): void {
    for (const line of chunk.toString('utf8').split('\n')) {
      const trimmed = line.trim()
      // Timestamped INFO noise says nothing a reader needs; keep the diagnosis.
      if (trimmed === '' || /^\d{4}-\d{2}-\d{2}T\S+ INF /.test(trimmed)) continue
      this.#lines.push(trimmed)
      if (this.#lines.length > TAIL_LINES) this.#lines.shift()
    }
  }

  /** @returns The retained lines, joined for one error message. */
  get summary(): string {
    return this.#lines.length === 0 ? '' : ` (cloudflared: ${this.#lines.join(' | ')})`
  }
}

/** A running tunnel. */
export interface TunnelHandle {
  /** Public base URL, once cloudflared reported it. */
  publicUrl: string
  /** Whether cloudflared is still running; false once it exited for any reason. */
  isRunning: () => boolean
  /** Stop the tunnel. */
  stop: () => void
}

/**
 * Wrap a cloudflared process that already reported its address.
 *
 * A tunnel that dies later (the edge dropped it, the machine slept, the process was
 * killed) reports it through `onExit`, so the owner can bring a new one up instead
 * of advertising an address that no longer answers.
 *
 * @param child - The running cloudflared process.
 * @param publicUrl - Address it serves.
 * @param tail - Its recent output, for the exit message.
 * @param onExit - Called once when it exits without being asked to.
 * @returns The handle.
 */
function runningTunnel(
  child: ChildProcess,
  publicUrl: string,
  tail: OutputTail,
  onExit: ((message: string) => void) | undefined,
): TunnelHandle {
  let running = child.exitCode === null && child.signalCode === null
  let stopping = false
  child.once('exit', code => {
    running = false
    if (!stopping) onExit?.(`cloudflared exited with ${String(code)}${tail.summary}`)
  })
  return {
    publicUrl,
    isRunning: () => running,
    stop: () => {
      stopping = true
      child.kill('SIGTERM')
    },
  }
}

/**
 * Find an installed cloudflared binary.
 *
 * Nothing is downloaded: an unpinned, unverified download would run whatever the
 * release URL served at that moment, with the desktop user's rights. The owner
 * installs cloudflared through a package manager that verifies it.
 *
 * @param log - Reports progress and failures.
 * @returns The binary path, or `undefined` when it cannot be provided.
 */
export function resolveCloudflared(log: (message: string) => void): string | undefined {
  const windows = process.platform === 'win32'
  const lookup = windows
    ? spawnSync('where', ['cloudflared'], { encoding: 'utf8' })
    : spawnSync('/bin/sh', ['-c', 'command -v cloudflared'], { encoding: 'utf8' })
  const found = lookup.status === 0 ? lookup.stdout.split(/\r?\n/)[0]?.trim() : undefined
  if (found !== undefined && found !== '') return found
  if (!windows) for (const candidate of COMMON_LOCATIONS) if (existsSync(candidate)) return candidate
  if (existsSync(CACHE_PATH)) {
    log('using the cloudflared an earlier version downloaded; install it with a package manager to keep it updated')
    return CACHE_PATH
  }
  log('cloudflared is not installed')
  return undefined
}

/**
 * Start a quick tunnel to one local port and wait for its public address.
 *
 * @param options - Local port, log sink, and how long to wait for the address.
 * @returns The running tunnel.
 * @throws {Error} When cloudflared exits or never reports an address.
 */
export async function startTunnel(options: {
  port: number
  log: (message: string) => void
  timeoutMs?: number
  /** Called when the tunnel exits after it came up. */
  onExit?: (message: string) => void
}): Promise<TunnelHandle> {
  const binary = resolveCloudflared(options.log)
  if (binary === undefined) throw new Error(CLOUDFLARED_MISSING)
  const child: ChildProcess = spawn(
    binary,
    ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${options.port}`],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const tail = new OutputTail()
  const publicUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`cloudflared did not report an address in time${tail.summary}`)),
      options.timeoutMs ?? 60_000,
    )
    const scan = (chunk: Buffer): void => {
      tail.push(chunk)
      const match = PUBLIC_URL.exec(chunk.toString('utf8'))
      if (match === null) return
      clearTimeout(timer)
      resolve(match[0])
    }
    child.stdout?.on('data', scan)
    child.stderr?.on('data', scan)
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`cloudflared exited with ${String(code)}${tail.summary}`))
    })
  }).catch(error => {
    child.kill('SIGTERM')
    throw error
  })
  return runningTunnel(child, publicUrl, tail, options.onExit)
}

/** A named tunnel, bound to a hostname in the account instead of a random one. */
export interface NamedTunnelOptions {
  /** Tunnel name or id created by `cloudflared tunnel create`. */
  name: string
  /** Public hostname routed to this tunnel. */
  hostname: string
  /** Local port the tunnel forwards to. */
  port: number
  /** Reports progress and failures. */
  log: (message: string) => void
  /** How long to wait for the first registered connection. */
  timeoutMs?: number
  /** Called when the tunnel exits after it came up. */
  onExit?: (message: string) => void
}

/**
 * Start a named tunnel whose hostname never changes.
 *
 * A quick tunnel prints a fresh `trycloudflare.com` address on every start, which
 * makes a saved address useless. A named tunnel is created once in the account and
 * routed to one hostname, so the phone keeps working across restarts.
 *
 * @param options - Tunnel name, hostname, and local port.
 * @returns The running tunnel with its stable public address.
 * @throws {Error} When cloudflared exits or never connects.
 */
export async function startNamedTunnel(options: NamedTunnelOptions): Promise<TunnelHandle> {
  // The name is a cloudflared argument; a leading `-` would turn it into a flag.
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(options.name)) throw new Error('隧道名称无效。')
  // The hostname becomes the address the phone pairs with; without it the QR would
  // carry `https://` and nothing else.
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i.test(options.hostname))
    throw new Error('命名隧道需要填写已绑定的域名（例如 phone.example.com）。')
  const binary = resolveCloudflared(options.log)
  if (binary === undefined) throw new Error(CLOUDFLARED_MISSING)
  const child: ChildProcess = spawn(
    binary,
    ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${options.port}`, 'run', options.name],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const tail = new OutputTail()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`named tunnel did not connect in time${tail.summary}`)),
      options.timeoutMs ?? 60_000,
    )
    const settle = (error?: Error): void => {
      clearTimeout(timer)
      if (error === undefined) resolve()
      else reject(error)
    }
    // cloudflared logs `Registered tunnel connection` once an edge accepts it.
    const scan = (chunk: Buffer): void => {
      tail.push(chunk)
      if (chunk.toString('utf8').includes('Registered tunnel connection')) settle()
    }
    child.stdout?.on('data', scan)
    child.stderr?.on('data', scan)
    child.once('exit', code => settle(new Error(`cloudflared exited with ${String(code)}${tail.summary}`)))
  }).catch(error => {
    child.kill('SIGTERM')
    throw error
  })
  return runningTunnel(child, `https://${options.hostname}`, tail, options.onExit)
}
