// The one tool-approval and app-access card. Every surface that asks the user to
// allow something — inline at the tool call in Bot DM or Classic chat, the fallback
// composer dock, the group island, member details, Inbox, and the background task
// deck — renders through DeepView with the exact same clean layout and button bar
// as the Computer Use app-access card (AppAccessCard).
import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason } from './approval-helpers.js'
import { approvalCardKey } from './approval-match.js'
import { isImeComposing } from './enter-key.js'
import { hostText, t } from './i18n.js'
import { hasEscapeLayer } from './overlay-hooks.js'
import { DeepView } from './ui/deep-view.js'

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'vault_shell', 'shell'])
const FILE_EDIT_TOOLS = new Set(['write', 'edit', 'apply_patch'])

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
 * returning `'allow' | 'reject' | null`. Mirrors DSH's `ApprovalCard.tsx`:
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

// One answer at a time. A sent answer keeps the buttons off until the host
// withdraws the card; a failure shows on the card and frees them.
function useAnswer(send, readOnly) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const answer = useCallback(async (choice) => {
    if (busyRef.current || readOnly || typeof send !== 'function') return
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      await send(choice)
    } catch (failure) {
      busyRef.current = false
      if (mountedRef.current) {
        setError(hostText(failure?.message ?? String(failure)))
        setBusy(false)
      }
    }
  }, [send, readOnly])
  return { busy, error, answer }
}

const textOf = value => (typeof value === 'string' && value.trim() !== '' ? value : '')

/**
 * Natural question title for a tool approval, matching AppAccessCard's exact phrasing.
 */
export function approvalQuestionTitle(approval, botName = '') {
  const tool = textOf(approval?.tool)
  const name = textOf(botName)
  if (SHELL_TOOLS.has(tool)) {
    return name
      ? t('Allow {name} to run this command?', { name })
      : t('Allow running this command?')
  }
  if (FILE_EDIT_TOOLS.has(tool)) {
    return name
      ? t('Allow {name} to edit this file?', { name })
      : t('Allow editing this file?')
  }
  if (tool) {
    return name
      ? t('Allow {name} to use {tool}?', { name, tool })
      : t('Allow using {tool}?', { tool })
  }
  return name
    ? t('Allow {name} to continue?', { name })
    : t('Waiting for approval')
}

/**
 * A pending tool approval rendered in the exact same DeepView + button-row style
 * as Computer Use's AppAccessCard. Supports inline transcript placement (at its
 * tool call), fallback dock, group island, member details, Inbox, and task deck.
 */
export function ToolApprovalCard({
  approval,
  botName = '',
  actions,
  readOnly = false,
  raised = false,
  shortcuts = null,
  title = null,
  icon = null,
  headMeta = null,
  onOpenChat = null,
  openChatLabel = '',
  ariaLabel = null,
  className = '',
}) {
  const cardRef = useRef(null)
  const composingRef = useRef(false)
  const compositionEndedRef = useRef(false)
  const canAlways = Boolean(approval.alwaysAllow) && !readOnly
  const answerable = approval.answerable !== false
  const allowShortcuts = (shortcuts ?? raised) && !readOnly && answerable
  const send = useCallback((choice) => {
    if (choice === 'always' && !canAlways) return undefined
    return actions?.answerApproval?.(approval.id, choice)
  }, [actions, approval.id, canAlways])
  const { busy, error, answer } = useAnswer(send, readOnly)

  const onKeyDown = useCallback((event) => {
    if (!allowShortcuts || busy) return
    const choice = matchApprovalShortcut(event, {
      cardEl: cardRef.current ?? event.currentTarget,
      composing: composingRef.current,
      compositionEnded: compositionEndedRef.current,
    })
    if (!choice) return
    event.preventDefault()
    event.stopPropagation()
    void answer(choice)
  }, [allowShortcuts, busy, answer])

  const code = textOf(approval.detail?.code)
  const detailText = textOf(approval.detail?.text)
  const reason = cleanApprovalReason(approval, detailText)
  const scopeText = canAlways ? alwaysAllowScopeLabel(approval.alwaysAllow) : ''
  const reviewNote = approval.review
    ? (approval.review.status === 'reviewing' ? t('Reviewing this action…') : (approval.review.reason || ''))
    : ''
  const shownTitle = title ?? approvalQuestionTitle(approval, icon || headMeta ? '' : botName)
  const shownDetail = detailText && (typeof shownTitle !== 'string' || detailText.trim() !== shownTitle.trim()) ? detailText : null
  const taskBadge = textOf(approval.taskTitle)
  const off = busy || readOnly

  return h(DeepView, {
    raised,
    as: 'div',
    wrap: false,
    cardRef,
    className: ['bt-approval', className].filter(Boolean).join(' '),
    dataAttrs: { 'data-approval-card': '' },
    role: raised ? 'region' : 'group',
    tabIndex: allowShortcuts ? 0 : undefined,
    icon,
    title: shownTitle,
    detail: shownDetail,
    ariaLabel: ariaLabel ?? undefined,
    headMeta,
    badge: taskBadge ? h('span', { className: 'bt-q-badge', title: taskBadge }, taskBadge) : null,
    busy,
    error,
    onKeyDown,
    onKeyUpCapture: () => { compositionEndedRef.current = false },
    onCompositionStartCapture: () => { composingRef.current = true; compositionEndedRef.current = false },
    onCompositionEndCapture: () => { composingRef.current = false; compositionEndedRef.current = true },
    buttons: answerable
      ? [
          { key: 'reject', label: t('Reject'), variant: 'secondary', kbd: allowShortcuts ? 'Esc' : undefined, disabled: off, onClick: () => { void answer('reject') } },
          { key: 'allow', label: t('Allow once'), variant: 'primary', kbd: allowShortcuts ? '↵' : undefined, disabled: off, onClick: () => { void answer('allow') } },
          canAlways ? { key: 'always', label: t('Always allow'), variant: 'secondary', disabled: off, onClick: () => { void answer('always') } } : null,
        ]
      : onOpenChat
        ? [{ key: 'open', label: openChatLabel || t('Open chat'), variant: 'secondary', onClick: onOpenChat }]
        : null,
  },
  code ? h('pre', { className: 'bt-approval-code' }, h('code', null, code)) : null,
  reason ? h('p', { className: 'bt-approval-reason' }, reason) : null,
  reviewNote ? h('p', { className: 'bt-approval-review', role: 'status' }, reviewNote) : null,
  scopeText ? h('p', { className: 'bt-approval-scope' }, scopeText) : null)
}

