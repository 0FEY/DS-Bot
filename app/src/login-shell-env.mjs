import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { userInfo } from 'node:os'
import { posix } from 'node:path'

const DEFAULT_TIMEOUT_MS = 3000
const DEFAULT_MAX_SEARCH_BYTES = 64 * 1024
const DEFAULT_MAX_VALUE_BYTES = 64 * 1024
const LAUNCHD_PATH_ENTRIES = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/Library/Apple/usr/bin'])

const PROBE_ENV_EXACT_KEYS = new Set([
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PATH',
  'LANG',
  'TMPDIR',
  'TERM',
  'ZDOTDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'HOMEBREW_PREFIX',
  'HOMEBREW_CELLAR',
  'HOMEBREW_REPOSITORY',
  'NVM_DIR',
  'FNM_DIR',
  'VOLTA_HOME',
  'PNPM_HOME',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
  'MISE_DATA_DIR',
  'MISE_CONFIG_DIR',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'GOPATH',
  'GOROOT',
  'PYENV_ROOT',
  'RBENV_ROOT',
  'SDKMAN_DIR',
  'BUN_INSTALL',
  'DENO_INSTALL',
])

const isAllowedProbeEnvKey = (key) => (
  PROBE_ENV_EXACT_KEYS.has(key) || /^LC_[A-Z0-9_]+$/u.test(key)
)

const normalizeMacPathEntry = (entry) => {
  const collapsed = entry.replace(/\/+/gu, '/')
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed
}

export const isSparseMacPath = (pathValue) => {
  if (pathValue === undefined || pathValue === '') return true
  return String(pathValue)
    .split(':')
    .filter(entry => entry !== '')
    .every(entry => LAUNCHD_PATH_ENTRIES.has(normalizeMacPathEntry(entry)))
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
  if (end < 0) return undefined
  const value = stdout.slice(valueStart, end)
  return value.includes('\u0000') ? undefined : value
}

export const buildProbeEnv = (env = {}) => {
  const clean = {}
  if (env && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string' && isAllowedProbeEnvKey(key)) clean[key] = value
    }
  }
  clean.NO_COLOR = '1'
  return clean
}

const validShell = (shell) => (
  typeof shell === 'string'
  && shell.startsWith('/')
  && !/\s/u.test(shell)
  && !shell.includes('\u0000')
)

const userAccountShell = (userInfoImpl) => {
  try {
    const shell = userInfoImpl()?.shell
    return validShell(shell) ? shell : undefined
  } catch {
    return undefined
  }
}

const candidateShells = (env, userInfoImpl) => {
  const candidates = []
  const seen = new Set()
  const add = (shell) => {
    if (!validShell(shell) || seen.has(shell)) return
    seen.add(shell)
    candidates.push(shell)
  }
  add(env?.SHELL)
  add(userAccountShell(userInfoImpl))
  add('/bin/zsh')
  add('/bin/sh')
  return candidates
}

const isCshFamily = (shell) => {
  const name = posix.basename(shell)
  return name === 'csh' || name === 'tcsh'
}

const isFishShell = (shell) => posix.basename(shell) === 'fish'

const shellInvocation = (shell, startMarker, endMarker) => {
  if (isCshFamily(shell)) {
    return {
      args: ['-l'],
      stdio: ['pipe', 'pipe', 'ignore'],
      stdinScript: `if ($?PATH) then\n/usr/bin/printf "${startMarker}%s${endMarker}" "$PATH:q"\nendif\nexit\n`,
    }
  }
  if (isFishShell(shell)) {
    return {
      args: ['-ilc', `/usr/bin/printf "${startMarker}%s${endMarker}" (string join : -- $PATH)`],
      stdio: ['ignore', 'pipe', 'ignore'],
      stdinScript: undefined,
    }
  }
  return {
    args: ['-ilc', `/usr/bin/printf "${startMarker}%s${endMarker}" "\${PATH-}"`],
    stdio: ['ignore', 'pipe', 'ignore'],
    stdinScript: undefined,
  }
}

const killProcessGroup = (child, killImpl) => {
  const pid = child?.pid
  if (Number.isSafeInteger(pid) && pid > 1) {
    try {
      killImpl(-pid, 'SIGKILL')
      return
    } catch { /* the group is already gone, or this platform has no process groups */ }
  }
  try { child?.kill?.('SIGKILL') } catch { /* a probe must never fail Host startup */ }
}

const findMarkerPrefixStart = (buffer, marker) => {
  const minStart = Math.max(0, buffer.length - (marker.length - 1))
  const firstByte = marker[0]
  for (let i = minStart; i < buffer.length; i += 1) {
    if (buffer[i] === firstByte && marker.compare(buffer, i, buffer.length, 0, buffer.length - i) === 0) {
      return i
    }
  }
  return buffer.length
}

