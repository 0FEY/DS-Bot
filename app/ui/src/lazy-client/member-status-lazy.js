// Desktop-only lazy wrapper for member-status.js (~23 KB + approval-helpers/zh-tw).
// The work model stays synchronous; the island pods load only when a conversation
// header has work or approvals to show.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { memberWorkModel, roomApprovals } from '../../../../ds-bot/src/client/member-work.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/member-status.js'),
  /\/member-status(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyMemberWorkIslandPod = createRetryableLazy(loadMod, m => m.MemberWorkIslandPod)
const LazyApprovalIslandPod = createRetryableLazy(loadMod, m => m.ApprovalIslandPod)

export function ApprovalIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyApprovalIslandPod, props))
}

export function MemberWorkIslandPod(props) {
  return h(Suspense, { fallback: null }, h(LazyMemberWorkIslandPod, props))
}
