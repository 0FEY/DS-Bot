// The one tool-approval and app-access card. Every surface that asks the user to
// allow something — inline at the tool call in Bot DM or Classic chat, the fallback
// composer dock, the group island, member details, Inbox, and the background task
// deck — renders through ViewCard with the same option-row grammar as ask_user and
// show_view, so every request card in DS Bot shares one unified visual language.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason } from './approval-helpers.js'
import { approvalCardKey } from './approval-match.js'
import { isImeComposing } from './enter-key.js'
import { hostText, t } from './i18n.js'
import { CheckIcon, ChevronRightIcon, CloseIcon, LayersIcon, WarnIcon } from './icons.js'
import { hasEscapeLayer } from './overlay-hooks.js'
import { ViewCard } from './ui/card.js'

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

// One answer at a time. A sent answer keeps the options off until the host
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
 * Natural question title for a tool approval, matching AppAccessCard's phrasing.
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

function renderApprovalOption({
  key,
  choice,
  label,
  description = '',
  icon = null,
  kbd = null,
  tone = 'default',
  disabled = false,
  title = undefined,
  onClick,
}) {
  const cls = [
    'bt-q-opt',
    'bt-approval-opt',
    tone === 'primary' ? 'bt-approval-opt-primary' : '',
    tone === 'danger' ? 'bt-approval-opt-danger bt-card-btn-danger' : '',
    tone === 'reject' ? 'bt-approval-opt-reject' : '',
  ].filter(Boolean).join(' ')
  return h('button', {
    key,
    type: 'button',
    className: cls,
    'data-approval-choice': choice,
    'data-primary': tone === 'primary' ? '' : undefined,
    'data-danger': tone === 'danger' ? '' : undefined,
    disabled,
    title,
    onClick,
  },
  h('span', { className: 'bt-key bt-approval-key', 'aria-hidden': true }, icon),
  h('span', { className: 'bt-q-body' },
    h('span', { className: 'bt-q-label' }, label),
    description ? h('span', { className: 'bt-q-desc' }, description) : null),
  kbd ? h('kbd', { className: 'bt-card-kbd bt-approval-kbd', 'aria-hidden': true }, kbd) : null)
}

