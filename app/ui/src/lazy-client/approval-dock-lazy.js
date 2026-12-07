// Desktop-only lazy wrapper for approval-dock.js (and approval-helpers/zh-tw).
// Only loads when this Bot/session has a fallback foreground approval that is
// not already drawn inline at its tool call in the transcript.
import { createElement as h, Suspense, useRef } from 'react'
import { approvalCardKey } from '../../../../ds-bot/src/client/approval-match.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../approval-dock.js'),
  /\/approval-dock(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyApprovalDock = createRetryableLazy(loadMod, m => m.ApprovalDock)

const NO_WORK = () => false
const NO_CARDS = () => undefined

export function ApprovalDock(props) {
  const everActiveRef = useRef(false)
  const { botId, sessionId, subagentSessionId, useWork, useCards } = props
  const useReadWork = useWork ?? NO_WORK
  const readCards = useCards ?? NO_CARDS
  const shown = readCards(state => state?.[sessionId])
  const shownSub = readCards(state => (subagentSessionId ? state?.[subagentSessionId] : undefined))
  const hasApproval = useReadWork((work) => {
    const approvals = work?.approvals
    if (!Array.isArray(approvals) || approvals.length === 0) return false
    const notInline = (entry) => {
      const key = approvalCardKey(entry.id)
      return !(shown?.[key] > 0 || shownSub?.[key] > 0)
    }
    if (botId) {
      return approvals.some(entry => entry
        && entry.botId === botId
        && !entry.taskId
        && !entry.roomId
        && entry.answerable !== false
        && notInline(entry))
    }
    if (sessionId || subagentSessionId) {
      return approvals.some(entry => entry
        && (
          (sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId))
          || (subagentSessionId && (entry.sessionId === subagentSessionId || entry.ownerSessionId === subagentSessionId))
        )
        && !entry.botId
        && !entry.taskId
        && !entry.roomId
        && entry.answerable !== false
        && notInline(entry))
    }
    return false
  })
  if (hasApproval) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyApprovalDock, props))
}
