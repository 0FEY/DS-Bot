import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

const DEFAULT_TIMEOUT_MS = 3000
const MAX_STDOUT_BYTES = 64 * 1024
const START_MARKER = '__DSBOT_LOGIN_PATH_START__'
const END_MARKER = '__DSBOT_LOGIN_PATH_END__'
const PROBE_COMMAND = `printf "${START_MARKER}%s${END_MARKER}" "$PATH"`
const LAUNCHD_PATH_ENTRIES = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/Library/Apple/usr/bin'])

export const isSparseMacPath = (pathValue) => {
  if (pathValue === undefined || pathValue === '') return true
  return String(pathValue).split(':').filter(entry => entry !== '').every(entry => LAUNCHD_PATH_ENTRIES.has(entry))
}

export const mergeLoginShellPath = (loginPath, currentPath) => {
  const seen = new Set()
  const merged = []
  for (const value of [loginPath, currentPath]) {
    if (typeof value !== 'string') continue
    for (const entry of value.split(':')) {
      if (entry === '' || seen.has(entry)) continue
      seen.add(entry)
      merged.push(entry)
    }
  }
  return merged.join(':')
}

export const extractSentinelValue = (stdout, startMarker, endMarker) => {
  const start = stdout.indexOf(startMarker)
  if (start < 0) return undefined
  const valueStart = start + startMarker.length
  const end = stdout.indexOf(endMarker, valueStart)
  return end < 0 ? undefined : stdout.slice(valueStart, end)
}

const validShell = (shell) => typeof shell === 'string' && shell.startsWith('/') && !/\s/u.test(shell) && !shell.includes('\u0000')

const loginShell = (env) => {
  if (validShell(env.SHELL)) return env.SHELL
  return existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh'
}

const scrubProbeEnv = (env) => Object.fromEntries(
  Object.entries(env).filter(([key]) => {
    const upper = key.toUpperCase()
    return !upper.startsWith('GIT_CONFIG_') && upper !== 'ELECTRON_RUN_AS_NODE'
  }),
)

const killProcessGroup = (child) => {
  if (typeof child?.pid === 'number') {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch { /* the group is already gone, or this platform has no process groups */ }
  }
  try { child?.kill?.('SIGKILL') } catch { /* a probe must never fail Host startup */ }
}

const probeLoginShellPath = ({ shell, env, timeoutMs, signal, spawnImpl, maxStdoutBytes }) => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve(undefined)
    return
  }

  let child
  try {
    child = spawnImpl(shell, ['-ilc', PROBE_COMMAND], {
      env: scrubProbeEnv(env),
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    resolve(undefined)
    return
  }

  const chunks = []
  let capturedBytes = 0
  let settled = false
  const finish = (value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    resolve(value)
  }
  const terminate = () => {
    killProcessGroup(child)
    finish(undefined)
  }
  const abort = () => { terminate() }
  const timer = setTimeout(abort, timeoutMs)
  timer.unref?.()
  signal?.addEventListener('abort', abort, { once: true })

  try {
    if (typeof child.stdout?.on === 'function') {
      child.stdout.on('data', (chunk) => {
        if (settled) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        const room = Math.max(0, maxStdoutBytes - capturedBytes)
        const kept = buffer.subarray(0, Math.min(buffer.length, room))
        if (kept.length > 0) chunks.push(kept)
        capturedBytes += kept.length
        if (buffer.length > room) terminate()
      })
    }
    child.once('error', terminate)
    child.once('close', () => {
      const stdout = Buffer.concat(chunks).toString('utf8')
      const path = extractSentinelValue(stdout, START_MARKER, END_MARKER)
      finish(path === undefined || path === '' ? undefined : path)
    })
  } catch {
    terminate()
  }
})

const probeCache = new Map()

export const resolveLoginShellPath = ({
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  useCache = true,
  spawnImpl = spawn,
  maxStdoutBytes = MAX_STDOUT_BYTES,
} = {}) => {
  const shell = loginShell(env)
  const home = typeof env.HOME === 'string' ? env.HOME : ''
  const probe = () => probeLoginShellPath({ shell, env, timeoutMs, signal, spawnImpl, maxStdoutBytes }).catch(() => undefined)
  if (!useCache) return probe()

  const key = `${shell}\0${home}`
  const existing = probeCache.get(key)
  if (existing !== undefined) return existing
  const pending = probe()
  probeCache.set(key, pending)
  void pending.then((path) => {
    if (path === undefined && probeCache.get(key) === pending) probeCache.delete(key)
  })
  return pending
}
