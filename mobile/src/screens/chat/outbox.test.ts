import assert from 'node:assert/strict'
import { test } from 'node:test'
import { outboxWindow, reconcileOutbox, sendBaseline, type Outgoing } from './rows.ts'
import type { ChatItem } from './items.tsx'

const initial = outboxWindow('part', 1, null)
const latest = outboxWindow('part', 2, null)
const outgoing = (id: string, before?: ChatItem[], from = initial): Outgoing => ({
  item: { kind: 'user', text: 'checking', localId: id, local: 'sending' }, photos: [], sessionId: 'bot-session',
  attempt: before === undefined ? undefined : sendBaseline(before, from),
})
const echo = (seq: number): ChatItem => ({ kind: 'user', text: ' checking ', seq })

test('a new host echo replaces the local send even while its acknowledgment is pending', () => {
  const pending = [outgoing('first', [echo(1)])]
  assert.equal(reconcileOutbox(pending, [echo(1)], latest), pending)
  assert.deepEqual(reconcileOutbox(pending, [echo(1), echo(2)], latest), [])
})

test('two identical sends consume distinct host rows across repeated polls', () => {
  const pending = [outgoing('first', []), outgoing('second', [])]
  const remaining = reconcileOutbox(pending, [echo(1)], latest)
  assert.deepEqual(remaining.map(o => o.item.localId), ['second'])
  assert.equal(reconcileOutbox(remaining, [echo(1)], latest), remaining)
  assert.deepEqual(reconcileOutbox(remaining, [echo(1), echo(2)], latest), [])
  assert.deepEqual(reconcileOutbox(pending, [echo(1), echo(2)], latest), [])
})

test('unsubmitted uploads, assistant replies and different attachment counts do not consume a send', () => {
  const upload = outgoing('upload')
  const photo = outgoing('photo', [])
  photo.item.localImages = ['test-photo']
  const pending = [upload, photo]
  assert.equal(reconcileOutbox(pending, [echo(1), { ...echo(2), kind: 'bot', images: 1 }], latest), pending)
  assert.deepEqual(reconcileOutbox(pending, [{ ...echo(3), images: 1 }], latest), [upload])
})

test('a failed send stays available for retry when another send has the same text', () => {
  const failed = outgoing('first', [])
  failed.item.local = 'failed'
  const sending = outgoing('second', [])
  const remaining = reconcileOutbox([failed, sending], [echo(1)], latest)
  assert.deepEqual(remaining.map(o => o.item.localId), ['first'])
  const retry = [{ ...remaining[0], item: { ...remaining[0].item, local: 'sending' as const } }]
  assert.equal(reconcileOutbox(retry, [echo(1)], latest), retry)
  assert.deepEqual(reconcileOutbox(retry, [echo(1), echo(2)], latest), [])
})

test('a matching message relayed from another channel cannot confirm a phone send', () => {
  const pending = [outgoing('first', [])]
  assert.equal(reconcileOutbox(pending, [{ ...echo(1), via: 'slack' }], latest), pending)
})

test('a host echo still settles a send whose acknowledgment was lost', () => {
  const failed = outgoing('first', [])
  failed.item.local = 'failed'
  assert.deepEqual(reconcileOutbox([failed], [echo(1)], latest), [])
})

test('a new part can echo the same sequence number as the previous part', () => {
  const pending = [outgoing('first', [echo(1)], outboxWindow('old', 1, null))]
  assert.deepEqual(reconcileOutbox(pending, [echo(1)], { head: 'new', read: 2 }), [])
  const room = [outgoing('room', [{ ...echo(1), sessionId: 'room-part-1' }], outboxWindow(1, 1, null))]
  const nextPart = outboxWindow(2, 2, { part: 1 })
  assert.equal(reconcileOutbox(room, [{ ...echo(1), sessionId: 'room-part-1' }], nextPart), room)
  assert.deepEqual(reconcileOutbox(room, [{ ...echo(1), sessionId: 'room-part-2' }], nextPart), [])
})

test('display ids do not advance a journal sequence; room user ids do', () => {
  const card: ChatItem = { kind: 'view', id: '999', title: 'Vote' }
  assert.deepEqual(reconcileOutbox([outgoing('first', [card])], [echo(0)], latest), [])
  const from = outboxWindow(0, 1, null)
  const roomUser: ChatItem = { kind: 'user', id: '4', text: 'checking', sessionId: 'room-part' }
  const pending = [outgoing('room', [roomUser], from)]
  assert.equal(reconcileOutbox(pending, [{ ...roomUser, id: '3' }], { ...from, read: 2 }), pending)
  assert.deepEqual(reconcileOutbox(pending, [{ ...roomUser, id: '5' }], from), [])
})

test('a stale page cannot take a failed retry or match a send before dispatch', () => {
  const failed = outgoing('retry', [echo(11)], outboxWindow('part', 3, null))
  failed.item.local = 'failed'
  const pending = [failed]
  assert.equal(reconcileOutbox(pending, [echo(7)], { head: 'part', read: 2 }), pending)
  assert.equal(reconcileOutbox(pending, [echo(11)], { head: 'part', read: 4 }), pending)
  assert.equal(reconcileOutbox(pending, [echo(7)], { head: 'part', read: 4 }), pending)
  assert.equal(reconcileOutbox(pending, [echo(12)], { head: 'other', read: 2 }), pending)
  assert.deepEqual(reconcileOutbox(pending, [echo(12)], { head: 'part', read: 2 }), [])
  const unsent = [outgoing('before-dispatch')]
  unsent[0].item.local = 'failed'
  assert.equal(reconcileOutbox(unsent, [echo(11)], { head: 'part', read: 4 }), unsent)
})

test('an old row sliding back into the page cannot settle a second identical send', () => {
  const old = { ...echo(1), time: 1001, seq: undefined }
  const first = outgoing('first', [old])
  const second = outgoing('second', [old])
  const remaining = reconcileOutbox([first, second], [echo(2)], latest)
  assert.deepEqual(remaining.map(entry => entry.item.localId), ['second'])
  assert.equal(reconcileOutbox(remaining, [old, echo(2)], latest), remaining)
  assert.deepEqual(reconcileOutbox(remaining, [old, echo(2), echo(3)], latest), [])
})

test('only a confirmed send retires when a later read has paged past the sending window', () => {
  const sent = outgoing('sent', [echo(4)], outboxWindow('part', 2, null))
  const pending = [sent]
  const later: ChatItem[] = [{ kind: 'bot', seq: 95, text: 'many tool calls later' }]
  const window = outboxWindow('part', 6, { part: 0, beforeSeq: 80 })
  assert.equal(reconcileOutbox(pending, later, window), pending)
  sent.confirmedAfter = 5
  assert.equal(reconcileOutbox(pending, later, { ...window, read: 5 }), pending)
  assert.equal(reconcileOutbox(pending, later, { ...window, beforeSeq: 2 }), pending)
  assert.deepEqual(reconcileOutbox(pending, later, window), [])
  assert.deepEqual(reconcileOutbox(pending, [], outboxWindow('next-part', 6, null)), [])
})
