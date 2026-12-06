import { STORAGE } from './storage.js'
import { lruGet, lruSet } from './lru.js'
import { currentPart } from './text.js'

// -------------------------------------------------------------------------
// An unsent draft stays with its chat (#1248). The shell keeps a draft's text under the
// Session it was typed in, but it lets go of the attached images and files when that
// Session's composer closes, and a chat that moves to a fresh part opens with an empty
// box. So the current part's composer keeps the latest draft per chat (a Bot or a
// group): the text in browser storage, the files in memory for as long as the page
// lives. When the chat's composer opens again with nothing attached, the files go
// back in through the shell's own draft intake; when it opens on a newer part with no
// text of its own, the text goes too. An earlier part opened to read keeps its own.

const NO_FILES = []

// Files live only in this page: browser storage cannot hold them, and a reload ends the
// shell's own images too. Live chats' unsent attachments (including long pasted text folded
// into paste cards) are never silently evicted; `pruneDrafts` drops deleted chats.
const keptFiles = new Map()
const unpersistedTextDrafts = new Set()
const pendingConditionalClears = new Map()
const storageCache = new WeakMap()
let listeningStorage = false
let draftRevSeq = 0
let localEditSeq = 0
const DRAFT_SLOT_PREFIX = `${STORAGE.drafts}:slot:`

const safeGet = (storage, key) => {
  try { return storage?.getItem?.(key) ?? null } catch { return null }
}
const safeSet = (storage, key, val) => {
  try { storage?.setItem?.(key, val) } catch { /* best-effort */ }
}
const safeDel = (storage, key) => {
  try { storage?.removeItem?.(key) } catch { /* best-effort */ }
}

const createDraftRev = () => `${++draftRevSeq}-${typeof globalThis.crypto?.randomUUID === 'function' ? globalThis.crypto.randomUUID().slice(0, 12) : Math.random().toString(36).slice(2, 10) + Date.now().toString(36)}`

const slotKey = chatId => `${DRAFT_SLOT_PREFIX}${chatId}`
const clearLocalDraftState = (entry, chatId, { clearRev = false } = {}) => {
  entry.dirtyKeys.delete(chatId)
  entry.dirtyBaselines.delete(chatId)
  entry.dirtyEditId.delete(chatId)
  entry.failedKeys.delete(chatId)
  entry.pendingRetries.delete(chatId)
  if (clearRev) entry.knownRev.delete(chatId)
}
const syncEntryRaw = (entry, raw, parsed) => {
  if (entry.dirtyKeys.size === 0) {
    entry.raw = raw
    entry.texts = parsed ?? parseTexts(raw)
  } else {
    mergeIncoming(entry, raw)
  }
}

const parseDraftSlot = (raw) => {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.rev !== 'string' || parsed.rev === '') return null
    const rejectedRevs = Array.isArray(parsed.rejectedRevs) ? parsed.rejectedRevs : null
    if (parsed.deleted === true) return { rev: parsed.rev, deleted: true, entry: null, rejectedRevs }
    return textEntry(parsed.entry) ? { rev: parsed.rev, deleted: false, entry: parsed.entry, rejectedRevs } : null
  } catch {
    return null
  }
}

const readDraftSlot = (storage, chatId) => (chatId ? parseDraftSlot(safeGet(storage, slotKey(chatId))) : null)

const readDraftHead = (storage, chatId) => readDraftSlot(storage, chatId)?.rev ?? null

const serializeDraftEntry = value => (textEntry(value) ? JSON.stringify(value) : null)

const parseSingleDraftEntry = (raw) => {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const parsed = JSON.parse(raw)
    return textEntry(parsed) ? parsed : null
  } catch {
    return null
  }
}

const recordBaselineIfUnset = (entry, chatId) => {
  if (entry.dirtyBaselines.has(chatId)) return
  const existingRetry = entry.pendingRetries.get(chatId)
  if (existingRetry) {
    entry.dirtyBaselines.set(chatId, { baseRaw: existingRetry.baseRaw, baseRev: existingRetry.baseRev })
    return
  }
  const pendingClear = pendingConditionalClears.get(chatId)
  entry.dirtyBaselines.set(chatId, {
    baseRaw: serializeDraftEntry(entry.texts[chatId]),
    baseRev: pendingClear?.expectedRev ?? entry.knownRev.get(chatId) ?? null,
  })
}

