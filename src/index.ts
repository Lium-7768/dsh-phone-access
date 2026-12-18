/**
 * Mobile bridge: lets the native DeepSeek Harness client reach this desktop over
 * the public internet with an address and a password.
 *
 * Three parts, each owned here rather than in the upstream gateway:
 *
 * - the gateway itself, which projects sessions over the loopback wire protocol;
 * - a front listener that answers the password sign-in and forwards the rest;
 * - a Cloudflare quick tunnel that gives the front a public address.
 *
 * The gateway keeps listening on loopback, and the device registry is persisted so
 * a desktop restart does not invalidate every paired phone.
 *
 * @module dsh-phone-access
 */
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
// Declaration merge for `ctx.webServer` and `ctx.connection`.
import './host-context.ts'
import { MobileGateway } from './gateway/mobile-gateway.ts'

import { startFront, type FrontHandle } from './front.ts'
import { exchangeLaunchToken } from './launch-token.ts'
import { createLaunchTokenSource } from './launch-token-source.ts'
import { createLoopbackPeerAuth } from './loopback-peer-auth.ts'
import { writePrivateFileSync } from './private-file.ts'
import { AuthRateLimit, PasswordStore } from './password.ts'
import { PersistentDeviceRegistry } from './persistent-registry.ts'
import { BRIDGE_RPC_CHANNEL, handleSettingsRpc, type Result } from './settings-rpc.ts'
import { readSettings, writeSettings, type BridgeSettings, type TunnelMode } from './settings.ts'
import { startNamedTunnel, startTunnel, type TunnelHandle } from './tunnel.ts'

/** Largest request body the settings route accepts; the section posts small JSON. */
const MAX_BRIDGE_BODY_BYTES = 1024 * 1024

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-phone-access'

/** Longest a legacy boot (without in-process Peer registration) waits for an entry-URL announcement. */
const LEGACY_LAUNCH_TOKEN_WAIT_MS = 5_000

/** Configuration accepted from `cordis.patch.yml`. */
export interface Config {
  /** Whether the bridge runs at all. */
  enabled?: boolean
  /** Port the front listener binds on loopback; `0` picks a free one. */
  port?: number
  /**
   * Tunnel mode.
   *
   * `quick` prints a fresh `trycloudflare.com` address on every start, so a saved
   * address stops working after a restart. `named` uses a tunnel created once in
   * the account, whose hostname never changes. `off` keeps the front on loopback
   * with no public address, and `true` is the legacy switch for `quick`.
   */
  tunnel?: boolean | 'quick' | 'named' | 'off'
  /** Tunnel name created by `cloudflared tunnel create`, for `named` mode. */
  tunnelName?: string
  /** Public hostname routed to the named tunnel, for `named` mode. */
  hostname?: string
  /**
   * File holding a public address published by something outside this plugin.
   *
   * The Cloudflare tunnel needs an outbound edge connection this host cannot make,
   * so a reverse SSH tunnel keeps the public address instead. It reconnects with a
   * new hostname, so the address is read on every status call and the pairing QR
   * always carries the one that is live now.
   */
  publicUrlFile?: string
  /** Where the password and device list live. */
  dataDir?: string
  /**
   * Accept phones on the local network.
   *
   * The front listener binds loopback for the tunnel; a phone on the same Wi-Fi
   * needs a routable address instead, so this binds it to every interface and
   * the QR payload carries `http://<lan-address>:<port>`.
   */
  lan?: boolean
  /**
   * Let a paired phone choose 完全访问, start a session outside the existing
   * workspaces, or add a workspace. Off unless the owner turns it on.
   */
  allowFullAccess?: boolean
}

/** Live bridge state the Settings section reads, set once boot completes. */
interface SettingsSectionState {
  publicUrl: () => string | null
  /** Routable LAN origin, present only when the front listens beyond loopback. */
  lanUrl: () => string | null
  hostname: () => string | null
  password: PasswordStore
  devices: PersistentDeviceRegistry
  tunnelRunning: () => boolean
  tunnelConnected: () => boolean
  /** Why the last tunnel attempt failed, or null when it succeeded. */
  tunnelError: () => string | null
  frontPort: number
  /** Issues the one-time secret a scanned QR carries. */
  createPairing: (label: string) => { pairingId: string; pairingSecret: string; expiresAt: string }
  /** Starts the tunnel again, replacing a dead one. */
  restartTunnel: () => Promise<void>
  /** Choices currently in effect. */
  settings: () => BridgeSettings
  /** Stores and applies new choices. */
  applySettings: (next: BridgeSettings) => Promise<void>
  /** Ends the live streams of phones whose credential was revoked. */
  disconnectDevices: () => void
}

