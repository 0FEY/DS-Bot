import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keysOf, reconcileOutbox, type Outgoing } from './rows.ts'
import type { ChatItem } from './items.tsx'

const outgoing = (id: string, known?: Set<string>): Outgoing => ({
  item: { kind: 'user', text: 'checking', localId: id, local: 'sending' }, photos: [], sessionId: 'bot-session', known,
})
const echo = (seq: number): ChatItem => ({ kind: 'user', text: ' checking ', seq })

test('a new host echo replaces the local send even while its acknowledgment is pending', () => {
  const pending = [outgoing('first', new Set(keysOf([echo(1)])))]
  assert.equal(reconcileOutbox(pending, [echo(1)]), pending)
  assert.deepEqual(reconcileOutbox(pending, [echo(1), echo(2)]), [])
})

test('two identical sends consume distinct host rows across repeated polls', () => {
  const pending = [outgoing('first', new Set()), outgoing('second', new Set())]
  const remaining = reconcileOutbox(pending, [echo(1)])
  assert.deepEqual(remaining.map(o => o.item.localId), ['second'])
  assert.equal(reconcileOutbox(remaining, [echo(1)]), remaining)
  assert.deepEqual(reconcileOutbox(remaining, [echo(1), echo(2)]), [])
  assert.deepEqual(reconcileOutbox(pending, [echo(1), echo(2)]), [])
})

test('unsubmitted uploads, assistant replies and different attachment counts do not consume a send', () => {
  const upload = outgoing('upload')
  const photo = outgoing('photo', new Set())
  photo.item.localImages = ['test-photo']
  const pending = [upload, photo]
  assert.equal(reconcileOutbox(pending, [echo(1), { ...echo(2), kind: 'bot', images: 1 }]), pending)
  assert.deepEqual(reconcileOutbox(pending, [{ ...echo(3), images: 1 }]), [upload])
})

test('a failed send stays available for retry when another send has the same text', () => {
  const failed = outgoing('first', new Set())
  failed.item.local = 'failed'
  const sending = outgoing('second', new Set())
  const remaining = reconcileOutbox([failed, sending], [echo(1)])
  assert.deepEqual(remaining.map(o => o.item.localId), ['first'])
  const retry = [{ ...remaining[0], item: { ...remaining[0].item, local: 'sending' as const } }]
  assert.equal(reconcileOutbox(retry, [echo(1)]), retry)
  assert.deepEqual(reconcileOutbox(retry, [echo(1), echo(2)]), [])
})

test('a matching message relayed from another channel cannot confirm a phone send', () => {
  const pending = [outgoing('first', new Set())]
  assert.equal(reconcileOutbox(pending, [{ ...echo(1), via: 'slack' }]), pending)
})

test('a host echo still settles a send whose acknowledgment was lost', () => {
  const failed = outgoing('first', new Set())
  failed.item.local = 'failed'
  assert.deepEqual(reconcileOutbox([failed], [echo(1)]), [])
})