const parseTexts = (raw) => {
  try {
    const value = JSON.parse(raw ?? '{}')
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

const mergeIncoming = (entry, raw) => {
  const incoming = parseTexts(raw)
  if (entry.dirtyKeys.size === 0) {
    entry.raw = raw
    entry.texts = incoming
    return
  }
  const merged = { ...incoming }
  for (const key of entry.dirtyKeys) {
    if (Object.prototype.hasOwnProperty.call(entry.texts, key)) merged[key] = entry.texts[key]
    else delete merged[key]
  }
  entry.raw = raw
  entry.texts = merged
}

const watchStorage = () => {
  if (listeningStorage || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  listeningStorage = true
  window.addEventListener('storage', (event) => {
    if (event.key !== null && event.key !== STORAGE.drafts) return
    const local = globalThis.localStorage
    if (!local) return
    const entry = storageCache.get(local)
    if (entry !== undefined) mergeIncoming(entry, event.newValue ?? null)
  })
}

const emptyCacheEntry = (raw = null) => ({
  texts: parseTexts(raw),
  raw,
  dirtyKeys: new Set(),
  failedKeys: new Set(),
  pendingRetries: new Map(),
  dirtyBaselines: new Map(),
  dirtyEditId: new Map(),
  localEditId: new Map(),
  knownRev: new Map(),
  timer: 0,
})

const entryFor = (storage, { sync = false } = {}) => {
  if (!storage || typeof storage !== 'object') return emptyCacheEntry()
  if (storage === globalThis.localStorage) watchStorage()
  let entry = storageCache.get(storage)
  if (entry === undefined) {
    entry = emptyCacheEntry(safeGet(storage, STORAGE.drafts))
    storageCache.set(storage, entry)
    return entry
  }
  if (sync) {
    const raw = safeGet(storage, STORAGE.drafts)
    if (raw !== entry.raw) {
      mergeIncoming(entry, raw)
      entry.failedKeys.clear()
    }
  }
  return entry
}

const hasNonEmptyDraft = value => textEntry(value) && (value.text !== '' || normalizeDraftQuotes(value.quotes).length > 0)

const applySlotToTexts = (entry, key, slot) => {
  if (slot && !slot.deleted) {
    entry.texts[key] = slot.entry
    entry.knownRev.set(key, slot.rev)
  } else {
    delete entry.texts[key]
    if (slot) entry.knownRev.set(key, slot.rev)
    else entry.knownRev.delete(key)
  }
}

const finishSkippedWrite = (entry, keys) => {
  for (const key of keys) {
    entry.dirtyBaselines.delete(key)
    entry.dirtyEditId.delete(key)
    entry.pendingRetries.delete(key)
    unpersistedTextDrafts.delete(key)
  }
  entry.dirtyKeys.clear()
  return true
}

const markLocalEdit = (entry, chatId) => {
  const editId = ++localEditSeq
  entry.localEditId.set(chatId, editId)
  entry.dirtyEditId.set(chatId, editId)
  pendingConditionalClears.delete(chatId)
  entry.pendingRetries.delete(chatId)
  entry.dirtyKeys.add(chatId)
}

const queueFailedClear = (key, entryObj, rev, reqId = null, requirePending = false) => {
  if (!textEntry(entryObj)) return
  pendingConditionalClears.set(key, {
    part: entryObj.part,
    text: entryObj.text,
    quotes: normalizeDraftQuotes(entryObj.quotes),
    requestId: reqId ?? normalizePendingSend(entryObj.pendingSend)?.requestId ?? null,
    expectedRev: rev ?? null,
    requireNoSlot: (rev ?? null) === null,
    requirePending,
  })
}

const writeEntry = (storage, entry, { skipDeleteCheck = false, purgeSlots = false } = {}) => {
  if (entry.timer && typeof clearTimeout === 'function') {
    clearTimeout(entry.timer)
    entry.timer = 0
  }
  if (entry.dirtyKeys.size === 0) return true
  const dirtySnapshot = Array.from(entry.dirtyKeys)
  const pendingTexts = new Map()
  const baselines = new Map()
  const dirtyEditIds = new Map()
  for (const key of dirtySnapshot) {
    if (hasNonEmptyDraft(entry.texts[key])) pendingTexts.set(key, entry.texts[key])
    baselines.set(key, entry.dirtyBaselines.get(key) ?? { baseRaw: null, baseRev: entry.knownRev.get(key) ?? null })
    if (entry.dirtyEditId.has(key)) dirtyEditIds.set(key, entry.dirtyEditId.get(key))
  }
  const latestRaw = safeGet(storage, STORAGE.drafts)
  if (latestRaw !== entry.raw) mergeIncoming(entry, latestRaw)
  const latestTexts = parseTexts(latestRaw)
  const skippedDeletes = new Set()
  const deleteExpectedSlots = new Map()
  for (const key of dirtySnapshot) {
    if (pendingTexts.has(key)) continue
    const diskSlotRaw = safeGet(storage, slotKey(key))
    const diskSlot = parseDraftSlot(diskSlotRaw)
    const diskEntry = diskSlot ? (diskSlot.deleted ? null : diskSlot.entry) : latestTexts[key]
    const diskRev = diskSlot?.rev ?? null
    if (!skipDeleteCheck) {
      const base = baselines.get(key)
      const baseEntry = parseSingleDraftEntry(base?.baseRaw)
      if (baseEntry) {
        const revMismatch = diskRev !== null && base.baseRev !== diskRev
        const contentMismatch = !textEntry(diskEntry)
          || diskEntry.part !== baseEntry.part
          || diskEntry.text !== baseEntry.text
          || !draftQuotesMatch(normalizeDraftQuotes(diskEntry.quotes), normalizeDraftQuotes(baseEntry.quotes))
        if (revMismatch || contentMismatch) {
          skippedDeletes.add(key)
          if (textEntry(diskEntry)) entry.texts[key] = diskEntry
          else delete entry.texts[key]
          if (diskRev !== null) entry.knownRev.set(key, diskRev)
          continue
        }
      }
    }
    deleteExpectedSlots.set(key, { expectedRaw: diskSlotRaw, expectedRev: diskRev, prevEntry: diskEntry })
  }
  if (skippedDeletes.size === dirtySnapshot.length) return finishSkippedWrite(entry, dirtySnapshot)
  for (const [key, info] of Array.from(deleteExpectedSlots.entries())) {
    const nowRaw = safeGet(storage, slotKey(key))
    if (nowRaw !== info.expectedRaw) {
      deleteExpectedSlots.delete(key)
      skippedDeletes.add(key)
      applySlotToTexts(entry, key, parseDraftSlot(nowRaw))
    }
  }
  if (skippedDeletes.size === dirtySnapshot.length) return finishSkippedWrite(entry, dirtySnapshot)
  const raw = JSON.stringify(entry.texts)
  const writtenSlots = []
  let wrote = false
  try {
    if (storage && typeof storage.setItem === 'function') {
      for (const key of dirtySnapshot) {
        if (skippedDeletes.has(key) || !pendingTexts.has(key)) continue
        const sk = slotKey(key)
        const prevRaw = safeGet(storage, sk)
        const rev = createDraftRev()
        const writtenRaw = JSON.stringify({ rev, entry: pendingTexts.get(key) })
        storage.setItem(sk, writtenRaw)
        writtenSlots.push({ key, rev, prevRaw, writtenRaw })
      }
      storage.setItem(STORAGE.drafts, raw)
      wrote = true
    }
  } catch {
    for (const item of writtenSlots) {
      const sk = slotKey(item.key)
      if (safeGet(storage, sk) !== item.writtenRaw) continue
      if (item.prevRaw !== null) safeSet(storage, sk, item.prevRaw)
      else safeDel(storage, sk)
    }
  }
  if (wrote) {
    let manifestRaw = raw
    let manifestDirty = false
    const failedDeletes = new Set()
    entry.failedKeys.clear()
    for (const item of writtenSlots) {
      const nowRaw = safeGet(storage, slotKey(item.key))
      if (nowRaw === item.writtenRaw) {
        entry.knownRev.set(item.key, item.rev)
      } else {
        applySlotToTexts(entry, item.key, parseDraftSlot(nowRaw))
        manifestDirty = true
      }
    }
    for (const [key, info] of deleteExpectedSlots.entries()) {
      const sk = slotKey(key)
      const nowRaw = safeGet(storage, sk)
      if (nowRaw !== info.expectedRaw) {
        const otherSlot = parseDraftSlot(nowRaw)
        applySlotToTexts(entry, key, otherSlot)
        if (otherSlot && !otherSlot.deleted) manifestDirty = true
        continue
      }
      if (purgeSlots) {
        entry.knownRev.delete(key)
        safeDel(storage, sk)
        continue
      }
      if (info.expectedRaw === null && !textEntry(info.prevEntry)) continue
      const tombRev = createDraftRev()
      let tombWrote = false
      try {
        storage.setItem(sk, JSON.stringify({ rev: tombRev, deleted: true }))
        tombWrote = true
      } catch {
        failedDeletes.add(key)
        if (textEntry(info.prevEntry)) {
          entry.texts[key] = info.prevEntry
          manifestDirty = true
        }
      }
      if (tombWrote) {
        const mAfter = safeGet(storage, STORAGE.drafts)
        if (mAfter !== manifestRaw) {
          const otherEntry = parseTexts(mAfter)[key]
          if (textEntry(otherEntry)) {
            const otherRev = createDraftRev()
            const rejectedRevs = [info.expectedRev, tombRev].filter(Boolean)
            safeSet(storage, sk, JSON.stringify({ rev: otherRev, entry: otherEntry, ...(rejectedRevs.length > 0 ? { rejectedRevs } : {}) }))
            entry.texts[key] = otherEntry
            entry.knownRev.set(key, otherRev)
            manifestRaw = mAfter
            continue
          }
        }
        entry.knownRev.set(key, tombRev)
      }
    }
    if (manifestDirty) {
      const latestAfter = parseTexts(safeGet(storage, STORAGE.drafts))
      for (const key of dirtySnapshot) {
        if (Object.prototype.hasOwnProperty.call(entry.texts, key)) latestAfter[key] = entry.texts[key]
        else delete latestAfter[key]
      }
      manifestRaw = JSON.stringify(latestAfter)
      entry.texts = latestAfter
      safeSet(storage, STORAGE.drafts, manifestRaw)
    }
    entry.raw = manifestRaw
    for (const key of dirtySnapshot) {
      entry.dirtyBaselines.delete(key)
      entry.dirtyEditId.delete(key)
      if (failedDeletes.has(key)) {
        entry.failedKeys.add(key)
        const base = baselines.get(key)
        queueFailedClear(key, parseSingleDraftEntry(base?.baseRaw), base?.baseRev)
      } else {
        entry.pendingRetries.delete(key)
        unpersistedTextDrafts.delete(key)
      }
    }
    if (failedDeletes.size > 0) wrote = false
  } else {
    const actualRaw = safeGet(storage, STORAGE.drafts)
    const actualTexts = parseTexts(actualRaw)
    for (const key of dirtySnapshot) {
      entry.failedKeys.add(key)
      entry.dirtyBaselines.delete(key)
      entry.dirtyEditId.delete(key)
      if (skippedDeletes.has(key)) continue
      if (pendingTexts.has(key)) {
        const base = baselines.get(key) ?? { baseRaw: serializeDraftEntry(actualTexts[key]), baseRev: readDraftHead(storage, key) }
        entry.pendingRetries.set(key, {
          value: pendingTexts.get(key),
          baseRaw: base.baseRaw,
          baseRev: base.baseRev,
          editId: dirtyEditIds.get(key) ?? ++localEditSeq,
        })
        unpersistedTextDrafts.add(key)
      } else {
        entry.pendingRetries.delete(key)
        unpersistedTextDrafts.delete(key)
        const base = baselines.get(key)
        queueFailedClear(key, parseSingleDraftEntry(base?.baseRaw), base?.baseRev)
      }
    }
    entry.raw = actualRaw
    entry.texts = actualTexts
  }
  entry.dirtyKeys.clear()
  return wrote
}

const textEntry = value => value !== null && typeof value === 'object' && typeof value.part === 'string' && typeof value.text === 'string'

const normalizeDraftQuotes = (quotes) => {
  if (!Array.isArray(quotes) || quotes.length === 0) return []
  const out = []
  for (const item of quotes) {
    const quote = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (quote === '') continue
    const note = typeof item?.note === 'string' ? item.note.trim() : ''
    const id = typeof item?.id === 'string' && item.id !== '' ? item.id : undefined
    out.push({ quote, note, ...(id ? { id } : {}) })
  }
  return out
}

const draftQuotesMatch = (a, b, { byContent = false } = {}) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].quote !== b[i].quote || a[i].note !== b[i].note) return false
    if (!byContent && (a[i].id !== undefined || b[i].id !== undefined) && a[i].id !== b[i].id) return false
  }
  return true
}
const draftQuotesEqual = (a, b) => draftQuotesMatch(a, b)

