import { createElement as h, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason } from './approval-helpers.js'
import { isImeComposing } from './enter-key.js'
import { hostText, t } from './i18n.js'
import { BotMark } from './mark.js'
import { hasEscapeLayer } from './overlay-hooks.js'
import { ViewCard } from './view-card.js'

export { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason }

const EMPTY_APPROVALS = []

const literal = text => String(text ?? '').replace(/[\\`*_{}[\]()#+\-.!|<>~&@:]/g, '\\$&')

function fenceCode(code) {
  const runs = String(code).match(/`+/g)
  const maxRun = runs ? runs.reduce((m, s) => Math.max(m, s.length), 0) : 0
  const fence = '`'.repeat(Math.max(3, maxRun + 1))
  return `${fence}\n${code}\n${fence}`
}

function isEditableElement(node) {
  if (!node || typeof node !== 'object') return false
  if (node.isContentEditable === true) return true
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (typeof node.closest === 'function') {
    return Boolean(node.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]'))
  }
  return false
}

function isInteractiveElement(node) {
  if (!node || typeof node !== 'object') return false
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
  if (tag === 'BUTTON' || tag === 'SUMMARY') return true
  if (tag === 'A' && typeof node.getAttribute === 'function' && node.getAttribute('href') !== null) return true
  if (typeof node.closest === 'function') {
    return Boolean(node.closest('button, a[href], summary, [role="button"], [role="menuitem"], [role="option"]'))
  }
  return false
}

function hasOpenModalInDom(doc) {
  if (!doc || typeof doc.querySelector !== 'function') return false
  return Boolean(doc.querySelector('[aria-modal="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'))
}

/**
 * Matches a card-focused approval shortcut (`Enter` = allow once, `Escape` = reject),
 * returning `'allow' | 'reject' | null`:
 * - Only fires while the approval card itself contains `document.activeElement`
 * - Never binds `Shift+Enter` or any lasting "Always allow" grant to a keyboard shortcut
 * - Ignores modifier chords, IME composition, editable elements, open overlays/menus,
 *   and (for `Enter`) interactive buttons/links inside the card
 */
export function matchApprovalShortcut(event, {
  cardEl = null,
  doc = typeof document !== 'undefined' ? document : null,
  escapeLayerOpen = hasEscapeLayer(),
  composing = false,
  compositionEnded = false,
} = {}) {
  if (!event || event.defaultPrevented || event.repeat) return null
  if (composing || compositionEnded || isImeComposing(event) || event.keyCode === 229) return null
  if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return null
  if (escapeLayerOpen || hasOpenModalInDom(doc)) return null
  const container = cardEl ?? event.currentTarget ?? null
  const active = doc?.activeElement ?? null
  if (!container || typeof container.contains !== 'function' || !active || !container.contains(active)) return null
  if (isEditableElement(event.target) || isEditableElement(active)) return null

  if (event.key === 'Escape') return 'reject'
  if (event.key === 'Enter') {
    if (isInteractiveElement(event.target) || isInteractiveElement(active)) return null
    return 'allow'
  }
  return null
}

/**
 * Selects pending foreground DM or Classic Agent tool approvals (excludes group &
 * background-task approvals, which DynamicIsland owns via ApprovalIslandPod / TaskIslandPod).
 */
