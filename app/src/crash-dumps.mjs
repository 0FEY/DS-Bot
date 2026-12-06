// Crash dumps stay on this computer. Electron's Crashpad writes a minidump of a crashed process
// (the team window's renderer among them) into app.getPath('crashDumps'); nothing is uploaded.
// The log names the file, so a report can attach it and the crash can be symbolicated.
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const DUMP_DEPTH = 3
// Crashpad stamps the file a moment after the exit the main process hears about.
const CLOCK_SLACK_MS = 2_000

export function startCrashDumps({ crashReporter, app, log = console }) {
  try {
    crashReporter.start({ uploadToServer: false })
    const dir = app.getPath('crashDumps')
    log.log(`DS Bot: crash dumps are kept in ${dir}`)
    return { dir, waitFor: (since, options) => waitForDump(dir, since, options) }
  } catch (error) {
    log.warn(`DS Bot: crash dumps are off (${error instanceof Error ? error.message : String(error)})`)
    return { dir: undefined, waitFor: async () => undefined }
  }
}

/** The newest minidump under `dir` written at or after `since` (ms since the epoch). */
export function dumpSince(dir, since) {
  let newest
  const walk = (folder, depth) => {
    let entries
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) { if (depth < DUMP_DEPTH) walk(path, depth + 1); continue }
      if (!entry.isFile() || !entry.name.endsWith('.dmp')) continue
      let mtime
      try { mtime = statSync(path).mtimeMs } catch { continue }
      if (mtime >= since - CLOCK_SLACK_MS && (newest === undefined || mtime > newest.mtime)) newest = { path, mtime }
    }
  }
  walk(dir, 0)
  return newest?.path
}

export async function waitForDump(dir, since, { timeoutMs = 10_000, intervalMs = 250 } = {}) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const found = dumpSince(dir, since)
    if (found !== undefined || Date.now() >= until) return found
    await new Promise((resolve) => { setTimeout(resolve, intervalMs).unref?.() })
  }
}
