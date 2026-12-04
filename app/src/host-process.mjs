// Runs the Host in plain Node on Linux, Electron's Node mode elsewhere, and owns its lifetime.
// Follows DeepSeek Harness apps/desktop/src/host-process.ts (MIT); see NOTICE.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { buildProbeEnv, isSparseMacPath, mergeLoginShellPath, resolveLoginShellPath } from './login-shell-env.mjs'

const STDERR_TAIL_CHARS = 8 * 1024

// Electron on Linux leaks system glib symbols into sharp's bundled libvips.
export function hostExecutable(runtimeDir, platform = process.platform) {
  return platform === 'linux'
    ? join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
    : process.execPath
}

// The web server prints its launch URL, and the launch token or proxy credentials in it must never surface.
const redact = (text) => {
  let out = text
  if (out.includes('token=')) out = out.replace(/([?&]token=)[^&\s]+/gu, '$1<hidden>')
  if (out.includes('://') && out.includes('@')) out = out.replace(/((?:https?|socks(?:4a?|5h?)?):\/\/)[^/\s"'<>@]+@/giu, '$1<hidden>@')
  return out
}

// Command-line Git config inherited from a parent shell breaks the Bots' terminal tool:
// dsh-subprocess's scrubbedParentEnv() strips GIT_CONFIG_KEY_n but keeps GIT_CONFIG_COUNT
// and GIT_CONFIG_VALUE_n, and git then exits 128 on a missing key (#2291). The whole group
// is dropped at this child-env boundary — as in ds-bot/src/host/git-config-env.js — while
// GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM / GIT_CONFIG_NOSYSTEM stay, and the input is not mutated.
export const scrubHostEnv = (env) => Object.fromEntries(
  Object.entries(env).filter(([key]) => !/^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/iu.test(key)),
)

// The engine's own report of a failure is on the Host's stderr; the error box
// gets its tail with the message so the real cause reaches the user.
export const withLogTail = (message, stderr) => {
  const tail = redact(stderr.trim())
  return tail === '' ? message : `${message}:\n${tail}`
}

export const hostStoppedMessage = (code, signal) => (
  typeof signal === 'string' && signal !== ''
    ? `The DSH Host stopped (exit ${String(code)}, signal ${signal})`
    : `The DSH Host stopped (exit ${String(code)})`
)

const settlesWithin = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(() => { resolve(false) }, ms)
  void promise.then(() => { clearTimeout(timer); resolve(true) })
})

export class HostProcess {
  #options
  #platform
  #child
  #ready
  #exit
  #stderr = ''
  #stopping = false
  #failed = false
  #probeAbort
  #rejectReady
  #messageListeners = new Set()

  /**
   * @param {{ entry: string, cwd: string, env: NodeJS.ProcessEnv, pnpm: string, onFailure: (error: Error) => void, output?: (stream: 'stdout' | 'stderr', text: string) => void, redactOutput?: boolean, resolveLoginPath?: (options: { env: NodeJS.ProcessEnv, signal: AbortSignal }) => Promise<string | undefined>, spawnImpl?: typeof spawn }} options
   *   `onFailure` receives the first unexpected failure, also after the Host was ready. `output`
   *   takes the Host's output with the launch token hidden (unless `redactOutput: false`); by default it goes to this process's.
   */
  constructor(options, platform = process.platform) { this.#options = options; this.#platform = platform }

  /**
   * @returns {Promise<{ url: string, injections: unknown[] } | { unreadable: string[] }>} the Host's launch URL
   *   and index injections; for the first-run check, the Sessions it cannot read
   */
  start() {
    this.#ready ??= new Promise((resolve, reject) => {
      this.#rejectReady = reject
      const { env } = this.#options
      const baseEnv = scrubHostEnv(env)
      const childEnv = { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' }
      if (this.#platform === 'darwin' && isSparseMacPath(baseEnv.PATH)) {
        void this.#probeAndSpawn(baseEnv, childEnv, resolve, reject).catch(reject)
        return
      }
      this.#spawnChild(childEnv, resolve, reject)
    })
    return this.#ready
  }

