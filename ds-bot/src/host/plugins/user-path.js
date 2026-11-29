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
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { runProbeCommand } from '../local-agents/discover.js'

const LOGIN_PROBE_TIMEOUT_MS = 5_000
const MAX_EXTRA_DIRS = 128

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

// `$SHELL -l -c 'printf %s "$PATH"'` output, split into clean directory entries.
// Exported for tests; the split is delimiter-aware because POSIX shells speak `:`.
export function parseLoginPathOutput(text, { delim = delimiter, max = MAX_EXTRA_DIRS } = {}) {
  return [...new Set(
    String(text ?? '')
      .split(delim)
      .map(entry => entry.trim())
      .filter(entry => entry.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry)),
  )].slice(0, max)
}

async function defaultProbe(file, args) {
  const result = await runProbeCommand(file, args, { timeoutMs: LOGIN_PROBE_TIMEOUT_MS })
  return result.ok ? result.stdout : undefined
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
 * shell; a custom probe is neither cached nor shared.
 */
export async function refreshUserPathDirs({ probe, shell = process.env.SHELL || '/bin/sh' } = {}) {
  if (typeof probe === 'function') {
    const out = []
    const loginOut = await probe(shell, ['-l', '-c', 'printf %s "$PATH"']).catch(() => undefined)
    if (typeof loginOut === 'string') out.push(...parseLoginPathOutput(loginOut))
    const prefix = await probe('npm', ['prefix', '-g']).catch(() => undefined)
    if (typeof prefix === 'string' && prefix.trim()) {
      const npmBin = join(prefix.trim(), 'bin')
      if (!out.includes(npmBin)) out.push(npmBin)
    }
    return [...new Set(out)]
  }
  if (frozenLoginDirs !== null) return frozenLoginDirs
  if (process.platform === 'win32') {
    frozenLoginDirs = []
    return frozenLoginDirs
  }
  probeInflight ??= (async () => {
    // The two probes are independent: the login shell knows nvm/fnm/asdf/mise,
    // npm knows its own global prefix even when the shell init never exported it.
    const [loginOut, prefix] = await Promise.all([
      defaultProbe(shell, ['-l', '-c', 'printf %s "$PATH"']),
      // `npm bin -g` is gone since npm 9; the prefix holds the bin folder.
      defaultProbe('npm', ['prefix', '-g']),
    ])
    const out = []
    if (typeof loginOut === 'string') {
      // Entries that do not exist are useless for resolution and drop out here —
      // including the single concatenated garbage line a fish login shell produces
      // for `printf %s "$PATH"` (fish expands the list without a separator).
      for (const dir of parseLoginPathOutput(loginOut)) {
        if (existsSync(dir)) out.push(dir)
      }
    }
    if (typeof prefix === 'string' && prefix.trim()) {
      const npmBin = join(prefix.trim(), 'bin')
      if (!out.includes(npmBin) && existsSync(npmBin)) out.push(npmBin)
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
 */
export function childPathEntry(env = process.env, {
  extraDirs = userPathDirs({ env }),
  platform = process.platform,
} = {}) {
  const isWin = platform === 'win32'
  const delim = isWin ? ';' : delimiter
  const key = pathKeyOf(env)
  const parentValue = env && typeof env === 'object' && typeof env[key] === 'string' ? env[key] : ''
  return { key, value: buildChildPath(parentValue, { extraDirs, delim }) }
}
