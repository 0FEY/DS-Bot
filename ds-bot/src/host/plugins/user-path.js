// User PATH resolution for plugin subprocesses (issue #2406).
//
// A desktop launch from the macOS Finder/Dock (or a Linux session manager) hands the
// host process a sparse launchd PATH like `/usr/bin:/bin:/usr/sbin:/sbin`. Nothing
// the user actually installed is on it: no Homebrew, no nvm/fnm/volta/asdf/mise, no
// npm global prefix. stdio MCP servers installed through npx/pnpm then break twice:
//   1. probing `npx`/`pnpm` against that sparse PATH finds nothing, and
//   2. even when the launcher itself resolves, the package it downloads is a shim
//      starting with `#!/usr/bin/env node`, and `env` looks `node` up in the CHILD's
//      PATH — so pnpm dies with `exec: node: not found` and the plugin never starts.
//
// The local-agent layer (`src/host/local-agents/discover.js`, read-only reference)
// solves the same problem for agent CLIs with a login-shell probe plus a list of
// well-known install folders. This module is the plugin-system twin: deliberately
// self-contained because the plugin env contract (closed allowlist, nullification
// overlay, verbatim declared env) differs from the agent env contract, and because
// the agent list carries CLI-specific folders a plugin subprocess has no business
// searching. What plugins need is exactly the user's own PATH, reconstructed:
//   1. the login shell's `$PATH` entries (nvm/fnm/asdf/mise inject themselves there),
//   2. the npm global prefix bin folder,
//   3. the directory containing the running Node binary, when it holds one —
//      DS Bot itself provably runs on this Node, so `env node` can always resolve it,
//   4. well-known user install folders (Homebrew, ~/.local/bin, volta, mise, asdf,
//      bun, pnpm, npm-global, scoop shims) that exist on disk.
//
// Everything here is additive: the parent PATH order leads, extras are deduplicated
// and appended, never replacing what the parent already has. Secret-bearing env is
// irrelevant — only PATH composition happens in this module.
//
// Probe hygiene contract (review round 1): every child process spawned here runs
// with a `sanitizePluginEnv`-scrubbed environment — never `discover.js`'s agent-CLI
// `cleanEnv()`, which would inject agent-specific search dirs into PATH and leak
// credential-shaped variables (`AWS_*`, `GITHUB_TOKEN`, `NPM_TOKEN`, `SSH_AUTH_SOCK`,
// `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`) into whatever the user's login shell executes.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { runProbeCommand } from '../local-agents/discover.js'
import { sanitizePluginEnv } from './env.js'

const LOGIN_PROBE_TIMEOUT_MS = 5_000
const MAX_EXTRA_DIRS = 128

// Unique sentinels bracketing the PATH output: login shells may echo profile noise,
// greetings, or command echoes onto stdout (broken `echo` in ~/.zshrc, fish greeting,
// keychain output). Only the slice between the LAST start marker and its matching
// end marker is trusted; everything else is discarded.
export const LOGIN_PATH_START = '__DSB_PATH_START__'
export const LOGIN_PATH_END = '__DSB_PATH_END__'

// The probe command intentionally never interpolates `$PATH` in POSIX shells:
// fish expands list variables element-wise without separators (`printf %s "$PATH"`
// concatenates entries into garbage), so a uniform external-printer approach keeps
// every shell honest. fish gets its own `(string join : -- $PATH)` form because
// `/usr/bin/printenv` does not understand fish syntax and POSIX shells lack
// fish's `string` builtin. The trailing `echo` guarantees a newline before the end
// marker even when the printer omits one (GNU coreutils `printenv PATH` behavior).
function loginPathCommand(shell) {
  if (typeof shell === 'string' && basename(shell) === 'fish') {
    return `echo ${LOGIN_PATH_START}; string join : -- $PATH; echo; echo ${LOGIN_PATH_END}`
  }
  return `echo ${LOGIN_PATH_START}; /usr/bin/printenv PATH; echo; echo ${LOGIN_PATH_END}`
}

