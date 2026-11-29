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
// records the kernel identity of its process in the lock (`pidStart`): the starttime field
// of /proc on Linux, `ps lstart` read at a fixed timezone on macOS, the kernel UTC start
// time from PowerShell on Windows. A pid reused by a later process cannot keep that
// identity. And where the identity cannot be read at all while the pid is alive — an
// overloaded machine that times the probe out, restricted permissions — the probe stays
// conservative and leaves the lock alone: a truly dead holder fails the pid check itself,
// so the lock is still freed at once and this never deadlocks. Only a lock with no
// identity in it at all (written before this existed) falls back to the heartbeat alone.
// The token, not the pid, decides ownership: a holder that finds another token has lost
// the lock.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { win32 } from 'node:path'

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

// `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()` is the kernel start time in 100ns
// ticks since 1601 UTC: timezone- and locale-free, stable for the life of one process.
// The absolute powershell.exe under SystemRoot goes first, a bare one is the fallback for
// a machine whose SystemRoot a minimal image or sandbox does not carry. Anything but a
// missing shell — a dead pid, a timeout — is an answer too: there is no identity to read.
function powershellFileTime(pid) {
  const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`
  const options = { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  const shell = process.env.SystemRoot
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const candidates = shell === 'powershell.exe' ? [shell] : [shell, 'powershell.exe']
  for (const candidate of candidates) {
    try {
      const trimmed = execFileSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', command], options).trim()
      return /^\d+$/.test(trimmed) ? trimmed : undefined
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === 'powershell.exe') return undefined
    }
  }
  return undefined
}

// The kernel identity of `pid` on this machine, or undefined where it cannot be known
// (an unsupported platform, a dead or foreign pid, no /proc). Linux reads one pure-memory
// file; macOS forks ps once per claim and per rare stale-lock probe — never on a fresh
// heartbeat path; Windows pays one cold-starting PowerShell for the same rare cases. The
// pid must be a plain integer: it ends up in a file path and a shell command line.
export function processStartDefault(platform, pid) {
  if (!Number.isSafeInteger(pid) || pid < 0) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      return procStatStart(readFileSync(`/proc/${pid}/stat`, 'utf8'), pid)
    }
    if (platform === 'darwin') {
      const output = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
        // LC_ALL pins the date format, but not the timezone: a machine that changes its
        // timezone (or lives through a DST jump) would print a different string for the
        // very same process, and the probe would misread a live holder as a reused pid.
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      const start = powershellFileTime(pid)
      return start === undefined ? undefined : `win:${start}`
    }
  } catch {}
  return undefined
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
} = {}) {
  const token = randomUUID()
  let timer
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
  // This process's identity, asked once per held lock: on macOS and Windows it costs a
  // fork, and the answer never changes for the life of the process. Only a successful
  // read is cached — one that failed may succeed at the next claim. And only a real own
  // pid (or a caller that injects its own processStart) pays the fork at all: a made-up
  // pid, as in tests, never spawns ps or PowerShell.
  const ownProcessStart = () => {
    if (!startKnown && (pid === process.pid || processStart !== processStartDefault)) {
      const start = startOf(pid)
      if (start !== undefined) {
        ownStart = start
        startKnown = true
      }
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
    // pid. Only the process identity can tell them apart, and when the lock records one
    // the identity decides fully: a match means the very process is alive, a mismatch a
    // reused pid. An identity that cannot be read at all — a machine so loaded that ps
    // or PowerShell times out, restricted permissions — is no evidence of death either,
    // so the probe stays conservative and never takes the lock from a live pid: a truly
    // dead holder fails the pid check above, freeing the lock at once without deadlock.
    if (typeof holder.pidStart === 'string' && holder.pidStart !== '') {
      const start = startOf(holder.pid)
      return start === undefined || start === holder.pidStart
    }
    // A lock from before process identities: the heartbeat alone decides, as it always did.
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

  // Take the lock if it is free or its holder is gone. Returns undefined when this
  // process holds it, else what the lock file says about the holder.
  function claim() {
    if (owns()) return undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // The process identity is read at most once per process — the one fork on macOS
        // and Windows — when the lock is written, never per heartbeat.
        const record = { pid, host, token, since: now() }
        const start = ownProcessStart()
        if (start !== undefined) record.pidStart = start
        writeFileSync(path, JSON.stringify(record), { flag: 'wx' })
        stop()
        timer = setInterval(beat, beatMs)
        timer.unref?.()
        held.add(release)
        return undefined
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
      }
      const holder = read()
      if (live(holder)) return holder ?? {}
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
    return read() ?? {}
  }

  function release() {
    stop()
    held.delete(release)
    if (owns()) {
      try { unlinkSync(path) } catch {}
    }
  }

  return { claim, owns, release, read }
}
