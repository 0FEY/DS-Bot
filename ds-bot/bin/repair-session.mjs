import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as zlib from 'node:zlib'
import {
  decompressZstdFrames,
  deriveVisibleMessages,
  diagnoseV4Log,
  encodePhysicalEventRow,
  parseSessionLogBuffer,
  planSessionLogRepair,
  serializeSessionLogRows,
  summarizeViolations,
} from '../src/host/session-log-repair.js'

export { decompressZstdFrames, diagnoseV4Log, planSessionLogRepair, summarizeViolations }

const FORMAT_CATALOG_PKG = '@deepseek-ai/dsh-session-format-catalog'
const OFFICIAL_DSH_PKG = /^@deepseek-ai\/dsh(?:-|$)/
const SEED_DSH_PKGS = [
  '@deepseek-ai/dsh',
  '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-session-query',
]
const MAX_BFS_PACKAGES = 128
const HERE = dirname(fileURLToPath(import.meta.url))

function isFormatCatalog(value) {
  return value !== null && typeof value === 'object'
    && typeof value.currentVersion === 'number'
    && typeof value.createRestore === 'function'
    && typeof value.encodeCurrentEvent === 'function'
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return undefined
  }
}

const HARDLINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'ENOSYS', 'EINVAL'])

function isPathWithin(targetPath, rootDir) {
  const rel = relative(rootDir, targetPath)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isWithinAnyRoot(targetPath, roots) {
  return roots.some(root => isPathWithin(targetPath, root))
}

function normalizeAnchorDir(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return undefined
  const trimmed = candidate.trim()
  try {
    const stat = statSync(trimmed)
    if (stat.isFile()) return dirname(trimmed)
    if (stat.isDirectory()) return trimmed
  } catch {
    return undefined
  }
  return undefined
}

function computeAllowedRealRoots(anchorDir) {
  const roots = new Set()
  let realAnchor
  try {
    realAnchor = realpathSync(anchorDir)
    roots.add(realAnchor)
  } catch {
    return []
  }
  for (const base of new Set([anchorDir, realAnchor])) {
    const nm = join(base, 'node_modules')
    if (existsSync(nm)) {
      try { roots.add(realpathSync(nm)) } catch { /* ignore */ }
    }
  }
  // When an anchor points directly at an installed `@deepseek-ai/dsh*` package inside
  // `.../node_modules/@deepseek-ai/<pkg>`, allow resolving its sibling dependencies within
  // that same enclosing `node_modules` directory (never above it and never via NODE_PATH).
  const anchorManifest = readJsonSafe(join(realAnchor, 'package.json'))
  if (typeof anchorManifest?.name === 'string' && OFFICIAL_DSH_PKG.test(anchorManifest.name)) {
    for (const dir of new Set([anchorDir, realAnchor])) {
      const scopeDir = dirname(dir)
      const nmDir = dirname(scopeDir)
      if (basename(scopeDir) === '@deepseek-ai' && basename(nmDir) === 'node_modules') {
        try { roots.add(realpathSync(nmDir)) } catch { /* ignore */ }
      }
    }
  }
  return [...roots]
}

/**
 * Verify that a resolved entrypoint belongs to a package whose nearest `package.json`
 * actually declares `name === '@deepseek-ai/dsh-session-format-catalog'` before loading it.
 */
function verifyFormatCatalogEntry(entryPath) {
  if (typeof entryPath !== 'string' || entryPath === '') return false
  let real
  try {
    real = realpathSync(entryPath)
  } catch {
    return false
  }
  let dir = dirname(real)
  for (;;) {
    const manifestPath = join(dir, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest = readJsonSafe(manifestPath)
      return manifest?.name === FORMAT_CATALOG_PKG
    }
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
}

function pickManifestExportTarget(target) {
  if (typeof target === 'string') return target
  if (target !== null && typeof target === 'object' && !Array.isArray(target)) {
    for (const key of ['import', 'node', 'default', 'require']) {
      const hit = pickManifestExportTarget(target[key])
      if (hit !== undefined) return hit
    }
  }
  return undefined
}

function resolvePublicPackageEntry(realPkgDir, allowedRealRoots) {
  const manifestPath = join(realPkgDir, 'package.json')
  const manifest = readJsonSafe(manifestPath)
  if (manifest?.name !== FORMAT_CATALOG_PKG) return undefined

  let candidate
  try {
    // Resolving relative '.' reads this package's own `exports`/`main` without consulting
    // NODE_PATH, global module paths, or ancestor `node_modules`.
    candidate = createRequire(manifestPath).resolve('.')
  } catch {
    const rawTarget = manifest?.exports !== undefined
      ? pickManifestExportTarget(
          typeof manifest.exports === 'string' || !('.' in manifest.exports)
            ? manifest.exports
            : manifest.exports['.'],
        )
      : manifest?.main
    if (typeof rawTarget === 'string' && rawTarget.length > 0) {
      candidate = resolve(realPkgDir, rawTarget)
    }
  }
  if (typeof candidate !== 'string' || candidate === '') return undefined
  let realEntry
  try {
    realEntry = realpathSync(candidate)
  } catch {
    return undefined
  }
  if (!isPathWithin(realEntry, realPkgDir)) return undefined
  if (!isWithinAnyRoot(realEntry, allowedRealRoots)) return undefined
  return verifyFormatCatalogEntry(realEntry) ? realEntry : undefined
}

function resolvePackageDirBounded(fromDir, pkgName, allowedRealRoots) {
  const pkgParts = pkgName.split('/')
  let dir = fromDir
  for (;;) {
    let realDir
    try {
      realDir = realpathSync(dir)
    } catch {
      return undefined
    }
    if (!isWithinAnyRoot(realDir, allowedRealRoots)) return undefined
    const candidate = basename(dir) === 'node_modules'
      ? join(dir, ...pkgParts)
      : join(dir, 'node_modules', ...pkgParts)
    const manifestFile = join(candidate, 'package.json')
    if (existsSync(manifestFile)) {
      try {
        const realPkgDir = realpathSync(candidate)
        if (isWithinAnyRoot(realPkgDir, allowedRealRoots)) {
          const manifest = readJsonSafe(join(realPkgDir, 'package.json'))
          if (manifest?.name === pkgName) return { realPkgDir, manifest }
        }
      } catch { /* ignore */ }
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function findFormatCatalogFromAnchor(candidate) {
  const anchorDir = normalizeAnchorDir(candidate)
  if (anchorDir === undefined) return undefined
  const allowedRealRoots = computeAllowedRealRoots(anchorDir)
  if (allowedRealRoots.length === 0) return undefined

  let realAnchorDir
  try { realAnchorDir = realpathSync(anchorDir) } catch { return undefined }

  // Direct package anchor (e.g. `--dsh-install` pointing at the format-catalog package itself).
  const anchorManifest = readJsonSafe(join(realAnchorDir, 'package.json'))
  if (anchorManifest?.name === FORMAT_CATALOG_PKG) {
    const selfEntry = resolvePublicPackageEntry(realAnchorDir, allowedRealRoots)
    if (selfEntry !== undefined) return selfEntry
  }

  // Fast path: direct bounded lookup inside the anchor's own `node_modules` tree.
  const directPkg = resolvePackageDirBounded(anchorDir, FORMAT_CATALOG_PKG, allowedRealRoots)
  if (directPkg !== undefined) {
    const directEntry = resolvePublicPackageEntry(directPkg.realPkgDir, allowedRealRoots)
    if (directEntry !== undefined) return directEntry
  }

  // Bounded BFS over public `@deepseek-ai/dsh*` package manifests strictly within `allowedRealRoots`
  // so strict pnpm symlink graphs (`@deepseek-ai/dsh` -> `dsh-session-persistence-jsonl` -> catalog)
  // resolve cleanly without consulting NODE_PATH or probing undocumented DSH internal subdirectories.
  const queue = []
  const visited = new Set()
  const enqueuePkg = (realPkgDir, manifest) => {
    if (realPkgDir === undefined || manifest === undefined) return
    if (visited.has(realPkgDir) || visited.size >= MAX_BFS_PACKAGES) return
    if (!isWithinAnyRoot(realPkgDir, allowedRealRoots)) return
    visited.add(realPkgDir)
    queue.push({ dir: realPkgDir, manifest })
  }

  if (anchorManifest !== undefined) enqueuePkg(realAnchorDir, anchorManifest)
  for (const seed of SEED_DSH_PKGS) {
    const found = resolvePackageDirBounded(anchorDir, seed, allowedRealRoots)
    if (found !== undefined) enqueuePkg(found.realPkgDir, found.manifest)
  }

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const directCatalog = resolvePackageDirBounded(next.dir, FORMAT_CATALOG_PKG, allowedRealRoots)
    if (directCatalog !== undefined) {
      const hit = resolvePublicPackageEntry(directCatalog.realPkgDir, allowedRealRoots)
      if (hit !== undefined) return hit
    }
    const deps = new Set([
      ...Object.keys(next.manifest?.dependencies ?? {}),
      ...Object.keys(next.manifest?.optionalDependencies ?? {}),
      ...Object.keys(next.manifest?.peerDependencies ?? {}),
    ])
    for (const dep of deps) {
      if (dep === FORMAT_CATALOG_PKG) continue
      if (!OFFICIAL_DSH_PKG.test(dep)) continue
      const found = resolvePackageDirBounded(next.dir, dep, allowedRealRoots)
      if (found !== undefined) enqueuePkg(found.realPkgDir, found.manifest)
    }
  }
  return undefined
}

function addAncestorCandidates(target, startPath) {
  if (typeof startPath !== 'string' || startPath === '') return
  let dir
  try {
    const stat = statSync(startPath)
    dir = stat.isDirectory() ? startPath : dirname(startPath)
  } catch {
    dir = dirname(startPath)
  }
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(dir, 'node_modules'))) target.push(dir)
    if (basename(dir) === 'bin') {
      const libModules = join(dirname(dir), 'lib', 'node_modules')
      if (existsSync(libModules)) target.push(dirname(libModules))
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
}

async function discoverDoctorDshAnchor(env) {
  try {
    const { findDshInstallAnchor } = await import('./ds-bot-doctor.mjs')
    return findDshInstallAnchor({ bin: env?.DSH_BIN ?? 'dsh', includeHarnessEnv: false })
  } catch {
    return undefined
  }
}

async function collectSearchAnchors({ dshInstall, env, execPath }) {
  const candidates = []
  if (dshInstall !== undefined) {
    candidates.push(resolve(dshInstall))
    return candidates
  }
  if (env?.DSH_INSTALL) candidates.push(env.DSH_INSTALL)
  if (env?.DSH_HARNESS) candidates.push(env.DSH_HARNESS)
  if (env === process.env && typeof env?.PATH === 'string' && env.PATH.trim() !== '') {
    const doctorAnchor = await discoverDoctorDshAnchor(env)
    if (doctorAnchor !== undefined) candidates.push(doctorAnchor)
  }
  if (typeof execPath === 'string' && execPath !== '') {
    addAncestorCandidates(candidates, execPath)
    try {
      const realExec = realpathSync(execPath)
      if (realExec !== execPath) addAncestorCandidates(candidates, realExec)
    } catch { /* ignore */ }
  }
  addAncestorCandidates(candidates, HERE)
  return [...new Set(candidates)]
}

/**
 * Lazily locate and load `@deepseek-ai/dsh-session-format-catalog` from trusted or
 * explicit sources (`ds-bot`'s own dependency tree, `--dsh-install`, `DSH_INSTALL`,
 * `DSH_HARNESS`, installed `dsh` in PATH, or the running Node/DSH install prefix).
 * Never uses `process.cwd()` as an implicit module resolution anchor, and never
 * probes undocumented DSH internal subdirectories.
 */
export async function loadSessionFormatCatalog({
  dshInstall,
  env = process.env,
  execPath = process.execPath,
  allowDirectImport = true,
} = {}) {
  if (dshInstall === undefined && allowDirectImport !== false) {
    try {
      const mod = await import(FORMAT_CATALOG_PKG)
      if (isFormatCatalog(mod?.sessionFormatCatalog)) {
        return { format: mod.sessionFormatCatalog, source: 'dsh-format-catalog', resolvedPath: FORMAT_CATALOG_PKG }
      }
    } catch {
      // Fall through to trusted DSH installation discovery and built-in v4 diagnostics.
    }
  }

  const candidates = await collectSearchAnchors({ dshInstall, env, execPath })
  for (const candidate of candidates) {
    const entryPath = findFormatCatalogFromAnchor(candidate)
    if (entryPath === undefined) continue
    try {
      const mod = await import(pathToFileURL(entryPath).href)
      if (isFormatCatalog(mod?.sessionFormatCatalog)) {
        return { format: mod.sessionFormatCatalog, source: 'dsh-format-catalog', resolvedPath: entryPath }
      }
    } catch {
      // Keep scanning other trusted candidates.
    }
  }

  if (dshInstall !== undefined) {
    throw new Error(`Cannot find '${FORMAT_CATALOG_PKG}' under --dsh-install path "${dshInstall}".`)
  }
  return { format: null, source: 'builtin', resolvedPath: undefined }
}

let cachedSyncKey
let cachedSyncFormat = null

/**
 * Lazy synchronous fallback for programmatic callers (`checkSessionLog` /
 * `repairSessionDetailed`) that omit `{ format }`. Never executes at module import
 * time and never inspects `process.cwd()`.
 */
function resolveDefaultFormatSync() {
  const key = `${process.env.DSH_INSTALL ?? ''}\0${process.env.DSH_HARNESS ?? ''}`
  if (cachedSyncKey === key) return cachedSyncFormat
  const candidates = []
  if (process.env.DSH_INSTALL) candidates.push(process.env.DSH_INSTALL)
  if (process.env.DSH_HARNESS) candidates.push(process.env.DSH_HARNESS)
  addAncestorCandidates(candidates, HERE)
  let found = null
  for (const candidate of new Set(candidates)) {
    const entryPath = findFormatCatalogFromAnchor(candidate)
    if (entryPath === undefined) continue
    try {
      const req = createRequire(entryPath)
      const mod = req(entryPath)
      if (isFormatCatalog(mod?.sessionFormatCatalog)) {
        found = mod.sessionFormatCatalog
        break
      }
    } catch {
      // Continue scanning trusted candidates.
    }
  }
  cachedSyncKey = key
  cachedSyncFormat = found
  return found
}

function validatorName(format) {
  return format ? 'dsh-format-catalog' : 'builtin'
}

function restore(format, header, rows, validation) {
  const reader = format.createRestore(header, { recovery: 'strict', validation })
  for (const row of rows) reader.decodeRow(row)
  return reader.finish()
}

function encodeRows(events, format) {
  return format
    ? events.map(event => format.encodeCurrentEvent(event))
    : events.map(encodePhysicalEventRow)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function backupTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
}

function writeExclusiveSynced(filePath, bytes, {
  open = openSync,
  write = writeFileSync,
  fsync = fsyncSync,
  close = closeSync,
  unlink = unlinkSync,
} = {}) {
  const fd = open(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
  let failed = false
  try {
    write(fd, bytes)
    fsync(fd)
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { close(fd) } catch { /* ignore */ }
    if (failed) {
      try { unlink(filePath) } catch { /* ignore */ }
    }
  }
}

/**
 * Atomically create a new file at `targetPath` without ever overwriting an existing file
 * and without leaving a temp or partial file behind if writing or syncing fails.
 * Uses `linkSync` (atomic no-clobber on POSIX and Windows NTFS) and falls back to
 * `O_CREAT | O_EXCL` direct creation when hard links are unsupported — never `renameSync`.
 */
export function writeExclusiveAtomic(targetPath, bytes, fsOps = {}) {
  const exists = fsOps.exists ?? existsSync
  const link = fsOps.link ?? linkSync
  const unlink = fsOps.unlink ?? unlinkSync
  if (exists(targetPath)) {
    throw Object.assign(new Error(`EEXIST: file already exists, open '${targetPath}'`), { code: 'EEXIST' })
  }
  const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.repair-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  writeExclusiveSynced(tempPath, bytes, fsOps)
  let fallbackDirect = false
  try {
    link(tempPath, targetPath)
    return
  } catch (error) {
    if (error?.code === 'EEXIST') throw error
    if (!HARDLINK_UNSUPPORTED_CODES.has(error?.code)) throw error
    fallbackDirect = true
  } finally {
    try { unlink(tempPath) } catch { /* already removed */ }
  }
  if (fallbackDirect) {
    // Kernel-atomic O_CREAT | O_EXCL guarantees an existing target is never overwritten,
    // and writeExclusiveSynced closes + unlinks the partial file if write or fsync fails.
    writeExclusiveSynced(targetPath, bytes, fsOps)
  }
}

function createVerifiedBackup(logPath, originalBytes) {
  const stamp = backupTimestamp()
  const expectedDigest = sha256(originalBytes)
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt}`
    const backupPath = `${logPath}.corrupt-${stamp}${suffix}.bak`
    try {
      writeExclusiveSynced(backupPath, originalBytes)
      const verified = readFileSync(backupPath)
      if (verified.length !== originalBytes.length || sha256(verified) !== expectedDigest) {
        try { unlinkSync(backupPath) } catch { /* ignore */ }
        throw new Error(`Backup verification mismatch for ${backupPath}.`)
      }
      return backupPath
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`Could not allocate a unique backup filename beside ${logPath}.`)
}

function parseRawRows(rawBuffer, { compressed }) {
  // Re-extract raw JSON rows from the already-read buffer so DSH's strict restore sees the
  // exact physical encoding originally stored on disk without a second disk read.
  const decoded = compressed
    ? new TextDecoder('utf-8', { fatal: true }).decode(decompressZstdFrames(rawBuffer))
    : new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer)
  if (!decoded.endsWith('\n')) throw new Error('Session log ends with an incomplete record.')
  const [, ...lines] = decoded.slice(0, -1).split('\n')
  return lines.filter(line => line.length > 0).map(line => JSON.parse(line))
}

function validateBytes(bytes, { compressed, format }) {
  const roundTripped = parseSessionLogBuffer(bytes, { compressed })
  if (roundTripped.frameIssues.length > 0) {
    throw new Error(`Repaired log failed frame validation: ${roundTripped.frameIssues[0].message}`)
  }
  if (format) {
    const decoded = compressed
      ? new TextDecoder('utf-8', { fatal: true }).decode(decompressZstdFrames(bytes))
      : new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const [rawHeader, ...lines] = decoded.slice(0, -1).split('\n')
    const header = JSON.parse(rawHeader)
    const rows = lines.filter(line => line.length > 0).map(line => JSON.parse(line))
    restore(format, header, rows, 'current')
    return
  }
  const roundDiag = diagnoseV4Log(roundTripped.header, roundTripped.events, { frameIssues: roundTripped.frameIssues })
  if (!roundDiag.valid) {
    throw new Error(`Repaired log failed built-in v4 validation: ${roundDiag.violations[0]?.message ?? 'unknown violation'}`)
  }
  deriveVisibleMessages(roundTripped.events)
}

/**
 * Read-only fail-all check of a v4 session log file, combining full structural/lifecycle
 * diagnostics with DSH's own strict v4 restore validator (when available) or built-in v4
 * round-trip validation, plus repairability preview.
 */
export function checkSessionLog(input, { format } = {}) {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const resolvedFormat = format === undefined ? resolveDefaultFormatSync() : format
  const verifiedByDsh = Boolean(resolvedFormat)
  const validator = validatorName(resolvedFormat)
  const originalBytes = readFileSync(input)
  let parsed
  try {
    parsed = parseSessionLogBuffer(originalBytes)
  } catch (error) {
    const message = error?.message ?? String(error)
    return {
      valid: false,
      repairable: false,
      status: 'parse-error',
      validator,
      verifiedByDsh,
      requiresDshValidation: !verifiedByDsh,
      input,
      eventCount: 0,
      violations: [{ code: 'parse-error', seq: -1, type: 'session', message }],
      reason: message,
    }
  }
  if (parsed.header?.version !== 4 || (resolvedFormat && resolvedFormat.currentVersion !== 4)) {
    throw new Error('Session repair only supports v4 logs.')
  }

  const diag = diagnoseV4Log(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  let dshError
  if (resolvedFormat) {
    try {
      const rawRows = parseRawRows(originalBytes, { compressed: parsed.compressed })
      restore(resolvedFormat, parsed.header, rawRows, 'current')
    } catch (error) {
      dshError = error
    }
  }

  const violations = [...diag.violations]
  if (dshError !== undefined) {
    const dshMessage = dshError?.message ?? String(dshError)
    const alreadyCovered = violations.some(v => typeof v.message === 'string' && v.message.length > 0
      && (dshMessage.includes(v.message) || v.message.includes(dshMessage)))
    if (!alreadyCovered) {
      violations.push({
        code: dshError?.name === 'SessionFormatError' ? 'dsh-format-error' : 'dsh-restore-error',
        seq: -1,
        type: 'session',
        message: dshMessage,
      })
    }
  }

  if (violations.length === 0) {
    if (!verifiedByDsh) {
      return {
        valid: false,
        builtinValid: true,
        repairable: false,
        status: 'unverified',
        validator,
        verifiedByDsh: false,
        requiresDshValidation: true,
        input,
        sessionId: parsed.header.id,
        eventCount: parsed.events.length,
        violations: [],
        reason: `Strict DSH validation could not run because '${FORMAT_CATALOG_PKG}' was not found; pass --dsh-install <path> and require exit code 0 before replacing the original log.`,
      }
    }
    return {
      valid: true,
      repairable: false,
      status: 'ok',
      validator,
      verifiedByDsh: true,
      requiresDshValidation: false,
      input,
      sessionId: parsed.header.id,
      eventCount: parsed.events.length,
      violations: [],
    }
  }

  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  let verifiedRepairable = false
  let verifyReason = plan.reason
  if (plan.status === 'repairable') {
    try {
      const repairedRows = encodeRows(plan.events, resolvedFormat)
      if (resolvedFormat) {
        restore(resolvedFormat, parsed.header, repairedRows, 'current')
      } else {
        const bytes = serializeSessionLogRows(parsed.rawHeader, repairedRows, { compressed: parsed.compressed })
        validateBytes(bytes, { compressed: parsed.compressed, format: null })
      }
      verifiedRepairable = true
    } catch (error) {
      verifyReason = error?.message ?? String(error)
    }
  }

  const status = verifiedRepairable
    ? (verifiedByDsh ? 'repairable' : 'unverified-candidate')
    : 'unrepairable'

  return {
    valid: false,
    repairable: verifiedRepairable,
    status,
    validator,
    verifiedByDsh,
    requiresDshValidation: !verifiedByDsh,
    input,
    sessionId: parsed.header.id,
    eventCount: parsed.events.length,
    violations,
    ...(verifiedRepairable
      ? {
          strategy: plan.strategy,
          movedBlocks: plan.movedBlocks,
          movedCount: plan.movedCount,
          rehomedToolResults: plan.rehomedToolResults ?? 0,
          droppedCount: plan.droppedCount,
          droppedOrphanToolResults: plan.droppedOrphanToolResults,
          repairedUnresolvedToolCalls: plan.repairedUnresolvedToolCalls ?? 0,
          seqGapFixed: plan.seqGapFixed,
          eventCountAfter: plan.eventCountAfter,
        }
      : { reason: verifyReason }),
  }
}

/**
 * Repair a corrupt v4 session log file and return a detailed summary.
 * - Default (`inPlace: false`): atomically writes a repaired copy to `output` (never
 *   overwriting an existing target and never modifying `input`). When `@deepseek-ai/dsh-session-format-catalog`
 *   is absent (`validator: 'builtin'`), the output is marked `status: 'unverified-candidate'`
 *   so callers know DSH strict validation is still required before replacing the original.
 * - Explicit `inPlace: true`: requires strict validation by `@deepseek-ai/dsh-session-format-catalog`
 *   (refuses when `validator === 'builtin'`), then writes an fsynced SHA-256-verified
 *   `.corrupt-<timestamp>.bak` backup beside `input` before atomically replacing `input`.
 */
export function repairSessionDetailed(input, output, { inPlace = false, format } = {}) {
  if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
    throw new Error('Session repair requires Node.js with Zstandard support (Node 24 or later recommended).')
  }
  const resolvedFormat = format === undefined ? resolveDefaultFormatSync() : format
  const verifiedByDsh = Boolean(resolvedFormat)
  const validator = validatorName(resolvedFormat)

  if (inPlace && !verifiedByDsh) {
    throw Object.assign(
      new Error(
        `Refusing --in-place repair without '${FORMAT_CATALOG_PKG}': strict DSH validation is required before overwriting the original log. Write a candidate copy with two arguments (\`ds-bot repair-session <log> <output>\`) or pass --dsh-install <path>.`,
      ),
      { code: 'ERR_DSH_CATALOG_REQUIRED' },
    )
  }

  const originalBytes = readFileSync(input)
  const parsed = parseSessionLogBuffer(originalBytes)
  if (parsed.header?.version !== 4 || (resolvedFormat && resolvedFormat.currentVersion !== 4)) {
    throw new Error('Session repair only supports v4 logs.')
  }

  let logValid = false
  let dshError
  if (resolvedFormat) {
    const rawRows = parseRawRows(originalBytes, { compressed: parsed.compressed })
    try {
      restore(resolvedFormat, parsed.header, rawRows, 'current')
      logValid = true
    } catch (error) {
      dshError = error
    }
  } else {
    const diag = diagnoseV4Log(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
    logValid = diag.valid
  }

  if (logValid && parsed.frameIssues.length === 0) {
    return {
      repaired: false,
      status: verifiedByDsh ? 'ok' : 'unverified',
      validator,
      verifiedByDsh,
      requiresDshValidation: !verifiedByDsh,
      input,
      sessionId: parsed.header.id,
      movedBlocks: 0,
      movedCount: 0,
      rehomedToolResults: 0,
      droppedCount: 0,
      droppedOrphanToolResults: 0,
      repairedUnresolvedToolCalls: 0,
      seqGapFixed: false,
      eventCountBefore: parsed.events.length,
      eventCountAfter: parsed.events.length,
      violations: [],
    }
  }

  const plan = planSessionLogRepair(parsed.header, parsed.events, { frameIssues: parsed.frameIssues })
  if (plan.status !== 'repairable') {
    const summary = plan.violations?.length > 0 ? ` (${summarizeViolations(plan.violations)})` : ''
    const message = plan.reason
      ? `${plan.reason}${summary}`
      : (dshError?.message ?? 'No recoverable corruption pattern found.')
    throw Object.assign(new Error(message), { violations: plan.violations ?? [] })
  }

  const repairedRows = encodeRows(plan.events, resolvedFormat)
  if (resolvedFormat) restore(resolvedFormat, parsed.header, repairedRows, 'current')
  const bytes = serializeSessionLogRows(parsed.rawHeader, repairedRows, { compressed: parsed.compressed })
  validateBytes(bytes, { compressed: parsed.compressed, format: resolvedFormat })

  let backupPath
  let outputPath
  if (inPlace) {
    backupPath = createVerifiedBackup(input, originalBytes)
    const tempPath = join(dirname(input), `.${basename(input)}.repair-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
    try {
      writeExclusiveSynced(tempPath, bytes)
      renameSync(tempPath, input)
    } catch (error) {
      try { unlinkSync(tempPath) } catch { /* ignore */ }
      throw error
    }
    outputPath = input
  } else {
    if (typeof output !== 'string' || output.length === 0) {
      throw new Error('An output file path is required unless --in-place is passed.')
    }
    writeExclusiveAtomic(output, bytes)
    outputPath = output
  }

  return {
    repaired: true,
    status: verifiedByDsh ? 'repaired' : 'unverified-candidate',
    validator,
    verifiedByDsh,
    requiresDshValidation: !verifiedByDsh,
    strategy: plan.strategy,
    input,
    outputPath,
    ...(backupPath === undefined ? {} : { backupPath }),
    sessionId: parsed.header.id,
    movedBlocks: plan.movedBlocks,
    movedCount: plan.movedCount,
    rehomedToolResults: plan.rehomedToolResults ?? 0,
    droppedCount: plan.droppedCount,
    droppedOrphanToolResults: plan.droppedOrphanToolResults,
    repairedUnresolvedToolCalls: plan.repairedUnresolvedToolCalls ?? 0,
    seqGapFixed: plan.seqGapFixed,
    eventCountBefore: plan.eventCountBefore,
    eventCountAfter: plan.eventCountAfter,
    violations: plan.violations,
  }
}

export function repairSession(input, output, options) {
  const details = repairSessionDetailed(input, output, options)
  if (!details.repaired) return 0
  return details.movedBlocks > 0 ? details.movedBlocks : Math.max(1, details.droppedOrphanToolResults)
}
