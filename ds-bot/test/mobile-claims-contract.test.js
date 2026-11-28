import assert from 'node:assert/strict'
import { test } from 'node:test'
import { roomItems } from '../src/host/mobile.js'

test('W6 PR D host-to-UI contract: roomItems preserves claims and changes on both group_relay replies and direct group posts', () => {
  const claim = { kind: 'file', path: 'report.md' }
  const changes = { files: [{ path: 'src/index.js', added: 5, removed: 2 }] }
  const events = [
    { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, time: 101, data: { callId: 'call-r1', name: 'group_relay' } },
    {
      type: 'tool/result',
      seq: 3,
      time: 102,
      data: {
        message: {
          toolCallId: 'call-r1',
          content: [{
            type: 'text',
            text: JSON.stringify({
              replies: [{
                botId: 'b2',
                name: 'Writer',
                color: 'blue',
                text: 'Finished the report.',
                time: 102,
                claims: [claim],
                changes,
              }],
            }),
          }],
        },
      },
    },
    {
      type: 'user/message',
      seq: 4,
      time: 200,
      data: {
        source: {
          kind: 'bot',
          role: 'post',
          senderSessionId: 'b2',
          senderName: 'Writer',
          claims: [claim],
          changes,
        },
        content: [{ type: 'text', text: '[Group post from Writer]\nStandalone post' }],
      },
    },
  ]

  const { items } = roomItems(events)
  assert.equal(items.length, 2)
  assert.equal(items[0].kind, 'bot')
  assert.deepEqual(items[0].claims, [claim])
  assert.deepEqual(items[0].changes, changes)
  assert.equal(items[1].kind, 'bot')
  assert.deepEqual(items[1].claims, [claim])
  assert.deepEqual(items[1].changes, changes)
})
