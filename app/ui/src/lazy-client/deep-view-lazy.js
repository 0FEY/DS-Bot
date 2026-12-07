// Desktop-only lazy wrapper for deep-view-blueprint.js (and deep-view ~82 KB) so cold start never
// loads deep-view just for ErrorBoundary's fallback card.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/deep-view-blueprint.js'),
  /\/deep-view-blueprint(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyViewCard = createRetryableLazy(loadMod, m => m.DeepView)

export function DeepView(props) {
  return h(Suspense, { fallback: null }, h(LazyViewCard, props))
}