// Well-known install folders checked with existsSync, mirroring the user-facing
// subset of the local-agent search list (agent-CLI-specific folders deliberately excluded).
function wellKnownDirs({ home = homedir(), platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const candidates = [
    join(home, '.local', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.npm-global', 'bin'),
    platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(home, '.local', 'share', 'pnpm'),
    platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm') : '',
    platform === 'win32' ? join(home, 'scoop', 'shims') : '',
    join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]
  const out = []
  for (const dir of candidates) {
    if (dir !== '' && !out.includes(dir) && exists(dir)) out.push(dir)
  }
  return out
}

// The directory of the running runtime when it actually contains a Node binary.
// A plain `node` host trivially qualifies; an Electron host does not (its binary is
// the app executable), so the folder is honestly skipped there instead of polluting PATH.
function nodeRuntimeDir({ execPath = process.execPath, platform = process.platform, exists = existsSync } = {}) {
  const dir = dirname(execPath)
  const names = platform === 'win32' ? ['node.exe'] : ['node']
  return names.some(name => exists(join(dir, name))) ? dir : null
}

// Extract the trusted PATH slice out of raw probe stdout: the content between the
// LAST start sentinel and the first end sentinel that follows it. Profile noise
// before the last start marker (including any spurious earlier marker a profile
// happens to echo) is discarded; output without the bracket pair yields null and
// contributes no directories at all — a partial parse of noisy output is worse
// than none because garbage lines can concatenate into phantom directories.
export function extractLoginPathSlice(raw) {
  const text = String(raw ?? '')
  const start = text.lastIndexOf(LOGIN_PATH_START)
  if (start === -1) return null
  const rest = text.slice(start + LOGIN_PATH_START.length)
  const end = rest.indexOf(LOGIN_PATH_END)
  if (end === -1) return null
  return rest.slice(0, end)
}

// Login-shell probe output, split into clean directory entries. Input must be the
// sentinel-bracketed raw stdout of the probe command; entries containing control
// characters (`\r`, `\n`, `\0`) are rejected because a real directory never carries
// them and their presence means noise leaked inside the bracket. Exported for tests;
// the split is delimiter-aware because POSIX shells speak `:`.
export function parseLoginPathOutput(text, { delim = delimiter, max = MAX_EXTRA_DIRS } = {}) {
  const slice = extractLoginPathSlice(text)
  if (slice === null) return []
  return [...new Set(
    slice
      .split(delim)
      .map(entry => entry.trim())
      .filter(entry => (entry.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry))
        && !entry.includes('\r') && !entry.includes('\n') && !entry.includes('\0')),
  )].slice(0, max)
}

// The environment every probe child spawned from this module runs with: the plugin
// env contract's allowlist applied to the parent process env. This never inherits
// `discover.js`'s agent-CLI environment — its PATH would inject agent search dirs
// and its copy of the parent env would carry credential-shaped variables into the
// user's login shell startup and npm. `pathOverride` replaces any inherited PATH
// spelling case-insensitively so the child sees exactly one composed PATH.
export function pluginProbeEnv({ baseEnv = process.env, pathOverride } = {}) {
  const env = sanitizePluginEnv(baseEnv)
  if (typeof pathOverride === 'string') {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH') delete env[key]
    }
    env.PATH = pathOverride
  }
  return env
}

async function defaultProbe(file, args, { env } = {}) {
  const result = await runProbeCommand(file, args, {
    timeoutMs: LOGIN_PROBE_TIMEOUT_MS,
    env: env ?? pluginProbeEnv(),
  })
  return result.ok ? result.stdout : undefined
}

