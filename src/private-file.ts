/**
 * Atomic owner-only file persistence for bridge secrets, settings, and status.
 *
 * Writing through a sibling temporary file with mode `0o600` and renaming over the
 * destination prevents partial reads during concurrent access or abrupt exits.
 *
 * @module dsh-phone-access/private-file
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Atomically write UTF-8 text to a file readable only by the current user (`0o600`).
 *
 * @param filePath - Destination path on disk.
 * @param content - UTF-8 text payload.
 */
export function writePrivateFileSync(filePath: string, content: string): void {
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const tempPath = `${filePath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 })
    chmodSync(tempPath, 0o600)
    renameSync(tempPath, filePath)
    chmodSync(filePath, 0o600)
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch (cleanupError) {
      void cleanupError
    }
    throw error
  }
}
