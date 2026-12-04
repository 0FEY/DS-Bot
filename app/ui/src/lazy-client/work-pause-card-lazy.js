// Desktop-only lazy wrapper for work-pause-card.js: only downloads when paused work exists.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const EMPTY = Object.freeze([])

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/work-pause-card.js'),
  /\/work-pause-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyWorkPauseDock = createRetryableLazy(loadMod, m => m.WorkPauseDock)
const LazyWorkPauseCard = createRetryableLazy(loadMod, m => m.WorkPauseCard)

export function WorkPauseDock(props) {
  const everActiveRef = useRef(false)
  const { sessionId, useRoster, useWork } = props
  const botId = useRoster?.(value => value.byId?.[sessionId]?.id ?? null) ?? null
  const hasOwn = useWork?.((state) => {
    const paused = state?.paused ?? EMPTY
    return Boolean(botId && paused.some(item => item.from === botId || item.to === botId))
  }) ?? false
  if (hasOwn) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyWorkPauseDock, props))
}

export function WorkPauseCard(props) {
  return h(Suspense, { fallback: null }, h(LazyWorkPauseCard, props))
}
