/**
 * The Host services and Cordis mixins this plugin reaches through its context.
 *
 * DeepSeek Harness declares the services through declaration merging in packages
 * the bridge does not depend on; the same two members are declared here, narrowed
 * to what the bridge calls. The `inject` mixin mirrors what Cordis installs on the
 * runtime proxy, which the declared class does not carry.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Fiber, Inject, Plugin } from '@deepseek-ai/cordis'

/** Request metadata passed by `dsh-client-connection` into `authentication.register`. */
export interface HostAuthRequest {
  readonly headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>
  readonly signal?: AbortSignal | undefined
  readonly socket?: { readonly destroyed: boolean } | undefined
}

/** In-process Peer handle created by `connection.createPeer`. */
export interface HostPeerScope {
  readonly signal: AbortSignal
  dispose(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** HTTP host the desktop publishes its own surfaces on. */
    readonly webServer: {
      /** @returns The loopback origin the host answers on. */
      getOrigin(): string
      /**
       * Register one HTTP route.
       *
       * @param route - Path prefix and the handler that answers it.
       * @returns A disposer that removes the route.
       */
      register(route: {
        kind: 'prefix'
        path: string
        /** Admission the host applies before the handler runs, from rc.3 on. */
        auth?: 'anonymous' | 'required' | 'deny'
        handler(req: IncomingMessage, res: ServerResponse): Promise<void> | void
      }): () => void
    }
    /** The host's connection service. Route admission lives on the route itself. */
    readonly connection: {
      /** Create one in-process Peer scoped to this plugin context. */
      createPeer?: (options: {
        readonly principal: { readonly kind: 'owner' }
        readonly interactions?: 'answer' | 'none'
      }) => HostPeerScope
      /** Credential registry and legacy launch-token helper on Connection. */
      readonly authentication?: {
        /** Register a request authenticator checked on `/api/*` and `/api/remote.mux`. */
        register?: (provider: {
          authenticate(request: HostAuthRequest): HostPeerScope | undefined
        }) => () => Promise<void> | void
        /** Legacy launch-token URL helper present before rc.3. */
        authenticatedUrl?: (baseUrl: string) => string
      }
    }
    /**
     * Run `callback` once every named service resolves, and re-run it when they
     * change.
     *
     * @param deps - Service names the callback reads.
     * @param callback - Body that registers the plugin's contributions.
     * @returns The fiber owning the injected plugin.
     */
    inject(deps: Inject, callback: Plugin.Function<void>): Fiber & PromiseLike<Fiber>
  }
}

export {}
