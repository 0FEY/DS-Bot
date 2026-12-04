// Desktop-only lazy wrapper for failed-send-bar.js: keeps store helpers and reload guard
// eager while only downloading the FailedSendBar UI chunk when a failed send exists.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  endFailedSendRetry,
  finishInFlightSend,
  hasPendingFailedAttachments,
  heldFailedUrls,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  notifyFailedSends,
  pendingFailedByChat,
  pruneFailedSends,
  reconcileFailedSends,
  recordConfirmedSend,
  retryingFailedIds,
  revokeUrl,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
  trackInFlightUrls,
} from '../../../../ds-bot/src/client/team-core/drafts.js'

const loadMod = createChunkLoader(
  () => import('../failed-send-bar.js'),
  /\/failed-send-bar(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyFailedSendBar = createRetryableLazy(loadMod, m => m.FailedSendBar)

export function FailedSendBar(props) {
  if (!Array.isArray(props?.items) || props.items.length === 0) return null
  return h(Suspense, { fallback: null }, h(LazyFailedSendBar, props))
}
