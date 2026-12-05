import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { isCorruptSessionError } from '../shared/session-corruption.js'
import { CheckIcon, CopyIcon } from './icons.js'
import { t } from './i18n.js'
import { ActionCard } from './ui/card.js'

// -------------------------------------------------------------------------
// Read-only session log recovery card: shown above the composer when a Bot
// conversation fails to load due to a corrupt v4 session log (both in DSH
// Desktop/Web plugin mode via `useSession` openError and in the standalone
// desktop app via host-quarantined `corruptSessions`). Never mutates logs;
// gives the user an immediately runnable offline `repair-session` command.

const FALLBACK_CHECK_CMD = 'ds-bot repair-session --check <session.v4.jsonl.zstd>'
const FALLBACK_VERIFY_CMD = 'ds-bot repair-session --check <session.v4.jsonl.zstd>.repaired'
const FALLBACK_REPAIR_CMD = 'ds-bot repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired'

export function SessionRecoveryDock({ sessionId, useSession, useRoster, actions, desktop }) {
  const openState = useSession?.(state => state?.openState)
  const openError = useSession?.(state => state?.openError)
  const hostRecord = useRoster?.(state => state?.corruptSessions?.[sessionId] ?? null) ?? null
  const isTeamSession = useRoster?.(state => Boolean(state?.byId?.[sessionId] || state?.roomsById?.[sessionId])) ?? false
  const titleId = useId()
  const [inspected, setInspected] = useState(null)
  const [copied, setCopied] = useState('')
  const lastInspectKeyRef = useRef('')
  const copyTimerRef = useRef(0)

  const openCorrupt = openState === 'error' && isCorruptSessionError(openError)

  useEffect(() => () => { clearTimeout(copyTimerRef.current) }, [])

  useEffect(() => {
    if (!sessionId || !isTeamSession || !openCorrupt || typeof actions?.inspectSessionRecovery !== 'function') {
      lastInspectKeyRef.current = ''
      return undefined
    }
    const key = sessionId
    if (lastInspectKeyRef.current === key) return undefined
    lastInspectKeyRef.current = key
    let cancelled = false
    setInspected({ sessionId, status: 'loading', record: null })
    void Promise.resolve(actions.inspectSessionRecovery(sessionId)).then(
      (record) => {
        if (cancelled) return
        setInspected({ sessionId, status: 'done', record: record ?? null })
      },
      () => {
        if (cancelled) return
        setInspected({ sessionId, status: 'error', record: null })
      },
    )
    return () => { cancelled = true }
  }, [sessionId, isTeamSession, openCorrupt, actions])

  if (!sessionId || !isTeamSession || openState === 'open') return null

  const localState = inspected?.sessionId === sessionId ? inspected : null
  const record = localState?.record ?? hostRecord
  const loading = openCorrupt
    && record === null
    && typeof actions?.inspectSessionRecovery === 'function'
    && localState?.status !== 'done'
    && localState?.status !== 'error'

  if (!openCorrupt && record === null) return null

  const copyCommand = (kind, command) => {
    if (!command || !globalThis.navigator?.clipboard?.writeText) return
    void globalThis.navigator.clipboard.writeText(command).then(() => {
      clearTimeout(copyTimerRef.current)
      setCopied(kind)
      copyTimerRef.current = setTimeout(() => setCopied(''), 1500)
    }).catch(() => {})
  }

  const repairable = record?.repairable === true
  const checkCmd = record?.directCheckCommand || record?.checkCommand || FALLBACK_CHECK_CMD
  const verifyCmd = record?.directVerifyRepairedCommand || record?.verifyRepairedCommand || FALLBACK_VERIFY_CMD
  const repairCmd = record?.directRecoveryCommand || record?.recoveryCommand || FALLBACK_REPAIR_CMD
  const primaryCmd = repairable ? repairCmd : checkCmd

  const isDesktop = desktop ?? (typeof document !== 'undefined' && Boolean(document.documentElement?.hasAttribute?.('data-dsb-desktop')))

  const title = repairable
    ? t('This conversation log needs offline repair')
    : t('This conversation log could not be read')
  const detail = loading
    ? t('Checking whether this conversation log can be repaired…')
    : repairable
      ? isDesktop
        ? t('The original log was kept read-only. Quit DS Bot, run the command below to write a .repaired copy, verify that copy with --check so strict validation exits 0, then back up the original log and replace it with the verified .repaired file before reopening.')
        : t('The original log was kept read-only. Quit DeepSeek Harness, run the command below to write a .repaired copy, verify that copy with --check so strict DSH validation exits 0, then back up the original log and replace it with the verified .repaired file before reopening.')
      : isDesktop
        ? t('The original log was kept read-only. Quit DS Bot and run the command below to inspect the damage.')
        : t('The original log was kept read-only. Quit DeepSeek Harness and run the command below to inspect the damage.')

  const metaParts = []
  if (record?.shell === 'powershell') metaParts.push('PowerShell')
  if (record?.violationSummary && record.violationSummary !== 'none') metaParts.push(record.violationSummary)
  if (record?.logPath) metaParts.push(record.logPath)
  const headMeta = metaParts.length > 0
    ? h('div', { className: 'bt-recovery-meta' }, metaParts.join(' · '))
    : null

  const buttons = loading
    ? null
    : repairable
      ? [
          {
            key: 'verify',
            label: copied === 'verify' ? t('Copied') : t('Copy verify command'),
            icon: copied === 'verify' ? h(CheckIcon) : h(CopyIcon),
            variant: 'secondary',
            onClick: () => copyCommand('verify', verifyCmd),
          },
          {
            key: 'repair',
            label: copied === 'repair' ? t('Copied') : t('Copy repair command'),
            icon: copied === 'repair' ? h(CheckIcon) : h(CopyIcon),
            variant: 'primary',
            onClick: () => copyCommand('repair', repairCmd),
          },
        ]
      : [
          {
            key: 'check',
            label: copied === 'check' ? t('Copied') : t('Copy check command'),
            icon: copied === 'check' ? h(CheckIcon) : h(CopyIcon),
            variant: 'primary',
            onClick: () => copyCommand('check', checkCmd),
          },
        ]

  return h(ActionCard, {
    mode: 'dock',
    className: 'bt-session-recovery',
    dotTone: 'danger',
    titleId,
    title,
    detail,
    headMeta,
    buttons,
  }, !loading ? h('pre', { className: 'bt-recovery-cmd' }, h('code', null, primaryCmd)) : null)
}

export const SESSION_RECOVERY_CSS = `
.bt-session-recovery .bt-recovery-meta{margin-top:4px;font-size:12px;line-height:16px;color:var(--bt-ink-3);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
.bt-session-recovery .bt-recovery-cmd{margin:8px 16px 12px;padding:8px 10px;border:1px solid var(--bt-line);border-radius:8px;background:var(--bt-main);color:var(--bt-ink);font:12px/16px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere;user-select:all}
.bt-q-raised.bt-session-recovery .bt-q-foot{padding:0 16px 12px}
`
