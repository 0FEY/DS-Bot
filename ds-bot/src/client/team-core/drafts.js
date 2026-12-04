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
const pendingEchoByChat = new Map()
const confirmedSendsByChat = new Map()
const seenLegacyReceiptsByChat = new Map()
const rpcIdObservedChats = new Set()
const failedSendListeners = new Set()
const MAX_CONFIRMED_PER_CHAT = 256
const MAX_PENDING_ECHO_PER_CHAT = 32
const MAX_SEEN_LEGACY_PER_CHAT = 512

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
  const echoes = pendingEchoByChat.get(chatKey)
  if (Array.isArray(echoes) && echoes.length > 0) {
    const kept = echoes.filter(rec => rec.requestId !== reqId)
    if (kept.length > 0) pendingEchoByChat.set(chatKey, kept)
    else pendingEchoByChat.delete(chatKey)
  }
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
  const confirmed = Boolean(
    record?.confirmed === true
    || isSendConfirmed(chatKey, reqId)
    || (altId !== '' && isSendConfirmed(chatKey, altId)),
  )
  if (succeeded && !confirmed && record) {
    const echoes = pendingEchoByChat.get(chatKey) ?? []
    echoes.push({
      requestId: record.requestId,
      text: record.text,
      items: record.items,
      time: record.time,
    })
    if (echoes.length > MAX_PENDING_ECHO_PER_CHAT) echoes.splice(0, echoes.length - MAX_PENDING_ECHO_PER_CHAT)
    pendingEchoByChat.set(chatKey, echoes)
  }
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

function normalizeEntryAttachment(att) {
  const name = typeof att?.name === 'string' && att.name.trim() !== ''
    ? att.name.trim()
    : (typeof att?.file?.name === 'string' ? att.file.name.trim() : '')
  const rawMime = att?.mediaType ?? att?.mime ?? att?.mimeType ?? att?.file?.type ?? ''
  const mediaType = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : ''
  const bytes = Number.isFinite(att?.size)
    ? att.size
    : (Number.isFinite(att?.bytes)
      ? att.bytes
      : (Number.isFinite(att?.file?.size) ? att.file.size : null))
  return { name, mediaType, bytes }
}

function normalizeReceiptAttachment(att) {
  const name = typeof att?.name === 'string' ? att.name.trim() : ''
  const rawMime = att?.mediaType ?? att?.mime ?? att?.mimeType ?? ''
  const mediaType = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : ''
  const bytes = Number.isFinite(att?.bytes)
    ? att.bytes
    : (Number.isFinite(att?.size) ? att.size : null)
  return { name, mediaType, bytes }
}

function attachmentListsMatch(entryList, receiptList) {
  if (entryList.length !== receiptList.length) return false
  if (entryList.length === 0) return true
  const remaining = receiptList.map(normalizeReceiptAttachment)
  for (const rawEntry of entryList) {
    const expected = normalizeEntryAttachment(rawEntry)
    if (expected.name === '') return false
    const idx = remaining.findIndex((actual) => {
      if (actual.name === '' || actual.name !== expected.name) return false
      if (expected.bytes !== null && actual.bytes !== null && expected.bytes !== actual.bytes) return false
      if (expected.mediaType !== '' && actual.mediaType !== '' && expected.mediaType !== actual.mediaType) return false
      return true
    })
    if (idx < 0) return false
    remaining.splice(idx, 1)
  }
  return true
}

function matchesWeakSendSignature(entry, item) {
  if (!entry || typeof entry.text !== 'string' || typeof item?.text !== 'string') return false
  if (entry.text !== item.text) return false
  if (!Number.isFinite(item.time) || !Number.isFinite(entry.time)) return false
  if (item.time < entry.time - 2000) return false
  const entryItems = Array.isArray(entry.items) ? entry.items : []
  const entryImages = entryItems.filter(att => att?.isImage)
  const entryFiles = entryItems.filter(att => !att?.isImage)
  const itemImageMeta = Array.isArray(item.imageList)
    ? item.imageList
    : (Array.isArray(item.imageRefs) ? item.imageRefs : null)
  const itemFileMeta = Array.isArray(item.fileList)
    ? item.fileList
    : (Array.isArray(item.fileRefs) ? item.fileRefs : null)
  const itemImages = item.images ?? itemImageMeta?.length ?? 0
  const itemFiles = item.fileCount ?? itemFileMeta?.length ?? (Array.isArray(item.files) ? item.files.length : 0)
  if (entryImages.length !== itemImages || entryFiles.length !== itemFiles) return false
  if (entryImages.length > 0 && (!itemImageMeta || !attachmentListsMatch(entryImages, itemImageMeta))) return false
  if (entryFiles.length > 0 && (!itemFileMeta || !attachmentListsMatch(entryFiles, itemFileMeta))) return false
  return true
}

function attachmentSignature(list, fallbackCount) {
  if (!Array.isArray(list) || list.length === 0) return String(fallbackCount ?? 0)
  return list
    .map((att) => {
      const n = normalizeReceiptAttachment(att)
      return `${n.name}|${n.mediaType}|${n.bytes ?? ''}`
    })
    .sort()
    .join(',')
}

