// The one tool-approval and app-access card. Every surface that asks the user to
// allow something — the composer dock of a DM or Classic chat, the group island,
// member details, Inbox, the background task deck, an inline app ask — draws it
// here, on ViewCard, so the same request reads and answers the same way wherever
// it shows up.
import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason } from './approval-helpers.js'
import { isImeComposing } from './enter-key.js'
import { hostText, t } from './i18n.js'
import { ShieldIcon } from './icons.js'
import { BotMark } from './mark.js'
import { hasEscapeLayer } from './overlay-hooks.js'
import { ViewCard } from './ui/card.js'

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

const COMMAND_TOOL = /(^|[_-])(bash|pwsh|powershell|shell|exec|command|terminal|run)([_-]|$)/i
const FILE_TOOL = /(write|edit|patch|replace|create_file|delete_file|move_file)/i

// The card asks the question it stands for, like every other request card:
// what the Bot wants to do, by the kind of tool.
export function approvalTitle(approval, name = '') {
  const tool = textOf(approval?.tool)
  if (!tool) return t('Waiting for approval')
  const kind = COMMAND_TOOL.test(tool) ? 'command' : FILE_TOOL.test(tool) ? 'file' : 'tool'
  if (name) {
    if (kind === 'command') return t('Allow {name} to run this command?', { name })
    if (kind === 'file') return t('Allow {name} to change this file?', { name })
    return t('Allow {name} to use {tool}?', { name, tool })
  }
  if (kind === 'command') return t('Run this command?')
  if (kind === 'file') return t('Change this file?')
  return t('Use {tool}?', { tool })
}

/**
 * A pending tool approval. `raised` docks it above the composer with the Enter /
 * Esc shortcuts; `bot` names the asking Bot in the title and shows its mark, the
 * way the key card does; `icon` and `headMeta` name the Bot where the surface
 * mixes Bots. An approval the user cannot answer here offers `onOpenChat` instead.
 */
