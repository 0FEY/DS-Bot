import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canCarryBackfilledRoomHistory, createChatCache, createChatHistory, refreshChatHistory, roomHeadPart } from './chat-cache.ts'
import { memorySummaryText } from './memory.ts'

test('chat cache ignores stale page writes whose ownerKey does not match the active chatKey', () => {
  const cache = createChatCache<{ sessionId: string; items: string[] }, string>(4)
  assert.equal(cache.keep('host:bot:b1', 'host:bot:b1', { page: { sessionId: 's1', items: ['from b1'] }, older: [], cursor: null }), true)
  assert.equal(cache.keep('host:bot:b2', 'host:bot:b2', { page: { sessionId: 's2', items: ['from b2'] }, older: [], cursor: null }), true)

  // Switching Chat route params in place renders once with chatKey=b2 before b1's state resets.
  assert.equal(cache.keep('host:bot:b2', 'host:bot:b1', { page: { sessionId: 's1', items: ['from b1'] }, older: [], cursor: null }), false)
  assert.deepEqual(cache.get('host:bot:b2')?.page.items, ['from b2'])
})

test('chat cache evicts least-recently-used entries past the limit', () => {
  const cache = createChatCache<string, string>(2)
  cache.keep('a', 'a', { page: '1', older: [], cursor: null })
  cache.keep('b', 'b', { page: '2', older: [], cursor: null })
  cache.keep('a', 'a', { page: '1-fresh', older: [], cursor: null })
  cache.keep('c', 'c', { page: '3', older: [], cursor: null })
  assert.equal(cache.has('b'), false)
  assert.equal(cache.get('a')?.page, '1-fresh')
  assert.equal(cache.get('c')?.page, '3')
})

test('room rollover makes history reachable after an exhausted first part', () => {
  const first = createChatHistory(null, roomHeadPart(null))
  const cursor = { part: 0 }
  const rolled = refreshChatHistory(first, cursor, roomHeadPart(cursor))
  assert.notEqual(rolled, first)
  assert.deepEqual(rolled, { cursor, head: 1, loading: false })
})

test('room refresh preserves paging progress within a part but replaces it on rollover', () => {
  const start = { part: 0 }
  const history = createChatHistory(null, roomHeadPart(start))
  const samePart = { part: 1, beforeSeq: 80 }
  assert.equal(refreshChatHistory(history, samePart, roomHeadPart(samePart)), history)
  assert.equal(history.cursor, null)

  history.cursor = start
  history.loading = true
  const newerPart = { part: 1 }
  const rolled = refreshChatHistory(history, newerPart, roomHeadPart(newerPart))
  assert.notEqual(rolled, history)
  assert.deepEqual(rolled, { cursor: newerPart, head: 2, loading: false })
})

test('bot handoff replaces an exhausted cursor with the previous-part cursor', () => {
  const first = createChatHistory(null, 'session-1')
  const previousPart = { part: 0 }
  const rolled = refreshChatHistory(first, previousPart, 'session-2')
  assert.notEqual(rolled, first)
  assert.equal(rolled.cursor, previousPart)

  rolled.cursor = null
  assert.equal(refreshChatHistory(rolled, previousPart, 'session-2'), rolled)
  assert.equal(rolled.cursor, null)
})

test('canCarryBackfilledRoomHistory keeps archived items visible when first message lands in the same empty head part', () => {
  const backfilled = {
    items: ['part-0-a', 'part-0-b'],
    cursor: null,
    tip: { part: 1, sessionId: 'room-p2' },
  }
  const firstInHead = {
    items: ['part-1-a'],
    cursor: { part: 0 },
    tip: { part: 1, sessionId: 'room-p2' },
  }
  assert.equal(canCarryBackfilledRoomHistory(backfilled, firstInHead), true)

  // Also carries when multiple archived empty parts sat between part 0 and the already-active head part 2.
  const multiBackfilled = {
    items: ['part-0-tail'],
    cursor: { part: 0, beforeSeq: 40 },
    tip: { part: 2, sessionId: 'room-p3' },
  }
  const firstInPart2 = {
    items: ['part-2-a'],
    cursor: { part: 1 },
    tip: { part: 2, sessionId: 'room-p3' },
  }
  assert.equal(canCarryBackfilledRoomHistory(multiBackfilled, firstInPart2), true)

  // Rejects when head part already wrapped past one page (beforeSeq present), or rolled again, or sessionId differs.
  assert.equal(canCarryBackfilledRoomHistory(backfilled, { ...firstInHead, cursor: { part: 1, beforeSeq: 5 } }), false)
  assert.equal(canCarryBackfilledRoomHistory(backfilled, { items: ['part-2-a'], cursor: { part: 1 }, tip: { part: 2, sessionId: 'room-p3' } }), false)
  assert.equal(canCarryBackfilledRoomHistory(backfilled, { ...firstInHead, tip: { part: 1, sessionId: 'room-other' } }), false)
  // Rejects normal live part-0 -> part-1 rollover where prev was still live (`tip.part === 0`), so late part-0 rows are never skipped.
  assert.equal(canCarryBackfilledRoomHistory({ items: ['part-0-a'], cursor: null, tip: { part: 0, sessionId: 'room-p1' } }, firstInHead), false)
  // Rejects older hosts omitting tip or empty pages.
  assert.equal(canCarryBackfilledRoomHistory({ items: ['part-0-a'], cursor: null }, firstInHead), false)
  assert.equal(canCarryBackfilledRoomHistory({ ...backfilled, items: [] }, firstInHead), false)
  assert.equal(canCarryBackfilledRoomHistory(backfilled, { ...firstInHead, items: [] }), false)
})

test('memorySummaryText extracts string text from real host { text, at } summary objects', () => {
  // Real memory.js memoryView contract: summary is { text: saved.text, at: saved.at } | null
  const hostResponse = {
    botId: 's1',
    entries: [{ scope: 'own', topic: '沟通', text: '先说结论', id: 'e1', added: '2026-11-12', by: null, source: 'memory panel', until: null, pinned: false, expired: false }],
    summary: { text: 'Chief 负责团队排期与把关。', at: 1794467100000 },
    fresh: true,
    summarizing: false,
    error: null,
  }
  assert.equal(memorySummaryText(hostResponse.summary), 'Chief 负责团队排期与把关。')
  assert.equal(memorySummaryText(null), null)
  assert.equal(memorySummaryText(undefined), null)
  assert.equal(memorySummaryText({ text: '   ', at: 1 }), null)
  assert.equal(memorySummaryText('Plain string fixture'), 'Plain string fixture')
})
