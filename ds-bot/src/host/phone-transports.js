// Host-side transport helpers for DS Bot remote access:
//   - Tailscale detection + private `tailscale serve` HTTPS bridge (never `funnel`)
//   - SSH availability probe + managed reverse tunnel (`ssh -N -R`) & manual command builder
//   - Custom Relay Server connectivity & auth-mode latency probe
import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process'
import { networkInterfaces as nodeNetworkInterfaces } from 'node:os'
import { promisify } from 'node:util'
import { LINK_PATH } from '../../link.js'

const execFileAsync = promisify(nodeExecFile)

export const DEFAULT_DIRECT_PORT = 8789
export const DEFAULT_TAILSCALE_SERVE_PORT = 8443
export const DEFAULT_SSH_REMOTE_PORT = 8787
export const DEFAULT_SSH_PORT = 22

const PROBE_TIMEOUT_MS = 4_000
const SERVE_TIMEOUT_MS = 8_000
const TEST_TIMEOUT_MS = 6_000
const DEFAULT_SSH_READY_GRACE_MS = 1_200
const DEFAULT_SSH_RETRY_MS = [2_000, 30_000]
const MAX_STDERR_LINE = 240

const SERVER_RE = /^wss?:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/i
const DNS_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i

function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

export function isTailscaleIp(ip) {
  if (typeof ip !== 'string') return false
  const parts = ip.split('.')
  if (parts.length !== 4) return false
  const nums = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : -1))
  if (nums.some(n => n < 0 || n > 255)) return false
  // Tailscale IPv4 range is CGNAT 100.64.0.0/10 (100.64.0.0 - 100.127.255.255).
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127
}

export function normalizeWsServerUrl(raw) {
  const entered = String(raw ?? '').trim().replace(/\/+$/, '')
  if (entered === '') return ''
  if (!SERVER_RE.test(entered)) throw new Error('The Server address must start with ws:// or wss://')
  const parsed = new URL(entered)
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('The Server address must not include credentials')
  }
  return parsed.pathname === '/' ? `${entered}${LINK_PATH}` : entered
}

export function normalizePort(raw, fallback, { min = 1, max = 65535, allowZero = false } = {}) {
  if (raw === undefined || raw === null || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n)) throw new Error(`Port must be an integer between ${min} and ${max}`)
  if (allowZero && n === 0) return 0
  if (n < min || n > max) throw new Error(`Port must be between ${min} and ${max}`)
  return n
}

export function validateSshTarget(raw) {
  const target = String(raw ?? '').trim()
  if (target === '') return ''
  if (target.length > 255 || target.startsWith('-') || /\s/.test(target) || hasControlChar(target)) {
    throw new Error('SSH target must be a valid host (e.g. user@server) without spaces or a leading dash')
  }
  return target
}

export function validateIdentityFile(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  if (value.length > 512 || value.startsWith('-') || hasControlChar(value)) {
    throw new Error('SSH identity file path is invalid')
  }
  return value
}

export function tailscaleCandidates(platform = process.platform) {
  if (platform === 'darwin') {
    return [
      'tailscale',
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
    ]
  }
  if (platform === 'win32') {
    return [
      'tailscale.exe',
      'tailscale',
      'C:\\Program Files\\Tailscale\\tailscale.exe',
    ]
  }
  return ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale']
}

function findTailscaleInterfaceIp(networkInterfacesFn = nodeNetworkInterfaces) {
  let ifaces
  try { ifaces = networkInterfacesFn() } catch { return null }
  let fallbackIp = null
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    if (!Array.isArray(list)) continue
    const looksLikeTs = /^(?:utun|tailscale|ts)/i.test(name) || /tailscale/i.test(name)
    for (const entry of list) {
      if (!entry || entry.internal) continue
      const family = typeof entry.family === 'number' ? entry.family : (entry.family === 'IPv4' ? 4 : 6)
      if (family !== 4 || !isTailscaleIp(entry.address)) continue
      if (looksLikeTs) return entry.address
      if (fallbackIp === null) fallbackIp = entry.address
    }
  }
  return fallbackIp
}

function defaultExecFile(file, args, options) {
  return execFileAsync(file, args, { windowsHide: true, ...options })
}