/** Resolved settings. */
interface ResolvedConfig {
  enabled: boolean
  port: number
  tunnel: boolean | 'quick' | 'named' | 'off'
  tunnelName: string
  hostname: string
  dataDir: string
  lan: boolean
  publicUrlFile: string
  /** Packaged tunnel mode, used until the section saves a choice. */
  tunnelMode: TunnelMode
  /** Packaged permission-raise switch, used until the section saves a choice. */
  allowFullAccess: boolean
}

/**
 * Apply the configuration defaults.
 *
 * @param raw - Configuration from `cordis.patch.yml`.
 * @returns Settings with every field present.
 */
function resolveConfig(raw: Config): ResolvedConfig {
  return {
    enabled: raw.enabled ?? true,
    port: raw.port ?? 0,
    tunnel: raw.tunnel ?? 'off',
    tunnelName: raw.tunnelName ?? '',
    hostname: raw.hostname ?? '',
    lan: raw.lan ?? false,
    publicUrlFile: raw.publicUrlFile ?? '',
    // No public address until the owner asks for one. `tunnel: true` is the legacy
    // on-switch and means a quick tunnel; only the three named modes reach the
    // settings surface.
    tunnelMode:
      raw.tunnel === 'named' || raw.tunnel === 'quick' || raw.tunnel === 'off'
        ? raw.tunnel
        : raw.tunnel === true
          ? 'quick'
          : 'off',
    allowFullAccess: raw.allowFullAccess === true,
    // An empty string in cordis.patch.yml means "use the default", not "write to
    // the current directory": mkdirSync('') throws.
    dataDir:
      raw.dataDir !== undefined && raw.dataDir.trim() !== '' ? raw.dataDir : join(homedir(), '.dsh', 'mobile-bridge'),
  }
}

/**
 * Register the bridge.
 *
 * @param ctx - The plugin context.
 * @param raw - Configuration from `cordis.patch.yml`.
 */
