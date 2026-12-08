// In-memory LRU cache of the latest page per chat (`<computer>:<kind>:<id>`), so
// returning to a Bot or group shows its messages on the first frame while a fresh
// read brings anything new. Each write carries the key that loaded the page so an
// in-place route param switch can never overwrite the next chat's cache with the
// previous chat's items.
export interface CachedChatEntry<P, I> {
  page: P
  older: I[]
  cursor: unknown
}

export function roomHeadPart(cursor: unknown): number | undefined {
  if (cursor === null) return 0
  if (typeof cursor !== 'object' || cursor === null || !('part' in cursor)
    || typeof cursor.part !== 'number' || !Number.isInteger(cursor.part)) return undefined
  // A beforeSeq cursor continues inside the head part; a bare part starts the previous one.
  return 'beforeSeq' in cursor && typeof cursor.beforeSeq === 'number' && Number.isInteger(cursor.beforeSeq)
    ? cursor.part : cursor.part + 1
}

type HistoryHead = number | string | null | undefined

export function createChatHistory(cursor: unknown, head: HistoryHead) {
  return { cursor, head, loading: false }
}

export function refreshChatHistory(history: ReturnType<typeof createChatHistory>, cursor: unknown, head: HistoryHead) {
  if (history.head !== undefined && head !== undefined && history.head !== head) return createChatHistory(cursor, head)
  history.head = head
  if (history.cursor === undefined) history.cursor = cursor
  return history
}

export interface RoomBackfillPage<I = unknown> {
  items: I[]
  cursor: unknown
  tip?: { part?: number; sessionId?: string }
}

// When `room-chat` walks backward across an empty newest part (`tip.part`) to show an
// archived earlier part (`roomHeadPart(cursor) < tip.part`), that archived part is immutable.
// When the first message(s) arrive in that exact same newest part (a bare previous-part cursor
// without `beforeSeq`), carry the already-displayed archived items into `older` so they stay
// visible instead of collapsing behind "Load earlier".
export function canCarryBackfilledRoomHistory<I>(
  prev: RoomBackfillPage<I> | null | undefined,
  next: RoomBackfillPage<I>,
): boolean {
  if (!prev || prev.items.length === 0 || next.items.length === 0) return false
  if (typeof next.cursor !== 'object' || next.cursor === null || !('part' in next.cursor)) return false
  const nextCursor = next.cursor as { part?: unknown; beforeSeq?: unknown }
  if (typeof nextCursor.part !== 'number' || !Number.isInteger(nextCursor.part)) return false
  if (nextCursor.beforeSeq !== undefined) return false
  const nextHead = nextCursor.part + 1
  if (prev.tip?.part !== nextHead || next.tip?.part !== nextHead) return false
  if (typeof prev.tip?.sessionId !== 'string' || prev.tip.sessionId === '' || prev.tip.sessionId !== next.tip?.sessionId) {
    return false
  }
  const prevHead = roomHeadPart(prev.cursor)
  return prevHead !== undefined && prevHead <= nextCursor.part
}

export function createChatCache<P, I>(limit = 16) {
  const map = new Map<string, CachedChatEntry<P, I>>()
  return {
    get: (key: string) => map.get(key),
    has: (key: string) => map.has(key),
    keep(chatKey: string, ownerKey: string, entry: CachedChatEntry<P, I>) {
      if (chatKey === '' || ownerKey !== chatKey) return false
      map.delete(chatKey)
      map.set(chatKey, entry)
      if (map.size > limit) map.delete(map.keys().next().value as string)
      return true
    },
    size: () => map.size,
    clear: () => map.clear(),
  }
}