export async function probeTailscale({
  execFileFn = defaultExecFile,
  networkInterfacesFn = nodeNetworkInterfaces,
  platform = process.platform,
} = {}) {
  const candidates = tailscaleCandidates(platform)
  let cliPath = null
  let statusJson = null
  let lastCliError = null

  for (const bin of candidates) {
    try {
      const { stdout } = await execFileFn(bin, ['status', '--json'], {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      })
      cliPath = bin
      statusJson = JSON.parse(String(stdout ?? '{}'))
      break
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      // CLI exists but tailscaled may be stopped or logged out; remember it and stop searching.
      if (typeof error?.stdout === 'string' && error.stdout.trim().startsWith('{')) {
        try {
          cliPath = bin
          statusJson = JSON.parse(error.stdout)
          break
        } catch { /* fall through */ }
      }
      cliPath = bin
      lastCliError = firstLine(error?.stderr || error?.message || String(error))
      break
    }
  }

  if (statusJson !== null && typeof statusJson === 'object') {
    const backendState = typeof statusJson.BackendState === 'string' ? statusJson.BackendState : 'Unknown'
    const self = statusJson.Self && typeof statusJson.Self === 'object' ? statusJson.Self : {}
    const ips = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []
    const ip = ips.find(isTailscaleIp) ?? findTailscaleInterfaceIp(networkInterfacesFn)
    const rawDns = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.+$/, '') : ''
    const dnsName = rawDns !== '' && DNS_HOST_RE.test(rawDns) ? rawDns : null
    const nodeName = typeof self.HostName === 'string' && self.HostName.trim() !== ''
      ? self.HostName.trim()
      : (dnsName ? dnsName.split('.')[0] : null)
    const certDomains = Array.isArray(statusJson.CertDomains) ? statusJson.CertDomains.filter(d => typeof d === 'string' && d.trim() !== '') : []
    const running = backendState === 'Running' && (ip !== null || dnsName !== null)
    return {
      installed: true,
      cliPath,
      running,
      backendState,
      ip: ip ?? null,
      dnsName,
      nodeName,
      httpsEnabled: certDomains.length > 0,
      ...(running ? {} : { error: backendState === 'NeedsLogin' ? 'Tailscale is installed but not signed in' : `Tailscale is ${backendState}` }),
    }
  }

  const fallbackIp = findTailscaleInterfaceIp(networkInterfacesFn)
  if (fallbackIp !== null) {
    return {
      installed: true,
      cliPath,
      running: true,
      backendState: 'Running',
      ip: fallbackIp,
      dnsName: null,
      nodeName: null,
      httpsEnabled: false,
    }
  }

  return {
    installed: cliPath !== null,
    cliPath,
    running: false,
    backendState: cliPath !== null ? 'Stopped' : 'NotInstalled',
    ip: null,
    dnsName: null,
    nodeName: null,
    httpsEnabled: false,
    error: lastCliError ?? (cliPath !== null ? 'Tailscale is not running' : 'Tailscale is not installed'),
  }
}

export async function probeSsh({ execFileFn = defaultExecFile } = {}) {
  try {
    const { stdout, stderr } = await execFileFn('ssh', ['-V'], { timeout: PROBE_TIMEOUT_MS })
    const version = firstLine(String(stderr || stdout || ''))
    return { available: true, version: version || 'OpenSSH' }
  } catch (error) {
    if (error?.code === 'ENOENT') return { available: false, version: null }
    const version = firstLine(String(error?.stderr || error?.stdout || ''))
    if (/openssh|ssh/i.test(version)) return { available: true, version }
    return { available: false, version: null }
  }
}

/**
 * Manages a private `tailscale serve --bg --https=<port> http://127.0.0.1:<localPort>` route.
 * Never invokes `tailscale funnel`: access stays strictly inside the user's own Tailnet.
 */
export class TailscaleServeBridge {
  constructor({ cliPath, servePort = DEFAULT_TAILSCALE_SERVE_PORT, localPort, execFileFn = defaultExecFile }) {
    this.cliPath = cliPath
    this.servePort = normalizePort(servePort, DEFAULT_TAILSCALE_SERVE_PORT)
    this.localPort = normalizePort(localPort, DEFAULT_DIRECT_PORT)
    this.execFileFn = execFileFn
    this.active = false
  }

  async start() {
    if (!this.cliPath) throw new Error('Tailscale CLI not found')
    const args = ['serve', '--bg', `--https=${this.servePort}`, `http://127.0.0.1:${this.localPort}`]
    try {
      await this.execFileFn(this.cliPath, args, { timeout: SERVE_TIMEOUT_MS })
      this.active = true
    } catch (error) {
      const detail = firstLine(error?.stderr || error?.stdout || error?.message || String(error))
      throw new Error(detail ? `Tailscale Serve failed: ${detail}` : 'Tailscale Serve failed')
    }
  }

