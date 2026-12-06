import { createElement as h, useLayoutEffect } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason } from '../../../ds-bot/src/client/approval-helpers.js'
import { matchApprovalShortcut, ToolApprovalCard } from '../../../ds-bot/src/client/approval-card.js'
import { approvalDrawnInline, approvalMatchesCall } from '../../../ds-bot/src/client/approval-match.js'

export { alwaysAllowScopeLabel, cleanApprovalReason, matchApprovalShortcut, resolveApprovalReason }

const EMPTY_APPROVALS = []

/**
 * Selects pending foreground DM or Classic Agent tool approvals (excludes group &
 * background-task approvals, which `HeaderPill` already owns via `ApprovalIslandPod` / `TaskIslandPod`).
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
 * The pending approval a tool call in this transcript is waiting on, if any. An
 * approval belongs to its call by call id within the viewed Session (or the
 * Session that owns it); group and background-task approvals stay in the island.
 */
export function inlineApprovalOf(approvals, sessionId, callId, turn) {
  if (!Array.isArray(approvals) || !sessionId || !callId) return undefined
  return approvals.find(entry => approvalMatchesCall(entry, sessionId, callId, turn))
}

/**
 * A tool approval drawn inline under the tool call that asked for it, like every
 * other request card, with the Enter / Esc shortcuts. Tells the dock it is drawn,
 * so the same approval never shows twice.
 */
export function InlineApproval({ approval, sessionId, actions, readOnly = false }) {
  const callId = approval.callId
  useLayoutEffect(() => {
    if (!sessionId || !callId || typeof actions?.noteCards !== 'function') return undefined
    actions.noteCards(sessionId, [callId], 1)
    return () => actions.noteCards(sessionId, [callId], -1)
  }, [actions, sessionId, callId])
  return h('div', { className: 'bt-q-inline' },
    h(ToolApprovalCard, { approval, actions, readOnly, shortcuts: true }))
}

/**
 * A foreground approval whose tool call the transcript does not draw (not loaded
 * yet, or no call id) waits above the composer, like the other request docks.
 */
export function ApprovalDock({ botId, sessionId, subagentSessionId = null, useWork, useCards, useRoster, actions, readOnly = false }) {
  const approvals = useWork?.(work => work?.approvals) ?? EMPTY_APPROVALS
  const bot = useRoster?.(roster => (botId ? roster?.byId?.[botId] ?? null : null)) ?? null
  const cards = useCards?.(state => state) ?? null
  const pending = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
    .filter(entry => !approvalDrawnInline(entry, cards))
  if (pending.length === 0) return null
  return h('div', { className: 'dsb-approval-dock', 'data-approval-dock': '' },
    pending.map(entry => h(ToolApprovalCard, {
      key: entry.id,
      approval: entry,
      actions,
      bot,
      readOnly,
      raised: true,
    })))
}
