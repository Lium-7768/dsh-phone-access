/**
 * Ambient browser-runtime declarations for the DSH web client module loader,
 * which injects `react` externally at bundle load time.
 */
declare module 'react' {
  export type ReactNode = unknown
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useCallback<Args extends readonly unknown[], R>(
    callback: (...args: Args) => R,
    deps: readonly unknown[],
  ): (...args: Args) => R
  export function useRef<T = unknown>(initial?: T): { current: T }
  export function useMemo<T = unknown>(factory: () => T, deps: readonly unknown[]): T
}

interface ClientBridgeSettings {
  lan: boolean
  tunnel: 'off' | 'quick' | 'named'
  tunnelName: string
  hostname: string
  allowFullAccess: boolean
}

interface ClientBridgeDevice {
  deviceId: string
  label: string
  createdAt: string
  lastUsedAt?: string
}

interface ClientBridgeStatus {
  publicUrl: string | null
  lanUrl: string | null
  hostname: string | null
  tunnelRunning: boolean
  tunnelConnected: boolean
  tunnelError: string | null
  settings: ClientBridgeSettings
  frontPort: number
  devices: readonly ClientBridgeDevice[]
}

interface ClientPairingPayload {
  version: number
  gatewayUrl: string
  pairingId: string
  pairingSecret: string
  expiresAt: string
}

declare namespace JSX {
  interface IntrinsicElements {
    [elemName: string]: Record<string, unknown>
  }
}
