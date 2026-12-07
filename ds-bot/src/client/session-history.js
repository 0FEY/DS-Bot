// Session navigation history stack and mouse side-button (Back / Forward) dispatcher,
// shared by standalone DS Bot (Desktop / Web) and DSH plugin mode.
import { isShortcutRecording } from './shortcuts-model.js'

export const DEFAULT_MAX_HISTORY = 100
const DEFAULT_CROSS_CHANNEL_WINDOW_MS = 250
const DEFAULT_AUXCLICK_WINDOW_MS = 200

export function sameNavigationTarget(a, b) {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'inbox') return true
  return a.kind === 'session' && a.id === b.id && a.surface === b.surface
}

/**
 * Resolves the current top-level navigation target from live state.
 * Bots and group chats normalize to their stable entity id so segment rollovers
 * (`part rollover`) stay on the same history entry instead of duplicating it.
 */
export function canonicalNavigationTarget({
  shownId = null,
  roster = null,
  ui = null,
  surfaceMode = 'bot',
  isAgentSession = null,
} = {}) {
  if (!roster?.ready) return null
  const mode = surfaceMode === 'agent' ? 'agent' : 'bot'
  if (mode === 'bot' && ui?.inbox === true) {
    return { kind: 'inbox', surface: 'bot' }
  }
  if (typeof shownId !== 'string' || shownId === '') return null
  const bot = roster.byId?.[shownId]
  if (bot) return { kind: 'session', id: bot.id, surface: 'bot' }
  const room = roster.roomsById?.[shownId]
  if (room) return { kind: 'session', id: room.id, surface: 'bot' }
  const agentOwned = roster.agentOf?.[shownId] !== undefined || Boolean(isAgentSession?.(shownId))
  if (agentOwned) {
    return { kind: 'session', id: shownId, surface: mode }
  }
  return null
}

/**
 * Checks whether a saved navigation target still exists in the current roster/session state.
 */
export function isNavigationTargetReachable(entry, {
  roster = null,
  isAgentSession = null,
  canOpenInbox = true,
} = {}) {
  if (!entry || !roster?.ready) return false
  if (entry.kind === 'inbox') return Boolean(canOpenInbox)
  if (entry.kind !== 'session' || typeof entry.id !== 'string' || entry.id === '') return false
  if (entry.surface === 'agent') {
    return roster.agentOf?.[entry.id] !== undefined || Boolean(isAgentSession?.(entry.id))
  }
  return Boolean(
    roster.byId?.[entry.id]
    || roster.roomsById?.[entry.id]
    || roster.agentOf?.[entry.id] !== undefined
    || isAgentSession?.(entry.id),
  )
}

/**
 * True when a foreground modal dialog, native app card/picker, lightbox, or shortcut
 * recorder owns interaction, so mouse side buttons must not switch chats behind it.
 * Inbox is a top-level full-pane view rather than a blocking modal, so it stays navigable.
 */
export function isSessionNavigationBlocked({
  ui = null,
  doc = typeof document === 'undefined' ? null : document,
  isRecording = isShortcutRecording,
} = {}) {
  if (isRecording?.() === true) return true
  if (ui && (
    ui.shortcuts
    || ui.palette
    || ui.groupSearch
    || ui.releaseNotes
    || ui.memory
    || ui.settings
    || ui.newChat
    || ui.exchange
    || ui.groupActivity
    || ui.voice
    || ui.signIn
  )) {
    return true
  }
  if (doc && typeof doc.querySelectorAll === 'function') {
    for (const modal of doc.querySelectorAll('[aria-modal="true"], [role="alertdialog"]')) {
      if (typeof modal.closest === 'function' && modal.closest('[data-leaving]')) continue
      if (modal.classList?.contains('bt-ib-page') || (typeof modal.closest === 'function' && modal.closest('.bt-ib-pane'))) {
        continue
      }
      return true
    }
  }
  return false
}

/**
 * In-memory back/forward session history stack with deduplication, forward-branch
 * truncation, bounded capacity, deleted-entry skipping, and async travel settling.
 */
