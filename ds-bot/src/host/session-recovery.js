// Host-side read-only detection, quarantine, and recovery guidance for corrupt DSH v4
// session logs (#2649, #2666, #3093).
//
// Strictly respects DSH's documented public APIs: resolves log paths via
// `ctx.sessionPersistence.stat(sessionId)` (falling back only to trusted host-side
// DSH error annotations, never client-supplied error strings) and performs read-only
// fail-all inspection via `session-log-repair.js`.
// Never mutates, deletes, or overwrites DSH-owned session files or private caches.
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REMOTE_CORRUPT_SESSION_MESSAGE } from '../shared/session-corruption.js'
import {
  extractRawLogPath,
  inspectSessionLogFile,
  isCorruptSessionError,
  summarizeViolations,
} from './session-log-repair.js'
import { serviceOf } from './services.js'

const GUIDANCE_MARKER = 'ds-bot repair-session'
const CLI_PATH = fileURLToPath(new URL('../../bin/ds-bot-cli.mjs', import.meta.url))

export { REMOTE_CORRUPT_SESSION_MESSAGE }

/**
 * Quote one shell argument literally for the host's target shell:
 * - POSIX (`sh`/`bash`/`zsh`): single-quoted with `'\''` so `$VAR`, `$(cmd)`,
 *   backticks, quotes, and backslashes are never expanded.
 * - Windows PowerShell (`win32`): single-quoted with `''` so `$var`, `$(cmd)`,
 *   backticks, and `%VAR%` are never expanded.
 */
export function quoteShellArg(value, platform = process.platform) {
  const str = String(value)
  if (platform === 'win32') return `'${str.replaceAll("'", "''")}'`
  return `'${str.replaceAll("'", "'\\''")}'`
}

/**
 * Locate a bundled standalone Node binary shipped with the desktop app (or passed via
 * host runtime env) so recovery commands do not depend on a system PATH `node` install.
 */