  async stop() {
    if (!this.active || !this.cliPath) return
    this.active = false
    try {
      await this.execFileFn(this.cliPath, ['serve', `--https=${this.servePort}`, 'off'], { timeout: SERVE_TIMEOUT_MS })
    } catch { /* best-effort teardown */ }
  }
}

/**
 * Maintains an outbound `ssh -N -R` reverse tunnel pointing to the host's local DirectHostLink.
 * Uses `BatchMode=yes` and `ExitOnForwardFailure=yes` so auth or bind failures surface immediately.
 */
export class SshTunnelBridge {
  constructor({
    target,
    sshPort = DEFAULT_SSH_PORT,
    identityFile = '',
    remoteBind = '127.0.0.1',
    remotePort = DEFAULT_SSH_REMOTE_PORT,
    localPort = DEFAULT_DIRECT_PORT,
    spawnFn = nodeSpawn,
    readyGraceMs = DEFAULT_SSH_READY_GRACE_MS,
    retryMs = DEFAULT_SSH_RETRY_MS,
    onStatus,
  }) {
    this.target = validateSshTarget(target)
    if (!this.target) throw new Error('SSH target is required for managed reverse tunnel')
    this.sshPort = normalizePort(sshPort, DEFAULT_SSH_PORT)
    this.identityFile = validateIdentityFile(identityFile)
    this.remoteBind = remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
    this.remotePort = normalizePort(remotePort, DEFAULT_SSH_REMOTE_PORT, { min: 1024, max: 65535 })
    this.localPort = normalizePort(localPort, DEFAULT_DIRECT_PORT, { min: 1, max: 65535 })
    this.spawnFn = spawnFn
    this.readyGraceMs = readyGraceMs
    this.retryMs = retryMs
    this.onStatus = onStatus

    this.running = false
    this.status = 'stopped'
    this.error = undefined
    this.child = null
    this.readyTimer = null
    this.retryTimer = null
    this.killTimer = null
    this.delay = retryMs[0]
  }

  buildArgs() {
    const args = [
      '-N', '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=15',
    ]
    if (this.sshPort !== DEFAULT_SSH_PORT) args.push('-p', String(this.sshPort))
    if (this.identityFile) args.push('-i', this.identityFile)
    args.push('-R', `${this.remoteBind}:${this.remotePort}:127.0.0.1:${this.localPort}`, '--', this.target)
    return args
  }

  start() {
    if (this.running) return
    this.running = true
    this.delay = this.retryMs[0]
    this.launch()
  }

  async stop() {
    this.running = false
    this.clearTimers()
    const child = this.child
    this.child = null
    if (child && child.exitCode === null && !child.killed) {
      await new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null }
          resolve()
        }
        child.once('exit', finish)
        child.once('error', finish)
        try { child.kill('SIGTERM') } catch { finish(); return }
        this.killTimer = setTimeout(() => {
          this.killTimer = null
          try { child.kill('SIGKILL') } catch {}
          finish()
        }, 2_000)
        this.killTimer.unref?.()
      })
    }
    this.setStatus('stopped')
  }

  setStatus(status) {
    if (status === this.status) return
    this.status = status
    this.onStatus?.(status)
  }

  clearTimers() {
    if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null }
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null }
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null }
  }

  launch() {
    if (!this.running) return
    this.clearTimers()
    this.setStatus('connecting')
    let stderrBuf = ''
    let child
    try {
      child = this.spawnFn('ssh', this.buildArgs(), {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
    } catch (error) {
      this.error = firstLine(error?.message || String(error))
      this.setStatus('offline')
      this.scheduleRetry()
      return
    }
    this.child = child
    let established = false

    child.stderr?.on('data', (chunk) => {
      stderrBuf = `${stderrBuf}${String(chunk)}`.slice(-2048)
    })

    this.readyTimer = setTimeout(() => {
      this.readyTimer = null
      if (!this.running || this.child !== child || child.exitCode !== null) return
      established = true
      this.delay = this.retryMs[0]
      this.error = undefined
      this.setStatus('online')
    }, this.readyGraceMs)
    this.readyTimer.unref?.()

    const onEnd = (code, signal, err) => {
      if (this.child !== child) return
      this.child = null
      if (this.readyTimer) { clearTimeout(this.readyTimer); this.readyTimer = null }
      if (!this.running) {
        this.setStatus('stopped')
        return
      }
      const stderrLine = lastNonEmptyLine(stderrBuf)
      this.error = err
        ? firstLine(err.message || String(err))
        : stderrLine || (signal ? `SSH tunnel terminated (${signal})` : `SSH tunnel exited (code ${code ?? 1})`)
      this.setStatus('offline')
      if (established) this.delay = this.retryMs[0]
      this.scheduleRetry()
    }

    child.once('error', err => onEnd(null, null, err))
    child.once('exit', (code, signal) => onEnd(code, signal, null))
  }

  scheduleRetry() {
    if (!this.running) return
    const wait = this.delay
    this.delay = Math.min(this.delay * 2, this.retryMs[1])
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.launch()
    }, wait)
    this.retryTimer.unref?.()
  }
}