const normalizePendingSend = (value) => {
  if (!value || typeof value !== 'object') return null
  const requestId = typeof value.requestId === 'string' ? value.requestId.trim() : ''
  if (requestId === '') return null
  const phase = value.phase === 'delivered-unknown' ? 'delivered-unknown' : 'not-delivered'
  const mode = typeof value.mode === 'string' && value.mode !== '' ? value.mode : undefined
  const attachmentCount = Number.isInteger(value.attachmentCount) && value.attachmentCount > 0
    ? value.attachmentCount
    : 0
  return {
    requestId,
    phase,
    ...(mode ? { mode } : {}),
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
  }
}

const pendingSendEqual = (a, b) => {
  if (a === null && b === null) return true
  if (a === null || b === null) return false
  return a.requestId === b.requestId
    && a.phase === b.phase
    && a.mode === b.mode
    && (a.attachmentCount ?? 0) === (b.attachmentCount ?? 0)
}

/**
 * Flush any debounced draft writes to browser storage synchronously.
 * @param {Storage} [storage]
 */
export function flushDrafts(storage = globalThis.localStorage) {
  if (!storage || typeof storage !== 'object') return
  const entry = storageCache.get(storage)
  if (entry !== undefined) {
    if (entry.timer && typeof clearTimeout === 'function') {
      clearTimeout(entry.timer)
      entry.timer = 0
    }
    if (entry.dirtyKeys.size > 0) writeEntry(storage, entry)
    if (entry.pendingRetries.size > 0) {
      for (const [key, retry] of Array.from(entry.pendingRetries.entries())) {
        if (entry.dirtyKeys.has(key)) continue
        const baseEntry = parseSingleDraftEntry(retry.baseRaw)
        const ok = replaceDraftIfMatches({
          chatId: key,
          part: baseEntry?.part,
          expectedText: baseEntry?.text ?? '',
          expectedQuotes: baseEntry?.quotes ?? [],
          expectedRequestId: normalizePendingSend(baseEntry?.pendingSend)?.requestId ?? null,
          expectedRev: retry.baseRev ?? null,
          sourceEditId: retry.editId ?? null,
          isPendingSendAttach: retry.isPendingSendAttach === true,
          requireAbsent: baseEntry === null,
          nextPart: retry.value.part,
          nextText: retry.value.text,
          nextQuotes: retry.value.quotes ?? [],
          nextPendingSend: retry.value.pendingSend ?? null,
        }, storage)
        if (!ok && entry.pendingRetries.has(key)) unpersistedTextDrafts.add(key)
      }
    }
  }
  if (pendingConditionalClears.size > 0) {
    for (const [chatId, spec] of Array.from(pendingConditionalClears.entries())) {
      replaceDraftIfMatches({
        chatId,
        part: spec.part,
        expectedText: spec.text,
        expectedQuotes: spec.quotes,
        expectedRequestId: spec.requestId,
        expectedRev: spec.expectedRev ?? null,
        requireNoSlot: spec.requireNoSlot === true,
        requirePending: spec.requirePending,
        nextText: '',
        nextQuotes: [],
      }, storage)
    }
  }
}

export function readDraftRev(chatId, storage = globalThis.localStorage) {
  if (typeof chatId !== 'string' || chatId === '') return null
  const entry = storageCache.get(storage)
  return entry?.knownRev?.get(chatId) ?? null
}

export function readDraftLocalEditId(chatId, storage = globalThis.localStorage) {
  if (typeof chatId !== 'string' || chatId === '') return null
  return storageCache.get(storage)?.localEditId?.get(chatId) ?? null
}

/**
 * Whether any chat currently holds a non-empty text/quote draft that failed to
 * persist to browser storage and therefore exists only in memory.
 * @returns {boolean}
 */
export function hasUnpersistedDraftTexts() {
  return unpersistedTextDrafts.size > 0
}

/**
 * Read the saved draft text for `chatId` through the in-memory draft cache (including any
 * debounced dirty writes not yet flushed to `localStorage`), while merging newer writes
 * from other tabs.
 * @param {string} chatId
 * @param {Storage} [storage]
 * @returns {string}
 */
const syncStoredDraft = (chatId, storage) => {
  if (typeof chatId !== 'string' || chatId === '') return null
  const cached = entryFor(storage, { sync: true })
  const slot = readDraftSlot(storage, chatId)
  if (slot !== null) {
    cached.knownRev.set(chatId, slot.rev)
    if (!cached.dirtyKeys.has(chatId)) {
      if (slot.deleted) {
        delete cached.texts[chatId]
        return null
      }
      cached.texts[chatId] = slot.entry
      return { entry: slot.entry, rev: slot.rev }
    }
  }
  const entry = cached.texts[chatId]
  return textEntry(entry) ? { entry, rev: slot?.rev ?? null } : null
}

export function readDraftText(chatId, storage = globalThis.localStorage) {
  return syncStoredDraft(chatId, storage)?.entry.text ?? ''
}

export function readDraftQuotes(chatId, storage = globalThis.localStorage) {
  const hit = syncStoredDraft(chatId, storage)
  return hit ? normalizeDraftQuotes(hit.entry.quotes) : []
}

