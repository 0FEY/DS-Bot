// Best-effort startup cleanup for Windows NSIS update leftovers (#2428):
// an update killed mid-extraction by a reboot leaves gigabyte-sized `%TEMP%\ns*.tmp`
// folders and possibly a retired `rollback-staging` directory behind.
import { existsSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { LEGACY_PRODUCT_NAME, PRODUCT_NAME } from './legacy.mjs'

const NSIS_TEMP_DIR = /^ns[0-9a-z]+\.tmp$/iu
const DEFAULT_MIN_AGE_MS = 10 * 60_000
const TEMP_MARKERS = [
  ['.dsbot-installer'],
  ['7z-out', `${PRODUCT_NAME}.exe`],
  ['old-install', `${PRODUCT_NAME}.exe`],
  ['7z-out', `${LEGACY_PRODUCT_NAME}.exe`],
  ['old-install', `${LEGACY_PRODUCT_NAME}.exe`],
]

/**
 * Identify whether an `%TEMP%\ns*.tmp` directory belongs to a DS Bot NSIS installer.
 * Never matches other applications' NSIS temp folders.
 */
export function isDsBotNsisTempDir(dirPath, { exists = existsSync } = {}) {
  return TEMP_MARKERS.some(parts => exists(join(dirPath, ...parts)))
}

/**
 * Remove orphaned DS Bot NSIS temp folders and stale rollback-staging copies.
 * Skips recently modified directories so a concurrently running installer is never disturbed.
 * @param {{
 *   tempDir?: string,
 *   localAppData?: string,
 *   now?: number,
 *   minAgeMs?: number,
 *   exists?: typeof existsSync,
 *   log?: Pick<Console, 'info' | 'warn'>,
 * }} [options]
 */
export async function cleanupWindowsUpdateArtifacts({
  tempDir = process.env.TEMP || process.env.TMP,
  localAppData = process.env.LOCALAPPDATA,
  now = Date.now(),
  minAgeMs = DEFAULT_MIN_AGE_MS,
  exists = existsSync,
  log = console,
} = {}) {
  const removedTempDirs = []
  let removedStaging = false

  if (typeof tempDir === 'string' && tempDir.trim() !== '') {
    let entries = []
    try {
      entries = await readdir(tempDir)
    } catch {
      entries = []
    }
    for (const name of entries) {
      if (!NSIS_TEMP_DIR.test(name)) continue
      const fullPath = join(tempDir, name)
      let stat
      try {
        stat = await lstat(fullPath)
      } catch {
        continue
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue
      if (now - stat.mtimeMs < minAgeMs) continue
      if (!isDsBotNsisTempDir(fullPath, { exists })) continue
      try {
        await rm(fullPath, { recursive: true, force: true })
        removedTempDirs.push(fullPath)
      } catch (error) {
        log.warn?.(`DS Bot: could not remove stale installer temp ${fullPath}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  if (typeof localAppData === 'string' && localAppData.trim() !== '') {
    const stagingPath = join(localAppData, 'dsbot-updater', 'rollback-staging')
    try {
      const stat = await lstat(stagingPath)
      if (stat.isDirectory() && !stat.isSymbolicLink() && now - stat.mtimeMs >= minAgeMs) {
        await rm(stagingPath, { recursive: true, force: true })
        removedStaging = true
      }
    } catch {
      // Missing or in use; ignore.
    }
  }

  if (removedTempDirs.length > 0 || removedStaging) {
    log.info?.(`DS Bot: cleaned up ${String(removedTempDirs.length)} stale installer temp dir(s)${removedStaging ? ' and rollback-staging' : ''}`)
  }
  return { removedTempDirs, removedStaging }
}
