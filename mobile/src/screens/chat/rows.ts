import type { ChatItem } from './items.tsx'
import type { Photo } from './composer.tsx'

// Row keys that stay the same when older pages load above or new rows arrive below,
// so the list moves rows instead of rebuilding them. A row is named by its sequence
// number or time; rows that share one are told apart by their order.
export function keysOf(items: ChatItem[]): string[] {
  const seen = new Map<string, number>()
  return items.map(item => {
    const base = item.localId !== undefined
      ? `local-${item.localId}`
      : item.kind === 'view' && (item.id !== undefined || item.callId !== undefined)
        ? `view-${item.id ?? item.callId}`
        : `${item.kind}-${item.seq ?? item.time ?? (item.kind === 'steps' ? `t${item.turn ?? ''}` : '')}`
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}#${count}`
  })
}

type Head = string | number | null | undefined
interface OutboxWindow { head: Head; read: number; beforeSeq?: number }

export function outboxWindow(head: Head, read: number, cursor: unknown): OutboxWindow {
  const beforeSeq = typeof cursor === 'object' && cursor !== null && 'beforeSeq' in cursor ? cursor.beforeSeq : undefined
  return { head, read, beforeSeq: typeof beforeSeq === 'number' ? beforeSeq : undefined }
}

// Unlike list keys, an echo's identity includes the part that owns its sequence.
// Room ledger rows supply their own session and carry the sequence in id.
function userRows(items: ChatItem[], head: Head) {
  const rows: { item: ChatItem; key: string }[] = []
  const counts = new Map<string, number>()
  for (const item of items) {
    if (item.kind !== 'user' || item.via) continue
    const base = JSON.stringify([item.sessionId ?? head, item.seq ?? item.id ?? item.time])
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    rows.push({ item, key: count === 0 ? base : `${base}#${count}` })
  }
  return rows
}

function journalSeq(item: ChatItem, head: Head) {
  if (item.seq !== undefined) return item.seq
  // Only room user rows use a journal sequence as their display id.
  return typeof head === 'number' && item.kind === 'user' ? Number(item.id) : NaN
}

export function sendBaseline(items: ChatItem[], window: OutboxWindow) {
  let lastSeq = window.beforeSeq ?? -1
  for (const item of items) {
    const seq = journalSeq(item, window.head)
    if (Number.isSafeInteger(seq)) lastSeq = Math.max(lastSeq, seq)
  }
  const known = new Set(userRows(items, window.head).map(row => row.key))
  return { head: window.head, read: window.read, lastSeq, known }
}

export interface Outgoing {
  item: ChatItem
  photos: Photo[]
  sessionId: string
  agentId?: string
  attempt?: ReturnType<typeof sendBaseline>
  confirmedAfter?: number
}

function sameMessage(item: ChatItem, sent: ChatItem): boolean {
  return (item.text ?? '').trim() === (sent.text ?? '').trim()
    && (item.imageRefs?.length ?? item.images ?? 0) === (sent.localImages?.length ?? 0)
}

export function reconcileOutbox(pending: Outgoing[], items: ChatItem[], window: OutboxWindow): Outgoing[] {
  const rows = userRows(items, window.head)
  const remaining = new Set(pending)
  for (const { item, key } of rows) {
    const seq = journalSeq(item, window.head)
    let match: Outgoing | undefined
    for (const entry of remaining) {
      const from = entry.attempt
      if (from === undefined || from.known.has(key) || !sameMessage(item, entry.item)) continue
      // Within a part, the journal order also covers older rows sliding back
      // into view and newer rows returned by a read already in flight.
      const comparable = window.head === from.head && Number.isSafeInteger(seq)
      if (comparable ? seq <= from.lastSeq : window.read <= from.read) continue
      match ??= entry
      // Prefer a live send. A failed one can still echo if only its acknowledgment was lost.
      if (entry.item.local !== 'failed') { match = entry; break }
    }
    if (match !== undefined) remaining.delete(match)
  }
  for (const entry of remaining) {
    const from = entry.attempt
    if (from === undefined || entry.confirmedAfter === undefined || window.read <= entry.confirmedAfter) continue
    // The host saved the send, and a subsequent read has moved past its window.
    const rolled = window.head !== undefined && from.head !== undefined && window.head !== from.head
    if (rolled || (window.head === from.head && window.beforeSeq !== undefined && window.beforeSeq > from.lastSeq)) remaining.delete(entry)
  }
  if (remaining.size === pending.length) return pending
  const keys = rows.map(row => row.key)
  return Array.from(remaining, entry => entry.attempt === undefined ? entry : {
    ...entry, attempt: { ...entry.attempt, known: new Set([...entry.attempt.known, ...keys]) },
  })
}