export function readDraftPendingSend(chatId, storage = globalThis.localStorage) {
  const hit = syncStoredDraft(chatId, storage)
  if (!hit) return null
  const pendingSend = normalizePendingSend(hit.entry.pendingSend)
  return pendingSend
    ? { part: hit.entry.part, text: hit.entry.text, quotes: normalizeDraftQuotes(hit.entry.quotes), pendingSend, rev: hit.rev }
    : null
}

const isOtherLocalDraft = (candidate, expected, nextRaw) => (
  hasNonEmptyDraft(candidate)
  && !matchesExpectedDraft(candidate, expected)
  && (nextRaw === undefined || serializeDraftEntry(candidate) !== nextRaw)
)

const matchesExpectedDraft = (candidate, { part, expectedText, expQuotes, byContentQuotes }) => (
  textEntry(candidate)
  && (typeof part !== 'string' || part === '' || candidate.part === part)
  && candidate.text === expectedText
  && draftQuotesMatch(normalizeDraftQuotes(candidate.quotes), expQuotes, { byContent: byContentQuotes })
)

const shouldKeepLocalDraft = (candidate, editId, isPendingSendAttach, opts) => {
  if (!hasNonEmptyDraft(candidate)) return false
  if (opts.nextEntryRaw !== undefined && serializeDraftEntry(candidate) === opts.nextEntryRaw) return false
  if (opts.sourceEditId !== null && editId === opts.sourceEditId) return false
  if (isPendingSendAttach) {
    if (opts.isDelete && opts.reqId !== '' && normalizePendingSend(candidate.pendingSend)?.requestId === opts.reqId) return false
    return true
  }
  if (opts.expectedEditId !== null) return editId !== opts.expectedEditId
  if (opts.currentExisted) return true
  if (isOtherLocalDraft(candidate, opts.expectedCheck, opts.nextEntryRaw)) return true
  return opts.requirePending && normalizePendingSend(candidate.pendingSend)?.requestId !== opts.reqId
}

export function replaceDraftIfMatches({
  chatId,
  part,
  expectedText,
  expectedQuotes = [],
  expectedRequestId = null,
  expectedRev = null,
  expectedEditId = null,
  sourceEditId = null,
  isPendingSendAttach = false,
  requireNoSlot = false,
  byContentQuotes = false,
  requirePending = false,
  allowAbsent = false,
  requireAbsent = false,
  nextPart,
  nextText = '',
  nextQuotes = [],
  nextPendingSend = null,
}, storage = globalThis.localStorage) {
  if (typeof chatId !== 'string' || chatId === '') return false
  const reqId = typeof expectedRequestId === 'string' ? expectedRequestId.trim() : ''
  if (requirePending && reqId === '') return false
  if (!storage || typeof storage.getItem !== 'function') return false
  const expQuotes = normalizeDraftQuotes(expectedQuotes)
  const cleanNextQuotes = normalizeDraftQuotes(nextQuotes)
  const cleanNextPending = normalizePendingSend(nextPendingSend)
  const isDelete = nextText === '' && cleanNextQuotes.length === 0
  const entry = entryFor(storage)

  const sk = slotKey(chatId)
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let rawBefore = null
    try { rawBefore = storage.getItem(STORAGE.drafts) ?? null } catch { return false }
    const slotBeforeRaw = safeGet(storage, sk)
    const slotBefore = parseDraftSlot(slotBeforeRaw)
    const headBefore = slotBefore?.rev ?? null
    const freshTexts = parseTexts(rawBefore)
    const current = slotBefore ? (slotBefore.deleted ? null : slotBefore.entry) : freshTexts[chatId]
    const currentExisted = textEntry(current)

    const expectedCheck = { part, expectedText, expQuotes, byContentQuotes }
    const keepOpts = { currentExisted, expectedCheck, expectedEditId, sourceEditId, requirePending, reqId, isDelete }
    const dropObsoleteAttach = () => {
      if (sourceEditId !== null && isPendingSendAttach) {
        entry.pendingRetries.delete(chatId)
        unpersistedTextDrafts.delete(chatId)
      }
    }
    if (requireAbsent) {
      if (currentExisted || (typeof expectedRev === 'string' && expectedRev !== '' && headBefore !== null && headBefore !== expectedRev)) {
        dropObsoleteAttach()
        return false
      }
    } else if (!currentExisted) {
      if (!allowAbsent) {
        const retry = entry.pendingRetries.get(chatId)
        const hasOtherRetry = retry !== undefined && shouldKeepLocalDraft(retry.value, retry.editId ?? null, retry.isPendingSendAttach === true, keepOpts)
        const hasOtherDirty = entry.dirtyKeys.has(chatId) && shouldKeepLocalDraft(entry.texts[chatId], entry.dirtyEditId.get(chatId) ?? null, false, keepOpts)
        if (!isDelete || hasOtherRetry || hasOtherDirty) {
          if (!hasOtherRetry && !hasOtherDirty) dropObsoleteAttach()
          return false
        }
        pendingConditionalClears.delete(chatId)
        clearLocalDraftState(entry, chatId)
        if (headBefore !== null) entry.knownRev.set(chatId, headBefore)
        else entry.knownRev.delete(chatId)
        delete entry.texts[chatId]
        unpersistedTextDrafts.delete(chatId)
        return !requirePending
      }
    } else {
      const resolvedExpectedRev = expectedRev ?? entry.knownRev.get(chatId) ?? null
      const revBad = (requireNoSlot && headBefore !== null)
        || (typeof resolvedExpectedRev === 'string' && resolvedExpectedRev !== '' && headBefore !== null
          && (slotBefore?.rejectedRevs ? slotBefore.rejectedRevs.includes(resolvedExpectedRev) : headBefore !== resolvedExpectedRev))
      const currentPending = normalizePendingSend(current.pendingSend)
      const pendingMatches = currentPending !== null && reqId !== '' && currentPending.requestId === reqId
      const pendingBad = requirePending ? !pendingMatches : (currentPending !== null && reqId !== '' && !pendingMatches)
      if (revBad || pendingBad || !matchesExpectedDraft(current, expectedCheck)) {
        if (isDelete) pendingConditionalClears.delete(chatId)
        dropObsoleteAttach()
        return false
      }
    }

    const resolvedPart = typeof nextPart === 'string' && nextPart !== ''
      ? nextPart
      : (currentExisted ? current.part : part)
    let nextEntry = null
    if (isDelete) {
      delete freshTexts[chatId]
    } else {
      nextEntry = {
        part: resolvedPart,
        text: nextText,
        ...(cleanNextQuotes.length > 0 ? { quotes: cleanNextQuotes } : {}),
        ...(cleanNextPending ? { pendingSend: cleanNextPending } : {}),
      }
      freshTexts[chatId] = nextEntry
    }
    const nextRaw = JSON.stringify(freshTexts)

    let verifyRaw = null
    try { verifyRaw = storage.getItem(STORAGE.drafts) ?? null } catch { return false }
    if (verifyRaw !== rawBefore || safeGet(storage, sk) !== slotBeforeRaw) continue

    let wrote = false
    try {
      if (typeof storage.setItem === 'function') {
        storage.setItem(STORAGE.drafts, nextRaw)
        wrote = true
      }
    } catch { /* storage unavailable or quota exceeded */ }

    if (wrote) {
      let slotAfterRaw = safeGet(storage, sk)
      if (slotAfterRaw !== slotBeforeRaw) {
        for (let repair = 0; repair < 4; repair += 1) {
          const latestSlot = parseDraftSlot(slotAfterRaw)
          const latestManifest = parseTexts(safeGet(storage, STORAGE.drafts))
          if (latestSlot && !latestSlot.deleted) {
            latestManifest[chatId] = latestSlot.entry
            entry.knownRev.set(chatId, latestSlot.rev)
          } else {
            delete latestManifest[chatId]
            if (latestSlot) entry.knownRev.set(chatId, latestSlot.rev)
            else entry.knownRev.delete(chatId)
          }
          const repairedRaw = JSON.stringify(latestManifest)
          safeSet(storage, STORAGE.drafts, repairedRaw)
          const checkSlotRaw = safeGet(storage, sk)
          if (checkSlotRaw === slotAfterRaw) {
            syncEntryRaw(entry, repairedRaw, latestManifest)
            break
          }
          slotAfterRaw = checkSlotRaw
        }
        if (isDelete) pendingConditionalClears.delete(chatId)
        return false
      }

      const nextRev = createDraftRev()
      const nextSlotRaw = isDelete
        ? JSON.stringify({ rev: nextRev, deleted: true })
        : JSON.stringify({ rev: nextRev, entry: nextEntry })
      let slotCommitted = true
      try {
        storage.setItem(sk, nextSlotRaw)
      } catch {
        slotCommitted = false
        const curRaw = safeGet(storage, STORAGE.drafts)
        if (curRaw === nextRaw) {
          if (rawBefore !== null) safeSet(storage, STORAGE.drafts, rawBefore)
          else safeDel(storage, STORAGE.drafts)
        } else {
          const curTexts = parseTexts(curRaw)
          if (serializeDraftEntry(curTexts[chatId]) === serializeDraftEntry(nextEntry)) {
            if (currentExisted) curTexts[chatId] = current
            else delete curTexts[chatId]
            safeSet(storage, STORAGE.drafts, JSON.stringify(curTexts))
          }
        }
      }

      if (slotCommitted) {
        const manifestAfter = safeGet(storage, STORAGE.drafts)
        if (manifestAfter !== nextRaw) {
          const afterTexts = parseTexts(manifestAfter)
          const otherEntry = afterTexts[chatId]
          const nextEntryRawCheck = serializeDraftEntry(nextEntry)
          if (serializeDraftEntry(otherEntry) !== nextEntryRawCheck) {
            const otherRev = createDraftRev()
            const rejectedRevs = [...(slotBefore?.rejectedRevs ?? []), headBefore, nextRev].filter(Boolean)
            const repairedSlot = textEntry(otherEntry)
              ? { rev: otherRev, entry: otherEntry, ...(rejectedRevs.length > 0 ? { rejectedRevs } : {}) }
              : { rev: otherRev, deleted: true, ...(rejectedRevs.length > 0 ? { rejectedRevs } : {}) }
            safeSet(storage, sk, JSON.stringify(repairedSlot))
            entry.knownRev.set(chatId, otherRev)
            syncEntryRaw(entry, manifestAfter, afterTexts)
            if (isDelete) pendingConditionalClears.delete(chatId)
            return false
          }
        }

        entry.knownRev.set(chatId, nextRev)

        const retry = entry.pendingRetries.get(chatId)
        const nextEntryRaw = serializeDraftEntry(nextEntry)
        const postOpts = { ...keepOpts, nextEntryRaw }
        const keepOtherRetry = retry !== undefined && shouldKeepLocalDraft(retry.value, retry.editId ?? null, retry.isPendingSendAttach === true, postOpts)
        const keepOtherDirty = entry.dirtyKeys.has(chatId) && shouldKeepLocalDraft(entry.texts[chatId], entry.dirtyEditId.get(chatId) ?? null, false, postOpts)
        const migratedBase = { baseRaw: nextEntryRaw, baseRev: nextRev }
        if (keepOtherRetry) {
          entry.pendingRetries.set(chatId, { ...retry, ...migratedBase })
          unpersistedTextDrafts.add(chatId)
        } else {
          entry.pendingRetries.delete(chatId)
        }
        if (keepOtherDirty) {
          entry.dirtyBaselines.set(chatId, migratedBase)
        } else {
          entry.dirtyKeys.delete(chatId)
          entry.dirtyBaselines.delete(chatId)
          entry.dirtyEditId.delete(chatId)
          entry.failedKeys.delete(chatId)
        }
        syncEntryRaw(entry, manifestAfter ?? nextRaw, manifestAfter === nextRaw ? freshTexts : parseTexts(manifestAfter))
        pendingConditionalClears.delete(chatId)
        if (!keepOtherRetry && !keepOtherDirty) unpersistedTextDrafts.delete(chatId)
        return true
      }
    }

    if (isDelete && currentExisted) {
      queueFailedClear(chatId, current, headBefore, reqId || null, requirePending)
    } else if (!isDelete && nextEntry) {
      if (!entry.pendingRetries.has(chatId)) {
        entry.pendingRetries.set(chatId, {
          value: nextEntry,
          baseRaw: serializeDraftEntry(current),
          baseRev: headBefore,
          editId: sourceEditId ?? ++localEditSeq,
          ...(isPendingSendAttach ? { isPendingSendAttach: true } : {}),
        })
      }
      unpersistedTextDrafts.add(chatId)
    }
    return false
  }
  return false
}

