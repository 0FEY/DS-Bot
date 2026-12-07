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

const NO_WORK = () => ''
const NO_CARDS = () => undefined

export function ApprovalDock(props) {
  const everActiveRef = useRef(false)
  const { botId, sessionId, subagentSessionId, useWork, useCards } = props
  const useReadWork = useWork ?? NO_WORK
  const readCards = useCards ?? NO_CARDS
  const shown = readCards(state => state?.[sessionId])
  const shownSub = readCards(state => (subagentSessionId ? state?.[subagentSessionId] : undefined))
  const candidateIdsKey = useReadWork((work) => {
    const approvals = work?.approvals
    if (!Array.isArray(approvals) || approvals.length === 0) return ''
    const ids = []
    for (const entry of approvals) {
      if (!entry || entry.taskId || entry.roomId || entry.answerable === false) continue
      const match = botId
        ? entry.botId === botId
        : Boolean(
          !entry.botId
          && (
            (sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId))
            || (subagentSessionId && (entry.sessionId === subagentSessionId || entry.ownerSessionId === subagentSessionId))
          ),
        )
      if (match) ids.push(entry.id)
    }
    return ids.join('\0')
  })
  const hasApproval = Boolean(candidateIdsKey) && candidateIdsKey.split('\0').some((id) => {
    const key = approvalCardKey(id)
    return !(shown?.[key] > 0 || shownSub?.[key] > 0)
  })
  if (hasApproval) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyApprovalDock, props))
}
