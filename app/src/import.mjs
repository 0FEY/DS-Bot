// The first-run import: a copy of the Bot team in the user's own DSH home. It only reads there.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { homedir, hostname } from 'node:os'
import { join, relative, resolve, win32 } from 'node:path'
import { parseSessionFormatLogFilename } from '@deepseek-ai/dsh-session-format'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import { entryListSchema } from '@deepseek-ai/cordis-plugin-include'
import { dump, load } from 'js-yaml'
import { parse } from 'yaml'
import { copyTree, disk, within } from './copy-tree.mjs'

export { within }

const { existsSync, readdirSync, readFileSync, statSync } = disk
const { chmod, cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } = disk.promises

// The rows of a profile patch that hold model settings: DeepSeek's API and account, other
// providers, the default model and the agent presets. Rows of other plugins may name plugins
// that the app does not have.
export const MODEL_ROWS = ['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'agent-default-model', 'agent-preset-registry']
// The team's lock, its turns in flight and its workspace belong to the old home.
const LEFT_BEHIND = new Set(['state.lock', 'inflight.json', 'workspace'])
const LOCK_STALE_MS = 60_000
// Folders that a project makes again from its own files (windows-onboarding §4): the import card
// offers to leave them out of the work files, and does so by default from 200 MB on.
export const REGENERABLE = new Set(['node_modules', '.venv', '__pycache__', '.pnpm-store', '.next'])
export const REGENERABLE_DEFAULT_BYTES = 200e6

/** The DSH home of the user's own DSH, read as DSH reads DSH_HOME. */
export function userDshHome(env = process.env) {
  const value = env.DSH_HOME?.trim()
  if (!value) return join(homedir(), '.dsh')
  return resolve(value === '~' ? homedir() : /^~[\\/]/u.test(value) ? join(homedir(), value.slice(2)) : value)
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

/** Every Session the team names: each Bot's chat and tasks' parts, the group conversations and each group's own Session. */
export function sessionIdsOf(team) {
  const ids = segments => segments.map(part => part?.sessionId)
  return [...new Set([
    ...Object.values(team.bots ?? {}).flatMap(bot => [bot.id, bot.sessionId, ...ids(bot.segments ?? []),
      ...(Array.isArray(bot.tasks) ? bot.tasks : []).flatMap(task => [
        task?.sessionId,
        ...ids(Array.isArray(task?.segments) ? task.segments : []),
        ...ids(Array.isArray(task?.inheritedSegments) ? task.inheritedSegments : []),
      ]),
    ]),
    // A group keeps earlier relay parts in `room.parts` (with active relay `room.sessionId`),
    // and per-member earlier parts in `room.segments[botId]`.
    ...Object.values(team.rooms ?? {}).flatMap(room => [
      room.id,
      room.sessionId,
      ...ids(Array.isArray(room.parts) ? room.parts : []),
      ...Object.values(room.sessions ?? {}),
      ...ids(Object.values(room.segments ?? {}).flat()),
    ]),
  ].filter(id => typeof id === 'string' && id !== ''))]
}

/**
 * The team in a DSH home, with the profiles that hold model settings.
 * @returns {{ from: string, team: any, bots: number, rooms: number, profiles: { name: string, rows: any[] }[] } | undefined}
 */
export function findTeam(from) {
  const statePath = join(from, 'bot', 'state.json')
  if (!existsSync(statePath)) return undefined
  const team = readJson(statePath)
  const bots = Object.keys(team.bots ?? {}).length
  if (bots === 0) return undefined
  return { from, team, bots, rooms: Object.keys(team.rooms ?? {}).length, profiles: modelProfiles(from) }
}

function modelProfiles(from) {
  const dir = join(from, 'profiles')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap((entry) => {
    const file = join(dir, entry.name, 'cordis.patch.yml')
    if (!existsSync(file)) return []
    let patch
    try {
      patch = load(readFileSync(file, 'utf8'), { schema: entryListSchema })
    } catch (error) {
      // An unreadable profile has no model settings to copy; the team is still there.
      console.warn(`DS Bot: skipped the model settings in ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    const rows = Array.isArray(patch) ? patch.filter(row => MODEL_ROWS.includes(row?.id)) : []
    return rows.length > 0 ? [{ name: entry.name, rows }] : []
  })
}

/**
 * Whether a running DSH holds the team, by the rule of ds-bot's own lock (src/host/home-lock.js):
 * the holder bumps the lock's mtime, so a stale lock is a holder that is gone. One exception keeps
 * a stalled holder safe: a same-host lock that records the kernel identity of its holder's process
 * (`pidStart`) is still in use when the pid is alive and the identity matches — the heartbeat only
 * stopped because the process cannot run (heavy load, a machine just woken), and the import must
 * not copy a team its owner still writes. An identity that does not match means the pid was reused
 * after the holder died, and the lock is free. And an identity that cannot be read at all — a machine
 * so loaded that ps or PowerShell times out, restricted permissions — is no evidence of death either,
 * so the team counts as in use: a truly dead holder fails the pid check itself, which frees the lock
 * at once. A lock without an identity (written before they existed) keeps the old rule: stale means gone.
 */
export function teamInUse(from, { host = hostname(), now = Date.now(), isAlive = pidAlive, platform = process.platform, processStart = processStartDefault } = {}) {
  const path = join(from, 'bot', 'state.lock')
  const lock = statSync(path, { throwIfNoEntry: false })
  if (lock === undefined) return false
  const fresh = now - lock.mtimeMs < LOCK_STALE_MS
  if (fresh) {
    let holder
    try {
      holder = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      // Being written right now.
      return true
    }
    return holder?.host !== host || isAlive(holder.pid)
  }
  // The heartbeat stopped. On this machine a recorded process identity can still prove the
  // holder is only stalled; without one the old rule applies and no process is asked at all.
  let holder
  try {
    holder = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
  if (holder?.host !== host || typeof holder.pid !== 'number') return false
  const startOf = (pid) => {
    try {
      const start = processStart(platform, pid)
      if (start === null) return null
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
    if (!isAlive(holder.pid)) return false
    // null means the kernel confirmed exit (an unreaped zombie) or a foreign elevated
    // service on Windows; a match is the stalled holder, still writing; a mismatch is a
    // reused pid, and the lock is free. An unreadable probe (undefined) rechecks isAlive
    // to close exit-during-probe races, then stays conservative while the pid still lives.
    const start = startOf(holder.pid)
    if (start === null) return false
    if (start === undefined) return isAlive(holder.pid)
    return start === holder.pidStart
  }
  return false
}

// The 22nd field of /proc/<pid>/stat, the process start time in clock ticks since boot; the
// command in parentheses may itself contain spaces and closing parentheses, so the fields
// after it count from the LAST ')'. Field 3 (fields[0]) is the run state: an unreaped
// zombie ('Z') or dead ('X'/'x') process returns null (confirmed exited). Same as in
// ds-bot's src/host/home-lock.js.
export function procStatStart(stat, pid) {
  if (typeof stat !== 'string' || !stat.startsWith(`${pid} (`)) return undefined
  const close = stat.lastIndexOf(')')
  if (close === -1) return undefined
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const start = fields[19]
  if (start === undefined || !/^\d+$/.test(start)) return undefined
  if (state === 'Z' || state === 'X' || state === 'x') return null
  return start
}

// `ps -o state=,lstart=` prints one line: BSD run-state flags (first char Z for an
// unreaped zombie, returning null) followed by the process start time. Same as in
// ds-bot's src/host/home-lock.js.
export function psLstart(output) {
  if (typeof output !== 'string') return undefined
  const trimmed = output.trim()
  if (trimmed === '') return undefined
  const match = /^(\S+)\s+(.+)$/.exec(trimmed)
  if (match === null) return undefined
  const [, state, start] = match
  if (state[0] === 'Z') return null
  return start
}

const SYNCHRONIZE = 0x00100000
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const WIN32_ERROR_ACCESS_DENIED = 5
const WIN32_ERROR_INVALID_PARAMETER = 87
const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 0x00000102
const STILL_ACTIVE = 259
export const WIN_NATIVE_UNAVAILABLE = Symbol('win-native-unavailable')

const fileTimeToBigInt = pair => (BigInt(pair[1] >>> 0) << 32n) | BigInt(pair[0] >>> 0)

// Direct Win32 kernel32.dll probe via koffi: reads the same 100ns UTC FILETIME
// creation timestamp as `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()` in
// sub-millisecond time without cold-starting PowerShell's CLR (#2857).
// Liveness is checked via WaitForSingleObject(handle, 0) (or GetExitCodeProcess when
// SYNCHRONIZE is denied) — never via GetProcessTimes' lpExitTime, which Microsoft's
// Win32 contract leaves undefined for live processes.
export function createWinProcessTimeProbe(koffi) {
  const kernel32 = koffi.load('kernel32.dll')
  const openProcess = kernel32.func('void * __stdcall OpenProcess(uint32 dwDesiredAccess, int32 bInheritHandle, uint32 dwProcessId)')
  const waitForSingleObject = kernel32.func('uint32 __stdcall WaitForSingleObject(void * hHandle, uint32 dwMilliseconds)')
  const getExitCodeProcess = kernel32.func('int32 __stdcall GetExitCodeProcess(void * hProcess, _Out_ uint32 * lpExitCode)')
  const getProcessTimes = kernel32.func('int32 __stdcall GetProcessTimes(void * hProcess, _Out_ uint32 * lpCreationTime, _Out_ uint32 * lpExitTime, _Out_ uint32 * lpKernelTime, _Out_ uint32 * lpUserTime)')
  const closeHandle = kernel32.func('int32 __stdcall CloseHandle(void * hObject)')
  const getLastError = kernel32.func('uint32 __stdcall GetLastError()')
  return (pid) => {
    let canWait = true
    let handle = openProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle) {
      const err = getLastError()
      if (err === WIN32_ERROR_INVALID_PARAMETER) return null
      if (err !== WIN32_ERROR_ACCESS_DENIED) return undefined
      canWait = false
      handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
      if (!handle) {
        const retryErr = getLastError()
        if (retryErr === WIN32_ERROR_INVALID_PARAMETER || retryErr === WIN32_ERROR_ACCESS_DENIED) return null
        return undefined
      }
    }
    try {
      if (canWait) {
        const wait = waitForSingleObject(handle, 0)
        if (wait === WAIT_OBJECT_0) return null
        if (wait !== WAIT_TIMEOUT) return undefined
      } else {
        const exitCode = new Uint32Array(1)
        if (!getExitCodeProcess(handle, exitCode)) {
          return getLastError() === WIN32_ERROR_ACCESS_DENIED ? null : undefined
        }
        if (exitCode[0] !== STILL_ACTIVE) return null
      }
      const creation = new Uint32Array(2)
      const exit = new Uint32Array(2)
      const kernel = new Uint32Array(2)
      const user = new Uint32Array(2)
      if (!getProcessTimes(handle, creation, exit, kernel, user)) {
        return getLastError() === WIN32_ERROR_ACCESS_DENIED ? null : undefined
      }
      const created = fileTimeToBigInt(creation)
      return created > 0n ? created.toString() : undefined
    } finally {
      closeHandle(handle)
    }
  }
}

let winNativeProbe
function nativeWinFileTime(pid) {
  if (process.platform !== 'win32') return WIN_NATIVE_UNAVAILABLE
  if (winNativeProbe === undefined) {
    try {
      winNativeProbe = createWinProcessTimeProbe(createRequire(import.meta.url)('koffi'))
    } catch {
      winNativeProbe = null
    }
  }
  if (winNativeProbe === null) return WIN_NATIVE_UNAVAILABLE
  try {
    return winNativeProbe(pid)
  } catch {
    return WIN_NATIVE_UNAVAILABLE
  }
}

// `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()` is the kernel start time in 100ns ticks
// since 1601 UTC: timezone- and locale-free, stable for the life of one process. Used only as
// a fallback when the native Win32 probe (koffi/kernel32) is unavailable. HasExited,
// ObjectNotFound and Win32 Access Denied (code 5) return null so exited handles and pid reuse
// by a higher-privilege service never deadlock import, while a timeout (ETIMEDOUT, a killed
// probe) or any other failure stays undefined: the identity cannot be known, which never
// means the process exited. Only a missing shell (ENOENT) earns the one fallback from the
// absolute powershell.exe under SystemRoot to the bare one. Same as in ds-bot's src/host/home-lock.js.
const POWERSHELL_PROBE_MS = 20_000
function powershellFileTime(pid, execFile = execFileSync) {
  const command = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.HasExited) { 'EXITED' } else { $p.StartTime.ToFileTimeUtc() } } catch { $e = $_.Exception; while ($null -ne $e -and $null -ne $e.InnerException) { $e = $e.InnerException }; if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { 'EXITED' } elseif (($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) -or $e -is [System.UnauthorizedAccessException]) { 'DENIED' } else { throw } }`
  const options = { encoding: 'utf8', timeout: POWERSHELL_PROBE_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  const shell = process.env.SystemRoot
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const candidates = shell === 'powershell.exe' ? [shell] : [shell, 'powershell.exe']
  for (const candidate of candidates) {
    try {
      const trimmed = execFile(candidate, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], options).trim()
      if (trimmed === 'EXITED' || trimmed === 'DENIED') return null
      return /^\d+$/.test(trimmed) ? trimmed : undefined
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === 'powershell.exe') return undefined
    }
  }
  return undefined
}

// The pid must be a positive integer: it ends up in a file path and a shell command line.
// The `execFile` and `winNative` seams exist for tests; callers pass nothing and get the
// native kernel32 probe on Windows (falling back to PowerShell if unavailable).
// Same as in ds-bot's src/host/home-lock.js.
export function processStartDefault(platform, pid, { execFile, winNative } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      return procStatStart(readFileSync(`/proc/${pid}/stat`, 'utf8'), pid)
    }
    if (platform === 'darwin') {
      const output = (execFile ?? execFileSync)('ps', ['-o', 'state=,lstart=', '-p', String(pid)], {
        // ps itself starts in milliseconds, but on a runner crawling under load even that
        // can stall past a heartbeat-sized timeout — and this fork never runs hot.
        encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
        // LC_ALL pins the date format, but not the timezone: a machine that changes its
        // timezone (or lives through a DST jump) would print a different string for the
        // very same process, and the probe would misread a live holder as a reused pid.
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      if (winNative !== undefined || execFile === undefined) {
        const native = (winNative ?? nativeWinFileTime)(pid)
        if (native !== WIN_NATIVE_UNAVAILABLE) return typeof native === 'string' ? `win:${native}` : native
      }
      const start = powershellFileTime(pid, execFile ?? execFileSync)
      return typeof start === 'string' ? `win:${start}` : start
    }
  } catch {}
  return undefined
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === 'EPERM'
  }
}

// sessions/<group>/<id>/: the group is the folder the Session works in.
export function sessionDirs(from, ids) {
  const root = join(from, 'sessions')
  const groups = existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name) : []
  const minIndexIds = 32
  const findGroup = process.platform !== 'win32' && ids.length >= minIndexIds && ids.length * groups.length >= 512
    ? sessionFinder(root, groups, ids.length === minIndexIds)
    : id => groups.find(name => existsSync(join(root, name, id)))
  const found = []
  const missing = []
  for (const id of ids) {
    const group = findGroup(id)
    if (group === undefined) missing.push(id)
    else found.push({ id, group })
  }
  return { found, missing }
}

function sessionFinder(root, groups, probeFirst) {
  const indexes = []
  const paths = []
  // At the indexing threshold, a single group's native probes can be cheaper than a listing.
  const first = probeFirst ? join(root, groups[0]) : undefined
  const start = probeFirst ? 1 : 0
  return (id) => {
    if (first !== undefined && existsSync(join(first, id))) return groups[0]
    const key = id !== '' && id !== '.' && id !== '..' && !/[^\x01-\x7f]|[/\\]/u.test(id) ? id.toLowerCase() : undefined
    for (let i = start; i < groups.length; i++) {
      const path = paths[i] ??= join(root, groups[i])
      if (key !== undefined) {
        if (indexes[i] === undefined) indexes[i] = sessionIndex(path)
        if (indexes[i] !== null && !indexes[i].has(key)) continue
      }
      if (existsSync(join(path, id))) return groups[i]
    }
  }
}

function sessionIndex(path) {
  let names
  try {
    names = readdirSync(path)
  } catch {
    return null
  }
  const index = new Set()
  for (const name of names) {
    // Native lookup can fold non-ASCII names differently on each filesystem.
    if (/[^\x00-\x7f]/u.test(name)) return null
    index.add(name.toLowerCase())
  }
  return index
}

// fs.cp that tells `seen` the size of each file it is about to copy.
function cpSeen(source, target, { filter = () => true, seen, ...options }) {
  return cp(source, target, {
    ...options,
    filter: async (path) => {
      if (!await filter(path)) return false
      if (seen !== undefined) {
        const info = await lstat(path).catch(() => undefined)
        if (info?.isFile()) seen(info.size)
      }
      return true
    },
  })
}

async function copySessionDirs(from, to, sessions, signal, seen, each = () => {}) {
  // Keep the original order if two IDs could address the same path or nest inside each other.
  const names = new Set()
  const distinct = sessions.every(({ id }) => {
    const name = id.toLowerCase()
    if (!/^[A-Za-z0-9_-]+$/u.test(id) || names.has(name)) return false
    names.add(name)
    return true
  })
  let next = 0
  let done = 0
  let failure
  const reportBytes = seen === undefined || signal === undefined ? seen : (size) => {
    if (!signal.aborted) seen(size)
  }
  const worker = async () => {
    while (failure === undefined && next < sessions.length) {
      const index = next++
      const { id, group } = sessions[index]
      try {
        signal?.throwIfAborted()
        await cpSeen(join(from, 'sessions', group, id), join(to, 'sessions', group, id), { recursive: true, seen: reportBytes })
        if (signal?.aborted) return
        each(++done, sessions.length)
      } catch (error) {
        if (failure === undefined || index < failure.index) failure = { index, error }
      }
    }
  }
  // The caller can remove the destination as soon as this returns or throws.
  await Promise.all(Array.from({ length: Math.min(distinct ? 4 : 1, sessions.length) }, worker))
  if (failure !== undefined) throw failure.error
  signal?.throwIfAborted()
}

async function moveSessionDirs(stage, to, sessions, signal) {
  for (const { id, group } of sessions) {
    signal?.throwIfAborted()
    await mkdir(join(to, 'sessions', group), { recursive: true })
    // A copy that stopped can have moved the Session in already.
    await rm(join(to, 'sessions', group, id), { recursive: true, force: true })
    await rename(join(stage, 'sessions', group, id), join(to, 'sessions', group, id))
  }
}

/**
 * Copy the team's Sessions into the DSH home `to`, as they lie in `from`; an abort lets active copies finish before rejecting.
 * @param {string} from @param {any} team @param {string} to @param {AbortSignal} [signal]
 * @param {(done: number, total: number) => void} [onProgress] after each Session
 * @returns {Promise<string[]>} their ids
 */
export async function copySessions(from, team, to, signal, onProgress) {
  const { found } = sessionDirs(from, sessionIdsOf(team))
  await copySessionDirs(from, to, found, signal, undefined, onProgress)
  return found.map(({ id }) => id)
}

// Thrown when measuring runs out of time.
const OVER = Symbol('over budget')

// The bytes under `path` into `tally`, links counted as themselves and what cannot be read as
// nothing; `tally.regen` takes the bytes inside the folders that REGENERABLE names.
async function measure(path, clock, tally, regen = false) {
  const pending = [{ path, regen }]
  while (pending.length) {
    const batch = pending.splice(-16)
    // Settle the whole batch before propagating expiry; siblings may still be using the disk.
    const results = await Promise.allSettled(batch.map(async ({ path, regen }) => {
      if (clock.now() > clock.until) throw OVER
      const entry = await lstat(path).catch(() => undefined)
      if (entry === undefined) return
      if (!entry.isDirectory()) {
        tally.bytes += entry.size
        if (regen) tally.regen += entry.size
        return
      }
      if (clock.now() > clock.until) throw OVER
      for (const name of await readdir(path).catch(() => [])) {
        pending.push({ path: join(path, name), regen: regen || REGENERABLE.has(name) })
      }
    }))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
    if (clock.now() > clock.until) throw OVER
  }
}

/**
 * What the import card says about the team (windows-onboarding §4): how many of its Sessions are
 * there, the bytes of its chats (the team's own files but its workspace, its Sessions and the
 * attachments), of its work files (the team workspace) and of the regenerable folders among
 * them. The sizes are left out when measuring takes longer than `budget` ms: a team workspace can
 * hold many a node_modules.
 * @returns {Promise<{ sessions: number, chats?: number, work?: number, regen?: number }>}
 */
export async function teamSizes(from, team, { budget = 2000, now = Date.now } = {}) {
  const clock = { until: now() + budget, now }
  const { found } = sessionDirs(from, sessionIdsOf(team))
  if (clock.now() > clock.until) return { sessions: found.length }
  const chats = { bytes: 0, regen: 0 }
  const work = { bytes: 0, regen: 0 }
  try {
    const bot = join(from, 'bot')
    for (const name of await readdir(bot).catch(() => [])) {
      if (!LEFT_BEHIND.has(name)) await measure(join(bot, name), clock, chats)
    }
    for (const { id, group } of found) await measure(join(from, 'sessions', group, id), clock, chats)
    await measure(join(from, 'attachments'), clock, chats)
    await measure(join(bot, 'workspace'), clock, work)
  } catch (error) {
    if (error === OVER) return { sessions: found.length }
    throw error
  }
  return { sessions: found.length, chats: chats.bytes, work: work.bytes, regen: work.regen }
}

const logVersion = name => parseSessionFormatLogFilename(name.replace(/\.(zstd|zst|gz|br)$/u, ''))
const isNewer = (from, { id, group }) => readdirSync(join(from, 'sessions', group, id))
  .some(name => (logVersion(name) ?? 0) > sessionFormatCatalog.currentVersion)

/**
 * Copy into the data location `to` the Sessions its team names that are not there, from the DSH
 * home the team was imported from. Imports before 0.2.3 left out each group's own Session, and
 * such a group does not open (#551). Each Session is put together beside the data and moved in
 * whole; one this DSH cannot read stays where it is. Nothing in the old home changes.
 * @param {string} to @param {AbortSignal} [signal]
 * @returns {Promise<{ copied: string[], newer: string[] }>} the ids copied, and those left for their newer format
 */
export async function restoreSessions(to, signal) {
  const record = join(to, 'bot', 'imported.json')
  const statePath = join(to, 'bot', 'state.json')
  const none = { copied: [], newer: [] }
  if (!existsSync(record) || !existsSync(statePath)) return none
  const { from } = readJson(record)
  if (typeof from !== 'string' || resolve(from) === resolve(to)) return none
  for (const name of readdirSync(to).filter(entry => /^\.restore-\d+$/u.test(entry))) {
    await rm(join(to, name), { recursive: true, force: true })
  }
  const { missing } = sessionDirs(to, sessionIdsOf(readJson(statePath)))
  const { found } = sessionDirs(from, missing)
  const newer = found.filter(session => isNewer(from, session))
  const sessions = found.filter(session => !newer.includes(session))
  if (sessions.length > 0) {
    const stage = join(to, `.restore-${String(Date.now())}`)
    await copySessionDirs(from, stage, sessions, signal)
    await moveSessionDirs(stage, to, sessions, signal)
    await rm(stage, { recursive: true, force: true })
  }
  return { copied: sessions.map(({ id }) => id), newer: newer.map(({ id }) => id) }
}

// The Host's first start on the data location writes a .credentials.yaml of its own: the browser
// session grant of the connection plugin, under client-connection/. A file with nothing else in
// it holds no key of the user's.
async function onlyHostRecords(file) {
  let document
  try {
    document = parse(await readFile(file, 'utf8')) ?? {}
  } catch {
    // A file that does not read as DSH's is the user's to fix, not ours to replace.
    return false
  }
  if (typeof document !== 'object' || Array.isArray(document)) return false
  const { version, refs, records, ...other } = document
  return (version === undefined || version === 1) && Object.keys(other).length === 0
    && Object.keys(refs ?? {}).length === 0
    && Object.keys(records ?? {}).every(key => key.startsWith('client-connection/'))
}

// A key file the data location has already is the user's own, saved there since, and stays;
// a .credentials.yaml that only the Host wrote is not.
// Returns 'copied', 'kept', or undefined when the old home has none.
async function copyKey(from, to, name) {
  const source = join(from, name)
  if (!existsSync(source)) return undefined
  const target = join(to, name)
  const replace = name === '.credentials.yaml' && existsSync(target) && await onlyHostRecords(target)
  try {
    await cp(source, target, { force: replace, errorOnExist: !replace })
  } catch (error) {
    if (error?.code === 'ERR_FS_CP_EEXIST') return 'kept'
    throw error
  }
  if (process.platform !== 'win32') await chmod(target, 0o600)
  return 'copied'
}

async function writeModelRows(to, rows) {
  const file = join(to, 'profiles', 'ds-bot', 'cordis.patch.yml')
  const current = existsSync(file) ? load(await readFile(file, 'utf8'), { schema: entryListSchema }) : undefined
  const ids = new Set(rows.map(row => row.id))
  const kept = Array.isArray(current) ? current.filter(row => !ids.has(row?.id)) : []
  await mkdir(join(to, 'profiles', 'ds-bot'), { recursive: true })
  await writeFile(file, dump([...kept, ...rows], { schema: entryListSchema }))
}

/**
 * Copy the team of `from` into the data location `to`, which the Host has started on once,
 * so that DSH does not take the copied Sessions' folders for its own projects. The old team's
 * workspace files go into `workspace`, without replacing a file that is there, and the key
 * files only where the data location has none of the user's own. `leaveRegenerable` leaves the
 * REGENERABLE folders out of the workspace files, `skipWork` all of them; `onProgress` hears the
 * bytes copied so far as each file is about to be copied.
 * Everything but the keys, the model settings and the workspace files is put together in a
 * folder beside the data and moved in at the end. A copy that stops or fails removes that
 * folder; one that was killed leaves it behind, and the next copy removes it.
 * @param {{ from: string, to: string, workspace: string, profile?: string, dsh?: string, currentVersion?: string, signal?: AbortSignal,
 *   leaveRegenerable?: boolean, skipWork?: boolean, onProgress?: (bytes: number) => void }} options
 */
export async function importTeam({ from, to, workspace, profile, dsh, currentVersion, signal, leaveRegenerable = false, skipWork = false, onProgress }) {
  const found = findTeam(from)
  if (found === undefined) throw new Error(`There is no Bot team in ${from}`)
  const present = existsSync(join(to, 'bot', 'state.json')) ? readJson(join(to, 'bot', 'state.json')) : undefined
  if (Object.keys(present?.bots ?? {}).length > 0) throw new Error(`${to} already has a Bot team`)
  for (const name of (existsSync(to) ? readdirSync(to) : []).filter(entry => /^\.import-\d+$/u.test(entry))) {
    await rm(join(to, name), { recursive: true, force: true })
  }
  const stage = join(to, `.import-${String(Date.now())}`)
  try {
    let bytes = 0
    const seen = (size) => { bytes += size; onProgress?.(bytes) }
    return await copyThroughStage({ found, from, to, workspace, profile, dsh, currentVersion, signal, stage, leaveRegenerable, skipWork, seen })
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 5 }).catch((error) => { console.error(error) })
  }
}

async function copyThroughStage({ found, from, to, workspace, profile, dsh, currentVersion, signal, stage, leaveRegenerable, skipWork, seen }) {
  const oldBot = join(from, 'bot')
  signal?.throwIfAborted()
  await cpSeen(oldBot, join(stage, 'bot'), { recursive: true, seen, filter: path => !LEFT_BEHIND.has(relative(oldBot, path).split(/[\\/]/u)[0]) })
  const team = readJson(join(stage, 'bot', 'state.json'))
  // The new data location registers its own team workspace. A DSH Agent's Sessions do not move
  // to a fresh part, so they would go on working in the old team folder in the user's DSH home.
  delete team.workspaceId
  team.agents = {}
  // First-time import into the desktop app is not an in-place upgrade; seed the current app
  // version on the staged copy so the first launch does not pop an unexpected "What's new" dialog.
  if (typeof currentVersion === 'string' && currentVersion.trim() !== '') {
    team.lastSeenVersion = currentVersion.trim()
  }
  await writeFile(join(stage, 'bot', 'state.json'), JSON.stringify(team, null, 2))
  const { found: sessions, missing } = sessionDirs(from, sessionIdsOf(found.team))
  signal?.throwIfAborted()
  await copySessionDirs(from, stage, sessions, signal, seen)
  signal?.throwIfAborted()
  if (existsSync(join(from, 'attachments'))) await cpSeen(join(from, 'attachments'), join(stage, 'attachments'), { recursive: true, seen })

  signal?.throwIfAborted()
  await mkdir(workspace, { recursive: true })
  if (!skipWork && existsSync(join(oldBot, 'workspace'))) {
    const leave = leaveRegenerable ? path => path.split(/[\\/]/u).some(name => REGENERABLE.has(name)) : undefined
    // Bots that ran npm or pnpm there leave links, some of them to nothing.
    const skipped = await copyTree(join(oldBot, 'workspace'), workspace, { force: false, skip: true, signal, leave, seen })
    if (skipped.length > 0) console.warn('DS Bot: the import skipped what it could not read in the old team workspace:', skipped)
  }
  signal?.throwIfAborted()
  const keys = []
  const keptKeys = []
  for (const name of ['.credentials.yaml', '.env']) {
    const done = await copyKey(from, to, name)
    if (done === 'copied') keys.push(name)
    if (done === 'kept') keptKeys.push(name)
  }
  if (keptKeys.length > 0) console.warn(`DS Bot: the import kept the ${keptKeys.join(' and ')} that the data location has`)
  const rows = found.profiles.find(entry => entry.name === profile)?.rows ?? []
  if (rows.length > 0) await writeModelRows(to, rows)

  await moveSessionDirs(stage, to, sessions, signal)
  signal?.throwIfAborted()
  if (existsSync(join(stage, 'attachments'))) await cp(join(stage, 'attachments'), join(to, 'attachments'), { recursive: true, force: false })
  const summary = {
    from, at: new Date().toISOString(), ...(dsh ? { dsh } : {}),
    bots: found.bots, rooms: found.rooms, sessions: sessions.length, missingSessions: missing,
    keys, keptKeys, modelSettings: rows.length > 0 ? profile : null,
    ...(skipWork ? { workFiles: 'skipped' } : leaveRegenerable ? { workFiles: 'regenerable left out' } : {}),
  }
  signal?.throwIfAborted()
  await writeFile(join(stage, 'bot', 'imported.json'), `${JSON.stringify(summary, null, 2)}\n`)
  // Until this rename the data has no Bot team, so a copy that stopped can run again.
  await rm(join(to, 'bot'), { recursive: true, force: true })
  await rename(join(stage, 'bot'), join(to, 'bot'))
  return summary
}