const probeCandidateShell = ({
  shell,
  probeEnv,
  timeoutMs,
  signal,
  spawnImpl,
  killImpl,
  maxSearchBytes,
  maxValueBytes,
}) => new Promise((resolve) => {
  if (signal?.aborted || !(Number.isFinite(timeoutMs) && timeoutMs > 0)) {
    resolve({ status: 'stop' })
    return
  }

  const nonce = randomBytes(12).toString('hex')
  const startMarker = `__DSBOT_LOGIN_PATH_START_${nonce}__`
  const endMarker = `__DSBOT_LOGIN_PATH_END_${nonce}__`
  const startBuf = Buffer.from(startMarker, 'utf8')
  const endBuf = Buffer.from(endMarker, 'utf8')
  const { args, stdio, stdinScript } = shellInvocation(shell, startMarker, endMarker)

  let child
  try {
    child = spawnImpl(shell, args, {
      env: { ...probeEnv, SHELL: shell },
      detached: true,
      stdio,
    })
  } catch {
    resolve({ status: 'fallback' })
    return
  }

  let settled = false
  let terminated = false
  let exited = false
  let exitCode = null
  let exitSignal = null
  let stdoutEnded = typeof child.stdout?.on !== 'function'

  let state = 'searching'
  let searchBytes = 0
  let searchCarry = Buffer.alloc(0)
  const valueChunks = []
  let valueBytes = 0
  let endCarry = Buffer.alloc(0)
  let capturedBuf = null

  const destroyPipes = () => {
    try { child.stdin?.destroy?.() } catch { /* ignore */ }
    try { child.stdout?.destroy?.() } catch { /* ignore */ }
  }

  const finish = (result) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
    resolve(result)
  }

  const terminate = (status = 'stop') => {
    if (terminated) return
    terminated = true
    if (!exited) killProcessGroup(child, killImpl)
    destroyPipes()
    finish({ status })
  }

  const onAbort = () => { terminate('stop') }
  const timer = setTimeout(onAbort, timeoutMs)
  timer.unref?.()
  signal?.addEventListener('abort', onAbort, { once: true })

  const tryResolveAfterExit = () => {
    if (settled || !exited) return
    if (exitCode !== 0 || exitSignal !== null) {
      destroyPipes()
      finish({ status: 'fallback' })
      return
    }
    if (state === 'captured') {
      destroyPipes()
      if (capturedBuf === null || capturedBuf.length === 0 || capturedBuf.includes(0)) {
        finish({ status: 'stop' })
        return
      }
      const value = capturedBuf.toString('utf8')
      finish(value === '' ? { status: 'stop' } : { status: 'ok', path: value })
      return
    }
    if (stdoutEnded) finish({ status: 'fallback' })
  }

  const consumeCapturing = (data) => {
    if (data.length === 0) return
    const combined = endCarry.length > 0 ? Buffer.concat([endCarry, data]) : data
    const endIdx = combined.indexOf(endBuf)
    if (endIdx >= 0) {
      if (valueBytes + endIdx > maxValueBytes) {
        terminate('stop')
        return
      }
      if (endIdx > 0) {
        valueChunks.push(Buffer.from(combined.subarray(0, endIdx)))
        valueBytes += endIdx
      }
      endCarry = Buffer.alloc(0)
      capturedBuf = Buffer.concat(valueChunks, valueBytes)
      valueChunks.length = 0
      state = 'captured'
      tryResolveAfterExit()
      return
    }
    const suffixStart = findMarkerPrefixStart(combined, endBuf)
    if (valueBytes + suffixStart > maxValueBytes) {
      terminate('stop')
      return
    }
    if (suffixStart > 0) {
      valueChunks.push(Buffer.from(combined.subarray(0, suffixStart)))
      valueBytes += suffixStart
    }
    endCarry = suffixStart < combined.length ? Buffer.from(combined.subarray(suffixStart)) : Buffer.alloc(0)
  }

  const onStdoutData = (chunk) => {
    if (settled || state === 'captured') return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    if (buffer.length === 0) return
    if (state === 'searching') {
      const combined = searchCarry.length > 0 ? Buffer.concat([searchCarry, buffer]) : buffer
      const startIdx = combined.indexOf(startBuf)
      if (startIdx >= 0) {
        if (searchBytes + startIdx > maxSearchBytes) {
          terminate('stop')
          return
        }
        searchCarry = Buffer.alloc(0)
        state = 'capturing'
        consumeCapturing(combined.subarray(startIdx + startBuf.length))
        return
      }
      const suffixStart = findMarkerPrefixStart(combined, startBuf)
      searchBytes += suffixStart
      if (searchBytes > maxSearchBytes) {
        terminate('stop')
        return
      }
      searchCarry = suffixStart < combined.length ? Buffer.from(combined.subarray(suffixStart)) : Buffer.alloc(0)
      return
    }
    consumeCapturing(buffer)
  }

  try {
    if (typeof child.stdout?.on === 'function') {
      child.stdout.on('data', onStdoutData)
      child.stdout.on('error', () => { stdoutEnded = true; tryResolveAfterExit() })
      child.stdout.once('end', () => { stdoutEnded = true; tryResolveAfterExit() })
      child.stdout.once('close', () => { stdoutEnded = true; tryResolveAfterExit() })
    }
    child.once('error', () => {
      exited = true
      terminate('fallback')
    })
    child.once('exit', (code, sig) => {
      exited = true
      exitCode = code
      exitSignal = sig
      tryResolveAfterExit()
    })
    child.once('close', (code, sig) => {
      if (!exited) {
        exited = true
        exitCode = code
        exitSignal = sig
      }
      stdoutEnded = true
      tryResolveAfterExit()
    })
    if (stdinScript !== undefined) {
      child.stdin?.on?.('error', () => {})
      child.stdin?.end?.(stdinScript)
    }
  } catch {
    terminate('fallback')
  }
})

