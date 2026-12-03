// Regression tests for #2974:
// Ghost "waiting for ... to hand back work" waits after upgrade & coordination/work_terminal during legacy migration.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { install as installCoordDb, openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installBotTasks } from '../src/host/bot-tasks.js'

const tempDirs = []
const openDbs = []

function makeDbPath(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-2974-${tag}-`))
  tempDirs.push(dir)
  return { dir, dbPath: join(dir, 'coordination.sqlite') }
}

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop().close() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

describe('#2974 ghost waits and legacy migration terminal-work safety', () => {
  it('importLegacyState skips terminal task, parent/child work, question, secret, and batch rows without throwing coordination/work_terminal', () => {
    const { dbPath } = makeDbPath('legacy-terminal')
    const db = openCoordinationDb({ path: dbPath })
    openDbs.push(db)

    // Pre-populate terminal works as if an earlier upgrade/retirement already stopped them.
    db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    db.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' })
    db.createWork({
      workId: 'task:legacy-t1',
      botId: 'main',
      kind: 'task',
      logicalAddress: 'task:legacy-t1',
      sessionId: 'sess-t1',
      status: 'stopped',
    })
    db.createWork({
      workId: 'handoff:w-done',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:handoff:w-done',
      sessionId: 'sess-worker',
      status: 'done',
    })
    db.createWork({
      workId: 'room-batch:rb1',
      botId: 'main',
      kind: 'room_work',
      logicalAddress: 'room:r1:main',
      roomId: 'r1',
      originKind: 'group',
      status: 'stopped',
    })

    // Re-running importLegacyState with active-looking legacy state.json entries referencing
    // those already-terminal works must NOT throw coordination/work_terminal.
    const res = db.importLegacyState({
      state: {
        bots: {
          main: {
            id: 'main',
            sessionId: 'sess-main',
            tasks: [{ id: 'legacy-t1', status: 'waiting_approval', sessionId: 'sess-t1', title: 'Old task' }],
          },
          worker: { id: 'worker', sessionId: 'sess-worker' },
        },
        works: {
          'w-done': { id: 'w-done', from: 'main', to: 'worker', fromPart: 'sess-t1', state: 'need_input', question: 'Old q?' },
          'w-child-of-term': { id: 'w-child-of-term', from: 'main', to: 'worker', fromPart: 'sess-t1', state: 'open', worked: true },
        },
        roomBatches: {
          rb1: { roomId: 'r1', botId: 'main', pending: ['worker'] },
        },
        questions: {
          'sess-t1': { id: 'q1', question: 'Old question' },
        },
        secretRequests: {
          main: [{ id: 'sec1', name: 'API_KEY', status: 'pending', sessionId: 'sess-t1' }],
        },
      },
    })

    assert.ok(res)
    assert.equal(db.listWaits({ workId: 'task:legacy-t1', status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: 'handoff:w-done', status: 'open' }).length, 0)
  })

  it('sweepStarvedWaitingWorks clears non-required/terminal-call ghost waits, orphaned ask waits, and legacy migrated idle children while preserving manual openWork shells', () => {
    const { dbPath } = makeDbPath('ghost-waits')
    const db = openCoordinationDb({ path: dbPath })
    openDbs.push(db)

    const fgMain = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
    db.ensureForegroundWork({ botId: 'worker', sessionId: 'sess-worker' })

    // 1. Parent work with a non-required (required = 0) call wait pointing to a terminal child.
    db.createWork({ workId: 'w-parent', botId: 'main', kind: 'task', logicalAddress: 'task:w-parent', sessionId: 'sess-main', status: 'waiting' })
    db.createWork({ workId: 'w-term-child', botId: 'worker', kind: 'task', logicalAddress: 'task:w-term-child', sessionId: 'sess-worker', status: 'done' })
    db.addWait({ waitId: 'wt-nonreq-dead', workId: 'w-parent', kind: 'call', targetId: 'c-dead', targetWorkId: 'w-term-child', required: false })

    // 2. Open call wait whose calls row is ALREADY terminal (`stopped`) even though child row wasn't updated.
    db.createWork({ workId: 'w-call-settled-child', botId: 'worker', kind: 'task', logicalAddress: 'task:w-call-settled-child', sessionId: 'sess-worker', status: 'waiting' })
    const cSettled = db.createCall({
      callId: 'c-already-stopped',
      parentWorkId: fgMain.workId,
      childWorkId: 'w-call-settled-child',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
      waitId: 'wt-call-settled',
    })
    assert.ok(cSettled.created)
    const raw = new DatabaseSync(dbPath)
    raw.prepare("UPDATE calls SET status = 'stopped' WHERE call_id = ?").run('c-already-stopped')
    // 3. Open ask wait whose target work is already terminal.
    db.createWork({ workId: 'w-term-target', botId: 'main', kind: 'task', logicalAddress: 'task:w-term-target', sessionId: 'sess-main', status: 'stopped' })
    db.createWork({ workId: 'w-asker', botId: 'worker', kind: 'task', logicalAddress: 'task:w-asker', sessionId: 'sess-worker', status: 'waiting' })
    raw.prepare(`
      INSERT INTO waits (wait_id, work_id, kind, target_id, target_work_id, required, status, created_at, updated_at)
      VALUES ('wt-orphan-ask', 'w-asker', 'ask', 'ask-orphan', 'w-term-target', 1, 'open', 1, 1)
    `).run()
    raw.close()

    // 4. Legacy migrated ghost idle child (`migratedFrom: 'state.works'`, 0 consumed, 0 attempts).
    db.createWork({
      workId: 'handoff:legacy-ghost',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:handoff:legacy-ghost',
      sessionId: 'sess-worker',
      status: 'idle',
      meta: { migratedFrom: 'state.works', legacyWorkId: 'legacy-ghost' },
    })
    db.createCall({
      callId: 'call:legacy-ghost',
      parentWorkId: fgMain.workId,
      childWorkId: 'handoff:legacy-ghost',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
    })

    // 5. Bare manual openWork shell (status=idle, 0 consumed, 0 attempts, 0 inbox, NOT migrated) must be preserved.
    db.createWork({
      workId: 'w-manual-shell',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:w-manual-shell',
      sessionId: 'sess-worker',
      status: 'idle',
    })
    db.createCall({
      callId: 'call:manual-shell',
      parentWorkId: fgMain.workId,
      childWorkId: 'w-manual-shell',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
    })

    const swept = db.sweepStarvedWaitingWorks({ reason: 'test_upgrade_sweep' })
    assert.ok(swept.cancelledWaits >= 3)

    // Non-required dead call wait, terminal-call wait, and orphaned ask wait are all cancelled.
    assert.equal(db.listWaits({ workId: 'w-parent', status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: 'w-asker', status: 'open' }).length, 0)
    assert.equal(db.listWaits({ workId: fgMain.workId, status: 'open' }).some(w => w.waitId === 'wt-call-settled'), false)

    // Legacy migrated ghost child is settled cleanly and its parent wait is closed.
    assert.equal(db.getWork('handoff:legacy-ghost').status, 'stopped')
    assert.equal(db.getCall('call:legacy-ghost').status, 'stopped')

    // Bare manual openWork shell stays untouched.
    assert.equal(db.getWork('w-manual-shell').status, 'idle')
    assert.equal(db.getCall('call:manual-shell').status, 'open')
  })

  it('reconcileTasksAfterRestart unstarves waiting parents of retired task:* works and waitingView/statusOf ignore terminal calls', async () => {
    const { dir } = makeDbPath('reconcile-tasks')
    const state = {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main', tasks: [{ id: 'old-task', status: 'running', sessionId: 'sess-old-task' }] },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker', tasks: [] },
      },
      rooms: {},
      exchanges: [],
      works: {},
      questions: {},
      views: {},
      switching: {},
    }
    const rt = {
      ctx: { effect: () => () => {}, on: () => () => {}, get: () => undefined },
      home: dir,
      state,
      live: new Map(),
      chatOwners: new Map([['sess-main', 'main'], ['sess-worker', 'worker']]),
      groupOwners: new Map(),
      taskOwners: new Map(),
      pastOwners: new Map(),
      botOf: id => state.bots[id],
      chatOf: id => state.bots[id]?.sessionId ?? id,
      roomOf: () => undefined,
      readOnly: () => undefined,
      save: async () => {},
      warn: () => {},
      kickScheduler: () => Promise.resolve(),
      runningJobs: () => [],
      hasSubagents: () => false,
      waitsForApproval: () => false,
    }
    installCoordDb(rt)
    openDbs.push(rt.coordDb)
    installHandoffs(rt)
    installBotTasks(rt)

    const fgMain = rt.ensureForegroundWorkForBot('main')
    rt.coordDb.createWork({
      workId: 'task:old-task',
      botId: 'worker',
      kind: 'task',
      logicalAddress: 'task:old-task',
      sessionId: 'sess-old-task',
      status: 'waiting',
    })
    rt.coordDb.createCall({
      callId: 'call:old-task',
      parentWorkId: fgMain.workId,
      childWorkId: 'task:old-task',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'foreground:main',
    })
    // Park fgMain in waiting on that legacy task.
    rt.coordDb.parkWaiting(fgMain.workId)
    assert.equal(rt.coordDb.getWork(fgMain.workId).status, 'waiting')

    await rt.reconcileTasksAfterRestart(new Set())

    assert.equal(rt.coordDb.getWork('task:old-task').status, 'stopped')
    assert.equal(rt.coordDb.getWork(fgMain.workId).status, 'idle')
    assert.equal(rt.statusOf('main'), 'idle')
    assert.deepEqual(rt.waitingView(), {})

    // Defense in depth: even before a sweep runs, a wait pointing at a terminal call row
    // must not render as a ghost wait in waitingView() or statusOf().
    rt.coordDb.createWork({ workId: 'w-live-parent', botId: 'main', kind: 'task', logicalAddress: 'task:w-live-parent', sessionId: 'sess-main', status: 'waiting' })
    rt.coordDb.createWork({ workId: 'w-live-child', botId: 'worker', kind: 'task', logicalAddress: 'task:w-live-child', sessionId: 'sess-worker', status: 'waiting' })
    rt.coordDb.createCall({
      callId: 'c-ghost-display',
      parentWorkId: 'w-live-parent',
      childWorkId: 'w-live-child',
      callerBotId: 'main',
      calleeBotId: 'worker',
      returnAddress: 'task:w-live-parent',
    })
    const raw = new DatabaseSync(join(dir, 'coordination.sqlite'))
    raw.prepare("UPDATE calls SET status = 'stopped' WHERE call_id = ?").run('c-ghost-display')
    raw.close()

    assert.equal(rt.waitingView().main, undefined)
    assert.equal(rt.statusOf('main'), 'idle')
  })
})
