import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

function makeDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-held-waits-'))
  const db = openCoordinationDb({ path: join(dir, 'coordination.sqlite') })
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return db
}

async function startHost(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-held-waits-host-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Assistant', sessionId: 'b', createdAt: 2 },
      c: { id: 'c', name: 'Reviewer', role: 'Ops', sessionId: 'c', createdAt: 3 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined, deriveMessages: () => [] },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  ctx.get = key => (key === 'agents' ? agents : undefined)
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  return { rt, agents, agentOf }
}

test('held child wait (paused / needs_verification) does not starve sibling results on foreground or task works', (t) => {
  const db = makeDb(t)
  for (const heldStatus of ['paused', 'needs_verification']) {
    const botId = heldStatus === 'paused' ? 'a' : 'd'
    const fg = db.ensureForegroundWork({ botId, workId: `fg:${botId}`, logicalAddress: `foreground:${botId}`, sessionId: botId }).work
    const heldChild = db.createWork({ workId: `w-held-${heldStatus}`, workRef: `W1-${heldStatus}`, botId: 'b', kind: 'task', logicalAddress: `task:w-held-${heldStatus}`, parentWorkId: fg.workId }).work
    const okChild = db.createWork({ workId: `w-ok-${heldStatus}`, workRef: `W2-${heldStatus}`, botId: 'c', kind: 'task', logicalAddress: `task:w-ok-${heldStatus}`, parentWorkId: fg.workId }).work

    db.createCall({ callId: `c-held-${heldStatus}`, parentWorkId: fg.workId, childWorkId: heldChild.workId, callerBotId: botId, calleeBotId: 'b', returnAddress: fg.logicalAddress })
    db.createCall({ callId: `c-ok-${heldStatus}`, parentWorkId: fg.workId, childWorkId: okChild.workId, callerBotId: botId, calleeBotId: 'c', returnAddress: fg.logicalAddress })
    db.parkWaiting(fg.workId)
    db.pauseWork(heldChild.workId, { status: heldStatus, reason: 'interrupted_tools' })

    // Sibling result settles while heldChild's required call wait is still open -> parent MUST wake immediately.
    const settled = db.settleWork({ workId: okChild.workId, outcome: 'done', force: true, summary: `Result despite ${heldStatus}` })
    assert.ok(settled.wokenParents.includes(fg.workId), `${heldStatus} child wait must not block sibling result wake`)
    assert.equal(db.getWork(fg.workId).status, 'queued')

    // Mid-turn sibling result arriving while fg is running must also requeue on yieldWork despite heldChild.
    const claim = db.claimReady({ workId: fg.workId })
    assert.equal(claim.unreadMessages[0].bodyPreview, `Result despite ${heldStatus}`)
    const midChild = db.createWork({ workId: `w-mid-${heldStatus}`, botId: 'c', kind: 'task', logicalAddress: `task:w-mid-${heldStatus}`, parentWorkId: fg.workId }).work
    db.createCall({ callId: `c-mid-${heldStatus}`, parentWorkId: fg.workId, childWorkId: midChild.workId, callerBotId: botId, calleeBotId: 'c', returnAddress: fg.logicalAddress })
    db.settleWork({ workId: midChild.workId, outcome: 'done', force: true, summary: 'Mid-turn sibling result' })

    const yielded = db.yieldWork({
      workId: fg.workId,
      claimToken: claim.claimToken,
      ackThroughSeq: claim.claimedInboxSeq,
      expectedRevision: claim.claimedRevision,
      expectedInboxSeq: claim.claimedInboxSeq,
    })
    assert.equal(yielded.conflict, true, `yieldWork must requeue unread sibling result when only ${heldStatus} wait remains`)
    assert.equal(yielded.reason, 'unread_inbox')
    assert.equal(db.getWork(fg.workId).status, 'queued')
  }
})

test('pausing the last live child immediately unblocks a waiting parent holding finished sibling results', (t) => {
  const db = makeDb(t)
  const parent = db.createWork({ workId: 'task:parent-1', botId: 'a', kind: 'task', logicalAddress: 'task:parent-1', status: 'waiting' }).work
  const child1 = db.createWork({ workId: 'task:child-1', botId: 'b', kind: 'task', logicalAddress: 'task:child-1', parentWorkId: parent.workId }).work
  const child2 = db.createWork({ workId: 'task:child-2', botId: 'c', kind: 'task', logicalAddress: 'task:child-2', parentWorkId: parent.workId }).work

  db.createCall({ callId: 'call-1', parentWorkId: parent.workId, childWorkId: child1.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: parent.logicalAddress })
  db.createCall({ callId: 'call-2', parentWorkId: parent.workId, childWorkId: child2.workId, callerBotId: 'a', calleeBotId: 'c', returnAddress: parent.logicalAddress })

  // child1 finishes while child2 is still live -> parent waits as normal fan-out barrier.
  const res1 = db.settleWork({ workId: child1.workId, outcome: 'done', force: true, summary: 'Part 1 done' })
  assert.deepEqual(res1.wokenParents, [])
  assert.equal(db.getWork(parent.workId).status, 'waiting')

  // child2 then pauses for manual verification -> parent is unblocked right away so Part 1 is not stranded.
  const pauseRes = db.pauseWork(child2.workId, { status: 'needs_verification', reason: 'delivery_status_unreadable' })
  assert.ok(pauseRes.wokenParents.includes(parent.workId))
  assert.equal(db.getWork(parent.workId).status, 'queued')
  const claimed = db.claimReady({ workId: parent.workId })
  assert.equal(claimed.unreadMessages.length, 1)
  assert.equal(claimed.unreadMessages[0].bodyPreview, 'Part 1 done')
})