const probeCandidates = async ({
  candidates,
  probeEnv,
  timeoutMs,
  signal,
  spawnImpl,
  killImpl,
  maxSearchBytes,
  maxValueBytes,
}) => {
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0)) return undefined
  const deadline = Date.now() + timeoutMs
  for (const shell of candidates) {
    if (signal?.aborted) return undefined
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) return undefined
    const result = await probeCandidateShell({
      shell,
      probeEnv,
      timeoutMs: remainingMs,
      signal,
      spawnImpl,
      killImpl,
      maxSearchBytes,
      maxValueBytes,
    })
    if (result.status === 'ok') return result.path
    if (result.status !== 'fallback') return undefined
  }
  return undefined
}

const resolvedCache = new Map()
const inFlightProbes = new Map()

const attachCaller = (key, entry, signal) => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve(undefined)
    return
  }
  entry.waiters += 1
  let done = false
  const cleanup = () => {
    signal?.removeEventListener('abort', onAbort)
  }
  const onAbort = () => {
    if (done) return
    done = true
    cleanup()
    entry.waiters -= 1
    if (entry.waiters === 0 && !entry.settled) {
      entry.cancelled = true
      if (inFlightProbes.get(key) === entry) inFlightProbes.delete(key)
      entry.controller.abort()
    }
    resolve(undefined)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  void entry.promise.then((value) => {
    if (done) return
    done = true
    cleanup()
    entry.waiters = Math.max(0, entry.waiters - 1)
    resolve(value)
  })
})

export const resolveLoginShellPath = ({
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  useCache = true,
  spawnImpl = spawn,
  killImpl = process.kill,
  userInfoImpl = userInfo,
  maxSearchBytes = DEFAULT_MAX_SEARCH_BYTES,
  maxValueBytes = DEFAULT_MAX_VALUE_BYTES,
} = {}) => {
  if (signal?.aborted) return Promise.resolve(undefined)

  const candidates = candidateShells(env, userInfoImpl)
  const probeEnv = buildProbeEnv(env)
  const runProbe = (probeSignal) => probeCandidates({
    candidates,
    probeEnv,
    timeoutMs,
    signal: probeSignal,
    spawnImpl,
    killImpl,
    maxSearchBytes,
    maxValueBytes,
  }).catch(() => undefined)

  if (!useCache) return runProbe(signal)

  const key = JSON.stringify([
    candidates[0],
    env?.HOME === undefined ? null : String(env.HOME),
    env?.ZDOTDIR === undefined ? null : String(env.ZDOTDIR),
    env?.XDG_CONFIG_HOME === undefined ? null : String(env.XDG_CONFIG_HOME),
  ])

  const cached = resolvedCache.get(key)
  if (cached !== undefined) return Promise.resolve(cached)

  let entry = inFlightProbes.get(key)
  if (entry === undefined) {
    const controller = new AbortController()
    entry = {
      controller,
      waiters: 0,
      settled: false,
      cancelled: false,
      promise: null,
    }
    entry.promise = runProbe(controller.signal).then((path) => {
      entry.settled = true
      const stillOwned = inFlightProbes.get(key) === entry
      if (stillOwned) inFlightProbes.delete(key)
      if (stillOwned && !entry.cancelled && !controller.signal.aborted && typeof path === 'string' && path !== '') {
        resolvedCache.set(key, path)
      }
      return path
    })
    inFlightProbes.set(key, entry)
  }

  return attachCaller(key, entry, signal)
}
