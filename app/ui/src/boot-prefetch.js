// Cold-start prefetch: overlaps the initial `POST api/bot` (`state`) AND the initial DM
// `/api/bot/session` stream with locale chunk loading and initial React mount so cold start
// renders Sidebar + Chat + messages in one pass instead of a 3-step serial waterfall.
import { call } from '../../../ds-bot/src/client/api.js'
import { STORAGE } from '../../../ds-bot/src/client/storage.js'
import { currentPart } from '../../../ds-bot/src/client/text.js'

const PREFETCH_SESSION_TTL_MS = 5_000
const INITIAL_SESSION_PAGE_SIZE = 40

let pendingState = null
let prefetchedSession = null

function readStorageSafe(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function predictInitialDmSession(state) {
  if (!state || typeof state !== 'object') return null
  if (readStorageSafe(STORAGE.surfaceMode) === 'agent') return null
  const bots = Array.isArray(state.bots) ? state.bots : []
  if (bots.length === 0) return null
  const saved = readStorageSafe(STORAGE.open)
  if (saved) {
    const savedBot = bots.find(b => b?.id === saved || b?.sessionId === saved || (Array.isArray(b?.parts) && b.parts.includes(saved)))
    if (savedBot) return currentPart(savedBot)
    // If the user last had a group room or agent open, skip DM session prefetch.
    const rooms = Array.isArray(state.rooms) ? state.rooms : []
    if (rooms.some(r => r?.id === saved || r?.sessionId === saved)) return null
  }
  const main = (state.mainBotId ? bots.find(b => b?.id === state.mainBotId) : null) ?? bots[0]
  return main ? currentPart(main) : null
}

function startSessionPrefetch(sessionId, openFollow) {
  if (!sessionId || prefetchedSession !== null || typeof openFollow !== 'function') return
  const buffer = []
  let listener = null
  let afterFn = null
  let closed = false
  let timer = null
  const handle = openFollow({
    sessionId,
    max: INITIAL_SESSION_PAGE_SIZE,
    after: () => afterFn?.(),
  }, (event, data) => {
    if (closed) return
    if (listener) {
      listener(event, data)
      return
    }
    buffer.push([event, data])
  })
  const entry = {
    sessionId,
    handle,
    buffer,
    claim(onEvent, after) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (prefetchedSession === entry) prefetchedSession = null
      afterFn = after ?? null
      listener = onEvent
      const queued = buffer.splice(0, buffer.length)
      return { handle, queued }
    },
    dispose() {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (prefetchedSession === entry) prefetchedSession = null
      if (!closed && !listener) {
        closed = true
        buffer.length = 0
        handle.close()
      }
    },
  }
  timer = setTimeout(() => entry.dispose(), PREFETCH_SESSION_TTL_MS)
  prefetchedSession = entry
}

export function startInitialStatePrefetch(locale, openFollow) {
  if (pendingState !== null) return pendingState.promise
  const promise = call('state', {
    since: -1,
    models: '',
    live: undefined,
    locale: locale || 'en',
    avatars: 'ref',
  })
  promise.then((value) => {
    const sid = predictInitialDmSession(value)
    if (sid) startSessionPrefetch(sid, openFollow)
  }, () => {})
  pendingState = { locale: locale || 'en', promise }
  return promise
}

export function consumeInitialStatePrefetch(locale) {
  if (pendingState === null) return null
  const entry = pendingState
  pendingState = null
  if (entry.locale !== (locale || 'en')) return null
  return entry.promise
}

export function claimPrefetchedSessionFollow(sessionId, { parent, mode, onEvent, after }) {
  if (!prefetchedSession || parent || mode || prefetchedSession.sessionId !== sessionId) return null
  return prefetchedSession.claim(onEvent, after)
}