export function createSessionHistory({
  maxEntries = DEFAULT_MAX_HISTORY,
} = {}) {
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_HISTORY
  let entries = []
  let index = -1
  let observed = null
  let pending = null

  const cloneEntry = entry => (entry.kind === 'inbox'
    ? { kind: 'inbox', surface: 'bot' }
    : { kind: 'session', id: entry.id, surface: entry.surface === 'agent' ? 'agent' : 'bot' })

  const compact = (isReachable, pinnedIndex) => {
    const kept = []
    let nextIndex = -1
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i]
      const keep = i === pinnedIndex || Boolean(isReachable(item))
      if (!keep) continue
      const prev = kept.at(-1)
      if (prev && sameNavigationTarget(prev, item)) {
        if (i === pinnedIndex) nextIndex = kept.length - 1
        continue
      }
      kept.push(item)
      if (i === pinnedIndex) nextIndex = kept.length - 1
    }
    entries = kept
    if (nextIndex >= 0) index = nextIndex
    else if (entries.length === 0) index = -1
    else index = Math.min(Math.max(0, index), entries.length - 1)
  }

  const record = (raw) => {
    if (!raw || typeof raw !== 'object') return false
    const entry = cloneEntry(raw)
    observed = entry
    pending = null
    if (index >= 0 && sameNavigationTarget(entries[index], entry)) return false
    if (index < entries.length - 1) {
      entries = entries.slice(0, index + 1)
    }
    entries.push(entry)
    index = entries.length - 1
    if (entries.length > limit) {
      const excess = entries.length - limit
      entries = entries.slice(excess)
      index = Math.max(0, index - excess)
    }
    return true
  }

  const sync = (raw) => {
    if (!raw || typeof raw !== 'object') return false
    const entry = cloneEntry(raw)
    // Ignore store notifications where the observed view did not actually change;
    // this prevents slow async host switches from re-recording the departure chat and
    // corrupting the forward stack.
    if (observed !== null && sameNavigationTarget(entry, observed)) return false
    observed = entry
    if (pending !== null) {
      if (sameNavigationTarget(entry, pending.to)) {
        pending = null
        return false
      }
      if (pending.ignored.some(item => sameNavigationTarget(entry, item))) {
        return false
      }
      pending = null
    }
    return record(entry)
  }

  const findTargetIndex = (direction, isReachable) => {
    const delta = direction === 'back' ? -1 : direction === 'forward' ? 1 : 0
    if (delta === 0 || index < 0 || entries.length === 0) return -1
    const current = entries[index]
    for (let i = index + delta; i >= 0 && i < entries.length; i += delta) {
      const candidate = entries[i]
      if (!isReachable(candidate)) continue
      if (sameNavigationTarget(candidate, current)) continue
      return i
    }
    return -1
  }

  const step = (direction, isReachable = () => true) => {
    if (index < 0 || entries.length === 0) return null
    const current = entries[index]
    const targetIdx = findTargetIndex(direction, isReachable)
    if (targetIdx < 0) {
      const currentReachable = Boolean(isReachable(current))
      compact(isReachable, currentReachable ? index : -1)
      return null
    }
    const target = cloneEntry(entries[targetIdx])
    compact(isReachable, targetIdx)
    if (observed !== null && sameNavigationTarget(observed, target)) {
      pending = null
    } else {
      const prevIgnored = pending !== null ? pending.ignored : []
      const ignored = prevIgnored.some(item => sameNavigationTarget(item, current))
        ? prevIgnored
        : [...prevIgnored, current]
      pending = { ignored, to: target }
    }
    return target
  }

  return {
    record,
    sync,
    step,
    canGo: (direction, isReachable = () => true) => findTargetIndex(direction, isReachable) >= 0,
    clearPending: () => { pending = null },
    reset: () => { entries = []; index = -1; observed = null; pending = null },
    snapshot: () => ({ entries: entries.map(cloneEntry), index }),
  }
}

/**
 * Extracts `'back'` / `'forward'` from an unmodified mouse side-button event
 * (`button === 3` = browser back, `button === 4` = browser forward).
 * Ignores events originating inside an embedded `<webview>` guest.
 */
export function mouseSideButtonDirection(event) {
  if (!event || typeof event.button !== 'number') return null
  if (event.button !== 3 && event.button !== 4) return null
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null
  if (typeof event.target?.closest === 'function' && event.target.closest('webview')) return null
  return event.button === 3 ? 'back' : 'forward'
}

