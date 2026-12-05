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

export interface Outgoing {
  item: ChatItem
  photos: Photo[]
  sessionId: string
  agentId?: string
  known?: Set<string>
}

function sameMessage(item: ChatItem, sent: ChatItem): boolean {
  return (item.text ?? '').trim() === (sent.text ?? '').trim()
    && (item.imageRefs?.length ?? item.images ?? 0) === (sent.localImages?.length ?? 0)
}

export function reconcileOutbox(pending: Outgoing[], items: ChatItem[]): Outgoing[] {
  const keys = keysOf(items)
  const remaining = new Set(pending)
  for (const [index, item] of items.entries()) {
    if (item.kind !== 'user' || item.via) continue
    let match: Outgoing | undefined
    for (const entry of remaining) {
      if (entry.known === undefined || entry.known.has(keys[index]) || !sameMessage(item, entry.item)) continue
      match ??= entry
      // Prefer a live send. A failed one can still echo if only its acknowledgment was lost.
      if (entry.item.local !== 'failed') { match = entry; break }
    }
    if (match !== undefined) remaining.delete(match)
  }
  if (remaining.size === pending.length) return pending
  // Every eligible entry has now seen this page. Keep it as the baseline so
  // a repeated poll cannot use the same echo twice, even across renders.
  const known = new Set(keys)
  return Array.from(remaining, entry => entry.known === undefined ? entry : { ...entry, known })
}
