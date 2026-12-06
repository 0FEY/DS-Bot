// Desktop-only lazy wrapper for feedback.js: only loads the feedback/toast chunk
// when an error toast is actually shown, never on cold start.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/feedback.js'),
  /\/feedback(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyErrorToast = createRetryableLazy(loadMod, m => m.ErrorToast)

export function ErrorToast(props) {
  const everActiveRef = useRef(false)
  const toast = props.useUi?.(state => state.toast) ?? null
  if (toast) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyErrorToast, props))
}
