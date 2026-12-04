// Shared draft attachment pool, failed-send recovery state, and removed-chat
// draft cleanup shared by both hosts.
import { pruneDrafts } from '../draft-keep.js'
import { registerReloadGuard } from '../reload-action.js'
import { DELIVERY_PHASE } from '../rpc-error.js'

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

// Guard full window reloads whenever failed sends still hold in-memory attachments,
// even if the composer itself is empty (`hasKeptDraftFiles() === false`).
registerReloadGuard(hasPendingFailedAttachments)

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
  const list = pendingFailedByChat.get(chatKey)
  const next = Array.isArray(list) ? list.slice() : []
  const removed = []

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

    recordConfirmedSend(chatKey, itemRequestId)
    const at = next.findIndex(entry => (
      entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
      && nonEmptyId(entry.requestId) === itemRequestId
    ))
    if (at >= 0) removed.push(...next.splice(at, 1))
  }

  if (removed.length === 0) return false
  if (next.length > 0) pendingFailedByChat.set(chatKey, next)
  else pendingFailedByChat.delete(chatKey)
  for (const entry of removed) {
    for (const item of entry.items ?? []) {
      if (!item?.previewUrl) continue
      heldFailedUrls.delete(item.previewUrl)
      if (!inFlightUrls.has(item.previewUrl)) revokeUrl(item.previewUrl)
    }
  }
  notifyFailedSends(chatKey)
  return true
}

export function pruneFailedSends(chatIds) {
  for (const chatId of chatIds ?? []) {
    inFlightSendsByChat.delete(chatId)
    confirmedSendsByChat.delete(chatId)
    const list = pendingFailedByChat.get(chatId)
    if (!list) continue
    pendingFailedByChat.delete(chatId)
    for (const entry of list) {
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
  heldFailedUrls.clear()
  inFlightUrls.clear()
  retryingFailedIds.clear()
  retryingRequestIds.clear()
  inFlightSendsByChat.clear()
  confirmedSendsByChat.clear()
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