export function foregroundApprovalsOf(approvals, botId, sessionId = null, subagentSessionId = null) {
  if (!Array.isArray(approvals) || approvals.length === 0) return EMPTY_APPROVALS
  if (botId) {
    return approvals.filter(entry => entry
      && entry.botId === botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  if (sessionId || subagentSessionId) {
    return approvals.filter(entry => entry
      && (
        (sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId))
        || (subagentSessionId && (entry.sessionId === subagentSessionId || entry.ownerSessionId === subagentSessionId))
      )
      && !entry.botId
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  }
  return EMPTY_APPROVALS
}

/**
 * Unified tool/sandbox approval card built on `ViewCard` (`show_view`).
 * Used across foreground DM / Classic Agent dock, group DynamicIsland, member details,
 * background task panel, and Inbox.
 */
export function ToolApprovalCard({
  approval,
  bot = null,
  actions,
  showBot = false,
  readOnly = false,
  raised = false,
  enableShortcuts = false,
  reportViaAction = false,
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const cardRef = useRef(null)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  const composingRef = useRef(false)
  const compositionEndedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    busyRef.current = false
    setBusy(false)
    setError('')
  }, [approval.id])

  const answerable = approval.answerable !== false
  const canAlways = answerable && Boolean(approval.alwaysAllow) && !readOnly

  const decide = useCallback(async (choice) => {
    if (busyRef.current || readOnly || !answerable || typeof actions?.answerApproval !== 'function') return
    if (choice === 'always' && !canAlways) return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await actions.answerApproval(approval.id, choice)
    } catch (failure) {
      busyRef.current = false
      if (reportViaAction) actions.reportError?.(failure, 'approval')
      if (mountedRef.current) {
        setError(hostText(failure?.message ?? String(failure)))
        setBusy(false)
      }
    }
  }, [actions, answerable, approval.id, canAlways, readOnly, reportViaAction])

  const onCompositionStartCapture = useCallback(() => {
    composingRef.current = true
    compositionEndedRef.current = false
  }, [])

  const onCompositionEndCapture = useCallback(() => {
    composingRef.current = false
    compositionEndedRef.current = true
  }, [])

  const onKeyUpCapture = useCallback(() => {
    compositionEndedRef.current = false
  }, [])

  const onKeyDown = useCallback((event) => {
    if (!enableShortcuts || busyRef.current || readOnly) return
    const choice = matchApprovalShortcut(event, {
      cardEl: cardRef.current ?? event.currentTarget,
      composing: composingRef.current,
      compositionEnded: compositionEndedRef.current,
    })
    if (!choice) return
    event.preventDefault()
    event.stopPropagation()
    void decide(choice)
  }, [decide, enableShortcuts, readOnly])

  const label = approval.taskTitle
    ? (approval.tool ? `${approval.taskTitle} · ${approval.tool}` : approval.taskTitle)
    : (approval.tool || '')
  const title = showBot && bot
    ? (label ? `${bot.name} · ${label}` : bot.name)
    : bot
      ? (label || t('Waiting for approval'))
      : (label ? `${t('Waiting for approval')} · ${label}` : t('Waiting for approval'))
  const icon = showBot && bot ? h(BotMark, { bot, size: 18, state: 'alert' }) : null

  const code = typeof approval.detail?.code === 'string' && approval.detail.code.trim() !== '' ? approval.detail.code : ''
  const detailText = typeof approval.detail?.text === 'string' && approval.detail.text.trim() !== '' ? approval.detail.text : ''
  const reason = cleanApprovalReason(approval, detailText)
  const scopeText = canAlways ? alwaysAllowScopeLabel(approval.alwaysAllow) : ''
  const reviewNote = approval.review
    ? (approval.review.status === 'reviewing' ? t('Reviewing this action…') : (approval.review.reason || ''))
    : ''

  const { view, choiceByLabel, openLabel } = useMemo(() => {
    const children = []
    if (code) children.push({ type: 'text', text: fenceCode(code) })
    if (detailText) children.push({ type: 'text', text: literal(detailText) })
    if (reason) children.push({ type: 'text', text: literal(reason), tone: 'muted' })
    if (reviewNote) children.push({ type: 'callout', tone: 'info', text: literal(reviewNote) })
    if (error) children.push({ type: 'callout', tone: 'bad', text: literal(error) })

    const map = new Map()
    let openText = null
    if (answerable) {
      const allowLabel = t('Allow once')
      const rejectLabel = t('Reject')
      const options = [{ label: allowLabel }]
      map.set(allowLabel, 'allow')
      if (canAlways) {
        const alwaysLabel = t('Always allow')
        options.push({ label: alwaysLabel, ...(scopeText ? { description: scopeText } : {}) })
        map.set(alwaysLabel, 'always')
      }
      options.push({ label: rejectLabel })
      map.set(rejectLabel, 'reject')
      children.push({ type: 'options', id: 'approval', options })
    } else if (bot) {
      openText = t("Open {name}'s chat", { name: bot.name })
      children.push({ type: 'options', id: 'open', options: [{ label: openText }] })
    }
    return { view: { type: 'stack', children }, choiceByLabel: map, openLabel: openText }
  }, [answerable, bot, canAlways, code, detailText, error, reason, reviewNote, scopeText])

  const onSubmit = useCallback((action, values) => {
    const picked = Array.isArray(values?.selected) ? values.selected[0] : null
    if (!picked) return
    if (action === 'open' && picked === openLabel && bot) {
      actions.openSession?.(bot.id)
      return
    }
    const choice = choiceByLabel.get(picked)
    if (choice) void decide(choice)
  }, [actions, bot, choiceByLabel, decide, openLabel])

  return h('div', {
    ref: cardRef,
    className: 'bt-approval-card',
    'data-approval-card': '',
    tabIndex: enableShortcuts && !readOnly ? 0 : undefined,
    onKeyDown: enableShortcuts ? onKeyDown : undefined,
    onKeyUpCapture: enableShortcuts ? onKeyUpCapture : undefined,
    onCompositionStartCapture: enableShortcuts ? onCompositionStartCapture : undefined,
    onCompositionEndCapture: enableShortcuts ? onCompositionEndCapture : undefined,
  },
  h(ViewCard, {
    title,
    icon,
    view,
    raised,
    busy: busy || (answerable && readOnly),
    onSubmit,
  }))
}

