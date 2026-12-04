// Desktop-only lazy wrapper for handoff-card.js: only downloads when a browser handoff is active.
import { createElement as h, Suspense, useRef } from 'react'
import { CellEmpty } from '../../../../ds-bot/src/client/cell-empty.js'
import { heldCardKey } from '../../../../ds-bot/src/client/sources.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/handoff-card.js'),
  /\/handoff-card(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyHandoffDock = createRetryableLazy(loadMod, m => m.HandoffDock)
const LazyHandoffCall = createRetryableLazy(loadMod, m => m.HandoffCall)
const LazyPendingHandoff = createRetryableLazy(loadMod, m => m.PendingHandoff)
const LazySettledHandoff = createRetryableLazy(loadMod, m => m.SettledHandoff)

export const HANDOFF_CSS = ''

export function HandoffDock(props) {
  const everActiveRef = useRef(false)
  const { sessionId, useRoster, useCards, useHeldCards, useBrowserHolds, actions } = props
  const bot = useRoster?.(value => value.byId[sessionId])
  const hold = useBrowserHolds?.(map => (bot ? map[bot.id] : undefined))
  const drawn = useCards?.(state => state[sessionId]?.[hold?.callId] > 0) === true
  const held = useHeldCards?.(state => state[sessionId]?.[heldCardKey('handoff', hold?.callId)] > 0) === true
  const active = Boolean(bot && hold?.callId !== undefined && actions?.browserGiveBack && (!drawn || held))
  if (active) everActiveRef.current = true
  if (!everActiveRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyHandoffDock, props))
}

export function HandoffCall(props) {
  const { sessionId, callId, roster, actions, heldCards, hooks } = props
  const bot = roster?.byId?.[sessionId]
  const hold = hooks?.useBrowserHolds?.(map => (bot ? map[bot.id] : undefined))
  if (!bot || hold?.callId !== callId || !actions?.browserGiveBack) return h(CellEmpty, { className: 'bt-q-gone' })
  if (heldCards?.[heldCardKey('handoff', callId)] > 0) return h(CellEmpty)
  return h(Suspense, { fallback: null }, h(LazyHandoffCall, props))
}

export function PendingHandoff(props) {
  return h(Suspense, { fallback: null }, h(LazyPendingHandoff, props))
}

export function SettledHandoff(props) {
  return h(Suspense, { fallback: null }, h(LazySettledHandoff, props))
}