function legacyReceiptIdentity(item) {
  const sid = nonEmptyId(item?.sessionId)
  if (Number.isSafeInteger(item?.seq)) return `seq:${sid}:${item.seq}`
  const id = nonEmptyId(item?.id)
  if (id !== '') return `id:${sid}:${id}`
  if (typeof item?.id === 'number' && Number.isFinite(item.id)) return `id:${sid}:${item.id}`
  const imgMeta = Array.isArray(item.imageList) ? item.imageList : (Array.isArray(item.imageRefs) ? item.imageRefs : null)
  const fileMeta = Array.isArray(item.fileList) ? item.fileList : (Array.isArray(item.fileRefs) ? item.fileRefs : null)
  const imgCount = item.images ?? imgMeta?.length ?? 0
  const fileCount = item.fileCount ?? fileMeta?.length ?? (Array.isArray(item.files) ? item.files.length : 0)
  return `sig:${sid}:${item.time}:${item.text}:${attachmentSignature(imgMeta, imgCount)}:${attachmentSignature(fileMeta, fileCount)}`
}

function hasSeenLegacyReceipt(chatKey, key) {
  return key !== '' && seenLegacyReceiptsByChat.get(chatKey)?.has(key) === true
}

function markSeenLegacyReceipt(chatKey, key) {
  if (!chatKey || key === '') return
  let seen = seenLegacyReceiptsByChat.get(chatKey)
  if (!seen) {
    seen = new Set()
    seenLegacyReceiptsByChat.set(chatKey, seen)
  }
  if (seen.has(key)) seen.delete(key)
  seen.add(key)
  while (seen.size > MAX_SEEN_LEGACY_PER_CHAT) {
    const oldest = seen.values().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
}

export function reconcileFailedSends(chatKey, freshUsers) {
  if (!chatKey || !Array.isArray(freshUsers) || freshUsers.length === 0) return false
  const list = pendingFailedByChat.get(chatKey)
  const next = Array.isArray(list) ? list.slice() : []
  const removed = []

  for (const item of freshUsers) {
    if (!item || typeof item !== 'object') continue
    // Live queue projections read in-memory agent.inbox before disk flush; they may clear
    // optimistic pending bubbles in Chat, but must never confirm durable delivery or clear
    // failed-send recovery state.
    if (item.fromQueue === true) continue

    const itemRequestId = extractItemRequestId(item)
    if (itemRequestId !== '') {
      rpcIdObservedChats.add(chatKey)
      recordConfirmedSend(chatKey, itemRequestId)
      const at = next.findIndex(entry => (
        entry?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN
        && nonEmptyId(entry.requestId) === itemRequestId
      ))
      if (at >= 0) removed.push(...next.splice(at, 1))
      // Never fall back to fuzzy text matching when the host event carries a distinct requestId.
      continue
    }

    if (!Number.isFinite(item.time) || typeof item.text !== 'string') continue

    // Deduplicate legacy (no-requestId) receipts across view remounts and chat switches so
    // replaying an already-consumed history snapshot can never clear another failed send.
    const receiptKey = legacyReceiptIdentity(item)
    if (hasSeenLegacyReceipt(chatKey, receiptKey)) continue
    markSeenLegacyReceipt(chatKey, receiptKey)

    // Consume any matching independent succeeded send first so a newer identical message B
    // never clears an earlier unconfirmed failed entry A.
    const echoes = pendingEchoByChat.get(chatKey)
    if (Array.isArray(echoes) && echoes.length > 0) {
      const echoIdx = echoes.findIndex(rec => matchesWeakSendSignature(rec, item))
      if (echoIdx >= 0) {
        echoes.splice(echoIdx, 1)
        if (echoes.length === 0) pendingEchoByChat.delete(chatKey)
        continue
      }
    }

    // Match an active non-retry in-flight send (handles legacy hosts where SSE arrives
    // before the RPC disconnects, while preventing B from clearing failed entry A).
    const activeMap = inFlightSendsByChat.get(chatKey)
    if (activeMap && activeMap.size > 0) {
      const activeMatches = []
      for (const rec of activeMap.values()) {
        if (rec.confirmed || rec.failedEntryId) continue
        if (rpcIdObservedChats.has(chatKey) && rec.requestId) continue
        if (matchesWeakSendSignature(rec, item)) activeMatches.push(rec)
      }
      if (activeMatches.length === 1) {
        activeMatches[0].confirmed = true
        recordConfirmedSend(chatKey, activeMatches[0].requestId)
        continue
      }
      if (activeMatches.length > 1) continue
    }

    if (next.length === 0) continue
    const matchedIndices = []
    for (let i = 0; i < next.length; i += 1) {
      const entry = next[i]
      if (entry?.phase !== DELIVERY_PHASE.DELIVERED_UNKNOWN) continue
      if (rpcIdObservedChats.has(chatKey) && nonEmptyId(entry.requestId) !== '') continue
      if (matchesWeakSendSignature(entry, item)) matchedIndices.push(i)
    }
    if (matchedIndices.length === 1) {
      const [cleared] = next.splice(matchedIndices[0], 1)
      if (cleared?.requestId) recordConfirmedSend(chatKey, cleared.requestId)
      removed.push(cleared)
    }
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
    pendingEchoByChat.delete(chatId)
    confirmedSendsByChat.delete(chatId)
    seenLegacyReceiptsByChat.delete(chatId)
    rpcIdObservedChats.delete(chatId)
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
  pendingEchoByChat.clear()
  confirmedSendsByChat.clear()
  seenLegacyReceiptsByChat.clear()
  rpcIdObservedChats.clear()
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
