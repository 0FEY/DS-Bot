// Best-effort startup cleanup for Windows NSIS update leftovers (#2428):
// an update killed mid-extraction by a reboot leaves gigabyte-sized `%TEMP%\ns*.tmp`
// folders and possibly a retired `rollback-staging` directory behind.
import { existsSync } from 'node:fs'
import { lstat, open, readdir, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { LEGACY_PRODUCT_NAME, PRODUCT_NAME } from './legacy.mjs'

const NSIS_TEMP_DIR = /^ns[0-9a-z]+\.tmp$/iu
// Generous default stale threshold (1 hour) combined with active-lock and deep subtree
// mtime checks so a slow extraction is never disturbed while an installer is running.
export const DEFAULT_MIN_AGE_MS = 60 * 60_000
const TEMP_MARKERS = [
  ['.dsbot-installer'],
  ['7z-out', `${PRODUCT_NAME}.exe`],
  ['old-install', `${PRODUCT_NAME}.exe`],
  ['7z-out', `${LEGACY_PRODUCT_NAME}.exe`],
  ['old-install', `${LEGACY_PRODUCT_NAME}.exe`],
]
const HOT_SUBPATHS = [
  ['.dsbot-installer'],
  ['7z-out'],
  ['7z-out', `${PRODUCT_NAME}.exe`],
  ['7z-out', `${LEGACY_PRODUCT_NAME}.exe`],
  ['7z-out', 'resources'],
  ['7z-out', 'resources', 'app.asar'],
  ['old-install'],
  ['old-install', `${PRODUCT_NAME}.exe`],
  ['old-install', `${LEGACY_PRODUCT_NAME}.exe`],
  ['old-install', 'resources'],
  ['old-install', 'resources', 'app.asar'],
  ['resources'],
  ['resources', 'app.asar'],
]
const ACTIVE_LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

/**
 * Identify whether an `%TEMP%\ns*.tmp` directory belongs to a DS Bot NSIS installer.
 * Never matches other applications' NSIS temp folders.
 */
export function isDsBotNsisTempDir(dirPath, { exists = existsSync } = {}) {
  return TEMP_MARKERS.some(parts => exists(join(dirPath, ...parts)))
}

/**
 * Find the most recent `mtimeMs` within `dirPath` without following symlinks/junctions.
 * NTFS does not update a top-level folder's `mtime` when deep files inside `7z-out/`
 * or `old-install/` are written, so checking both known hot subpaths and a bounded
 * recursive walk prevents treating an actively extracting installer folder as stale.
 */
export async function latestTreeMtimeMs(dirPath, { baseMtimeMs = 0, maxDepth = 4, maxEntries = 200 } = {}) {
  let latest = baseMtimeMs
  for (const parts of HOT_SUBPATHS) {
    try {
      const st = await lstat(join(dirPath, ...parts))
      if (!st.isSymbolicLink() && st.mtimeMs > latest) latest = st.mtimeMs
    } catch {
      // Subpath absent; continue.
    }
  }
  let visited = 0
  const queue = [{ path: dirPath, depth: 0 }]
  while (queue.length > 0 && visited < maxEntries) {
    const current = queue.shift()
    let entries
    try {
      entries = await readdir(current.path)
    } catch {
      continue
    }
    for (const name of entries) {
      if (visited >= maxEntries) break
      visited += 1
      const childPath = join(current.path, name)
      let st
      try {
        st = await lstat(childPath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.mtimeMs > latest) latest = st.mtimeMs
      if (st.isDirectory() && current.depth < maxDepth) {
        queue.push({ path: childPath, depth: current.depth + 1 })
      }
    }
  }
  return latest
}

/**
 * Probe the installer's exclusive `installer.lock` sentinel in `%LOCALAPPDATA%\dsbot-updater`.
 * On Windows the NSIS installer opens this file with `dwShareMode = 0` (`FILE_FLAG_DELETE_ON_CLOSE`),
 * so `open(lockPath, 'r+')` fails with `EBUSY`/`EPERM`/`EACCES` while the installer is alive.
 * If the file exists from a power cut without an active handle, it is still treated as active
 * until its mtime is at least `minAgeMs` old; once aged and unlocked, it is unlinked best-effort.
 */
async function checkInstallerLock(lockPath, { now, minAgeMs, openFile = open }) {
  let lockStat
  try {
    lockStat = await lstat(lockPath)
  } catch {
    return false
  }
  if (lockStat.isSymbolicLink() || !lockStat.isFile()) return false
  let handle = null
  try {
    handle = await openFile(lockPath, 'r+')
  } catch (error) {
    if (error && typeof error === 'object' && ACTIVE_LOCK_ERROR_CODES.has(error.code)) {
      return true
    }
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
  if (now - lockStat.mtimeMs < minAgeMs) return true
  await unlink(lockPath).catch(() => {})
  return false
}

/**
 * Remove orphaned DS Bot NSIS temp folders and stale rollback-staging copies.
 * Skips cleanup completely if an installer is currently active (locked or fresh `installer.lock`),
 * and inspects deep subtree mtimes so a slow extraction is never disturbed.
 * @param {{
 *   tempDir?: string,
 *   localAppData?: string,
 *   now?: number,
 *   minAgeMs?: number,
 *   exists?: typeof existsSync,
 *   openFile?: typeof open,
 *   isInstallerActive?: () => boolean | Promise<boolean>,
 *   log?: Pick<Console, 'info' | 'warn'>,
 * }} [options]
 */
export async function cleanupWindowsUpdateArtifacts({
  tempDir = process.env.TEMP || process.env.TMP,
  localAppData = process.env.LOCALAPPDATA,
  now = Date.now(),
  minAgeMs = DEFAULT_MIN_AGE_MS,
  exists = existsSync,
  openFile = open,
  isInstallerActive,
  log = console,
} = {}) {
  const removedTempDirs = []
  let removedStaging = false

  if (typeof isInstallerActive === 'function' && await isInstallerActive()) {
    return { removedTempDirs, removedStaging, skippedActiveInstaller: true }
  }
  if (typeof localAppData === 'string' && localAppData.trim() !== '') {
    const lockPath = join(localAppData, 'dsbot-updater', 'installer.lock')
    if (await checkInstallerLock(lockPath, { now, minAgeMs, openFile })) {
      return { removedTempDirs, removedStaging, skippedActiveInstaller: true }
    }
  }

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
      if (await checkInstallerLock(join(fullPath, 'installer.lock'), { now, minAgeMs, openFile })) continue
      const latestMtime = await latestTreeMtimeMs(fullPath, { baseMtimeMs: stat.mtimeMs })
      if (now - latestMtime < minAgeMs) continue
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
        const latestMtime = await latestTreeMtimeMs(stagingPath, { baseMtimeMs: stat.mtimeMs })
        if (now - latestMtime >= minAgeMs) {
          await rm(stagingPath, { recursive: true, force: true })
          removedStaging = true
        }
      }
    } catch {
      // Missing or in use; ignore.
    }
  }

  if (removedTempDirs.length > 0 || removedStaging) {
    log.info?.(`DS Bot: cleaned up ${String(removedTempDirs.length)} stale installer temp dir(s)${removedStaging ? ' and rollback-staging' : ''}`)
  }
  return { removedTempDirs, removedStaging, skippedActiveInstaller: false }
}