function shellQuote(arg) {
  const str = String(arg)
  if (/^[a-zA-Z0-9._:@/=-]+$/.test(str)) return str
  return `'${str.replace(/'/g, `'\\''`)}'`
}

export function buildSshCommands({
  localPort = DEFAULT_DIRECT_PORT,
  remoteBind = '127.0.0.1',
  remotePort = DEFAULT_SSH_REMOTE_PORT,
  target = '',
  sshPort = DEFAULT_SSH_PORT,
  identityFile = '',
  hostLabel = 'this-computer',
} = {}) {
  const safeTarget = target ? shellQuote(target) : 'user@your-server'
  const portFlag = sshPort && Number(sshPort) !== DEFAULT_SSH_PORT ? ` -p ${Number(sshPort)}` : ''
  const keyFlag = identityFile ? ` -i ${shellQuote(identityFile)}` : ''
  const bind = remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  return {
    reverseForward: `ssh -N -R ${bind}:${remotePort}:127.0.0.1:${localPort}${portFlag}${keyFlag} ${safeTarget}`,
    localForward: `ssh -N -L ${localPort}:127.0.0.1:${localPort} ${shellQuote(hostLabel)}`,
  }
}

export function extractSshHostname(target) {
  const clean = String(target ?? '').trim()
  if (!clean) return ''
  const at = clean.lastIndexOf('@')
  return (at >= 0 ? clean.slice(at + 1) : clean).trim()
}

export async function testRelayServer(rawUrl, { fetchFn = fetch } = {}) {
  let normalized
  try {
    normalized = normalizeWsServerUrl(rawUrl)
  } catch (error) {
    return { ok: false, error: error.message }
  }
  if (!normalized) return { ok: false, error: 'Enter a Relay Server URL first' }

  const base = new URL(normalized)
  base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:'
  const prefix = base.pathname.replace(/\/v1\/link\/?$/, '').replace(/\/+$/, '')
  const healthUrl = `${base.origin}${prefix}/healthz`
  const authUrl = `${base.origin}${prefix}/v1/auth-info`

  const started = Date.now()
  let authMode = 'unknown'
  let authIssuer = null
  try {
    const authRes = await fetchFn(authUrl, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    })
    const latencyMs = Math.max(1, Date.now() - started)
    if (authRes.ok) {
      const json = await authRes.json().catch(() => null)
      if (json && typeof json === 'object') {
        authMode = json.authMode === 'required' || json.authMode === 'optional' || json.authMode === 'off'
          ? json.authMode
          : 'off'
        authIssuer = typeof json.authIssuer === 'string' ? json.authIssuer : null
      }
      return { ok: true, url: normalized, latencyMs, authMode, authIssuer, status: authRes.status }
    }
    // Older self-hosted relay servers without /v1/auth-info still answer /healthz.
    const healthRes = await fetchFn(healthUrl, {
      redirect: 'error',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    })
    const healthLatency = Math.max(1, Date.now() - started)
    if (healthRes.ok) {
      return { ok: true, url: normalized, latencyMs: healthLatency, authMode: 'off', authIssuer: null, status: healthRes.status }
    }
    return { ok: false, url: normalized, latencyMs: healthLatency, status: healthRes.status, error: `Server answered HTTP ${healthRes.status}` }
  } catch (error) {
    return {
      ok: false,
      url: normalized,
      error: firstLine(error?.cause?.message || error?.message || String(error)) || 'Could not reach the Server',
    }
  }
}

function firstLine(text) {
  const line = String(text ?? '').split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ''
  return line.length > MAX_STDERR_LINE ? `${line.slice(0, MAX_STDERR_LINE)}…` : line
}

function lastNonEmptyLine(text) {
  const lines = String(text ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  return last.length > MAX_STDERR_LINE ? `${last.slice(0, MAX_STDERR_LINE)}…` : last
}