export function ToolApprovalCard({
  approval,
  actions,
  bot = null,
  readOnly = false,
  raised = false,
  shortcuts = false,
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
  const send = useCallback((choice) => {
    if (choice === 'always' && !canAlways) return undefined
    return actions?.answerApproval?.(approval.id, choice)
  }, [actions, approval.id, canAlways])
  const { busy, error, answer } = useAnswer(send, readOnly)

  const onKeyDown = useCallback((event) => {
    if (!(raised || shortcuts) || busy || readOnly || !answerable) return
    const choice = matchApprovalShortcut(event, {
      cardEl: cardRef.current ?? event.currentTarget,
      composing: composingRef.current,
      compositionEnded: compositionEndedRef.current,
    })
    if (!choice) return
    event.preventDefault()
    event.stopPropagation()
    void answer(choice)
  }, [raised, shortcuts, busy, readOnly, answerable, answer])

  const code = textOf(approval.detail?.code)
  const detailText = textOf(approval.detail?.text)
  const reason = cleanApprovalReason(approval, detailText)
  const scopeText = canAlways ? alwaysAllowScopeLabel(approval.alwaysAllow) : ''
  const reviewNote = approval.review
    ? (approval.review.status === 'reviewing' ? t('Reviewing this action…') : (approval.review.reason || ''))
    : ''
  const shownTitle = title ?? approvalTitle(approval, textOf(bot?.name))
  const shownIcon = icon ?? (bot ? h('span', { className: 'bt-approval-who' }, h(BotMark, { bot, size: 28 }), h('span', { className: 'bt-approval-shield' }, h(ShieldIcon))) : null)
  const subtitle = detailText && (typeof shownTitle !== 'string' || detailText.trim() !== shownTitle.trim()) ? detailText : ''
  const task = title === null ? textOf(approval.taskTitle) : ''
  const keys = (raised || shortcuts) && !readOnly
  const off = busy || readOnly

  return h(ViewCard, {
    raised,
    as: 'div',
    wrap: false,
    cardRef,
    className: ['bt-approval', className].filter(Boolean).join(' '),
    dataAttrs: { 'data-approval-card': '' },
    role: keys ? 'region' : 'group',
    tabIndex: keys ? 0 : undefined,
    icon: shownIcon,
    title: shownTitle,
    detail: subtitle || null,
    ariaLabel: ariaLabel ?? undefined,
    headMeta,
    badge: task ? h('span', { className: 'bt-approval-task', title: task }, task) : null,
    busy,
    error,
    onKeyDown,
    onKeyUpCapture: () => { compositionEndedRef.current = false },
    onCompositionStartCapture: () => { composingRef.current = true; compositionEndedRef.current = false },
    onCompositionEndCapture: () => { composingRef.current = false; compositionEndedRef.current = true },
    buttons: answerable
      ? [
          { key: 'reject', label: t('Reject'), variant: 'secondary', kbd: keys ? 'Esc' : undefined, disabled: off, onClick: () => { void answer('reject') } },
          { key: 'allow', label: t('Allow once'), variant: 'primary', kbd: keys ? '↵' : undefined, disabled: off, onClick: () => { void answer('allow') } },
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
 * A pending computer app-access ask. Frame props (`raised`, `hidden`, focus
 * holds, `titleId`) pass through to ViewCard, so the inline, docked and island
 * forms are the same card.
 */
export function AppAccessCard({ ask, botName, actions, readOnly = false, onAnswer = null, icon = null, headMeta = null, className = '', ...frame }) {
  const name = botName ?? ask.botName ?? t('a Bot')
  const send = useCallback(choice => (onAnswer ? onAnswer(choice) : actions?.computerAppAnswer?.(ask.id, choice)), [onAnswer, actions, ask.id])
  const { busy, error, answer } = useAnswer(send, readOnly)
  const off = busy || readOnly
  return h(ViewCard, {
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
.bt-approval-task{margin-left:auto;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 8px;border-radius:999px;background:var(--bt-hover);font-size:11px;line-height:16px;color:var(--bt-ink-2)}
.bt-approval-who{position:relative;flex:none;display:inline-flex}
.bt-approval-shield{position:absolute;right:-4px;bottom:-3px;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--bt-card);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--bt-line-2);box-shadow:0 0 0 2px var(--bt-card);box-sizing:border-box}
.bt-approval-shield svg{width:10px;height:10px}
.bt-approval>.bt-q-head{align-items:center;gap:10px}
.bt-approval>.bt-q-head .bt-q-title{font-size:14px;line-height:20px;font-weight:600}
.bt-approval>.bt-q-head .bt-q-detail{margin-top:2px;overflow-wrap:anywhere}
.bt-q.bt-approval:not(.bt-q-raised):not(.bt-approval-flat)>.bt-q-head:not(:last-child){padding-bottom:10px;border-bottom:1px solid var(--bt-q-rule)}
.bt-q.bt-approval:not(.bt-q-raised):not(.bt-approval-flat)>.bt-q-foot{padding-top:10px;border-top:1px solid var(--bt-q-rule)}
.bt-q.bt-approval:not(.bt-q-raised):not(.bt-approval-flat)>.bt-q-head+.bt-q-foot{padding-top:0;border-top:0}
.bt-approval-code{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-ink) 4%,var(--bt-main));font-family:var(--bt-mono);font-size:12px;line-height:18px;color:var(--bt-ink);max-height:160px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-approval-reason{margin:0;font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-approval-review{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-approval-scope{margin:0;padding:6px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-accent) 8%,transparent);font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-q.bt-approval:not(.bt-q-raised){gap:10px}
.bt-q-raised.bt-approval>.bt-q-head:has(+.bt-q-foot){padding-bottom:12px}
.bt-q-raised.bt-approval>:is(.bt-approval-code,.bt-approval-reason,.bt-approval-review,.bt-approval-scope){margin:0 16px 8px 20px}
.bt-approval .bt-card-kbd{display:none}
.bt-approval:focus-within .bt-card-kbd{display:inline-flex}
.bt-approval .bt-q-btn:disabled,.bt-approval .bt-q-submit:disabled{opacity:.5;cursor:default}
`
