// Desktop-only lazy wrapper for approval-dock.js (and approval-helpers/zh-tw).
// Only loads when this Bot/session actually has an answerable foreground approval.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../approval-dock.js'),
  /\/approval-dock(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyApprovalDock = createRetryableLazy(loadMod, m => m.ApprovalDock)
const LazyInlineApproval = createRetryableLazy(loadMod, m => m.InlineApproval)

const NO_WORK = () => false

export function ApprovalDock(props) {
  const everActiveRef = useRef(false)
  const { botId, sessionId, subagentSessionId, useWork } = props
  const useReadWork = useWork ?? NO_WORK
  const hasApproval = useReadWork((work) => {
    const approvals = work?.approvals
    if (!Array.isArray(approvals) || approvals.length === 0) return false
    if (botId) {
      return approvals.some(entry => entry
        && entry.botId === botId
        && !entry.taskId
        && !entry.roomId
        && entry.answerable !== false)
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
        && entry.answerable !== false)
    }
    return false
  })
  if (hasApproval) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyApprovalDock, props))
}

// The approval a tool call is waiting on, drawn under that call in the transcript.
// The match runs here, eagerly and cheaply; the card loads only when there is one.
export function InlineToolApproval({ sessionId, callId, useWork, actions, readOnly = false }) {
  const approval = (useWork ?? NO_WORK)(work => {
    const approvals = work?.approvals
    if (!Array.isArray(approvals) || !sessionId || !callId) return undefined
    return approvals.find(entry => entry
      && entry.callId === callId
      && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId)
      && !entry.taskId
      && !entry.roomId
      && entry.answerable !== false)
  })
  if (!approval || typeof approval !== 'object') return null
  return h(Suspense, { fallback: null }, h(LazyInlineApproval, { approval, sessionId, actions, readOnly }))
}
