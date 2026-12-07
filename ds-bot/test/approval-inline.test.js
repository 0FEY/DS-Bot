import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalCardKey, matchCallApprovals } from '../src/client/approval-match.js'
import { approvalQuestionTitle } from '../src/client/approval-card.js'

test('approvalQuestionTitle produces natural question copy for shell, file, and generic tools', () => {
  assert.equal(approvalQuestionTitle({ tool: 'bash' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalQuestionTitle({ tool: 'pwsh' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalQuestionTitle({ tool: 'bash' }, ''), 'Allow running this command?')
  assert.equal(approvalQuestionTitle({ tool: 'write' }, 'Chief'), 'Allow Chief to edit this file?')
  assert.equal(approvalQuestionTitle({ tool: 'edit' }, ''), 'Allow editing this file?')
  assert.equal(approvalQuestionTitle({ tool: 'apply_patch' }, 'Writer'), 'Allow Writer to edit this file?')
  assert.equal(approvalQuestionTitle({ tool: 'browser' }, 'Chief'), 'Allow Chief to use browser?')
  assert.equal(approvalQuestionTitle({ tool: 'browser' }, ''), 'Allow using browser?')
  assert.equal(approvalQuestionTitle({}, 'Chief'), 'Allow Chief to continue?')
  assert.equal(approvalQuestionTitle({}, ''), 'Waiting for approval')
})

test('matchCallApprovals scopes by callId, ownership, and callTurn without colliding across reused callIds', () => {
  const approvals = [
    { id: 'ap-1', botId: 'b1', sessionId: 'b1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-2', botId: 'b1', sessionId: 'b1', callId: 'call_0', callTurn: 5, tool: 'write', answerable: true },
    { id: 'ap-group', botId: 'b1', sessionId: 'g1', roomId: 'r1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-task', botId: 'b1', sessionId: 't1', taskId: 'k1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-classic', sessionId: 'c1', callId: 'call_c1', callTurn: 2, tool: 'bash', answerable: true },
    { id: 'ap-noturn', botId: 'b1', sessionId: 'b1', callId: 'call_legacy', tool: 'bash', answerable: true },
  ]

  // Matches the exact turn (5) and returns both approvals on that call.
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0', turn: 5 }).map(e => e.id),
    ['ap-1', 'ap-2'],
  )

  // Earlier turn reusing the same call_0 does NOT receive turn 5's approvals.
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0', turn: 2 }),
    [],
  )

  // Missing turn on either side safely falls back to callId matching.
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_legacy', turn: 3 }).map(e => e.id),
    ['ap-noturn'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0' }).map(e => e.id),
    ['ap-1', 'ap-2'],
  )

  // Classic mode matches by sessionId without botId.
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'c1', callId: 'call_c1', turn: 2 }).map(e => e.id),
    ['ap-classic'],
  )
  assert.equal(approvalCardKey('ap-1'), 'approval:ap-1')
})