export function setDraftPendingSend({ chatId, part, text, quotes = [], pendingSend, expectedRev = null }, storage = globalThis.localStorage) {
  const cleanPending = normalizePendingSend(pendingSend)
  if (!cleanPending) return false
  const nextQuotes = normalizeDraftQuotes(quotes)
  if (text === '' && nextQuotes.length === 0) return false
  return replaceDraftIfMatches({
    chatId,
    part,
    expectedText: text,
    expectedQuotes: nextQuotes,
    expectedRev,
    isPendingSendAttach: true,
    allowAbsent: true,
    nextPart: part,
    nextText: text,
    nextQuotes,
    nextPendingSend: cleanPending,
  }, storage)
}

const syncUnpersisted = (chatId, ok) => {
  if (ok) unpersistedTextDrafts.delete(chatId)
  else unpersistedTextDrafts.add(chatId)
}

const clearDraftMode = (opts, requirePending, storage) => replaceDraftIfMatches({
  chatId: opts.chatId,
  part: opts.part,
  expectedText: opts.text,
  expectedQuotes: opts.quotes ?? [],
  expectedRequestId: opts.requestId ?? null,
  expectedRev: opts.expectedRev ?? null,
  expectedEditId: opts.expectedEditId ?? null,
  byContentQuotes: opts.byContentQuotes ?? false,
  requirePending,
  nextText: '',
  nextQuotes: [],
}, storage)

export function clearDraftIfMatches(opts, storage = globalThis.localStorage) {
  return clearDraftMode(opts, true, storage)
}

export function clearDraftIfContentMatches(opts, storage = globalThis.localStorage) {
  return clearDraftMode(opts, false, storage)
}

/**
 * The chat a Session belongs to, with the part its composer is current on.
 * @param {{ byId?: object, roomsById?: object, agentOf?: object, agents?: readonly { sessions?: readonly string[] }[] }} roster
 * @param {string} sessionId
 * @returns {{ id: string, part: string } | undefined}
 */
export function chatOfSession(roster, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const bots = Object.values(roster?.byId ?? {})
  const rooms = Object.values(roster?.roomsById ?? {})
  const bot = roster?.byId?.[sessionId] ?? bots.find(item => currentPart(item) === sessionId || item.parts?.includes(sessionId))
  if (bot !== undefined) return { id: bot.id, part: currentPart(bot) }
  const room = roster?.roomsById?.[sessionId] ?? rooms.find(item => (item.sessionId ?? item.id) === sessionId || item.ownParts?.includes(sessionId))
  if (room !== undefined) return { id: room.id, part: room.sessionId ?? room.id }
  if (roster?.agentOf?.[sessionId] !== undefined || roster?.agents?.some?.(agent => agent?.sessions?.includes?.(sessionId))) {
    return { id: sessionId, part: sessionId }
  }
  return undefined
}