/**
 * Inline wrapper that renders one or more pending tool approvals directly under
 * their triggering tool call and notifies `actions.noteCards` before paint so
 * ApprovalDock and HeaderPill stay hidden without double-display.
 */
export function InlineToolApprovals({
  approvals,
  sessionId,
  botName = '',
  actions,
  readOnly = false,
}) {
  const list = Array.isArray(approvals) ? approvals : []
  const idsKey = list.map(entry => entry.id).join('\0')
  useLayoutEffect(() => {
    if (!sessionId || !idsKey || typeof actions?.noteCards !== 'function') return undefined
    const keys = idsKey.split('\0').map(approvalCardKey)
    actions.noteCards(sessionId, keys, 1)
    return () => { actions.noteCards(sessionId, keys, -1) }
  }, [actions, sessionId, idsKey])
  if (list.length === 0) return null
  return list.map(entry => h('div', { key: entry.id, className: 'bt-q-inline' },
    h(ToolApprovalCard, {
      approval: entry,
      botName,
      actions,
      readOnly,
      raised: false,
      shortcuts: !readOnly,
    })))
}

/**
 * A pending computer app-access ask. Uses the exact same clean DeepView frame
 * and button row as ToolApprovalCard (no orange dot, no extra chrome).
 */
export function AppAccessCard({ ask, botName, actions, readOnly = false, onAnswer = null, icon = null, headMeta = null, className = '', ...frame }) {
  const name = botName ?? ask.botName ?? t('a Bot')
  const send = useCallback(choice => (onAnswer ? onAnswer(choice) : actions?.computerAppAnswer?.(ask.id, choice)), [onAnswer, actions, ask.id])
  const { busy, error, answer } = useAnswer(send, readOnly)
  const off = busy || readOnly
  return h(DeepView, {
    ...frame,
    className: ['bt-approval', className].filter(Boolean).join(' '),
    icon,
    headMeta,
    busy,
    error,
    title: t('Allow {name} to use {app}?', { name, app: ask.appName }),
    buttons: [
      { key: 'deny', label: t('Deny'), variant: 'secondary', disabled: off, onClick: () => { void answer('deny') } },
      { key: 'once', label: t('This time'), variant: 'secondary', disabled: off, onClick: () => { void answer('once') } },
      { key: 'always', label: t('Always'), variant: 'primary', disabled: off, onClick: () => { void answer('always') } },
      {
        key: 'full',
        label: t('Full access'),
        variant: 'danger',
        disabled: off,
        title: t('Allow {name} to use all apps without asking', { name }),
        onClick: () => { void answer('full') },
      },
    ],
  })
}

export const APPROVAL_CARD_CSS = `
.bt-q.bt-approval-fill{width:100%;max-width:none;margin:0;box-sizing:border-box}
/* Inside a panel that already frames it (the background task deck), the card drops its own frame. */
.bt-q.bt-approval-flat{padding:0;border:0;border-radius:0;background:none;box-shadow:none}
.dsb-approval-dock>.bt-q.bt-approval{width:100%;max-width:none}
.bt-q.bt-approval:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-approval-code{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-ink) 4%,var(--bt-main));font-family:var(--bt-mono);font-size:12px;line-height:18px;color:var(--bt-ink);max-height:160px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-approval-reason{margin:0;font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-approval-review{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-approval-scope{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-q.bt-approval:not(.bt-q-raised){gap:10px}
.bt-q.bt-approval:not(.bt-q-raised)>.bt-q-foot{margin-top:2px}
.bt-q-raised.bt-approval>.bt-q-head:has(+.bt-q-foot){padding-bottom:12px}
.bt-q-raised.bt-approval>:is(.bt-approval-code,.bt-approval-reason,.bt-approval-review,.bt-approval-scope){margin:0 16px 8px 20px}
.bt-approval .bt-card-kbd{display:none}
.bt-approval:focus-within .bt-card-kbd{display:inline-flex}
.bt-approval .bt-q-btn:disabled,.bt-approval .bt-q-submit:disabled{opacity:.5;cursor:default}
`
