/**
 * Scoped capture of the host launch token from its own entry-URL announcement.
 *
 * Each plugin context owns its own listener and deferred turn timer so reloading or
 * unloading the plugin leaves no module-level singleton state or uncancelled timer.
 *
 * @module dsh-phone-access/launch-token-source
 */
import type { Context } from '@deepseek-ai/cordis'

/** One entry the host collects when it announces `webserver/entry-url`. */
interface EntryUrl {
  readonly url: string
}

/** Scoped reader for the host launch token captured by one plugin fiber. */
export interface LaunchTokenSource {
  /** Current launch token, or `undefined` until the host announces one. */
  current: () => string | undefined
  /**
   * Build the loopback URL that `exchangeLaunchToken` trades for a session cookie.
   *
   * @param origin - Loopback origin of the running host.
   * @returns Origin carrying `?token=<launchToken>` once known, otherwise `origin`.
   */
  authenticatedUrl: (origin: string) => string
}

/**
 * Extract the `token` query value from an announced entry URL.
 *
 * @param raw - The announced URL string.
 * @returns The launch token when present and non-empty.
 */
function tokenFromEntryUrl(raw: string): string | undefined {
  try {
    const token = new URL(raw).searchParams.get('token')
    return token !== null && token !== '' ? token : undefined
  } catch (error) {
    void error
    return undefined
  }
}

/**
 * Create a lifecycle-owned launch token reader bound to `ctx`.
 *
 * @param ctx - Host plugin context emitting `webserver/entry-url`.
 * @returns Scoped launch token reader.
 */
export function createLaunchTokenSource(ctx: Context): LaunchTokenSource {
  let launchToken: string | undefined
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()
  const events = ctx as unknown as {
    on: (name: string, listener: (entries: EntryUrl[]) => void) => () => boolean
  }

  const disposeListener = events.on('webserver/entry-url', entries => {
    const read = (): void => {
      for (const entry of entries) {
        const found = tokenFromEntryUrl(entry.url)
        if (found !== undefined) {
          launchToken = found
          return
        }
      }
    }
    read()
    if (launchToken === undefined) {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer)
        read()
      }, 10)
      timer.unref?.()
      pendingTimers.add(timer)
    }
  })

  ctx.effect(() => () => {
    disposeListener()
    for (const timer of pendingTimers) clearTimeout(timer)
    pendingTimers.clear()
    launchToken = undefined
  })

  return {
    current: () => launchToken,
    authenticatedUrl: (origin: string): string => {
      if (launchToken === undefined) return origin
      const url = new URL(origin)
      url.searchParams.set('token', launchToken)
      return url.toString()
    },
  }
}