/**
 * Keep only this page's in-memory attachment draft for `part` without touching shared
 * text storage (for example when another tab owns a newer live text draft).
 * @param {{ chatId: string, part: string, files: readonly { kind: string, file: File }[] }} draft
 */
export function keepDraftFiles({ chatId, part, files }) {
  if (files.length === 0) keptFiles.delete(chatId)
  else keptFiles.set(chatId, { part, files: [...files] })
}

/**
 * Whether any chat in this window currently holds unsent in-memory attachments
 * (files, images, or long pasted text folded into files) that a full reload would discard.
 * @returns {boolean}
 */
export function hasKeptDraftFiles() {
  for (const entry of keptFiles.values()) {
    if (Array.isArray(entry?.files) && entry.files.length > 0) return true
  }
  return false
}

/**
 * Update only the stored text draft for a chat while keeping any in-memory files
 * already held for that chat intact (e.g. a queued-message withdrawal that finishes
 * after the user switched to another chat).
 * @param {{ chatId: string, part: string, text: string }} draft
 * @param {Storage} [storage]
 */
export function keepDraftText({ chatId, part, text }, storage = globalThis.localStorage) {
  const entry = entryFor(storage, { sync: true })
  const texts = entry.texts
  const existingRetry = entry.pendingRetries.get(chatId)
  const pendingClear = pendingConditionalClears.get(chatId)
  const before = existingRetry ? existingRetry.value : (pendingClear ? undefined : texts[chatId])
  const existingQuotes = textEntry(before) ? normalizeDraftQuotes(before.quotes) : []
  let changed = false
  if (text === '' && existingQuotes.length === 0) {
    if (before !== undefined) {
      recordBaselineIfUnset(entry, chatId)
      delete texts[chatId]
      changed = true
    }
  } else if (before?.part !== part || before?.text !== text) {
    recordBaselineIfUnset(entry, chatId)
    texts[chatId] = existingQuotes.length > 0 ? { part, text, quotes: existingQuotes } : { part, text }
    changed = true
  } else if (existingRetry !== undefined) {
    recordBaselineIfUnset(entry, chatId)
    texts[chatId] = existingRetry.value
    changed = true
  }
  if (changed) {
    markLocalEdit(entry, chatId)
    const wrote = writeEntry(storage, entry)
    if (text === '' && existingQuotes.length === 0) unpersistedTextDrafts.delete(chatId)
    else if (wrote) unpersistedTextDrafts.delete(chatId)
    else unpersistedTextDrafts.add(chatId)
  } else if (text === '' && existingQuotes.length === 0) {
    entry.pendingRetries.delete(chatId)
    entry.dirtyBaselines.delete(chatId)
    unpersistedTextDrafts.delete(chatId)
  }
}

/**
 * Keep the draft of a chat's current part. A send or a cleared box leaves nothing.
 * @param {{ chatId: string, part: string, text: string, files: readonly { kind: string, file: File }[], quotes?: readonly { id?: string, quote: string, note?: string }[] }} draft
 * @param {Storage} [storage]
 * @param {{ deferMs?: number }} [options]
 */
export function keepDraft({ chatId, part, text, files, quotes, pendingSend }, storage = globalThis.localStorage, { deferMs = 0 } = {}) {
  keepDraftFiles({ chatId, part, files })
  const entry = entryFor(storage)
  const texts = entry.texts
  const existingRetry = entry.pendingRetries.get(chatId)
  const pendingClear = pendingConditionalClears.get(chatId)
  const before = existingRetry ? existingRetry.value : (pendingClear ? undefined : texts[chatId])
  const prevQuotes = textEntry(before) ? normalizeDraftQuotes(before.quotes) : []
  const prevPending = textEntry(before) ? normalizePendingSend(before.pendingSend) : null
  // Callers that do not manage structured quote chips (e.g. plugin composer in another tab)
  // omit `quotes`; preserve any existing quotes rather than silently clearing them.
  const nextQuotes = quotes === undefined ? prevQuotes : normalizeDraftQuotes(quotes)
  const sameContent = textEntry(before) && before.text === text && draftQuotesEqual(prevQuotes, nextQuotes)
  const nextPending = pendingSend !== undefined
    ? normalizePendingSend(pendingSend)
    : (sameContent ? prevPending : null)
  let changed = false
  if (text === '' && nextQuotes.length === 0) {
    if (before !== undefined) {
      recordBaselineIfUnset(entry, chatId)
      delete texts[chatId]
      changed = true
    }
  } else if (before?.part !== part || before?.text !== text || !draftQuotesEqual(prevQuotes, nextQuotes) || !pendingSendEqual(prevPending, nextPending)) {
    recordBaselineIfUnset(entry, chatId)
    texts[chatId] = {
      part,
      text,
      ...(nextQuotes.length > 0 ? { quotes: nextQuotes } : {}),
      ...(nextPending ? { pendingSend: nextPending } : {}),
    }
    changed = true
  } else if (existingRetry !== undefined && deferMs <= 0) {
    recordBaselineIfUnset(entry, chatId)
    texts[chatId] = existingRetry.value
    changed = true
  }
  const isEmpty = text === '' && nextQuotes.length === 0
  if (isEmpty) entry.pendingRetries.delete(chatId)
  if (!changed) {
    const ok = deferMs <= 0 && entry.dirtyKeys.size > 0
      ? writeEntry(storage, entry)
      : (!entry.failedKeys.has(chatId) && Boolean(storage && typeof storage.setItem === 'function'))
    syncUnpersisted(chatId, isEmpty || ok)
    return ok
  }
  markLocalEdit(entry, chatId)
  if (deferMs > 0 && typeof setTimeout === 'function' && typeof clearTimeout === 'function') {
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = 0
      if (entry.dirtyKeys.size > 0) writeEntry(storage, entry)
    }, deferMs)
    return true
  }
  const wrote = writeEntry(storage, entry)
  syncUnpersisted(chatId, isEmpty || wrote)
  return wrote
}

/**
 * Drop the kept draft only when it belongs to `part`, leaving an earlier part's waiting
 * draft untouched. Cancels and flushes any pending debounced write for this storage so
 * a stale timer cannot re-persist the dropped draft.
 * @param {{ chatId: string, part: string }} where
 * @param {Storage} [storage]
 */
export function dropPartDraft({ chatId, part }, storage = globalThis.localStorage) {
  if (keptFiles.get(chatId)?.part === part) keptFiles.delete(chatId)
  unpersistedTextDrafts.delete(chatId)
  pendingConditionalClears.delete(chatId)
  syncStoredDraft(chatId, storage)
  const entry = entryFor(storage)
  entry.pendingRetries.delete(chatId)
  entry.dirtyBaselines.delete(chatId)
  entry.dirtyEditId.delete(chatId)
  if (entry.texts[chatId]?.part !== part) return
  delete entry.texts[chatId]
  entry.dirtyKeys.add(chatId)
  writeEntry(storage, entry, { skipDeleteCheck: true })
}

/**
 * Whether shared storage currently holds a live unsent draft for `part` (for example
 * written in another tab after this page cleared its own draft on send).
 * @param {{ chatId: string, part: string }} where
 * @param {Storage} [storage]
 * @returns {boolean}
 */
