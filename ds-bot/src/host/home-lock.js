// One writer per plugin home. dsh Web and dsh Desktop share ~/.dsh, and each host keeps
// the team in memory and writes state.json whole, so two hosts at once would undo each
// other's changes. The first host to load takes `state.lock`; a second one only reads.
//
// The lock is a small JSON file (pid, host, a random token) whose mtime the holder bumps
// on a timer. A live holder on the same host needs both: a process that still runs under
// that pid and a heartbeat fresher than `staleMs` — or, when the heartbeat is older than
// that, proof that the pid is still the very process that wrote the lock. The heartbeat
// alone cannot tell a holder whose event loop is stalled (heavy load, a laptop waking
// from sleep before the first beat lands) from a crashed one, and taking the lock from a
// stalled-but-alive holder gives two writers at once — the worst outcome. So the holder
// records the kernel identity of its process in the lock (`pidStart`, from /proc on
// Linux and `ps lstart` on macOS), which a reused pid cannot keep, and on Windows keeps
// a small `.alive` guard file open, whose deletion the OS mediates. Only a lock with no
// identity in it at all (written before this existed) falls back to the heartbeat alone.
// The token, not the pid, decides ownership: a holder that finds another token has lost
// the lock.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'

export function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === 'EPERM'
  }
}

// The 22nd field of /proc/<pid>/stat, the process start time in clock ticks since boot:
// stable for the life of one process and different for any later process that reuses the
// pid. The command in parentheses may itself contain spaces and closing parentheses, so
// the fields after it count from the LAST ')'.
export function procStatStart(stat, pid) {
  if (typeof stat !== 'string' || !stat.startsWith(`${pid} (`)) return undefined
  const close = stat.lastIndexOf(')')
  if (close === -1) return undefined
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const start = fields[19]
  return start !== undefined && /^\d+$/.test(start) ? start : undefined
}

// `ps -o lstart=` prints one line with the process start time; a dead or foreign pid
// makes ps print nothing and exit nonzero. The exact string is the same for every probe
// of one process, so it identifies it without parsing.
export function psLstart(output) {
  const trimmed = output.trim()
  return trimmed === '' ? undefined : trimmed
}

// The kernel identity of `pid` on this machine, or undefined where it cannot be known
// (an unsupported platform, a dead or foreign pid, no /proc). Linux reads one pure-memory
// file; macOS forks ps once per claim and per rare stale-lock probe — never on a fresh
// heartbeat path.
function processStartDefault(platform, pid) {
  try {
    if (platform === 'linux' || platform === 'android') {
      return procStatStart(readFileSync(`/proc/${pid}/stat`, 'utf8'), pid)
    }
    if (platform === 'darwin') {
      const output = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C' },
      })
      return psLstart(output)
    }
  } catch {}
  return undefined
}

// A guard file name is always `<lock basename>.<uuid>.alive`, so it can never name a
// path outside the lock's directory: anything else in a corrupt or hostile lock file is
// not a guard and must not be probed, let alone deleted.
const guardNamePattern = (lockBase) => new RegExp(
  `^${lockBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.alive$`,
)

// Windows has no /proc and ps; instead the OS itself keeps the proof: the holder opens
// its guard file and keeps the descriptor, and what happens to the file's name is up to
// the kernel. EBUSY/EPERM/EACCES on the unlink means another process still holds it —
// the holder is alive, however stalled. And because Node opens files sharing deletion,
// the unlink may instead succeed on a live file, leaving it delete-pending: nothing can
// be created under its name until the last handle closes, so a failed recreation is the
// same proof of life, while a successful one means the OS had already closed the dead
// holder's handles. The probe deletes the guard file; that is safe because the only live
// process it could belong to is the dead holder the takeover then replaces.
function probeGuardFile(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    if (error?.code === 'EBUSY' || error?.code === 'EPERM' || error?.code === 'EACCES') return true
    return undefined
  }
  try {
    const fd = openSync(path, 'wx')
    closeSync(fd)
    try { unlinkSync(path) } catch {}
    return false
  } catch {
    return true
  }
}

// A quit that ends the process without running the plugin's cleanup (a shutdown
// timeout, a signal handler that exits) still lets go of the lock: an exit listener
// deletes the file this process wrote, and only while its token is still in it, so a
// host that lost the lock never erases the new holder's.
const held = new Set()
process.once('exit', () => {
  for (const release of held) {
    try { release() } catch {}
  }
})

