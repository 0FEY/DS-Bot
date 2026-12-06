import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Bot, Room } from '../connection.ts'
import { setLang } from '../ui/i18n.ts'
import { bannerNotice, dismissNotice, noticeAccessibilityLabel, noticeSender, noticeTarget } from './notice-banner.ts'

setLang('en')

const bots: Bot[] = [
  { id: 'b1', name: 'Chief', sessionId: 's1' },
  { id: 'b2', name: 'Coder', sessionId: 's2' },
]
const rooms: Room[] = [{ id: 'r1', name: 'Group', members: ['b1', 'b2'] }]

test('a room notice opens the room and a bot notice opens the bot; one without either is dropped', () => {
  assert.deepEqual(noticeTarget({ kind: 'message', botId: 'b1', roomId: 'r1' }), { kind: 'room', id: 'r1' })
  assert.deepEqual(noticeTarget({ kind: 'message', botId: 'b1', roomId: null }), { kind: 'bot', id: 'b1' })
  assert.deepEqual(noticeTarget({ kind: 'message', botId: 'b1', roomId: '' }), { kind: 'bot', id: 'b1' })
  assert.equal(noticeTarget({ kind: 'message' }), null)
  assert.equal(bannerNotice({ kind: 'message', roomId: '' }, 1), null)
})

test('the banner keeps the entry and the structured copy instead of one joined text', () => {
  const entry = { kind: 'message', botId: 'b2', name: 'Coder', roomId: 'r1', title: 'Group', text: 'Tests pass' }
  const notice = bannerNotice(entry, 7)
  assert.ok(notice)
  assert.equal(notice.entry, entry)
  assert.equal(notice.seq, 7)
  assert.deepEqual(notice.copy, { title: 'Group · Coder', body: 'Tests pass' })
  assert.deepEqual(notice.target, { kind: 'room', id: 'r1' })
})

test('the banner shows the preview text; a notice without text gets the stock line', () => {
  assert.deepEqual(bannerNotice({ kind: 'message', botId: 'b1', name: 'Chief', text: 'Secret plan' }, 1)?.copy, { title: 'Chief', body: 'Secret plan' })
  assert.deepEqual(bannerNotice({ kind: 'message', botId: 'b1', name: 'Chief' }, 1)?.copy, { title: 'Chief', body: 'New reply' })
  assert.equal(bannerNotice({ kind: 'done', botId: 'b1' }, 1)?.copy.title, 'DS Bot')
})

test('the sender is found by botId, also in a group', () => {
  const direct = bannerNotice({ kind: 'message', botId: 'b1' }, 1)!
  assert.deepEqual(noticeSender(direct, bots, rooms), { kind: 'bot', bot: bots[0] })
  const inGroup = bannerNotice({ kind: 'group', botId: 'b2', roomId: 'r1' }, 2)!
  assert.deepEqual(noticeSender(inGroup, bots, rooms), { kind: 'bot', bot: bots[1] })
})

test('a sender the team lacks falls back to the group avatar, then to an empty seat', () => {
  const group = bannerNotice({ kind: 'group', botId: 'gone', roomId: 'r1' }, 1)!
  assert.deepEqual(noticeSender(group, bots, rooms), { kind: 'room', room: rooms[0] })
  const noBot = bannerNotice({ kind: 'group', roomId: 'r1' }, 2)!
  assert.deepEqual(noticeSender(noBot, bots, rooms), { kind: 'room', room: rooms[0] })
  const missingRoom = bannerNotice({ kind: 'group', botId: 'gone', roomId: 'r9' }, 3)!
  assert.deepEqual(noticeSender(missingRoom, bots, rooms), { kind: 'none' })
  const missingBot = bannerNotice({ kind: 'message', botId: 'gone' }, 4)!
  assert.deepEqual(noticeSender(missingBot, [], []), { kind: 'none' })
})

test('the accessibility label joins title and body once', () => {
  assert.equal(noticeAccessibilityLabel({ title: 'Chief', body: 'Tests pass' }), 'Chief. Tests pass')
  assert.equal(noticeAccessibilityLabel({ title: 'Chief', body: '  ' }), 'Chief')
  assert.equal(noticeAccessibilityLabel({ title: '', body: 'Tests pass' }), 'Tests pass')
})

test('an older timer does not dismiss a newer notice', () => {
  const first = bannerNotice({ kind: 'message', botId: 'b1' }, 1)!
  const second = bannerNotice({ kind: 'message', botId: 'b2' }, 2)!
  assert.equal(dismissNotice(second, 1), second)
  assert.equal(dismissNotice(first, 1), null)
  assert.equal(dismissNotice(null, 1), null)
})
