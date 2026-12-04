import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fsyncSync, linkSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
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

function packageDirFromAnchor(anchorPath, name) {
  let dir = dirname(anchorPath)
  for (;;) {
    const candidate = join(dir, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function resolvePackageEntry(anchorPath, specifier) {
  try {
    const req = createRequire(anchorPath)
    return req.resolve(specifier)
  } catch {
    return undefined
  }
}

function resolvePackageManifestFromAnchor(anchorPath, pkgName) {
  const direct = resolvePackageEntry(anchorPath, `${pkgName}/package.json`)
  if (direct !== undefined) return direct
  const dir = packageDirFromAnchor(anchorPath, pkgName)
  return dir === undefined ? undefined : join(dir, 'package.json')
}

function normalizeAnchorFile(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return undefined
  const trimmed = candidate.trim()
  try {
    const stat = statSync(trimmed)
    if (stat.isFile()) return trimmed
    if (stat.isDirectory()) return join(trimmed, 'package.json')
  } catch {
    return undefined
  }
  return undefined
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

function verifiedEntry(entryPath) {
  return entryPath !== undefined && verifyFormatCatalogEntry(entryPath) ? entryPath : undefined
}

function findFormatCatalogFromAnchor(candidate) {
  const anchorFile = normalizeAnchorFile(candidate)
  if (anchorFile === undefined) return undefined

  // Fast path: public package resolution from the anchor (covers hoisted npm/app/harness installs).
  const direct = verifiedEntry(resolvePackageEntry(anchorFile, FORMAT_CATALOG_PKG))
  if (direct !== undefined) return direct

  // Direct package anchor (e.g. `--dsh-install` pointing at the format-catalog package itself).
  const anchorManifest = existsSync(anchorFile) ? readJsonSafe(anchorFile) : undefined
  if (anchorManifest?.name === FORMAT_CATALOG_PKG) {
    const selfEntry = verifiedEntry(resolvePackageEntry(anchorFile, FORMAT_CATALOG_PKG) ?? resolvePackageEntry(anchorFile, '.'))
    if (selfEntry !== undefined) return selfEntry
  }

  // Bounded BFS over public `@deepseek-ai/dsh*` package manifests so strict pnpm symlink graphs
  // (`@deepseek-ai/dsh` -> `dsh-session-persistence-jsonl` / `dsh-session-query` -> catalog)
  // resolve cleanly without probing undocumented DSH internal subdirectories.
  const queue = []
  const visited = new Set()
  const enqueueManifest = (manifestPath) => {
    if (manifestPath === undefined || !existsSync(manifestPath)) return
    let real
    try { real = realpathSync(manifestPath) } catch { real = manifestPath }
    if (visited.has(real) || visited.size >= MAX_BFS_PACKAGES) return
    visited.add(real)
    const manifest = readJsonSafe(real)
    if (manifest !== undefined) queue.push({ anchor: real, manifest })
  }

  enqueueManifest(anchorFile)
  for (const seed of SEED_DSH_PKGS) {
    enqueueManifest(resolvePackageManifestFromAnchor(anchorFile, seed))
  }

  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const viaNext = verifiedEntry(resolvePackageEntry(next.anchor, FORMAT_CATALOG_PKG))
    if (viaNext !== undefined) return viaNext
    const deps = new Set([
      ...Object.keys(next.manifest?.dependencies ?? {}),
      ...Object.keys(next.manifest?.optionalDependencies ?? {}),
      ...Object.keys(next.manifest?.peerDependencies ?? {}),
    ])
    for (const dep of deps) {
      if (dep === FORMAT_CATALOG_PKG) {
        const hit = verifiedEntry(resolvePackageEntry(next.anchor, FORMAT_CATALOG_PKG))
        if (hit !== undefined) return hit
        const dir = packageDirFromAnchor(next.anchor, FORMAT_CATALOG_PKG)
        if (dir !== undefined) {
          const hitFromDir = verifiedEntry(resolvePackageEntry(join(dir, 'package.json'), '.'))
          if (hitFromDir !== undefined) return hitFromDir
        }
        continue
      }
      if (!OFFICIAL_DSH_PKG.test(dep)) continue
      enqueueManifest(resolvePackageManifestFromAnchor(next.anchor, dep))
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
    return findDshInstallAnchor({ bin: env?.DSH_BIN ?? 'dsh' })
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

function writeExclusiveSynced(filePath, bytes) {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
  try {
    writeFileSync(fd, bytes)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Atomically create a new file at `targetPath` without overwriting an existing file
 * and without leaving a partial file behind if writing is interrupted.
 */
function writeExclusiveAtomic(targetPath, bytes) {
  if (existsSync(targetPath)) {
    throw Object.assign(new Error(`EEXIST: file already exists, open '${targetPath}'`), { code: 'EEXIST' })
  }
  const tempPath = join(dirname(targetPath), `.${basename(targetPath)}.repair-${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  writeExclusiveSynced(tempPath, bytes)
  if (process.platform !== 'win32') {
    try {
      linkSync(tempPath, targetPath)
      return
    } catch (error) {
      if (error?.code === 'EEXIST') throw error
      if (error?.code !== 'EPERM' && error?.code !== 'ENOTSUP' && error?.code !== 'EXDEV' && error?.code !== 'ENOSYS') {
        throw error
      }
      if (existsSync(targetPath)) {
        throw Object.assign(new Error(`EEXIST: file already exists, open '${targetPath}'`), { code: 'EEXIST' })
      }
      renameSync(tempPath, targetPath)
      return
    } finally {
      try { unlinkSync(tempPath) } catch { /* already moved or removed */ }
    }
  }
  try {
    if (existsSync(targetPath)) {
      throw Object.assign(new Error(`EEXIST: file already exists, open '${targetPath}'`), { code: 'EEXIST' })
    }
    renameSync(tempPath, targetPath)
  } catch (error) {
    try { unlinkSync(tempPath) } catch { /* ignore */ }
    throw error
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
    return {
      valid: true,
      repairable: false,
      status: 'ok',
      validator,
      verifiedByDsh,
      requiresDshValidation: !verifiedByDsh,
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
      status: 'ok',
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