export function apply(ctx: Context, raw: Config = {}): void {
  const cfg = resolveConfig(raw)
  if (!cfg.enabled) return
  const log = (message: string): void => {
    ctx.logger?.info?.(`mobile-bridge: ${message}`)
  }
  const warn = (message: string): void => {
    ctx.logger?.warn?.(`mobile-bridge: ${message}`)
  }

  // `/api` and `/api/remote.mux` admit only an authenticated owner Peer. Register an
  // ephemeral loopback credential + owner Peer directly when `connection.createPeer` and
  // `connection.authentication.register` are present; fall back to launch-token exchange
  // only on older host builds.
  ctx.inject(['connection', 'webServer'], hostCtx => {
    const origin = hostCtx.webServer.getOrigin()
    let settingsSectionState: SettingsSectionState | undefined
    let fiberDisposed = false
    let activeTeardown: (() => Promise<void>) | undefined
    const directAuth = createLoopbackPeerAuth(hostCtx)
    const launchTokens = directAuth === undefined ? createLaunchTokenSource(hostCtx) : undefined

    hostCtx.effect(() => async () => {
      fiberDisposed = true
      settingsSectionState = undefined
      if (activeTeardown !== undefined) {
        const stop = activeTeardown
        activeTeardown = undefined
        await stop()
      }
    })

    void boot(origin).catch((error: unknown) => {
      if (!fiberDisposed) warn(error instanceof Error ? error.message : String(error))
    })

    // A channel of this plugin's own. The shared `/api` channel takes exactly one
    // interceptor and the gateway already owns it, while `connection.rpc.handle`
    // routes through the connection service's context and so cannot reach
    // `webServer`. Registering the route directly applies the same admission the
    // `/api` route does.
    hostCtx.effect(
      () =>
        hostCtx.webServer.register({
          kind: 'prefix',
          path: BRIDGE_RPC_CHANNEL,
          // The webserver admits the request before the handler runs from rc.3 on; the
          // hand-written `requestRejection` call this replaced no longer exists.
          auth: 'required',
          handler: async (req, res) => {
            const request = await readBridgeRequest(req)
            if (request === undefined) {
              writeBridgeResponse(res, 'invalid-request', {
                ok: false,
                error: { code: 'invalid-request', message: '请求格式无效。', details: {} },
              })
              return
            }
            writeBridgeResponse(res, request.rpcId, await bridgeRpc(request.method, request.payload))
          },
        }),
      'mobile-bridge: settings route',
    )

    /**
     * Answer one `bridge.*` endpoint on the shared channel.
     *
     * @param endpoint - the endpoint the section asked for.
     * @param payload - the endpoint's arguments.
     * @returns the section's result envelope.
     */
    async function bridgeRpc(endpoint: string, payload: unknown): Promise<Result> {
      const state = settingsSectionState
      if (state === undefined) {
        return { ok: false, error: { code: 'starting', message: '手机访问尚未启动完成。' } }
      }
      return handleSettingsRpc(
        {
          status: () => ({
            publicUrl: state.publicUrl(),
            lanUrl: state.lanUrl(),
            hostname: state.hostname(),
            tunnelRunning: state.tunnelRunning(),
            tunnelConnected: state.tunnelConnected(),
            frontPort: state.frontPort,
            tunnelError: state.tunnelError(),
            settings: state.settings(),
            devices: state.devices
              .list()
              .filter(device => device.revokedAt === undefined)
              .map(device => ({
                deviceId: device.deviceId,
                label: device.label,
                createdAt: device.createdAt,
              })),
          }),
          password: state.password,
          devices: state.devices,
          createPairing: label => state.createPairing(label),
          restartTunnel: state.restartTunnel,
          settings: state.settings,
          applySettings: state.applySettings,
          disconnectDevices: state.disconnectDevices,
          log: message => log(message),
        },
        endpoint,
        payload,
      )
    }

    /**
     * Start the gateway, the front, and the tunnel, then publish the result.
     *
     * @param hostOrigin - Loopback origin of the running host.
     * @param connection - Host connection service, which mints the launch token.
     */
    /**
     * Exchange the launch token for the cookie `/api` accepts.
     *
     * The host announces its entry URLs once per process, and that announcement may land
     * after this plugin boots, so the exchange waits briefly for the token rather than
     * failing a start that would have worked a moment later.
     *
     * @param hostOrigin - Loopback origin of the running host.
     * @returns The cookie header value, or undefined when the host set none.
     */
    async function obtainLegacyCookie(hostOrigin: string, waitMs: number): Promise<string | undefined> {
      const deadline = Date.now() + waitMs
      while (
        !fiberDisposed &&
        launchTokens !== undefined &&
        launchTokens.current() === undefined &&
        Date.now() < deadline
      ) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 50)
          timer.unref?.()
        })
      }
      if (fiberDisposed) return undefined
      const authenticatedUrl =
        launchTokens?.current() !== undefined
          ? launchTokens.authenticatedUrl(hostOrigin)
          : hostCtx.connection.authentication?.authenticatedUrl?.(hostOrigin)
      if (authenticatedUrl === undefined) {
        if (waitMs > 0) warn('the host has not announced its launch token; /api calls will be rejected')
        return undefined
      }
      try {
        return await exchangeLaunchToken(authenticatedUrl)
      } catch (error) {
        warn(`cookie exchange failed: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

    async function boot(hostOrigin: string): Promise<void> {
      // The directory holds the password and device hashes: owner-only, including a
      // directory an older build created with the default mode.
      mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 })
      try {
        chmodSync(cfg.dataDir, 0o700)
      } catch {
        // A directory the user chose and owns elsewhere may refuse; its files stay 0600.
      }
      const password = new PasswordStore(join(cfg.dataDir, 'password'))
      const devices = new PersistentDeviceRegistry(join(cfg.dataDir, 'devices.json'))
      const cookie =
        directAuth !== undefined ? directAuth.cookie : await obtainLegacyCookie(hostOrigin, LEGACY_LAUNCH_TOKEN_WAIT_MS)
      if (cookie === undefined) warn('could not obtain a loopback cookie; /api calls will be rejected')
      // When using direct in-process Peer auth, all streams reuse the same owner Peer;
      // only legacy `/connect` cookies need a fresh cookie per stream.
      const mintCookie =
        directAuth !== undefined
          ? undefined
          : async (): Promise<string | undefined> => {
              try {
                return await obtainLegacyCookie(hostOrigin, 0)
              } catch {
                return undefined
              }
            }
      // A choice saved from the section wins over the packaged config, so a reader
      // who cannot edit cordis.patch.yml can still decide what the phone reaches.
      const settingsPath = join(cfg.dataDir, 'settings.json')
      let settings: BridgeSettings = readSettings(settingsPath, {
        lan: cfg.lan,
        tunnel: cfg.tunnelMode,
        tunnelName: cfg.tunnelName,
        hostname: cfg.hostname,
        allowFullAccess: cfg.allowFullAccess,
      })
      const gateway = new MobileGateway({
        dshUrl: hostOrigin,
        devices,
        cookie,
        cookieProvider: mintCookie,
        allowFullAccess: () => settings.allowFullAccess,
      })
      const { url: gatewayUrl } = await gateway.start()
      if (fiberDisposed) {
        await gateway.stop()
        return
      }
      log(`gateway listening at ${gatewayUrl}`)

      const hostFor = (lan: boolean): string => (lan ? '0.0.0.0' : '127.0.0.1')
      const listenHost = (): string => hostFor(settings.lan)
      // Shared across rebinds so a LAN toggle does not reset a guesser's lock.
      const authLimit = new AuthRateLimit()
      // An external tunnel's headers are unknown, so only Cloudflare's own is trusted.
      const forwardedFor = cfg.publicUrlFile === '' ? 'cloudflare' : 'proxy'
      const openFront = (port: number, host: string): Promise<FrontHandle> =>
        startFront({
          gatewayUrl,
          devices,
          password,
          port,
          host,
          limit: authLimit,
          forwardedFor,
          log: message => log(message),
        })
      let front: FrontHandle
      try {
        front = await openFront(cfg.port, listenHost())
      } catch (error) {
        await gateway.stop()
        throw error
      }
      if (fiberDisposed) {
        await Promise.allSettled([front.close(), gateway.stop()])
        return
      }
      let lanAddress = settings.lan ? pickLanAddress() : null
      log(`front listening on ${listenHost()}:${String(front.port)}`)

      /**
       * Rebind the front listener without changing its port.
       *
       * A listener cannot widen its own bind, so a LAN toggle closes the socket and
       * opens a new one on the same port. The tunnel is reattached to the new port
       * because its forward is fixed to the old one.
       */
      const rebindFront = async (lan: boolean): Promise<void> => {
        const previous = front.port
        const previousHost = listenHost()
        const nextHost = hostFor(lan)
        await front.close()
        try {
          front = await openFront(previous, nextHost)
        } catch (error) {
          // Put the old listener back so the phones already paired keep working; the
          // caller leaves the saved choice unchanged.
          try {
            front = await openFront(previous, previousHost)
          } catch (restoreError) {
            warn(
              `front could not be restored on ${previousHost}:${String(previous)}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
            )
          }
          const reason = error instanceof Error ? error.message : String(error)
          throw new Error(`无法在端口 ${String(previous)} 上切换监听地址（${reason}），已保留原来的设置。`)
        }
        lanAddress = lan ? pickLanAddress() : null
        log(`front rebound to ${nextHost}:${String(front.port)}`)
      }

      // Publish the section state before the tunnel: the LAN address and the
      // pairing endpoint do not depend on it, and a reader who opens Settings must
      // not meet "still starting" while cloudflared waits on a dead edge.
      let tunnel: TunnelHandle | undefined
      let tunnelError: string | null = null
      /**
       * Bumped whenever the wanted tunnel changes. A start that finishes under an
       * older generation was asked for something no longer wanted and is stopped.
       */
      let tunnelGeneration = 0
      /** Generation of the start in flight, if any. */
      let tunnelStarting: number | undefined
      /** Set when the plugin stops, so a late retry or start does not leave cloudflared behind. */
      let tunnelExitRetry: ReturnType<typeof setTimeout> | undefined
      /** The tunnel currently serving, or undefined when it never started or has exited. */
      const liveTunnel = (): TunnelHandle | undefined => (tunnel?.isRunning() === true ? tunnel : undefined)

      /**
       * Address published by the reverse tunnel that lives outside this plugin.
       *
       * Read on every call rather than cached: the tunnel reconnects with a new
       * hostname, and a cached value would hand the phone an address that is gone.
       *
       * @returns The current address, or null when the file is absent or empty.
       */
      const externalPublicUrl = (): string | null => {
        if (cfg.publicUrlFile === '') return null
        try {
          const value = readFileSync(cfg.publicUrlFile, 'utf8').trim()
          // The phone refuses public plain http, so an http address here would only
          // produce a QR code that cannot pair.
          return /^https:\/\/[^\s/]+/.test(value) ? value : null
        } catch {
          return null
        }
      }

      const publishStatus = (): void => {
        const status = {
          publicUrl: liveTunnel()?.publicUrl ?? externalPublicUrl(),
          lanUrl: lanAddress === null ? null : `http://${lanAddress}:${String(front.port)}`,
          frontPort: front.port,
          tunnelError,
          updatedAt: new Date().toISOString(),
        }
        // The password is not written here: the settings page reads it on demand, and
        // a status file is the kind of thing that ends up in a bug report.
        const statusPath = join(cfg.dataDir, 'status.json')
        writePrivateFileSync(statusPath, JSON.stringify(status, null, 2))
      }

      /**
       * Start the tunnel, or replace a dead one.
       *
       * Called at boot, from the settings section's retry control, and by the
       * background schedule. Re-entrant calls are ignored, so a reader pressing
       * retry twice cannot spawn two cloudflared processes.
       */
      const connectTunnel = async (): Promise<void> => {
        if (settings.tunnel === 'off' || fiberDisposed) return
        const generation = tunnelGeneration
        if (tunnelStarting === generation) return
        tunnelStarting = generation
        try {
          // The edge registration retries several connections; a healthy start took
          // about 40 seconds here. The attempt runs in the background, so a slow
          // success costs nothing but a late address.
          const timeoutMs = 90_000
          let started: TunnelHandle | undefined
          // A tunnel that dies after it came up is dropped and replaced, so the QR
          // never carries an address that stopped answering.
          const onExit = (message: string): void => {
            if (started === undefined || tunnel !== started) return
            tunnel = undefined
            tunnelError = message
            warn(`tunnel stopped: ${message}`)
            publishStatus()
            if (fiberDisposed) return
            if (tunnelExitRetry !== undefined) clearTimeout(tunnelExitRetry)
            tunnelExitRetry = setTimeout(() => {
              tunnelExitRetry = undefined
              void connectTunnel()
            }, 5_000)
            tunnelExitRetry.unref?.()
          }
          started =
            settings.tunnel === 'named'
              ? await startNamedTunnel({
                  name: settings.tunnelName,
                  hostname: settings.hostname,
                  port: front.port,
                  log,
                  timeoutMs,
                  onExit,
                })
              : await startTunnel({ port: front.port, log, timeoutMs, onExit })
          if (generation !== tunnelGeneration || fiberDisposed) {
            // The owner changed or disabled the tunnel while this one was starting.
            started.stop()
            return
          }
          tunnel?.stop()
          tunnel = started
          tunnelError = null
          log(`public address ${started.publicUrl}`)
        } catch (error) {
          if (generation === tunnelGeneration) {
            tunnelError = error instanceof Error ? error.message : String(error)
            warn(`tunnel unavailable: ${tunnelError}`)
          }
        } finally {
          if (tunnelStarting === generation) tunnelStarting = undefined
          publishStatus()
        }
      }

      /**
       * Apply choices saved from the section.
       *
       * Rebinds the front when LAN access changes, then restarts the tunnel when
       * its mode changed. Both steps log their own outcome; a failure leaves the
       * previous listener or tunnel in place so the page keeps working.
       *
       * @param next - Choices to store and apply.
       */
      const applySettings = async (next: BridgeSettings): Promise<void> => {
        const lanChanged = next.lan !== settings.lan
        const tunnelChanged =
          next.tunnel !== settings.tunnel ||
          next.tunnelName !== settings.tunnelName ||
          next.hostname !== settings.hostname
        if (lanChanged) {
          // Rebind before saving: a port that cannot be rebound leaves both the
          // listener and the stored choice as they were, and the error reaches the page.
          await rebindFront(next.lan)
          // The tunnel forwards to a fixed port, so a rebind keeps it valid.
        }
        settings = next
        writeSettings(settingsPath, settings)
        if (tunnelChanged) {
          tunnelGeneration += 1
          tunnel?.stop()
          tunnel = undefined
          tunnelError = null
          if (settings.tunnel === 'off') {
            log('public tunnel disabled from the settings section')
          } else {
            await connectTunnel()
          }
        }
        publishStatus()
      }

      settingsSectionState = {
        publicUrl: () => liveTunnel()?.publicUrl ?? externalPublicUrl(),
        lanUrl: () => (lanAddress === null ? null : `http://${lanAddress}:${String(front.port)}`),
        hostname: () => (settings.hostname === '' ? null : settings.hostname),
        password,
        devices,
        // Running covers a start still waiting on the edge; connected means it serves now.
        tunnelRunning: () => tunnelStarting !== undefined || liveTunnel() !== undefined,
        tunnelConnected: () => liveTunnel() !== undefined,
        tunnelError: () => tunnelError,
        settings: () => settings,
        frontPort: front.port,
        createPairing: label => gateway.createPairing(label),
        restartTunnel: connectTunnel,
        applySettings,
        disconnectDevices: () => gateway.disconnectInactiveDevices(),
      }

      publishStatus()
      void connectTunnel()
      // A blocked edge usually clears on its own. Keep trying in the background so
      // a transient failure does not require restarting the whole application.
      const tunnelRetry = setInterval(() => {
        if (liveTunnel() === undefined && tunnelStarting === undefined) void connectTunnel()
      }, 120_000)
      tunnelRetry.unref?.()

      activeTeardown = async (): Promise<void> => {
        tunnelGeneration += 1
        clearInterval(tunnelRetry)
        if (tunnelExitRetry !== undefined) {
          clearTimeout(tunnelExitRetry)
          tunnelExitRetry = undefined
        }
        tunnel?.stop()
        tunnel = undefined
        await Promise.allSettled([front.close(), gateway.stop()])
      }
      if (fiberDisposed) {
        const stop = activeTeardown
        activeTeardown = undefined
        await stop()
      }
    }
  })
}

