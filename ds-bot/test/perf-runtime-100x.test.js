import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installInbox } from '../src/host/inbox.js'
import { normalizeFileLinks } from '../src/client/text.js'

test('coordination-db idle reconcileRuntimeInvariants skips write tx when clean and heals immediately when dirty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-perf100x-coord-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = openCoordinationDb({ path: join(dir, 'coord.sqlite') })
  t.after(() => db.close())

  db.ensureForegroundWork({ botId: 'bot-a', sessionId: 'sess-a', logicalAddress: 'bot:bot-a:own' })
  // Clean idle reconcile returns zero changes via read-only fast path.
  const idleRes = db.reconcileRuntimeInvariants({ reason: 'periodic_reconcile', busySessionIds: new Set() })
  assert.equal(idleRes.swept, 0)
  assert.equal(idleRes.cancelledWaits, 0)
  assert.equal(idleRes.archivedCalls, 0)

  // Introduce a queued work missing its ready entry -> reconcile must enter write tx and heal it.
  const { work } = db.createWork({
    kind: 'task',
    botId: 'bot-a',
    sessionId: 'sess-child',
    logicalAddress: 'bot:bot-a:task:t1',
    status: 'waiting',
    priority: 'interactive',
    goal: 'verify healing',
  })
  // A task left in `waiting` with zero open required waits must be detected & healed immediately.
  const healed = db.reconcileRuntimeInvariants({ reason: 'periodic_reconcile', busySessionIds: new Set() })
  assert.equal(healed.swept, 1, 'starved waiting task must be healed despite idle fast path')
  assert.equal(db.getWork(work.workId).status, 'queued')
})

test('inboxView reuses precomputed subviews without double-calling live view providers', () => {
  let approvalsCalls = 0
  let pausedCalls = 0
  let learningCalls = 0
  let computerCalls = 0
  const rt = {
    ctx: { effect() {} },
    state: {
      bots: { b1: { id: 'b1', name: 'Alpha', sessionId: 's1', createdAt: 1 } },
      rooms: {},
      questions: {},
      views: {},
      secretRequests: {},
      connectorRequests: {},
      mailRequests: {},
    },
    botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
    roomOf: () => undefined,
    chatOf: () => 's1',
    selfOf: () => 'b1',
    cachedCatalog: () => [],
    approvalsView: () => { approvalsCalls += 1; return [{ id: 'ap1', tool: 'bash', botId: 'b1', sessionId: 's1', at: 100 }] },
    pausedWorksView: () => { pausedCalls += 1; return [{ id: 'pw1', from: 'b1', goal: 'paused task', at: 200 }] },
    learningView: () => { learningCalls += 1; return { b1: [{ id: 'l1', kind: 'skill', name: 'fast', at: 300 }] } },
    computerLive: () => { computerCalls += 1; return { asks: {}, holds: {} } },
    browserChannel: { holdSnapshot: () => ({}) },
  }
  installInbox(rt)

  // Direct call evaluates providers once.
  const direct = rt.inboxView()
  assert.equal(direct.count, 3)
  assert.equal(approvalsCalls, 1)
  assert.equal(pausedCalls, 1)
  assert.equal(learningCalls, 1)
  assert.equal(computerCalls, 1)

  // Shared precomputed subviews produce byte-identical output with ZERO extra provider calls.
  const shared = rt.inboxView({
    approvals: [{ id: 'ap1', tool: 'bash', botId: 'b1', sessionId: 's1', at: 100 }],
    paused: [{ id: 'pw1', from: 'b1', goal: 'paused task', at: 200 }],
    learning: { b1: [{ id: 'l1', kind: 'skill', name: 'fast', at: 300 }] },
    computerLive: { asks: {}, holds: {} },
    browserHolds: {},
  })
  assert.deepEqual(shared, direct)
  assert.equal(approvalsCalls, 1, 'approvalsView not called again')
  assert.equal(pausedCalls, 1, 'pausedWorksView not called again')
  assert.equal(learningCalls, 1, 'learningView not called again')
  assert.equal(computerCalls, 1, 'computerLive not called again')
})

test('normalizeFileLinks fast-paths non-Windows text and still normalizes drive-letter links', () => {
  const latex = 'See [docs](https://example.com) and $\\frac{a}{b}$ with \\n escape'
  assert.equal(normalizeFileLinks(latex), latex)
  assert.equal(normalizeFileLinks('[report.md](C:\\work\\.dsh\\report.md)'), '[report.md](C:/work/.dsh/report.md)')
})
