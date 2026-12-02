// Desktop-only lazy wrapper for model-menu.js (~36 KB).
import { createElement as h, Suspense, useEffect } from 'react'
import { currentPart } from '../../../../ds-bot/src/client/text.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const isLocalRoute = route => typeof route === 'string' && route.startsWith('local-')

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/model-menu.js'),
  /\/model-menu(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyModelChoiceDock = createRetryableLazy(loadMod, m => m.ModelChoiceDock)
const LazyDeepSeekSignIn = createRetryableLazy(loadMod, m => m.DeepSeekSignIn)
const LazyModelKeyCard = createRetryableLazy(loadMod, m => m.ModelKeyCard)

export const manageModels = actions => actions.openModels ?? (actions.openSettings ? () => actions.openSettings('models') : undefined)

export function ModelKeyCard(props) {
  return h(Suspense, { fallback: null }, h(LazyModelKeyCard, props))
}

export function ModelChoiceDock(props) {
  const { sessionId, useRoster, actions } = props
  // Primitive return keeps useSyncExternalStore snapshots referentially stable.
  const mode = useRoster((value) => {
    const bot = value.byId?.[sessionId]
    const shown = Boolean(bot) && currentPart(bot) === sessionId && value.ready === true
    if (!shown) return 0
    if (isLocalRoute(bot.model)) return 1
    const models = Array.isArray(value.models) ? value.models : []
    const lost = bot.model ? (models.length > 0 && !models.some(model => model.ref === bot.model)) : false
    return (!bot.model || lost) ? 2 : 1
  })
  const shown = mode > 0
  useEffect(() => {
    if (shown) void actions.refreshModels?.()
  }, [shown, sessionId, actions])
  if (mode !== 2) return null
  return h(Suspense, { fallback: null }, h(LazyModelChoiceDock, props))
}

export function DeepSeekSignIn(props) {
  const open = props.useUi(state => Boolean(state.signIn))
  if (!open) return null
  return h(Suspense, { fallback: null }, h(LazyDeepSeekSignIn, props))
}
