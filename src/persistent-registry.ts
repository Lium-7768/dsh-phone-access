/**
 * Device registry that survives a desktop restart.
 *
 * The upstream registry keeps paired devices in memory, so every restart forgets
 * them and the phone has to pair again. This subclass hydrates from a JSON file
 * and writes it back atomically after each mutation.
 *
 * @module dsh-phone-access/persistent-registry
 */
import { readFileSync } from 'node:fs'
import { MobileDeviceRegistry, type MobileDeviceSnapshot } from './gateway/device-registry.ts'
import { writePrivateFileSync } from './private-file.ts'

/** Registry bound to one file on disk. */
export class PersistentDeviceRegistry extends MobileDeviceRegistry {
  readonly #path: string

  /**
   * @param path - File holding the device snapshots.
   */
  constructor(path: string) {
    const initial = load(path)
    super(initial)
    this.#path = path
    // Stamp records from before 0.1.13 once, so their idle clock survives restarts.
    if (initial.some(snapshot => snapshot.lastUsedAt === undefined)) {
      try {
        this.#flush()
      } catch (error) {
        // An unwritable file keeps working from memory; the stamp is retried on use.
        void error
      }
    }
  }

  /**
   * Create one device credential and persist it.
   *
   * @param label - Human-readable device label.
   * @returns The new credential.
   */
  override create(label: string) {
    const credential = super.create(label)
    this.#flush()
    return credential
  }

  /**
   * Revoke one device and persist the result.
   *
   * @param deviceId - Device to revoke.
   * @returns Whether a device was removed.
   */
  override revoke(deviceId: string): boolean {
    const removed = super.revoke(deviceId)
    if (removed) this.#flush()
    return removed
  }

  /**
   * Revoke every device and persist the result.
   *
   * @returns How many devices were revoked.
   */
  override revokeAll(): number {
    const count = super.revokeAll()
    if (count > 0) this.#flush()
    return count
  }

  /**
   * Drop one device record and persist the result.
   *
   * @param deviceId - Device to remove.
   * @returns Whether a record was removed.
   */
  override remove(deviceId: string): boolean {
    const removed = super.remove(deviceId)
    if (removed) this.#flush()
    return removed
  }

  /** Persist a moved `lastUsedAt`; the registry calls this at most hourly per device. */
  protected override touched(): void {
    try {
      this.#flush()
    } catch (error) {
      // A failed write only loses the usage stamp; authentication already succeeded.
      void error
    }
  }

  /** Write the current snapshot atomically, readable only by the owner. */
  #flush(): void {
    writePrivateFileSync(this.#path, JSON.stringify(this.snapshot(), null, 2))
  }
}

/**
 * Read the stored snapshots, treating a missing or unreadable file as empty.
 *
 * @param path - File holding the device snapshots.
 * @returns The snapshots to hydrate from.
 */
function load(path: string): MobileDeviceSnapshot[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed) ? (parsed as MobileDeviceSnapshot[]) : []
  } catch (error) {
    void error
    return []
  }
}