/**
 * A pending tool approval rendered in the unified ViewCard option-row format.
 * Supports inline transcript placement (at its tool call), fallback dock,
 * group island, member details, Inbox, and background task deck.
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
  const isShell = SHELL_TOOLS.has(textOf(approval.tool))
  const off = busy || readOnly

  const options = answerable
    ? [
        renderApprovalOption({
          key: 'allow',
          choice: 'allow',
          tone: 'primary',
          icon: h(CheckIcon),
          label: t('Allow once'),
          kbd: allowShortcuts ? '↵' : null,
          disabled: off,
          onClick: () => { void answer('allow') },
        }),
        canAlways
          ? renderApprovalOption({
              key: 'always',
              choice: 'always',
              tone: 'default',
              icon: h(LayersIcon),
              label: t('Always allow'),
              description: scopeText,
              disabled: off,
              onClick: () => { void answer('always') },
            })
          : null,
        renderApprovalOption({
          key: 'reject',
          choice: 'reject',
          tone: 'reject',
          icon: h(CloseIcon),
          label: t('Reject'),
          kbd: allowShortcuts ? 'Esc' : null,
          disabled: off,
          onClick: () => { void answer('reject') },
        }),
      ].filter(Boolean)
    : onOpenChat
      ? [
          renderApprovalOption({
            key: 'open',
            choice: 'open',
            tone: 'default',
            icon: h(ChevronRightIcon),
            label: openChatLabel || t('Open chat'),
            onClick: onOpenChat,
          }),
        ]
      : []

  return h(ViewCard, {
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
  },
  code
    ? h('div', { className: 'bt-approval-preview', 'data-shell': isShell ? '' : undefined },
        isShell ? h('span', { className: 'bt-approval-prompt', 'aria-hidden': true }, '$') : null,
        h('pre', { className: 'bt-approval-code' }, h('code', null, code)))
    : null,
  reason ? h('p', { className: 'bt-approval-reason' }, reason) : null,
  reviewNote ? h('p', { className: 'bt-approval-review', role: 'status' }, reviewNote) : null,
  options.length > 0 ? h('div', { className: 'bt-q-list bt-approval-list', role: 'group' }, options) : null)
}

/**
 * Inline wrapper that renders one or more pending tool approvals directly under
 * their triggering tool call and notifies `actions.noteCards` while mounted so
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
 * A pending computer app-access ask. Uses the exact same ViewCard option-row
 * format as ToolApprovalCard, ask_user, and show_view.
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
  },
  h('div', { className: 'bt-q-list bt-approval-list', role: 'group' },
    renderApprovalOption({
      key: 'once',
      choice: 'once',
      tone: 'primary',
      icon: h(CheckIcon),
      label: t('This time'),
      disabled: off,
      onClick: () => { void answer('once') },
    }),
    renderApprovalOption({
      key: 'always',
      choice: 'always',
      tone: 'default',
      icon: h(LayersIcon),
      label: t('Always'),
      disabled: off,
      onClick: () => { void answer('always') },
    }),
    renderApprovalOption({
      key: 'full',
      choice: 'full',
      tone: 'danger',
      icon: h(WarnIcon),
      label: t('Full access'),
      description: t('Allow {name} to use all apps without asking', { name }),
      disabled: off,
      title: t('Allow {name} to use all apps without asking', { name }),
      onClick: () => { void answer('full') },
    }),
    renderApprovalOption({
      key: 'deny',
      choice: 'deny',
      tone: 'reject',
      icon: h(CloseIcon),
      label: t('Deny'),
      disabled: off,
      onClick: () => { void answer('deny') },
    })))
}

export const APPROVAL_CARD_CSS = `
.bt-q.bt-approval-fill{width:100%;max-width:none;margin:0;box-sizing:border-box}
/* Inside a panel that already frames it (the background task deck), the card drops its own frame. */
.bt-q.bt-approval-flat{padding:0;border:0;border-radius:0;background:none;box-shadow:none}
.dsb-approval-dock>.bt-q.bt-approval{width:100%;max-width:none}
.bt-q.bt-approval:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-q.bt-approval:not(.bt-q-raised){gap:10px}
.bt-approval-preview{display:flex;align-items:flex-start;gap:8px;padding:8px 12px;border-radius:10px;background:color-mix(in srgb,var(--bt-ink) 4%,transparent);box-shadow:inset 0 0 0 1px var(--bt-q-rule);min-width:0;box-sizing:border-box}
.bt-approval-prompt{flex:none;font-family:var(--bt-mono);font-size:12px;line-height:18px;color:var(--bt-ink-3);user-select:none}
.bt-approval-code{flex:1 1 0;min-width:0;margin:0;padding:0;background:none;font-family:var(--bt-mono);font-size:12px;line-height:18px;color:var(--bt-ink);max-height:150px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-approval-reason{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-approval-review{margin:0;font-size:12px;line-height:17px;color:var(--bt-ink-3);overflow-wrap:anywhere}
.bt-q.bt-approval:not(.bt-q-raised)>.bt-approval-list{position:relative;margin:0 -8px -4px;padding-top:6px}
.bt-q.bt-approval:not(.bt-q-raised)>.bt-approval-list::before{content:"";position:absolute;top:0;left:8px;right:8px;height:1px;background:var(--bt-q-rule);pointer-events:none}
.bt-q.bt-approval:not(.bt-q-raised)>.bt-q-head+.bt-approval-list{padding-top:0;margin-top:-6px}
.bt-q.bt-approval:not(.bt-q-raised)>.bt-q-head+.bt-approval-list::before{display:none}
.bt-q.bt-approval.bt-approval-flat>.bt-approval-list{margin:0 -8px;padding-top:4px}
.bt-q-raised.bt-approval>.bt-approval-preview,.bt-q-raised.bt-approval>.bt-approval-reason,.bt-q-raised.bt-approval>.bt-approval-review{margin:0 16px 8px 20px}
.bt-approval-opt{align-items:center}
.bt-approval-opt:not(:has(.bt-q-desc)) .bt-q-body{padding-top:0}
.bt-approval-opt:has(.bt-q-desc){align-items:flex-start;--bt-key:24px}
.bt-approval-opt:has(.bt-q-desc) .bt-key{margin-top:1px;border-radius:8px}
.bt-approval-opt:disabled{opacity:.48;cursor:default}
.bt-approval-opt:disabled:hover{background:transparent}
.bt-approval-key{display:inline-flex;align-items:center;justify-content:center}
.bt-approval-key svg{width:14px;height:14px}
.bt-approval-opt-primary .bt-approval-key{background:color-mix(in srgb,var(--bt-accent) 12%,transparent);color:var(--bt-accent)}
.bt-q:not(.bt-q-raised) button.bt-approval-opt-primary:hover:not(:disabled) .bt-approval-key,.bt-q-raised button.bt-approval-opt-primary:hover:not(:disabled) .bt-approval-key{background:var(--bt-accent);color:var(--bt-accent-ink)}
.bt-approval-opt-danger .bt-approval-key{background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger)}
.bt-approval-opt-danger .bt-q-label{color:var(--bt-danger)}
.bt-q:not(.bt-q-raised) button.bt-approval-opt-danger:hover:not(:disabled) .bt-approval-key,.bt-q-raised button.bt-approval-opt-danger:hover:not(:disabled) .bt-approval-key{background:var(--bt-danger);color:var(--bt-accent-ink)}
.bt-approval .bt-card-kbd{display:none}
.bt-approval:focus-within .bt-card-kbd{display:inline-flex}
.bt-approval-kbd{flex:none;margin-left:auto;align-self:center;color:var(--bt-ink-3)}
`