test('sweepStarvedWaitingWorks heals stranded idle children, archives orphaned calls, and wakes parents with results held behind paused waits', (t) => {
  const db = makeDb(t)
  const fg = db.ensureForegroundWork({ botId: 'a', workId: 'fg:a', logicalAddress: 'foreground:a', sessionId: 'a' }).work

  // 1. Delegated child that already ran/consumed input yet fell stranded in `idle`.
  const stranded = db.createWork({ workId: 'task:stranded', workRef: 'W9', botId: 'b', kind: 'task', logicalAddress: 'task:stranded', parentWorkId: fg.workId }).work
  db.createCall({
    callId: 'c-stranded',
    parentWorkId: fg.workId,
    childWorkId: stranded.workId,
    callerBotId: 'a',
    calleeBotId: 'b',
    returnAddress: fg.logicalAddress,
    initialMessage: { bodyPreview: 'Run check' },
  })
  const strandedClaim = db.claimReady({ workId: stranded.workId })
  db.yieldWork({ workId: stranded.workId, claimToken: strandedClaim.claimToken, ackThroughSeq: strandedClaim.claimedInboxSeq, nextStatus: 'idle' })
  db.parkWaiting(fg.workId)

  // 2. Another foreground holding unread result behind a paused child (pre-fix persisted state).
  const fgHeld = db.ensureForegroundWork({ botId: 'c', workId: 'fg:c', logicalAddress: 'foreground:c', sessionId: 'c' }).work
  const pausedChild = db.createWork({ workId: 'task:paused-c', workRef: 'W10', botId: 'b', kind: 'task', logicalAddress: 'task:paused-c', parentWorkId: fgHeld.workId }).work
  db.createCall({ callId: 'c-paused-c', parentWorkId: fgHeld.workId, childWorkId: pausedChild.workId, callerBotId: 'c', calleeBotId: 'b', returnAddress: fgHeld.logicalAddress })
  db.pauseWork(pausedChild.workId, { reason: 'no_progress' })
  db.receiveMessage({ workId: fgHeld.workId, kind: 'result', senderBotId: 'a', bodyPreview: 'Held pre-upgrade result', wake: false })
  db.parkWaiting(fgHeld.workId)

  // 3. Open call whose child is already terminal without settling the call row.
  const parentOrphanCall = db.createWork({ workId: 'task:p-orphan', botId: 'a', kind: 'task', logicalAddress: 'task:p-orphan', status: 'waiting' }).work
  const deadChild = db.createWork({ workId: 'task:dead-c', botId: 'b', kind: 'task', logicalAddress: 'task:dead-c', status: 'idle', parentWorkId: parentOrphanCall.workId }).work
  db.createCall({ callId: 'c-orphan', parentWorkId: parentOrphanCall.workId, childWorkId: deadChild.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: parentOrphanCall.logicalAddress })
  db.settleWork({ workId: deadChild.workId, outcome: 'stopped', force: true, notifyParents: false })

  db.sweepStarvedWaitingWorks()

  assert.equal(db.getWork(stranded.workId).status, 'stopped', 'stranded idle child must settle on startup sweep')
  assert.equal(db.getWork(fg.workId).status, 'queued', 'foreground waiting on stranded child must wake')
  assert.equal(db.getWork(fgHeld.workId).status, 'queued', 'foreground holding unread result behind paused wait must wake on sweep')
  assert.equal(db.getCall('c-orphan').status, 'stopped', 'orphaned open call pointing at terminal child must archive')
})

test('statusOf preserves plain text for live waits while surfacing ref, stalled status, and blocked unread results for stuck waits', async (t) => {
  const { rt } = await startHost(t)

  // Live wait: keeps exact plain phrasing without extra noise.
  const liveParent = rt.coordDb.createWork({ workId: 'task:live-p', workRef: 'W1', botId: 'a', kind: 'task', logicalAddress: 'task:live-p', status: 'waiting' }).work
  const liveChild = rt.coordDb.createWork({ workId: 'task:live-c', workRef: 'W2', botId: 'b', kind: 'task', logicalAddress: 'task:live-c', status: 'running', parentWorkId: liveParent.workId }).work
  rt.coordDb.createCall({ callId: 'c-live', parentWorkId: liveParent.workId, childWorkId: liveChild.workId, callerBotId: 'a', calleeBotId: 'b', returnAddress: liveParent.logicalAddress })
  assert.equal(rt.statusOf('a'), 'waiting for Writer to hand back work')

  // Held wait with unread result: surfaces ref, paused status, and cancel_work recovery hint.
  rt.coordDb.pauseWork(liveChild.workId, { reason: 'no_progress' })
  rt.coordDb.receiveMessage({ workId: liveParent.workId, kind: 'result', senderBotId: 'c', bodyPreview: 'Reviewer finished', wake: false })
  const stuckStatus = rt.statusOf('a')
  assert.match(stuckStatus, /Writer #W2 \(paused\)/)
  assert.match(stuckStatus, /1 unread result held behind 1 open wait; use cancel_work/)
})