  async #probeAndSpawn(baseEnv, childEnv, resolve, reject) {
    const { resolveLoginPath = resolveLoginShellPath } = this.#options
    if (this.#stopping) {
      reject(new Error('The DSH Host start was stopped'))
      return
    }
    const probeAbort = new AbortController()
    this.#probeAbort = probeAbort
    let loginPath
    try {
      loginPath = await resolveLoginPath({ env: buildProbeEnv(baseEnv), signal: probeAbort.signal })
    } catch { /* a PATH probe must never fail Host startup */ }
    finally {
      if (this.#probeAbort === probeAbort) this.#probeAbort = undefined
    }
    if (this.#stopping) {
      reject(new Error('The DSH Host start was stopped'))
      return
    }
    if (typeof loginPath === 'string' && loginPath !== '') childEnv.PATH = mergeLoginShellPath(loginPath, baseEnv.PATH)
    this.#spawnChild(childEnv, resolve, reject)
  }

  #spawnChild(childEnv, resolve, reject) {
    const { entry, cwd, env, pnpm, output = (stream, text) => { process[stream].write(text) }, redactOutput = true, spawnImpl = spawn } = this.#options
    const child = spawnImpl(hostExecutable(env.DS_BOT_RUNTIME_DIR, this.#platform), ['--expose-internals', entry, pnpm], {
      cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    this.#child = child
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { output('stdout', redactOutput ? redact(chunk) : chunk) })
    child.stderr.on('data', (chunk) => {
      output('stderr', redactOutput ? redact(chunk) : chunk)
      this.#stderr = (this.#stderr + chunk).slice(-STDERR_TAIL_CHARS)
    })
    child.on('message', (message) => {
      for (const listener of this.#messageListeners) listener(message)
      if (message?.type === 'ready') resolve({ url: message.url, injections: message.injections })
      else if (message?.type === 'checked') resolve({ unreadable: message.unreadable })
      else if (message?.type === 'fatal') this.#fail(new Error(withLogTail(message.message, this.#stderr)), reject)
    })
    child.once('error', (error) => { this.#fail(error, reject) })
    this.#exit = new Promise((done) => {
      child.once('close', (code, signal) => {
        this.#fail(new Error(withLogTail(hostStoppedMessage(code, signal), this.#stderr)), reject)
        done()
      })
    })
  }

  onMessage(listener) { this.#messageListeners.add(listener); return () => this.#messageListeners.delete(listener) }

  send(message) {
    if (!this.#child?.connected) throw new Error('The DSH Host IPC channel is closed')
    this.#child.send(message)
  }

  /**
   * Ask the Host to shut down, then end it if it does not exit in time. With `now`, it is ended
   * at once instead: a start that goes on in another folder has no use for this Host's boot or
   * for an orderly shutdown of its data, which goes away with it.
   */
  async stop({ now = false } = {}) {
    const child = this.#child
    const probeAbort = this.#probeAbort
    if (child === undefined && probeAbort === undefined) return
    this.#stopping = true
    if (probeAbort !== undefined) {
      probeAbort.abort()
      if (this.#rejectReady !== undefined) this.#fail(new Error('The DSH Host start was stopped'), this.#rejectReady)
    }
    if (child === undefined) return
    if (now) child.kill()
    else {
      if (child.connected) child.send({ type: 'shutdown' }, (error) => { if (error) console.error(error) })
      if (!await settlesWithin(this.#exit, 10_000)) child.kill()
    }
    if (!await settlesWithin(this.#exit, 5_000)) child.kill('SIGKILL')
    this.#child = undefined
  }

  #fail(error, reject) {
    reject(error)
    if (this.#failed || this.#stopping) return
    this.#failed = true
    this.#options.onFailure(error)
  }
}
