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
const failedSendListeners = new Set()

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

export function reconcileFailedSends(chatKey, freshUsers, initial = false) {
  if (!chatKey || !Array.isArray(freshUsers) || freshUsers.length === 0) return false
  const list = pendingFailedByChat.get(chatKey)
  if (!Array.isArray(list) || list.length === 0) return false
  const next = list.slice()
  const removed = []
  for (const item of freshUsers) {
    if (!item || typeof item.text !== 'string') continue
    const itemImages = item.images ?? item.imageRefs?.length ?? 0
    const itemFiles = item.fileCount ?? item.fileRefs?.length ?? (Array.isArray(item.files) ? item.files.length : 0)
    const at = next.findIndex((entry) => {
      if (entry?.phase !== DELIVERY_PHASE.DELIVERED_UNKNOWN) return false
      if (entry.text !== item.text) return false
      const entryItems = Array.isArray(entry.items) ? entry.items : []
      const entryImages = entryItems.filter(att => att?.isImage).length
      const entryFiles = entryItems.length - entryImages
      if (entryImages !== itemImages || entryFiles !== itemFiles) return false
      if (Number.isFinite(item.time) && Number.isFinite(entry.time)) return item.time >= entry.time - 2000
      return !initial
    })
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
    const list = pendingFailedByChat.get(chatId)
    if (!list) continue
    pendingFailedByChat.delete(chatId)
    for (const entry of list) {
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