export function hasLivePartDraft({ chatId, part }, storage = globalThis.localStorage) {
  const entry = syncStoredDraft(chatId, storage)?.entry
  return textEntry(entry) && entry.part === part && (entry.text !== '' || normalizeDraftQuotes(entry.quotes).length > 0)
}

/**
 * Whether shared storage currently holds a live unsent draft for `part` whose text differs
 * from this page's current box text (written by another tab).
 * @param {{ chatId: string, part: string, text: string }} where
 * @param {Storage} [storage]
 * @returns {boolean}
 */
export function hasOtherTabPartDraft({ chatId, part, text }, storage = globalThis.localStorage) {
  const entry = syncStoredDraft(chatId, storage)?.entry
  return textEntry(entry) && entry.part === part && entry.text !== '' && entry.text !== text
}

const contentText = content => (Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
  : '')

const isQuoteLine = line => line.startsWith('>')

// DSH's serializeDraftPrompt inserts `\n\n` and trims whitespace around quote blocks,
// whereas InputState.draft exposes the inline clipboard projection (`> quote\nhello` or
// `> quote hello`). Normalize quote boundaries without collapsing blank lines in plain text.
function normalizeQuoteText(text) {
  const normalized = text.replace(/\r\n?/gu, '\n').trim()
  if (!normalized.includes('>')) return normalized
  const lines = normalized.split('\n')
  const out = []
  let prevKind = null
  let pendingBlanks = []
  for (const line of lines) {
    if (line.trim() === '') {
      pendingBlanks.push(line)
      continue
    }
    const kind = isQuoteLine(line) ? 'quote' : 'text'
    if (prevKind !== null) {
      if (prevKind === 'quote' && kind === 'quote') {
        out.push('\n')
      } else if (prevKind === 'quote' || kind === 'quote') {
        if (prevKind === 'text') out[out.length - 1] = out[out.length - 1].trimEnd()
        out.push('\n\n')
      } else {
        for (const blank of pendingBlanks) out.push('\n', blank)
        out.push('\n')
      }
    }
    out.push(prevKind === 'quote' && kind === 'text' ? line.trimStart() : line)
    prevKind = kind
    pendingBlanks = []
  }
  return out.join('')
}

function quoteBoundarySegments(text) {
  const lines = text.replace(/\r\n?/gu, '\n').trim().split('\n')
  const segments = []
  let current = []
  let currentKind = null
  let pendingBlanks = []
  const flush = () => {
    if (current.length === 0) return
    segments.push({ kind: currentKind, text: current.join('\n') })
    current = []
  }
  for (const line of lines) {
    if (line.trim() === '') {
      pendingBlanks.push(line)
      continue
    }
    const kind = isQuoteLine(line) ? 'quote' : 'text'
    if (currentKind === null) {
      currentKind = kind
      current.push(line)
    } else if (kind !== currentKind || (kind === 'quote' && pendingBlanks.length > 0)) {
      flush()
      currentKind = kind
      current.push(line)
    } else {
      if (pendingBlanks.length > 0) current.push(...pendingBlanks)
      current.push(line)
    }
    pendingBlanks = []
  }
  flush()
  return segments
}

function matchesAdmittedText(draft, candidate) {
  if (typeof draft !== 'string' || typeof candidate !== 'string') return false
  const wanted = normalizeQuoteText(draft)
  if (wanted === '') return false
  const actual = normalizeQuoteText(candidate)
  if (actual === wanted) return true
  if (!actual.includes('>') || !draft.includes('>')) return false
  const segments = quoteBoundarySegments(candidate)
  if (segments.length < 2 || !segments.some(seg => seg.kind === 'quote')) return false
  const rawDraft = draft.replace(/\r\n?/gu, '\n').trim()
  let pos = 0
  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) {
      while (pos < rawDraft.length && /\s/u.test(rawDraft[pos])) pos += 1
    }
    const seg = segments[i].text
    if (!rawDraft.startsWith(seg, pos)) return false
    pos += seg.length
  }
  return pos === rawDraft.length
}

const nodeSeq = node => (typeof node?.data?.seq === 'number'
  ? node.data.seq
  : (typeof node?.anchorSeq === 'number' ? node.anchorSeq : 0))

function chatUserNodes(chat) {
  if (chat?.nodes === undefined) return []
  const out = []
  if (typeof chat.nodes.values === 'function') {
    for (const node of chat.nodes.values()) {
      if (node?.kind === 'user' || node?.kind === 'steering') out.push(node)
    }
    return out
  }
  if (Array.isArray(chat.order) && typeof chat.nodes.get === 'function') {
    for (const key of chat.order) {
      const node = chat.nodes.get(key)
      if (node?.kind === 'user' || node?.kind === 'steering') out.push(node)
    }
    return out
  }
  return out
}

/**
 * Highest durable event seq among user/steering nodes currently in a Chat snapshot.
 * @param {object | undefined} chat
 * @returns {number}
 */
export function maxUserSeqOf(chat) {
  if (chat?.nodes === undefined) return 0
  if (Array.isArray(chat.order) && typeof chat.nodes.get === 'function') {
    for (let i = chat.order.length - 1; i >= 0; i -= 1) {
      const node = chat.nodes.get(chat.order[i])
      if (node?.kind !== 'user' && node?.kind !== 'steering') continue
      const seq = nodeSeq(node)
      if (seq > 0) return seq
    }
    return 0
  }
  let max = 0
  for (const node of chatUserNodes(chat)) {
    const seq = nodeSeq(node)
    if (seq > max) max = seq
  }
  return max
}

/**
 * Snapshot the Session's already-admitted user messages at the start of a send attempt
 * so a later check only counts admissions that happened after this send began.
 * @param {{ chat?: object, maxUserSeq?: number, pendingSubmissions?: readonly object[], queue?: readonly object[], nextStep?: readonly object[] }} [state]
 */
export function captureAdmissionBaseline({ chat, maxUserSeq, pendingSubmissions, queue, nextStep } = {}) {
  const pendingIds = new Set()
  for (const item of pendingSubmissions ?? []) {
    if (typeof item?.requestId === 'string') pendingIds.add(item.requestId)
  }
  const queueIds = new Set()
  const queueTexts = []
  for (const list of [queue, nextStep]) {
    for (const item of list ?? []) {
      const id = typeof item?.id === 'string' ? item.id : undefined
      const rpcId = typeof item?.source?.rpcId === 'string' ? item.source.rpcId : undefined
      if (id !== undefined) queueIds.add(id)
      if (rpcId !== undefined) pendingIds.add(rpcId)
      if (item?.source?.kind === undefined || item.source.kind === 'user') {
        const text = contentText(item?.content)
        if (text !== '') queueTexts.push({ id, rpcId, text })
      }
    }
  }
  return {
    maxUserSeq: typeof maxUserSeq === 'number' ? maxUserSeq : maxUserSeqOf(chat),
    pendingIds,
    queueIds,
    queueTexts,
  }
}

/**
 * Whether Host admission is confirmed for a remembered send watch: an accepted
 * pendingSubmission echo, a new user queue or steering inbox item, or a durable
 * user/steering message after the send's baseline whose text matches what was sent
 * (normalized for DSH's serializeDraftPrompt trimming and quote boundaries).
 * Baseline queued/pending items are excluded across inbox-to-transcript drains via
 * durable messageId / source.rpcId identity, with a drained-count guard for any
 * synthetic transcript nodes lacking those IDs.
 * @param {{ text: string, baseline?: { maxUserSeq: number, pendingIds: Set<string>, queueIds: Set<string>, queueTexts?: readonly { id?: string, rpcId?: string, text: string }[] }, admitted?: boolean } | undefined} watch
 * @param {{ chat?: object, pendingSubmissions?: readonly object[], queue?: readonly object[], nextStep?: readonly object[] }} [state]
 * @returns {boolean}
 */