/**
 * Deduplicates mouse side-button navigation across DOM `mouseup`/`auxclick` and
 * Electron's native `app-command` IPC so one physical click triggers exactly once
 * while rapid consecutive clicks remain responsive.
 */
export function createMouseNavDispatcher({
  onNavigate,
  isBlocked = () => false,
  isActive = () => true,
  now = () => Date.now(),
  crossChannelWindowMs = DEFAULT_CROSS_CHANNEL_WINDOW_MS,
  auxClickWindowMs = DEFAULT_AUXCLICK_WINDOW_MS,
} = {}) {
  // FIFO queue of unpaired cross-channel ('dom' vs 'ipc') events so late or out-of-order
  // IPC echoes during rapid double-clicks pair 1-to-1 instead of overwriting each other.
  const pendingPairs = []
  let lastDomEvent = null

  const dispatch = (direction, source) => {
    if (direction !== 'back' && direction !== 'forward') return false
    if (!isActive()) return false
    const t = now()
    while (pendingPairs.length > 0 && (t - pendingPairs[0].at) > crossChannelWindowMs) {
      pendingPairs.shift()
    }
    const matchIdx = pendingPairs.findIndex(item => item.direction === direction && item.source !== source)
    if (matchIdx >= 0) {
      pendingPairs.splice(matchIdx, 1)
      return false
    }
    pendingPairs.push({ direction, source, at: t })
    if (pendingPairs.length > 8) pendingPairs.shift()
    if (isBlocked()) return false
    onNavigate?.(direction)
    return true
  }

  const handleDomRelease = (event, kind) => {
    if (!isActive()) return false
    const direction = mouseSideButtonDirection(event)
    if (!direction) return false
    event.preventDefault?.()
    const t = now()
    if (
      lastDomEvent !== null
      && lastDomEvent.direction === direction
      && lastDomEvent.kind !== kind
      && (t - lastDomEvent.at) <= auxClickWindowMs
    ) {
      lastDomEvent = null
      return true
    }
    lastDomEvent = { direction, kind, at: t }
    dispatch(direction, 'dom')
    return true
  }

  return {
    handleMouseDown(event) {
      if (!isActive()) return false
      const direction = mouseSideButtonDirection(event)
      if (!direction) return false
      // A new physical button press begins a fresh click cycle.
      if (lastDomEvent && lastDomEvent.direction === direction) lastDomEvent = null
      event.preventDefault?.()
      return true
    },
    handleMouseUp: event => handleDomRelease(event, 'mouseup'),
    handleAuxClick: event => handleDomRelease(event, 'auxclick'),
    handleAppCommand(direction) {
      return dispatch(direction, 'ipc')
    },
  }
}

/**
 * Binds capture-phase DOM mouse side-button listeners plus the optional Electron
 * `dsBotApp.onNavigateHistory` channel, returning a single cleanup function.
 */
export function attachMouseNavigation({
  target = typeof window === 'undefined' ? null : window,
  bridge = null,
  onNavigate,
  isBlocked,
  isActive,
  now,
  crossChannelWindowMs,
  auxClickWindowMs,
} = {}) {
  const dispatcher = createMouseNavDispatcher({
    onNavigate,
    isBlocked,
    isActive,
    now,
    crossChannelWindowMs,
    auxClickWindowMs,
  })
  const onMouseDown = event => { dispatcher.handleMouseDown(event) }
  const onMouseUp = event => { dispatcher.handleMouseUp(event) }
  const onAuxClick = event => { dispatcher.handleAuxClick(event) }
  if (typeof target?.addEventListener === 'function') {
    target.addEventListener('mousedown', onMouseDown, true)
    target.addEventListener('mouseup', onMouseUp, true)
    target.addEventListener('auxclick', onAuxClick, true)
  }
  const offBridge = typeof bridge?.onNavigateHistory === 'function'
    ? bridge.onNavigateHistory(direction => { dispatcher.handleAppCommand(direction) })
    : null
  return () => {
    if (typeof target?.removeEventListener === 'function') {
      target.removeEventListener('mousedown', onMouseDown, true)
      target.removeEventListener('mouseup', onMouseUp, true)
      target.removeEventListener('auxclick', onAuxClick, true)
    }
    if (typeof offBridge === 'function') offBridge()
  }
}
