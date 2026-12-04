// Desktop-only lazy wrapper for btw.js: only downloads when a chat actually has `/btw` cards.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/btw.js'),
  /\/btw(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyBtwDock = createRetryableLazy(loadMod, m => m.BtwDock)
const LazyBtwTurnTail = createRetryableLazy(loadMod, m => m.BtwTurnTail)
const LazyBtwCardView = createRetryableLazy(loadMod, m => m.BtwCardView)

function useHasBtwCards(useRoster, sessionId) {
  return useRoster?.((roster) => {
    if (!roster?.ready || roster.roomsById?.[sessionId]) return false
    const bot = roster.byId?.[sessionId]
    if (!bot) return false
    const cards = roster.btwCards?.[bot.id]
    return Array.isArray(cards) && cards.some(card => card?.partId === sessionId)
  }) ?? false
}

export function BtwDock(props) {
  const everActiveRef = useRef(false)
  if (useHasBtwCards(props.useRoster, props.sessionId)) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyBtwDock, props))
}

export function BtwTurnTail(props) {
  const everActiveRef = useRef(false)
  if (useHasBtwCards(props.useRoster, props.sessionId)) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyBtwTurnTail, props))
}

export function BtwCardView(props) {
  if (!props?.card) return null
  return h(Suspense, { fallback: null }, h(LazyBtwCardView, props))
}
