// Desktop-only lazy wrapper for approval-dock.js (and approval-helpers/zh-tw).
// Only loads when this Bot/session actually has an answerable foreground approval.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../approval-dock.js'),
  /\/approval-dock(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyApprovalDock = createRetryableLazy(loadMod, m => m.ApprovalDock)

const NO_WORK = () => false

export function ApprovalDock(props) {
  const { botId, sessionId, useWork } = props
  const useReadWork = useWork ?? NO_WORK
  const hasApproval = useReadWork(work => (work?.approvals ?? []).some(entry => entry?.answerable !== false
    && entry.roomId === undefined
    && entry.taskId === undefined
    && ((botId && entry.botId === botId) || (sessionId && entry.sessionId === sessionId))))
  if (!hasApproval) return null
  return h(Suspense, { fallback: null }, h(LazyApprovalDock, props))
}
