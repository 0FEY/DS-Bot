import assert from 'node:assert/strict'
import { test } from 'node:test'
import { orderConversations } from '../../../ds-bot/src/shared/conversation-order.js'

test('mobile drawer sorts pinned chats first and uses creation time for an empty chat', () => {
  const entries = [
    { kind: 'bot', item: { id: 'empty', lastAt: 0, createdAt: 300 } },
    { kind: 'room', item: { id: 'untimed', lastAt: Number.NaN } },
    { kind: 'room', item: { id: 'active', lastAt: 600, createdAt: 100 } },
    { kind: 'bot', item: { id: 'pinned', createdAt: 10, pinned: true } },
    { kind: 'bot', item: { id: 'tied', lastAt: 300 } },
  ]
  const ordered = orderConversations(entries, entry => entry.item.lastAt)
  assert.deepEqual(ordered.map(entry => entry.item.id), ['pinned', 'active', 'empty', 'tied', 'untimed'])
})