/**
 * Unified computer-app access approval card built on `ViewCard` (`show_view`).
 */
export function ComputerAppApprovalViewCard({
  ask,
  bot,
  actions,
  showBot = false,
  readOnly = false,
  raised = false,
  reportViaAction = true,
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    busyRef.current = false
    setBusy(false)
    setError('')
  }, [ask.id])

  const answer = useCallback(async (choice) => {
    if (busyRef.current || readOnly || typeof actions?.computerAppAnswer !== 'function') return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await actions.computerAppAnswer(ask.id, choice)
    } catch (failure) {
      busyRef.current = false
      if (reportViaAction) actions.reportError?.(failure, 'computer')
      if (mountedRef.current) {
        setError(hostText(failure?.message ?? String(failure)))
        setBusy(false)
      }
    }
  }, [actions, ask.id, readOnly, reportViaAction])

  const title = t('Allow {name} to use {app}?', { name: bot.name, app: ask.appName })
  const icon = showBot ? h(BotMark, { bot, size: 18, state: 'alert' }) : null

  const { view, choiceByLabel } = useMemo(() => {
    const onceLabel = t('This time')
    const alwaysLabel = t('Always')
    const fullLabel = t('Full access')
    const denyLabel = t('Deny')
    const map = new Map([
      [onceLabel, 'once'],
      [alwaysLabel, 'always'],
      [fullLabel, 'full'],
      [denyLabel, 'deny'],
    ])
    const children = []
    if (error) children.push({ type: 'callout', tone: 'bad', text: literal(error) })
    children.push({
      type: 'options',
      id: 'computer-app',
      options: [
        { label: onceLabel },
        { label: alwaysLabel },
        { label: fullLabel, description: t('Allow {name} to use all apps without asking', { name: bot.name }) },
        { label: denyLabel },
      ],
    })
    return { view: { type: 'stack', children }, choiceByLabel: map }
  }, [bot.name, error])

  const onSubmit = useCallback((_action, values) => {
    const picked = Array.isArray(values?.selected) ? values.selected[0] : null
    const choice = picked ? choiceByLabel.get(picked) : null
    if (choice) void answer(choice)
  }, [answer, choiceByLabel])

  return h('div', { className: 'bt-approval-card', 'data-approval-card': '' },
    h(ViewCard, {
      title,
      icon,
      view,
      raised,
      busy: busy || readOnly,
      onSubmit,
    }))
}

/**
 * Foreground DM / Classic Agent tool approval dock rendered via `ViewCard` (`show_view`).
 */
export function ApprovalDock({ botId, sessionId, subagentSessionId = null, useWork, actions, readOnly = false }) {
  const approvals = useWork?.(work => work?.approvals) ?? EMPTY_APPROVALS
  const pending = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
  if (pending.length === 0) return null
  return h('div', { className: 'bt-approval-dock', 'data-approval-dock': '' },
    pending.map(entry => h(ToolApprovalCard, {
      key: entry.id,
      approval: entry,
      actions,
      readOnly,
      raised: true,
      enableShortcuts: true,
    })))
}

export const APPROVAL_CARD_CSS = `
.bt-approval-dock{width:100%;display:flex;flex-direction:column;align-items:center;gap:8px}
.bt-approval-card{width:100%;display:flex;justify-content:center;outline:none}
.bt-approval-card:focus-visible>.dv-q{box-shadow:inset 0 0 0 1.5px var(--bt-accent),var(--bt-btn-shadow)}
.bt-approval-dock .dv-q{margin:0 auto}
.bt-apv-panel .bt-approval-card,.bt-task-panel .bt-approval-card,.bt-ib-detail .bt-approval-card{display:block}
.bt-apv-panel .dv-q,.bt-task-panel .dv-q{margin:0;max-width:none}
.bt-task-panel .dv-q{padding:0;border:0;border-radius:0;background:none;box-shadow:none;animation:none}
.dv-view-icon:has(.bt-mark){width:auto;height:auto;background:none;border-radius:0}
.bt-approval-card .md_markdown pre{max-height:160px;overflow:auto}
`
