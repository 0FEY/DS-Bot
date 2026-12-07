// Desktop-only lazy wrapper for approval-card.js (and approval-helpers/zh-tw).
// Only loads when a tool call actually has pending inline approval(s), so the
// cold-start desktop bundle never pulls approval-card eagerly, and noteCards only
// fires after the real card mounts (preventing flash or lost approvals on chunk error).
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/approval-card.js'),
  /\/approval-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyInlineToolApprovals = createRetryableLazy(loadMod, m => m.InlineToolApprovals)
const LazyToolApprovalCard = createRetryableLazy(loadMod, m => m.ToolApprovalCard)
const LazyAppAccessCard = createRetryableLazy(loadMod, m => m.AppAccessCard)

export function InlineToolApprovals(props) {
  if (!Array.isArray(props.approvals) || props.approvals.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyInlineToolApprovals, props))
}

export function ToolApprovalCard(props) {
  return h(Suspense, { fallback: null }, h(LazyToolApprovalCard, props))
}

export function AppAccessCard(props) {
  return h(Suspense, { fallback: null }, h(LazyAppAccessCard, props))
}