// Last non-empty line of a probe's stdout: `npm prefix -g` prints exactly one line,
// but a noisy npmrc script or shell wrapper can prepend junk.
function lastMeaningfulLine(raw) {
  const lines = String(raw ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return lines.at(-1)
}

// True when `npm` exists in one of the candidate PATH directories. Existence-only
// (not X_OK): npm resolution is best-effort and the actual spawn reports its own
// failure — the check exists so no useless child process is spawned when npm is
// clearly absent, and so a prefix probe never runs against an uncomposed PATH.
function npmExistsOnPath(pathValue, { platform, exists }) {
  const sep = platform === 'win32' ? ';' : ':'
  const names = platform === 'win32' ? ['npm.cmd', 'npm.exe', 'npm'] : ['npm']
  for (const dir of String(pathValue ?? '').split(sep)) {
    if (!dir) continue
    for (const name of names) {
      try {
        if (exists(join(dir, name))) return true
      } catch { /* skip unreadable entries */ }
    }
  }
  return false
}

// Module-level frozen result of the one-time login-shell probe. Frozen forever once
// the probe settles — including when it failed — because the probe result feeds the
// MCP mount config hash, and a PATH that flips mid-session would thrash mounts into
// pointless restarts. Well-known dirs are still re-evaluated live in userPathDirs().
let frozenLoginDirs = null
let probeInflight = null

/**
 * Resolve the login shell's PATH entries once per process. The probe never throws:
 * a hung or missing shell yields an empty list, and the well-known fallbacks still
 * cover Homebrew and version managers. Pass `probe` in tests to bypass the real
 * shell; a custom probe is neither cached nor shared. The probe runs strictly in
 * sequence: login shell first, then `npm prefix -g` against the candidate PATH
 * composed from the login result plus the parent PATH — never concurrently with a
 * PATH that does not yet know where npm lives.
 */
export async function refreshUserPathDirs({
  probe,
  shell = process.env.SHELL || '/bin/sh',
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  execPath = process.execPath,
  home = homedir(),
} = {}) {
  if (typeof probe === 'function') {
    const out = []
    const loginOut = await probe(shell, ['-l', '-c', loginPathCommand(shell)]).catch(() => undefined)
    const loginDirs = typeof loginOut === 'string' ? parseLoginPathOutput(loginOut) : []
    if (loginDirs.length > 0) out.push(...loginDirs)
    const parentKey = pathKeyOf(env)
    const parentPath = typeof env?.[parentKey] === 'string' ? env[parentKey] : ''
    const runtimeDir = nodeRuntimeDir({ execPath, platform, exists })
    const candidate = buildChildPath(parentPath, {
      extraDirs: [
        ...loginDirs,
        ...(runtimeDir !== null ? [runtimeDir] : []),
        ...wellKnownDirs({ home, platform, env, exists }),
      ],
      delim: platform === 'win32' ? ';' : ':',
    })
    if (npmExistsOnPath(candidate, { platform, exists })) {
      const prefix = await probe('npm', ['prefix', '-g'], { env: pluginProbeEnv({ baseEnv: env, pathOverride: candidate }) }).catch(() => undefined)
      const line = typeof prefix === 'string' ? lastMeaningfulLine(prefix) : undefined
      if (line) {
        const npmBin = platform === 'win32' ? line : join(line, 'bin')
        if (!out.includes(npmBin)) out.push(npmBin)
      }
    }
    return [...new Set(out)]
  }
  if (frozenLoginDirs !== null) return frozenLoginDirs
  if (platform === 'win32') {
    frozenLoginDirs = []
    return frozenLoginDirs
  }
  probeInflight ??= (async () => {
    const baseEnv = pluginProbeEnv()
    const out = []
    // Step 1: the login shell knows nvm/fnm/asdf/mise. Bracketed output parsing
    // discards profile noise, and fish gets a list-aware command.
    const loginOut = await defaultProbe(shell, ['-l', '-c', loginPathCommand(shell)], { env: baseEnv })
    const loginDirs = []
    if (typeof loginOut === 'string') {
      for (const dir of parseLoginPathOutput(loginOut)) {
        if (existsSync(dir)) {
          loginDirs.push(dir)
          out.push(dir)
        }
      }
    }
    // Step 2: only after the login result is in, compose the candidate PATH
    // (parent + login entries + runtime/well-known dirs) and probe npm's global
    // prefix against THAT — the sparse launchd PATH alone rarely carries npm.
    const parentKey = pathKeyOf(process.env)
    const parentPath = typeof process.env?.[parentKey] === 'string' ? process.env[parentKey] : ''
    const runtimeDir = nodeRuntimeDir()
    const candidate = buildChildPath(parentPath, {
      extraDirs: [
        ...loginDirs,
        ...(runtimeDir !== null ? [runtimeDir] : []),
        ...wellKnownDirs(),
      ],
      delim: ':',
    })
    if (npmExistsOnPath(candidate, { platform, exists: existsSync })) {
      const prefix = await defaultProbe('npm', ['prefix', '-g'], {
        env: pluginProbeEnv({ pathOverride: candidate }),
      })
      const line = typeof prefix === 'string' ? lastMeaningfulLine(prefix) : undefined
      if (line) {
        const npmBin = join(line, 'bin')
        if (!out.includes(npmBin) && existsSync(npmBin)) out.push(npmBin)
      }
    }
    frozenLoginDirs = [...new Set(out)]
    return frozenLoginDirs
  })().finally(() => { probeInflight = null })
  return probeInflight
}

/**
 * Extra directories (beyond the parent PATH) a plugin subprocess may need, deduped
 * in lookup order: frozen login-shell entries, then the running Node's bin folder,
 * then well-known install folders that exist. Pure and synchronous so both command
 * probing and child-env construction can share it; `loginDirs` is injectable for tests.
 */
export function userPathDirs({
  loginDirs = frozenLoginDirs ?? [],
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  execPath = process.execPath,
  home = homedir(),
} = {}) {
  const out = []
  for (const dir of loginDirs) {
    if (typeof dir === 'string' && dir !== '' && !out.includes(dir)) out.push(dir)
  }
  const runtimeDir = nodeRuntimeDir({ execPath, platform, exists })
  if (runtimeDir !== null && !out.includes(runtimeDir)) out.push(runtimeDir)
  for (const dir of wellKnownDirs({ home, platform, env, exists })) {
    if (!out.includes(dir)) out.push(dir)
  }
  return out.slice(0, MAX_EXTRA_DIRS)
}

/**
 * Compose the child PATH string: the parent's entries first in their original order,
 * then each extra dir once. Empty pieces are dropped; extras already present in
 * the parent PATH are never duplicated.
 */
export function buildChildPath(parentPath, { extraDirs = [], delim = delimiter } = {}) {
  const dirs = String(parentPath ?? '').split(delim).filter(Boolean)
  for (const extra of extraDirs) {
    if (typeof extra === 'string' && extra !== '' && !dirs.includes(extra)) dirs.push(extra)
  }
  return dirs.join(delim)
}

// Case-insensitive PATH key lookup (Windows spells it `Path`).
export function pathKeyOf(env) {
  if (!env || typeof env !== 'object') return 'PATH'
  return Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
}

/**
 * The explicit PATH entry for a plugin child's env config, given the base env the
 * host would otherwise pass. Returns `{ key, value }` — `key` preserves the parent
 * spelling (`Path` on Windows) so the merged child env carries exactly one PATH.
 * The default extra dirs and the separator both follow the TARGET platform, so a
 * win32 child path is always `;`-joined even when computed from a POSIX host test.
 */
export function childPathEntry(env = process.env, {
  extraDirs = userPathDirs({ env, platform }),
  platform = process.platform,
} = {}) {
  const isWin = platform === 'win32'
  const delim = isWin ? ';' : ':'
  const key = pathKeyOf(env)
  const parentValue = env && typeof env === 'object' && typeof env[key] === 'string' ? env[key] : ''
  return { key, value: buildChildPath(parentValue, { extraDirs, delim }) }
}