/**
 * First routable IPv4 address, for the phone's LAN origin.
 *
 * VPN and AirDrop interfaces are skipped: they carry addresses the phone cannot
 * reach even though they are not marked internal.
 *
 * @returns The address, or null when the machine is on no usable network.
 */
function pickLanAddress(): string | null {
  for (const [name, infos] of Object.entries(networkInterfaces())) {
    if (/^(utun|bridge|awdl|llw|anpi|gif)/.test(name)) continue
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address
    }
  }
  return null
}

/** One decoded request on the plugin's own channel. */
interface BridgeRequest {
  readonly rpcId: string
  readonly method: string
  readonly payload: unknown
}

/**
 * Read one request body on the plugin's channel.
 *
 * @param req - the incoming request.
 * @returns the decoded request, or undefined when the body is not a client request.
 */
async function readBridgeRequest(req: IncomingMessage): Promise<BridgeRequest | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Buffer)
    total += buffer.byteLength
    if (total > MAX_BRIDGE_BODY_BYTES) return undefined
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    // A body the section did not write; the route answers with a protocol error.
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const body = parsed as { type?: unknown; rpcId?: unknown; method?: unknown; payload?: unknown }
  if (body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string')
    return undefined
  return { rpcId: body.rpcId, method: body.method, payload: body.payload }
}

/**
 * Write one response on the plugin's channel.
 *
 * @param res - the response to complete.
 * @param rpcId - correlation id echoed from the request.
 * @param result - the success or failure envelope the client parses.
 */
function writeBridgeResponse(
  res: ServerResponse,
  rpcId: string,
  result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details?: unknown } },
): void {
  const framed = result.ok ? result : { ...result, error: { ...result.error, details: result.error.details ?? {} } }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'server-response', rpcId, result: framed }))
}