export function resolveStandaloneNode({
  bundledNode,
  env = process.env,
  execPath = process.execPath,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  const pathApi = platform === 'win32' ? win32 : posix
  const nodeName = platform === 'win32' ? 'node.exe' : 'node'
  const candidates = []
  if (typeof bundledNode === 'string' && bundledNode.length > 0) candidates.push(bundledNode)
  for (const key of ['DS_BOT_OFFICE_NODE', 'DSH_NODE_PATH', 'DS_BOT_NODE_PATH']) {
    const value = env?.[key]
    if (typeof value === 'string' && value.length > 0) candidates.push(value)
  }
  const runtimeDir = env?.DS_BOT_RUNTIME_DIR
  if (typeof runtimeDir === 'string' && runtimeDir.length > 0) {
    candidates.push(pathApi.join(runtimeDir, 'primary-runtime', 'dependencies', 'node', 'bin', nodeName))
  }
  if (typeof execPath === 'string' && execPath.length > 0) {
    const execDir = pathApi.dirname(execPath)
    const resourcesDir = platform === 'darwin'
      ? pathApi.join(execDir, '..', 'Resources')
      : pathApi.join(execDir, 'resources')
    candidates.push(pathApi.join(resourcesDir, 'primary-runtime', 'dependencies', 'node', 'bin', nodeName))
  }
  for (const candidate of candidates) {
    const base = pathApi.basename(candidate)
    if ((platform === 'win32' ? base.toLowerCase() : base) !== nodeName) continue
    if (exists(candidate)) return candidate
  }
  return undefined
}

export function buildDirectCliPrefix({
  execPath = process.execPath,
  isElectron = Boolean(process.versions?.electron),
  platform = process.platform,
  cliPath = CLI_PATH,
  bundledNode,
  env = process.env,
  exists = existsSync,
} = {}) {
  const hasExec = typeof execPath === 'string' && execPath.length > 0
  // Plain standalone Node cannot read files inside an Electron `.asar` archive; when the
  // CLI lives inside `.asar`, use the Electron executable with ELECTRON_RUN_AS_NODE=1 instead.
  const cliInAsar = /(?:^|[\\/])[^\\/]+\.asar(?:[\\/]|$)/i.test(String(cliPath))
  const standaloneNode = cliInAsar
    ? undefined
    : resolveStandaloneNode({ bundledNode, env, execPath, platform, exists })
  if (platform === 'win32') {
    if (!isElectron && hasExec) return `& ${quoteShellArg(execPath, platform)} ${quoteShellArg(cliPath, platform)}`
    if (standaloneNode !== undefined) return `& ${quoteShellArg(standaloneNode, platform)} ${quoteShellArg(cliPath, platform)}`
    if (isElectron && hasExec) {
      return `$env:ELECTRON_RUN_AS_NODE='1'; & ${quoteShellArg(execPath, platform)} ${quoteShellArg(cliPath, platform)}`
    }
    return `node ${quoteShellArg(cliPath, platform)}`
  }
  if (!isElectron && hasExec) return `${quoteShellArg(execPath, platform)} ${quoteShellArg(cliPath, platform)}`
  if (standaloneNode !== undefined) return `${quoteShellArg(standaloneNode, platform)} ${quoteShellArg(cliPath, platform)}`
  if (isElectron && hasExec) {
    return `ELECTRON_RUN_AS_NODE=1 ${quoteShellArg(execPath, platform)} ${quoteShellArg(cliPath, platform)}`
  }
  return `node ${quoteShellArg(cliPath, platform)}`
}

export function buildCommands(logPath, cliOptions = {}) {
  const platform = cliOptions.platform ?? process.platform
  const shell = platform === 'win32' ? 'powershell' : 'sh'
  const directPrefix = buildDirectCliPrefix(cliOptions)
  if (typeof logPath !== 'string' || logPath.length === 0) {
    return {
      shell,
      checkCommand: 'ds-bot repair-session --check <session.v4.jsonl.zstd>',
      verifyRepairedCommand: 'ds-bot repair-session --check <session.v4.jsonl.zstd>.repaired',
      recoveryCommand: 'ds-bot repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired',
      directCheckCommand: `${directPrefix} repair-session --check <session.v4.jsonl.zstd>`,
      directVerifyRepairedCommand: `${directPrefix} repair-session --check <session.v4.jsonl.zstd>.repaired`,
      directRecoveryCommand: `${directPrefix} repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired`,
    }
  }
  const quoted = quoteShellArg(logPath, platform)
  const quotedRepaired = quoteShellArg(`${logPath}.repaired`, platform)
  return {
    shell,
    checkCommand: `ds-bot repair-session --check ${quoted}`,
    verifyRepairedCommand: `ds-bot repair-session --check ${quotedRepaired}`,
    recoveryCommand: `ds-bot repair-session ${quoted} ${quotedRepaired}`,
    directCheckCommand: `${directPrefix} repair-session --check ${quoted}`,
    directVerifyRepairedCommand: `${directPrefix} repair-session --check ${quotedRepaired}`,
    directRecoveryCommand: `${directPrefix} repair-session ${quoted} ${quotedRepaired}`,
  }
}

function buildGuidance({ logPath, status, repairable, violationSummary, checkCommand, verifyRepairedCommand, recoveryCommand }) {
  const detail = violationSummary && violationSummary !== 'none' ? ` (${violationSummary})` : ''
  if (repairable) {
    const target = logPath ?? 'the session log'
    const verifyCmd = verifyRepairedCommand ?? 'ds-bot repair-session --check <session.v4.jsonl.zstd>.repaired'
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit DS Bot, run ${recoveryCommand} to write a .repaired copy, verify that copy passes strict DSH validation with ${verifyCmd} (pass --dsh-install <path> if needed and require exit code 0), then back up ${target} and replace it with the verified .repaired file before reopening (or inspect all violations with: ${checkCommand}).`
  }
  if (status === 'unrepairable' || status === 'parse-error') {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Inspect all violations with: ${checkCommand}.`
  }
  return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Run ${checkCommand} or ${recoveryCommand} offline after quitting DS Bot.`
}

export function install(rt) {
  const { ctx } = rt
  const quarantined = new Map()
  const inFlight = new Map()
  const epochs = new Map()
  const epochOf = sessionId => epochs.get(sessionId) ?? 0
  let disposed = false

  ctx.effect?.(() => () => {
    disposed = true
    inFlight.clear()
    quarantined.clear()
    epochs.clear()
  }, 'ds-bot: session recovery')

  async function resolveLogPath(sessionId, error, { trustErrorPath = false, priorLogPath } = {}) {
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.stat === 'function') {
      try {
        const snapshot = await persistence.stat(sessionId)
        if (typeof snapshot?.location?.path === 'string' && snapshot.location.path.length > 0) {
          return snapshot.location.path
        }
      } catch (statError) {
        const fromStat = extractRawLogPath(statError)
        if (fromStat !== undefined) return fromStat
      }
    }
    if (typeof priorLogPath === 'string' && priorLogPath.length > 0) {
      return priorLogPath
    }
    if (trustErrorPath) {
      return extractRawLogPath(error)
    }
    return undefined
  }

  async function inspect(sessionId, error, { trustErrorPath = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return undefined
    const existing = inFlight.get(sessionId)
    if (existing !== undefined) return existing

    const startEpoch = epochOf(sessionId)
    const run = (async () => {
      const prior = quarantined.get(sessionId)
      const logPath = await resolveLogPath(sessionId, error, {
        trustErrorPath,
        priorLogPath: prior?.logPath,
      })
      let inspection
      if (typeof logPath === 'string' && logPath.length > 0) {
        try {
          inspection = await inspectSessionLogFile(logPath)
        } catch (inspectError) {
          const detail = inspectError?.message ?? String(inspectError)
          inspection = {
            status: 'unrepairable',
            violations: [{ code: 'inspection-error', seq: -1, type: 'session', message: detail }],
            reason: detail,
          }
        }
      }
      // `inspectSessionLogFile` runs DS Bot's built-in structural check only; it cannot
      // prove DSH's strict format catalog accepts the log (e.g. an unknown event type in a
      // contiguous v4 log). Never clear quarantine or claim the log is healthy here — only
      // a live DSH read (`clearCorruptSession`) clears quarantine.
      const violations = Array.isArray(inspection?.violations) ? inspection.violations : []
      const violationSummary = summarizeViolations(violations)
      const repairable = inspection?.status === 'repairable'
      const status = inspection?.status === 'ok'
        ? 'unverified'
        : (inspection?.status ?? 'unknown')
      const {
        shell,
        checkCommand,
        verifyRepairedCommand,
        recoveryCommand,
        directCheckCommand,
        directVerifyRepairedCommand,
        directRecoveryCommand,
      } = buildCommands(logPath)
      const guidance = buildGuidance({
        logPath,
        status,
        repairable,
        violationSummary,
        checkCommand,
        verifyRepairedCommand,
        recoveryCommand,
      })
      const record = {
        sessionId,
        detectedAt: prior?.detectedAt ?? Date.now(),
        errorMessage: String(error?.message ?? prior?.errorMessage ?? 'Session log is corrupt'),
        ...(logPath === undefined ? {} : { logPath }),
        shell,
        status,
        repairable,
        ...(inspection?.strategy === undefined ? {} : { strategy: inspection.strategy }),
        movedBlocks: inspection?.movedBlocks ?? 0,
        rehomedToolResults: inspection?.rehomedToolResults ?? 0,
        droppedOrphanToolResults: inspection?.droppedOrphanToolResults ?? 0,
        repairedUnresolvedToolCalls: inspection?.repairedUnresolvedToolCalls ?? 0,
        violations,
        violationSummary,
        checkCommand,
        verifyRepairedCommand,
        recoveryCommand,
        directCheckCommand,
        directVerifyRepairedCommand,
        directRecoveryCommand,
        guidance,
      }
      if (disposed || epochOf(sessionId) !== startEpoch) {
        return undefined
      }
      quarantined.set(sessionId, record)
      rt.publishLocalFeed?.('live', {})
      if (prior === undefined) {
        rt.warn?.(
          'ds-bot: quarantined corrupt session %s (%s; %d violation(s): %s). %s',
          sessionId,
          status,
          violations.length,
          violationSummary,
          guidance,
        )
      }
      return record
    })()

    inFlight.set(sessionId, run)
    try {
      return await run
    } finally {
      if (inFlight.get(sessionId) === run) inFlight.delete(sessionId)
    }
  }

  async function noteCorruptSession(sessionId, error) {
    return inspect(sessionId, error, { trustErrorPath: true })
  }

  // On-demand read-only inspection triggered by the computer UI (`session-recovery` endpoint).
  // Never accepts a client-supplied error string as a disk path source, and never clears
  // quarantine based on the built-in structural check alone.
  async function inspectCorruptSession(sessionId) {
    return inspect(sessionId, undefined, { trustErrorPath: false })
  }

  async function decorateCorruptSessionError(sessionId, error) {
    const record = await noteCorruptSession(sessionId, error)
    const rawMessage = String(error?.message ?? 'Session unavailable')
    const message = record !== undefined && !rawMessage.includes(GUIDANCE_MARKER)
      ? `${rawMessage}\n${record.guidance}`
      : rawMessage
    const decorated = Object.assign(new Error(message, { cause: error }), {
      ...(error?.name ? { name: error.name } : {}),
      ...(error?.code !== undefined ? { code: error.code } : {}),
      ...(record === undefined ? {} : { corruptSession: record }),
    })
    return decorated
  }

  function clearCorruptSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    epochs.set(sessionId, epochOf(sessionId) + 1)
    inFlight.delete(sessionId)
    if (quarantined.delete(sessionId)) {
      rt.publishLocalFeed?.('live', {})
    }
  }

  Object.assign(rt, {
    isCorruptSessionError,
    noteCorruptSession,
    inspectCorruptSession,
    decorateCorruptSessionError,
    clearCorruptSession,
    corruptSessionOf: sessionId => quarantined.get(sessionId),
    corruptSessions: () => [...quarantined.values()],
    corruptSessionsView: () => Object.fromEntries(quarantined.entries()),
  })
}

export function sessionRecoveryRoutes(rt) {
  return {
    'session-recovery': {
      readOnly: true,
      handler: async ({ body, remote }) => {
        if (remote) throw Object.assign(new Error('Session logs are read on the computer'), { code: 'bot/refused' })
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (!/^[\w-]{1,128}$/.test(sessionId)) throw Object.assign(new Error('Expected a valid Session id'), { code: 'bot/invalid' })
        await rt.load()
        const known = rt.selfOf(sessionId) !== undefined
          || rt.chatOwners.has(sessionId)
          || rt.roomOwners.has(sessionId)
          || rt.groupOwners.has(sessionId)
          || rt.pastOwners.has(sessionId)
        if (!known) throw Object.assign(new Error('Unknown Session'), { code: 'bot/not-found' })
        const record = await rt.inspectCorruptSession?.(sessionId)
        return record ?? { sessionId, status: 'unknown', repairable: false, violations: [], violationSummary: 'none' }
      },
    },
  }
}
