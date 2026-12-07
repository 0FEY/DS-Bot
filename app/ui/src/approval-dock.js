import { createElement as h } from 'react'
import { alwaysAllowScopeLabel, cleanApprovalReason, resolveApprovalReason } from '../../../ds-bot/src/client/approval-helpers.js'
import { matchApprovalShortcut, ToolApprovalCard } from '../../../ds-bot/src/client/approval-card.js'
import { approvalCardKey } from '../../../ds-bot/src/client/approval-match.js'

export { alwaysAllowScopeLabel, cleanApprovalReason, matchApprovalShortcut, resolveApprovalReason }

const EMPTY_APPROVALS = []
const NO_CARDS = () => undefined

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
 * Fallback composer dock for foreground approvals whose triggering tool call is
 * not currently rendered inline in the transcript (e.g. hidden/earlier turns).
 * When the card is drawn inline in chat, `noteCards` hides the dock copy.
 */
export function ApprovalDock({ botId, botName = '', sessionId, subagentSessionId = null, useWork, useCards, actions, readOnly = false }) {
  const approvals = useWork?.(work => work?.approvals) ?? EMPTY_APPROVALS
  const readCards = useCards ?? NO_CARDS
  const shown = readCards(state => state?.[sessionId])
  const shownSub = readCards(state => (subagentSessionId ? state?.[subagentSessionId] : undefined))
  const pending = foregroundApprovalsOf(approvals, botId, sessionId, subagentSessionId)
    .filter((entry) => {
      const key = approvalCardKey(entry.id)
      return !(shown?.[key] > 0 || shownSub?.[key] > 0)
    })
  if (pending.length === 0) return null
  return h('div', { className: 'dsb-approval-dock', 'data-approval-dock': '' },
    pending.map(entry => h('div', { key: entry.id, className: 'bt-q-inline' }, h(ToolApprovalCard, {
      approval: entry,
      botName,
      actions,
      readOnly,
      shortcuts: !readOnly,
    }))))
}
