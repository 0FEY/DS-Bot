// Desktop-only lazy wrapper for session-recovery-card.js: only downloads when a Bot session is corrupt.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/session-recovery-card.js'),
  /\/session-recovery-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazySessionRecoveryDock = createRetryableLazy(loadMod, m => m.SessionRecoveryDock)

export function SessionRecoveryDock(props) {
  const everActiveRef = useRef(false)
  const { sessionId, useRoster, useSession } = props
  const hasCorruptRecord = useRoster?.((state) => {
    if (!sessionId || !(state?.byId?.[sessionId] || state?.roomsById?.[sessionId])) return false
    const record = state?.corruptSessions?.[sessionId]
    return record !== undefined && record !== null && record.status !== 'ok'
  }) ?? false
  const hasOpenError = useSession?.(state => state?.openState === 'error') ?? false
  if (hasCorruptRecord || hasOpenError) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazySessionRecoveryDock, props))
}