export function isSentAdmitted(watch, { chat, pendingSubmissions, queue, nextStep } = {}) {
  if (watch === undefined || watch.text === '') return false
  if (watch.admitted === true) return true
  if (watch.text.trim() === '') return false
  const baseline = watch.baseline
  for (const sub of pendingSubmissions ?? []) {
    if (typeof sub?.requestId === 'string' && baseline?.pendingIds?.has(sub.requestId)) continue
    if (matchesAdmittedText(watch.text, sub?.text)) return true
  }
  const liveQueueIds = new Set()
  for (const list of [queue, nextStep]) {
    for (const item of list ?? []) {
      if (typeof item?.id === 'string') liveQueueIds.add(item.id)
      if (typeof item?.id === 'string' && baseline?.queueIds?.has(item.id)) continue
      if (typeof item?.source?.rpcId === 'string' && baseline?.pendingIds?.has(item.source.rpcId)) continue
      if (item?.source?.kind !== undefined && item.source.kind !== 'user') continue
      if (matchesAdmittedText(watch.text, contentText(item?.content))) return true
    }
  }
  const minSeq = baseline?.maxUserSeq ?? 0
  const seenBaselineQueueIds = new Set()
  const seenBaselineRpcIds = new Set()
  let unidentifiedMatches = 0
  for (const node of chatUserNodes(chat)) {
    if (nodeSeq(node) <= minSeq) continue
    if (node?.data?.source?.kind !== undefined && node.data.source.kind !== 'user') continue
    const msgId = typeof node?.data?.messageId === 'string' ? node.data.messageId : undefined
    const rpcId = typeof node?.data?.source?.rpcId === 'string' ? node.data.source.rpcId : undefined
    if (msgId !== undefined && baseline?.queueIds?.has(msgId)) {
      seenBaselineQueueIds.add(msgId)
      continue
    }
    if (rpcId !== undefined && baseline?.pendingIds?.has(rpcId)) {
      seenBaselineRpcIds.add(rpcId)
      continue
    }
    if (!matchesAdmittedText(watch.text, contentText(node?.data?.content))) continue
    if (msgId !== undefined || rpcId !== undefined) return true
    unidentifiedMatches += 1
  }
  if (unidentifiedMatches > 0) {
    let drainedBaselineQueued = 0
    for (const item of baseline?.queueTexts ?? []) {
      if (item.id !== undefined && (liveQueueIds.has(item.id) || seenBaselineQueueIds.has(item.id))) continue
      if (item.rpcId !== undefined && seenBaselineRpcIds.has(item.rpcId)) continue
      if (matchesAdmittedText(watch.text, item.text)) drainedBaselineQueued += 1
    }
    if (unidentifiedMatches > drainedBaselineQueued) return true
  }
  return false
}

// The text of a message that was already sent is not a draft. The shell may close its
// composer before it commits the emptied draft and hand the sent text back on the next
// visit; this page remembers the send attempt with its pre-send admission baseline so
// that visit clears the box only once Host admission is confirmed (#1891). The note
// lives in this page's memory, never in browser storage: storage is shared by every
// tab, and a mark another tab left is not this page's to act on (#2003). It belongs
// to the Session that sent it, so another Session of the same chat neither reads it nor
// consumes it (#2003 review).
const sentTexts = new Map()
const MAX_SENT_DRAFTS = 256

const sentKey = (chatId, sessionId) => `${chatId}:${sessionId ?? ''}`

/**
 * Remember an in-flight message send for one Session of a chat, along with its
 * pre-send admission baseline.
 * @param {{ chatId: string, sessionId: string, text: string, baseline?: object }} sent
 */
export function keepSentDraft({ chatId, sessionId, text, baseline }) {
  const key = sentKey(chatId, sessionId)
  if (text === '') sentTexts.delete(key)
  else lruSet(sentTexts, key, { text, baseline, admitted: false }, MAX_SENT_DRAFTS)
}

/**
 * Inspect the pending send watch for this Session without consuming it.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function peekSentDraft({ chatId, sessionId }) {
  return lruGet(sentTexts, sentKey(chatId, sessionId))
}

/**
 * Latch confirmed Host admission on an in-flight send watch for this Session.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function markSentAdmitted({ chatId, sessionId }) {
  const entry = lruGet(sentTexts, sentKey(chatId, sessionId))
  if (entry !== undefined) entry.admitted = true
}

/**
 * Consume the remembered send watch for this Session.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function takeSentDraft({ chatId, sessionId }) {
  const key = sentKey(chatId, sessionId)
  const entry = sentTexts.get(key)
  sentTexts.delete(key)
  return entry
}

/**
 * The composer is open and the send has settled: the shell can no longer hand the text
 * back, so the mark is no longer needed.
 * @param {{ chatId: string, sessionId: string }} where
 */
export function dropSentDraft({ chatId, sessionId }) {
  sentTexts.delete(sentKey(chatId, sessionId))
}

/**
 * What a chat's current part takes back when its composer opens: the files when it has
 * none attached, and the text when the draft was typed in an earlier part and the box
 * is empty (the shell keeps the text of the same part itself).
 * @param {{ chatId: string, part: string, text: string, attached: number }} where
 * @param {Storage} [storage]
 * @returns {{ text: string, files: readonly { kind: string, file: File }[], from: string | undefined }}
 */
export function takeDraft({ chatId, part, text, attached }, storage = globalThis.localStorage) {
  const kept = keptFiles.get(chatId)
  const files = attached === 0 && kept !== undefined ? kept.files : NO_FILES
  const entry = syncStoredDraft(chatId, storage)?.entry
  const carried = textEntry(entry) && entry.part !== part && text.trim() === '' ? entry.text : ''
  return { text: carried, files, from: files.length > 0 ? kept.part : (carried === '' ? undefined : entry.part) }
}

/**
 * Forget the drafts of chats that were deleted, so a deleted Bot's text does not stay
 * in browser storage. Only the chats named go: the storage is shared by every team this
 * browser has opened (another data location of the desktop app, another DSH), whose
 * chats this roster does not list.
 * @param {readonly string[]} gone
 * @param {Storage} [storage]
 */
export function pruneDrafts(gone, storage = globalThis.localStorage) {
  if (gone.length === 0) return
  for (const chatId of gone) {
    keptFiles.delete(chatId)
    unpersistedTextDrafts.delete(chatId)
    pendingConditionalClears.delete(chatId)
    const prefix = `${chatId}:`
    for (const key of sentTexts.keys()) if (key.startsWith(prefix)) sentTexts.delete(key)
  }
  const entry = entryFor(storage, { sync: true })
  for (const chatId of gone) {
    entry.pendingRetries.delete(chatId)
    entry.dirtyBaselines.delete(chatId)
    entry.dirtyEditId.delete(chatId)
  }
  const texts = entry.texts
  const listed = gone.filter(chatId => texts[chatId] !== undefined || readDraftSlot(storage, chatId) !== null)
  if (listed.length === 0) return
  for (const chatId of listed) {
    delete texts[chatId]
    entry.dirtyKeys.add(chatId)
  }
  writeEntry(storage, entry, { skipDeleteCheck: true, purgeSlots: true })
}

/** Test seam: start from an empty page. */
export function forgetKeptFiles() {
  keptFiles.clear()
  unpersistedTextDrafts.clear()
  pendingConditionalClears.clear()
  sentTexts.clear()
}
