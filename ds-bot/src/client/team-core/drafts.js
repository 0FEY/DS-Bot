// Shared draft attachment pool, failed-send recovery state, and removed-chat
// draft cleanup shared by both hosts.
import { pruneDrafts } from '../draft-keep.js'
import { registerReloadFlush, registerReloadGuard } from '../reload-action.js'
import { DELIVERY_PHASE } from '../rpc-error.js'
import { STORAGE } from '../storage.js'

// Failed sends held per chat when a send fails due to a transport outage, while the
// user is already typing, or after switching away to another chat. Keeps their preview
// URLs alive until retried, restored into the composer, confirmed on reconnect,
// dismissed, or the owning chat is deleted.
export const pendingFailedByChat = new Map()
export const heldFailedUrls = new Set()
export const inFlightUrls = new Set()
export const retryingFailedIds = new Set()
const retryingRequestIds = new Set()
const inFlightSendsByChat = new Map()
const confirmedSendsByChat = new Map()
const failedSendListeners = new Set()
const draftConfirmReconcilers = new Set()
const unpersistedFailedIds = new Set()
const storageSnapshotCache = new WeakMap()
const MAX_CONFIRMED_PER_CHAT = 256

export function createSendRequestId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const hex = (len) => {
    let out = ''
    for (let i = 0; i < len; i += 1) out += Math.floor(Math.random() * 16).toString(16)
    return out
  }
  const variant = ['8', '9', 'a', 'b'][Math.floor(Math.random() * 4)]
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${variant}${hex(3)}-${hex(12)}`
}

function nonEmptyId(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

function extractItemRequestId(item) {
  return nonEmptyId(item?.requestId ?? item?.rpcId ?? item?.source?.rpcId)
}

function normalizeFailedQuotes(quotes) {
  if (!Array.isArray(quotes) || quotes.length === 0) return []
  const out = []
  for (const item of quotes) {
    const quote = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (quote === '') continue
    const note = typeof item?.note === 'string' ? item.note : ''
    out.push({ quote, note })
  }
  return out
}

function serializeFailedEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : ''
  const text = typeof entry.text === 'string' ? entry.text : ''
  const rawText = typeof entry.rawText === 'string' ? entry.rawText : text
  const quotes = normalizeFailedQuotes(entry.quotes)
  if (id === '' || (text.trim() === '' && rawText.trim() === '' && quotes.length === 0)) return null
  const requestId = nonEmptyId(entry.requestId ?? entry.request?.requestId)
  const phase = entry.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
    ? DELIVERY_PHASE.DELIVERED_UNKNOWN
    : DELIVERY_PHASE.NOT_DELIVERED
  return {
    id,
    ...(requestId !== '' ? { requestId } : {}),
    text,
    rawText,
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(typeof entry.mode === 'string' && entry.mode !== '' ? { mode: entry.mode } : {}),
    ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
    ...(typeof entry.code === 'string' && entry.code !== '' ? { code: entry.code } : {}),
    phase,
    transport: entry.transport === true,
    ...(Number.isFinite(entry.time) ? { time: entry.time } : {}),
  }
}

function hydrateFailedEntry(raw) {
  const clean = serializeFailedEntry(raw)
  if (!clean) return null
  const requestId = nonEmptyId(clean.requestId)
  const request = requestId !== ''
    ? {
        requestId,
        ...(clean.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN ? { phase: DELIVERY_PHASE.DELIVERED_UNKNOWN } : {}),
      }
    : undefined
  return {
    ...clean,
    ...(request ? { request } : {}),
    quotes: clean.quotes ?? [],
    items: [],
  }
}

function parseFailedMap(raw) {
  if (typeof raw !== 'string' || raw === '') return {}
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

function readRawFailedSends(storage) {
  if (!storage || typeof storage.getItem !== 'function') return null
  try {
    return storage.getItem(STORAGE.failedSends) ?? null
  } catch {
    return null
  }
}

export function hydrateFailedSends(storage = globalThis.localStorage) {
  if (!storage || typeof storage !== 'object' || typeof storage.getItem !== 'function') return
  const raw = readRawFailedSends(storage)
  const cached = storageSnapshotCache.has(storage) ? storageSnapshotCache.get(storage) : undefined
  if (cached !== undefined && cached === raw) return
  storageSnapshotCache.set(storage, raw)
  if (raw === null) return
  const parsed = parseFailedMap(raw)
  for (const [chatKey, entries] of Object.entries(parsed)) {
    if (!Array.isArray(entries) || entries.length === 0) continue
    const existing = pendingFailedByChat.get(chatKey) ?? []
    const seenIds = new Set(existing.map(item => item?.id).filter(Boolean))
    const hydrated = []
    for (const item of entries) {
      const clean = hydrateFailedEntry(item)
      if (clean && !seenIds.has(clean.id)) {
        seenIds.add(clean.id)
        hydrated.push(clean)
      }
    }
    if (hydrated.length > 0) {
      pendingFailedByChat.set(chatKey, [...existing, ...hydrated])
    }
  }
}

export function persistFailedSends(chatKeys = null, storage = globalThis.localStorage) {
  const keys = chatKeys === null
    ? Array.from(pendingFailedByChat.keys())
    : Array.from(new Set(Array.isArray(chatKeys) ? chatKeys : [chatKeys])).filter(Boolean)
  if (keys.length === 0) return true
  const existingRaw = readRawFailedSends(storage)
  const stored = parseFailedMap(existingRaw)
  let hasSerializable = false
  let changed = false
  for (const key of keys) {
    const list = pendingFailedByChat.get(key) ?? []
    const serialized = list.map(serializeFailedEntry).filter(Boolean)
    if (serialized.length > 0) {
      hasSerializable = true
      stored[key] = serialized
      changed = true
    } else if (Object.prototype.hasOwnProperty.call(stored, key)) {
      delete stored[key]
      changed = true
    }
  }
  const markUnpersisted = () => {
    for (const key of keys) {
      for (const entry of pendingFailedByChat.get(key) ?? []) {
        if (serializeFailedEntry(entry) !== null) unpersistedFailedIds.add(entry.id)
      }
    }
  }
  const clearUnpersisted = () => {
    for (const key of keys) {
      for (const entry of pendingFailedByChat.get(key) ?? []) {
        if (entry?.id) unpersistedFailedIds.delete(entry.id)
      }
    }
  }
  if (!changed) {
    clearUnpersisted()
    return true
  }
  if (!storage || typeof storage !== 'object') {
    if (hasSerializable) {
      markUnpersisted()
      return false
    }
    return true
  }
  try {
    if (Object.keys(stored).length === 0) {
      if (typeof storage.removeItem === 'function') {
        storage.removeItem(STORAGE.failedSends)
        storageSnapshotCache.set(storage, null)
      } else if (typeof storage.setItem === 'function') {
        storage.setItem(STORAGE.failedSends, '{}')
        storageSnapshotCache.set(storage, '{}')
      }
    } else {
      if (typeof storage.setItem !== 'function') {
        markUnpersisted()
        return false
      }
      const nextRaw = JSON.stringify(stored)
      storage.setItem(STORAGE.failedSends, nextRaw)
      storageSnapshotCache.set(storage, nextRaw)
    }
    clearUnpersisted()
    return true
  } catch {
    if (hasSerializable) {
      markUnpersisted()
      return false
    }
    return true
  }
}

export function getFailedSends(chatKey, storage = globalThis.localStorage) {
  hydrateFailedSends(storage)
  if (!chatKey) return []
  return (pendingFailedByChat.get(chatKey) ?? []).slice()
}

export function setFailedSendsForChat(chatKey, list, { storage = globalThis.localStorage } = {}) {
  hydrateFailedSends(storage)
  if (!chatKey) return true
  const prev = pendingFailedByChat.get(chatKey) ?? []
  const next = Array.isArray(list) ? list.slice() : []
  const keptIds = new Set(next.map(item => item?.id).filter(Boolean))
  for (const entry of prev) {
    if (entry?.id && !keptIds.has(entry.id)) unpersistedFailedIds.delete(entry.id)
  }
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  return persistFailedSends([chatKey], storage)
}

export function flushFailedSends(storage = globalThis.localStorage) {
  if (pendingFailedByChat.size === 0) return true
  return persistFailedSends(null, storage)
}

export function registerDraftConfirmReconciler(reconciler) {
  if (typeof reconciler !== 'function') return () => {}
  draftConfirmReconcilers.add(reconciler)
  return () => { draftConfirmReconcilers.delete(reconciler) }
}

export function subscribeFailedSends(listener) {
  if (typeof listener !== 'function') return () => {}
  failedSendListeners.add(listener)
  return () => { failedSendListeners.delete(listener) }
}

export function notifyFailedSends(chatKey = null) {
  for (const listener of Array.from(failedSendListeners)) {
    try { listener(chatKey) } catch { /* listener failure */ }
  }
}

export function isFailedSendRetrying(entryOrId) {
  if (typeof entryOrId === 'string') return retryingFailedIds.has(entryOrId)
  if (!entryOrId || typeof entryOrId !== 'object') return false
  if (entryOrId.id && retryingFailedIds.has(entryOrId.id)) return true
  const reqId = nonEmptyId(entryOrId.requestId)
  return reqId !== '' && retryingRequestIds.has(reqId)
}

export function beginFailedSendRetry(chatKey, entry) {
  if (!entry?.id || isFailedSendRetrying(entry)) return false
  retryingFailedIds.add(entry.id)
  const reqId = nonEmptyId(entry.requestId)
  if (reqId !== '') retryingRequestIds.add(reqId)
  notifyFailedSends(chatKey ?? null)
  return true
}

export function endFailedSendRetry(chatKey, entry) {
  if (!entry?.id) return
  let changed = retryingFailedIds.delete(entry.id)
  const reqId = nonEmptyId(entry.requestId)
  if (reqId !== '' && retryingRequestIds.delete(reqId)) changed = true
  if (changed) notifyFailedSends(chatKey ?? null)
}

export function recordConfirmedSend(chatKey, requestId) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return
  let confirmed = confirmedSendsByChat.get(chatKey)
  if (!confirmed) {
    confirmed = new Set()
    confirmedSendsByChat.set(chatKey, confirmed)
  }
  if (confirmed.has(reqId)) confirmed.delete(reqId)
  confirmed.add(reqId)
  while (confirmed.size > MAX_CONFIRMED_PER_CHAT) {
    const oldest = confirmed.values().next().value
    if (oldest === undefined) break
    confirmed.delete(oldest)
  }
  const active = inFlightSendsByChat.get(chatKey)?.get(reqId)
  if (active) active.confirmed = true
}

export function isSendConfirmed(chatKey, requestId) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return false
  if (confirmedSendsByChat.get(chatKey)?.has(reqId)) return true
  return inFlightSendsByChat.get(chatKey)?.get(reqId)?.confirmed === true
}

export function trackInFlightSend(chatKey, { requestId, text = '', items = [], time = Date.now(), failedEntryId = null } = {}) {
  const reqId = nonEmptyId(requestId)
  if (!chatKey || reqId === '') return
  let map = inFlightSendsByChat.get(chatKey)
  if (!map) {
    map = new Map()
    inFlightSendsByChat.set(chatKey, map)
  }
  map.set(reqId, {
    requestId: reqId,
    text: typeof text === 'string' ? text : '',
    items: Array.isArray(items) ? items : [],
    time: Number.isFinite(time) ? time : Date.now(),
    failedEntryId: failedEntryId ?? null,
    confirmed: isSendConfirmed(chatKey, reqId),
  })
}

export function finishInFlightSend(chatKey, requestId, { succeeded = false, confirmedRequestId = null, unconfirm = false } = {}) {
  const reqId = nonEmptyId(requestId)
  const altId = nonEmptyId(confirmedRequestId)
  if (!chatKey || reqId === '') return { confirmed: false }
  const map = inFlightSendsByChat.get(chatKey)
  const record = map?.get(reqId)
  if (map) {
    map.delete(reqId)
    if (map.size === 0) inFlightSendsByChat.delete(chatKey)
  }
  if (unconfirm) {
    const confirmedSet = confirmedSendsByChat.get(chatKey)
    if (confirmedSet) {
      confirmedSet.delete(reqId)
      if (altId !== '') confirmedSet.delete(altId)
      if (confirmedSet.size === 0) confirmedSendsByChat.delete(chatKey)
    }
    return { confirmed: false }
  }
  if (succeeded) {
    recordConfirmedSend(chatKey, reqId)
    return { confirmed: true }
  }
  const confirmed = Boolean(
    record?.confirmed === true
    || isSendConfirmed(chatKey, reqId)
    || (altId !== '' && isSendConfirmed(chatKey, altId)),
  )
  return { confirmed }
}

/**
 * Whether any chat's failed-send recovery bar currently holds unsent attachments
 * in memory that a full window reload would discard.
 * @returns {boolean}
 */
export function hasPendingFailedAttachments() {
  for (const list of pendingFailedByChat.values()) {
    for (const entry of list ?? []) {
      if (Array.isArray(entry?.items) && entry.items.length > 0) return true
    }
  }
  return false
}

/**
 * Whether any failed-send recovery entry could not be persisted to browser storage
 * and therefore only exists in memory.
 * @returns {boolean}
 */
export function hasUnpersistedFailedSends() {
  if (unpersistedFailedIds.size === 0) return false
  for (const list of pendingFailedByChat.values()) {
    for (const entry of list ?? []) {
      if (entry?.id && unpersistedFailedIds.has(entry.id)) return true
    }
  }
  return false
}

// Guard full window reloads whenever failed sends hold in-memory attachments or an
// unpersisted recovery copy, and flush persisted text failed sends right before reload.
registerReloadGuard(() => hasPendingFailedAttachments() || hasUnpersistedFailedSends())
registerReloadFlush(() => { flushFailedSends() })

export function revokeUrl(url) {
  if (url && typeof URL?.revokeObjectURL === 'function') URL.revokeObjectURL(url)
}

export function trackFailedUrls(items, hold) {
  for (const item of items ?? []) {
    if (!item?.previewUrl) continue
    if (hold) heldFailedUrls.add(item.previewUrl)
    else heldFailedUrls.delete(item.previewUrl)
  }
}

export function trackInFlightUrls(items, hold) {
  for (const item of items ?? []) {
    if (!item?.previewUrl) continue
    if (hold) inFlightUrls.add(item.previewUrl)
    else inFlightUrls.delete(item.previewUrl)
  }
}

export function reconcileFailedSends(chatKey, freshUsers) {
  if (!chatKey || !Array.isArray(freshUsers) || freshUsers.length === 0) return false
  hydrateFailedSends()
  const list = pendingFailedByChat.get(chatKey)
  const next = Array.isArray(list) ? list.slice() : []
  const removed = []
  const confirmedIds = new Set()

  for (const item of freshUsers) {
    if (!item || typeof item !== 'object') continue
    // Only host-confirmed durable receipts with an exact requestId may confirm delivery or
    // clear failed-send recovery state:
    // - Live SSE frames, in-memory queue projections (`fromQueue`), and running-round ledger
    //   projections may arrive before disk flush (which can still fail with `bot/unavailable`),
    //   so they drive optimistic pending bubbles separately and never clear recovery entries.
    // - Legacy hosts that omit `requestId` cannot prove whether a matching message came from
    //   this failed send or another client/window, so keep the recovery entry visible rather
    //   than fuzzy-matching by text/time.
    if (item.fromQueue === true || item.durable !== true) continue

    const itemRequestId = extractItemRequestId(item)
    if (itemRequestId === '') continue

    confirmedIds.add(itemRequestId)
    recordConfirmedSend(chatKey, itemRequestId)
    const at = next.findIndex(entry => (
      entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
      && nonEmptyId(entry.requestId) === itemRequestId
    ))
    if (at >= 0) removed.push(...next.splice(at, 1))
  }

  let reconciledDraft = false
  if (confirmedIds.size > 0) {
    for (const reconciler of Array.from(draftConfirmReconcilers)) {
      try {
        if (reconciler(chatKey, confirmedIds) === true) reconciledDraft = true
      } catch { /* reconciler failure */ }
    }
  }

  if (removed.length === 0) return reconciledDraft
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  for (const entry of removed) {
    if (entry?.id) unpersistedFailedIds.delete(entry.id)
    for (const item of entry.items ?? []) {
      if (!item?.previewUrl) continue
      heldFailedUrls.delete(item.previewUrl)
      if (!inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
    }
  }
  persistFailedSends([chatKey])
  notifyFailedSends(chatKey)
  return true
}

export function pruneFailedSends(chatIds) {
  hydrateFailedSends()
  const removedKeys = []
  for (const chatId of chatIds ?? []) {
    inFlightSendsByChat.delete(chatId)
    confirmedSendsByChat.delete(chatId)
    const list = pendingFailedByChat.get(chatId)
    if (!list) continue
    pendingFailedByChat.delete(chatId)
    removedKeys.push(chatId)
    for (const entry of list) {
      if (entry?.id) unpersistedFailedIds.delete(entry.id)
      retryingFailedIds.delete(entry.id)
      const reqId = nonEmptyId(entry.requestId)
      if (reqId !== '') retryingRequestIds.delete(reqId)
      for (const item of entry.items ?? []) {
        if (!item?.previewUrl) continue
        heldFailedUrls.delete(item.previewUrl)
        if (!inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
      }
    }
    notifyFailedSends(chatId)
  }
  if (removedKeys.length > 0) persistFailedSends(removedKeys)
}

export function clearFailedSends() {
  for (const list of pendingFailedByChat.values()) {
    for (const entry of list) {
      for (const item of entry.items ?? []) {
        if (item?.previewUrl) {
          heldFailedUrls.delete(item.previewUrl)
          revokeUrl(item.previewUrl)
        }
      }
    }
  }
  pendingFailedByChat.clear()
  unpersistedFailedIds.clear()
  heldFailedUrls.clear()
  inFlightUrls.clear()
  retryingFailedIds.clear()
  retryingRequestIds.clear()
  inFlightSendsByChat.clear()
  confirmedSendsByChat.clear()
  const storage = globalThis.localStorage
  if (storage && typeof storage === 'object') {
    try {
      if (typeof storage.removeItem === 'function') storage.removeItem(STORAGE.failedSends)
    } catch { /* storage unavailable */ }
    storageSnapshotCache.set(storage, null)
  }
  notifyFailedSends(null)
}

// Standalone in-memory draft file store matching DSH's conversation draft-file intake.
export function createDraftFiles() {
  const store = new Map()
  let seq = 0
  return {
    draftFiles: (ids) => {
      if (!Array.isArray(ids) || ids.length === 0) return []
      const out = []
      for (const id of ids) {
        const entry = store.get(id)
        if (entry) out.push({ kind: entry.kind, file: entry.file })
      }
      return out
    },
    restoreDraftFiles: (sessionId, files) => {
      if (!Array.isArray(files) || files.length === 0) return []
      const ids = []
      for (const item of files) {
        if (!item || typeof item !== 'object') continue
        const isWrapper = item.file && typeof item.file === 'object'
        const file = isWrapper ? item.file : item
        if (typeof file.name !== 'string' && typeof file.size !== 'number' && typeof file.type !== 'string') continue
        const mime = typeof file.type === 'string' ? file.type : ''
        const kind = isWrapper && typeof item.kind === 'string'
          ? item.kind
          : (mime.startsWith('image/') ? 'image' : 'file')
        const id = `draft-file-${++seq}`
        store.set(id, { sessionId: sessionId ?? null, kind, file })
        ids.push(id)
      }
      return ids
    },
    releaseDraftFiles: (ids) => {
      if (!Array.isArray(ids)) return
      for (const id of ids) store.delete(id)
    },
    pruneBySessions: (keep) => {
      for (const [fileId, entry] of store.entries()) {
        if (entry?.sessionId && !keep(entry.sessionId)) store.delete(fileId)
      }
    },
  }
}

// Prune kept text drafts, rescued question drafts, and failed sends for removed chats.
export function pruneRemovedChatDrafts(gone, questionDrafts, { storage = globalThis.localStorage } = {}) {
  if (!Array.isArray(gone) || gone.length === 0) return
  questionDrafts?.pruneChats(gone)
  pruneDrafts(gone, storage)
  pruneFailedSends(gone)
}