export function homeLock(path, {
  staleMs = 60_000,
  beatMs = 15_000,
  host = hostname(),
  pid = process.pid,
  isAlive = pidAlive,
  now = Date.now,
  platform = process.platform,
  processStart = processStartDefault,
  guardAlive,
} = {}) {
  const token = randomUUID()
  const lockBase = basename(path)
  const guardPattern = guardNamePattern(lockBase)
  // Only Windows needs the guard file; Linux and macOS read the process identity instead.
  // An injected guardAlive (tests) decides what a probe says instead of the file system.
  const probeGuard = guardAlive ?? (platform === 'win32' ? probeGuardFile : () => undefined)
  let timer
  // The guard this process keeps open while it holds the lock: { path, fd }.
  let guard
  let ownStart
  let startKnown = false

  // undefined: no lock file; null: a file that does not parse (being written right now).
  const read = () => {
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      return error?.code === 'ENOENT' ? undefined : null
    }
  }
  const age = () => {
    try { return now() - statSync(path).mtimeMs } catch { return Infinity }
  }
  const startOf = (target) => {
    try {
      const start = processStart(platform, target)
      return typeof start === 'string' && start !== '' ? start : undefined
    } catch {
      return undefined
    }
  }
  // This process's identity, asked once per held lock: on macOS ps costs a fork, and the
  // answer never changes for the life of the process.
  const ownProcessStart = () => {
    if (!startKnown) {
      ownStart = startOf(pid)
      startKnown = true
    }
    return ownStart
  }

  const live = (holder) => {
    if (holder === undefined) return false
    if (holder === null) return age() < staleMs
    if (holder.host !== host) return age() < staleMs
    if (holder.pid === pid) return false
    if (!isAlive(holder.pid)) return false
    if (age() < staleMs) return true
    // The pid is alive but the heartbeat stopped: either the holder is stalled (heavy
    // load, a machine just woken) or it is dead and an unrelated process now owns the
    // pid. Only the process identity can tell them apart.
    if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
      const start = startOf(holder.pid)
      if (start !== undefined) return start === holder.pidStart
    }
    if (typeof holder.guard === 'string' && guardPattern.test(holder.guard)) {
      const verdict = probeGuard(join(dirname(path), holder.guard))
      if (verdict !== undefined) return verdict
    }
    // A lock from before process identities, or a machine that cannot read them:
    // the heartbeat alone decides, as it always did.
    return false
  }
  const owns = () => read()?.token === token

  const beat = () => {
    if (!owns()) {
      stop()
      return
    }
    const time = new Date(now())
    try { utimesSync(path, time, time) } catch {}
  }
  const stop = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }

  const openGuard = () => {
    if (platform !== 'win32') return undefined
    const name = `${lockBase}.${token}.alive`
    const file = join(dirname(path), name)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, 'wx')
        return { name, file, fd }
      } catch (error) {
        // The token is random, so a leftover can only be this instance's own from a
        // claim that failed between creating the guard and writing the lock.
        if (error?.code === 'EEXIST' && attempt === 0) {
          try { unlinkSync(file) } catch {}
          continue
        }
        return undefined
      }
    }
    return undefined
  }
  const closeGuard = () => {
    if (guard === undefined) return
    const { file, fd } = guard
    guard = undefined
    try { closeSync(fd) } catch {}
    try { unlinkSync(file) } catch {}
  }

  // Take the lock if it is free or its holder is gone. Returns undefined when this
  // process holds it, else what the lock file says about the holder.
  function claim() {
    if (owns()) return undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Windows only: the guard goes first, so the lock file never names a guard the
        // OS does not yet hold for this process. The process identity is read once for the
        // process — the one ps fork on macOS — never per heartbeat. Once open the guard
        // survives a failed attempt and is reused or cleaned up when claim gives up.
        guard ??= openGuard()
        const record = { pid, host, token, since: now() }
        const start = ownProcessStart()
        if (start !== undefined) record.pidStart = start
        if (guard !== undefined) record.guard = guard.name
        writeFileSync(path, JSON.stringify(record), { flag: 'wx' })
        stop()
        timer = setInterval(beat, beatMs)
        timer.unref?.()
        held.add(release)
        return undefined
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          closeGuard()
          throw error
        }
      }
      const holder = read()
      if (live(holder)) {
        closeGuard()
        return holder ?? {}
      }
      const current = read()
      const unchanged = holder === null
        ? current === null
        : holder?.token !== undefined
          ? current?.token === holder.token
          : JSON.stringify(current) === JSON.stringify(holder)
      if (unchanged) {
        try { unlinkSync(path) } catch {}
      }
    }
    closeGuard()
    return read() ?? {}
  }

  function release() {
    stop()
    held.delete(release)
    if (owns()) {
      try { unlinkSync(path) } catch {}
    }
    closeGuard()
  }

  return { claim, owns, release, read }
}
