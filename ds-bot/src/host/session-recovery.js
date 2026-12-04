// Host-side read-only detection, quarantine, and recovery guidance for corrupt DSH v4
// session logs (#2649, #2666, #3093).
//
// Strictly respects DSH's documented public APIs: resolves log paths via
// `ctx.sessionPersistence.stat(sessionId)` (falling back to DSH's own `(raw log: ...)`
// error annotation) and performs read-only fail-all inspection via `session-log-repair.js`.
// Never mutates, deletes, or overwrites DSH-owned session files or private caches.
import { fileURLToPath } from 'node:url'
import {
  extractRawLogPath,
  inspectSessionLogFile,
  isCorruptSessionError,
  summarizeViolations,
} from './session-log-repair.js'
import { serviceOf } from './services.js'

const GUIDANCE_MARKER = 'ds-bot repair-session'
const CLI_PATH = fileURLToPath(new URL('../../bin/ds-bot-cli.mjs', import.meta.url))

function quotePath(filePath) {
  return `"${String(filePath).replaceAll('"', '\\"')}"`
}

export function buildDirectCliPrefix({
  execPath = process.execPath,
  isElectron = Boolean(process.versions?.electron),
  platform = process.platform,
  cliPath = CLI_PATH,
} = {}) {
  const hasExec = typeof execPath === 'string' && execPath.length > 0
  if (!isElectron && hasExec) return `${quotePath(execPath)} ${quotePath(cliPath)}`
  if (isElectron && platform !== 'win32' && hasExec) {
    return `ELECTRON_RUN_AS_NODE=1 ${quotePath(execPath)} ${quotePath(cliPath)}`
  }
  return `node ${quotePath(cliPath)}`
}

export function buildCommands(logPath, cliOptions) {
  const directPrefix = buildDirectCliPrefix(cliOptions)
  if (typeof logPath !== 'string' || logPath.length === 0) {
    return {
      checkCommand: 'ds-bot repair-session --check <session.v4.jsonl.zstd>',
      recoveryCommand: 'ds-bot repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired',
      directCheckCommand: `${directPrefix} repair-session --check <session.v4.jsonl.zstd>`,
      directRecoveryCommand: `${directPrefix} repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired`,
    }
  }
  const quoted = quotePath(logPath)
  const quotedRepaired = quotePath(`${logPath}.repaired`)
  return {
    checkCommand: `ds-bot repair-session --check ${quoted}`,
    recoveryCommand: `ds-bot repair-session ${quoted} ${quotedRepaired}`,
    directCheckCommand: `${directPrefix} repair-session --check ${quoted}`,
    directRecoveryCommand: `${directPrefix} repair-session ${quoted} ${quotedRepaired}`,
  }
}

function buildGuidance({ logPath, status, repairable, violationSummary, checkCommand, recoveryCommand }) {
  const detail = violationSummary && violationSummary !== 'none' ? ` (${violationSummary})` : ''
  if (repairable) {
    return `Session log is corrupt${detail} and quarantined read-only; original data was not modified. Quit DS Bot, keep a backup of ${logPath ?? 'the session log'}, and run: ${recoveryCommand} (or inspect all violations with: ${checkCommand}).`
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
  let disposed = false

  ctx.effect?.(() => () => {
    disposed = true
    inFlight.clear()
    quarantined.clear()
  }, 'ds-bot: session recovery')

  async function resolveLogPath(sessionId, error) {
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
    return extractRawLogPath(error)
  }

  async function inspect(sessionId, error, { clearIfHealthy = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return undefined
    const existing = inFlight.get(sessionId)
    if (existing !== undefined) return existing

    const run = (async () => {
      const prior = quarantined.get(sessionId)
      const logPath = await resolveLogPath(sessionId, error)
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
      if (clearIfHealthy && inspection?.status === 'ok') {
        quarantined.delete(sessionId)
        return {
          sessionId,
          status: 'ok',
          repairable: false,
          ...(logPath === undefined ? {} : { logPath }),
          violations: [],
          violationSummary: 'none',
        }
      }
      const violations = Array.isArray(inspection?.violations) ? inspection.violations : []
      const violationSummary = summarizeViolations(violations)
      const repairable = inspection?.status === 'repairable'
      const status = inspection?.status ?? 'unknown'
      const { checkCommand, recoveryCommand, directCheckCommand, directRecoveryCommand } = buildCommands(logPath)
      const guidance = buildGuidance({
        logPath,
        status,
        repairable,
        violationSummary,
        checkCommand,
        recoveryCommand,
      })
      const record = {
        sessionId,
        detectedAt: prior?.detectedAt ?? Date.now(),
        errorMessage: String(error?.message ?? error ?? 'Session log is corrupt'),
        ...(logPath === undefined ? {} : { logPath }),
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
        recoveryCommand,
        directCheckCommand,
        directRecoveryCommand,
        guidance,
      }
      quarantined.set(sessionId, record)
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
    return inspect(sessionId, error, { clearIfHealthy: false })
  }

  async function inspectCorruptSession(sessionId, error) {
    return inspect(sessionId, error, { clearIfHealthy: true })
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
    if (typeof sessionId === 'string' && sessionId !== '') quarantined.delete(sessionId)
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
