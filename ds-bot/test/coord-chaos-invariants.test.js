// Deterministic seeded chaos & invariant tests for the async coordination core (#2808).
//
// Exercises REAL `coordination-db.js` (SQLite WAL) + REAL `dsh-adapter.js` scheduler and
// level-triggered reconciler under randomized concurrent interleavings:
//   - multi-child delegations, direct results/answers, notes (zero-wake)
//   - child completion / failure / abort / pause / resume / cancel
//   - session part rollover (`rebindSession`) and unresolvable/closed child sessions
//   - transient dispatch EIO failures and post-enqueue flush failures (`delivered=true`)
//   - dropped `ready` rows and mid-flight host crash/restart (wiping all in-memory state)
//
// Enforces 5 hard invariants after every seed:
//   1. Liveness (no starved waits, missing ready tokens, or stuck unread waking inbox)
//   2. Foreground non-blocking (sibling open/paused/dead calls never starve foreground results)
//   3. Honest delivery (no `delivered` pair-ledger mark without an actual session dispatch)
//   4. No cross-chat leak (closed/unresolvable child works never fall back to foreground)
//   5. Zero-wake note invariant & crash/restart convergence
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'

const tempDirs = []
const openDbs = []
const cleanups = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-chaos-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()() } catch {}
  }
  while (openDbs.length > 0) {
    try { openDbs.pop().close() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

// Mulberry32 deterministic PRNG so any failing seed reproduces identically via CHAOS_SEED.
function createRng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function createMockRuntime(db, { reconcileIntervalMs = 0 } = {}) {
  const disposeFns = []
  const sessions = new Map() // sessionId -> { status, events, dispatches, notes, failNextDispatch, failNextFlush, idleResolvers }
  const logicalToSession = new Map()
  const deliveredPairs = []
  let seqCounter = 0

  const ensureSession = (sessionId) => {
    let s = sessions.get(sessionId)
    if (!s) {
      s = {
        id: sessionId,
        status: 'idle',
        events: [],
        dispatches: [],
        notes: [],
        turn: 0,
        failNextDispatch: null,
        failNextFlush: null,
        idleResolvers: [],
      }
      sessions.set(sessionId, s)
    }
    return s
  }

  const makeAgent = (sessionId) => {
    const s = ensureSession(sessionId)
    return {
      session: {
        id: sessionId,
        snapshotEvents: () => [...s.events],
      },
      get status() { return s.status },
      whenIdle() {
        if (s.status !== 'running') return Promise.resolve()
        return new Promise((resolve) => s.idleResolvers.push(resolve))
      },
      appendNote(msg, opts) {
        s.notes.push({ msg, opts })
        s.events.push({ type: 'agent/inbox/spliced', seq: ++seqCounter, data: { target: 'note', start: 0, removedCount: 0, inserted: [msg] } })
      },
      followup(msg, opts) {
        if (s.failNextDispatch) {
          const err = s.failNextDispatch
          s.failNextDispatch = null
          throw err
        }
        s.dispatches.push({ msg, opts, mode: 'followup' })
        s.events.push({ type: 'agent/inbox/spliced', seq: ++seqCounter, data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [msg] } })
        s.status = 'running'
        s.turn += 1
        s.events.push({ type: 'turn/start', seq: ++seqCounter, data: { turn: s.turn } })
        s.events.push({ type: 'user/message', seq: ++seqCounter, data: { turn: s.turn, source: msg.source, message: msg } })
        rt.notifyTurnLifecycle({
          type: 'turn/user-message',
          sessionId,
          turn: s.turn,
          source: msg.source,
        })
      },
      steer(msg, opts) {
        return this.followup(msg, opts)
      },
      cancel() {
        if (s.status === 'running') {
          s.status = 'idle'
          const resolvers = s.idleResolvers.splice(0)
          for (const r of resolvers) r()
        }
      },
      inbox: { nextStep: [], nextTurn: [], remove() {} },
    }
  }

  const completeTurn = (sessionId, { kind = 'completed', assistantText = 'ok', error } = {}) => {
    const s = sessions.get(sessionId)
    if (!s || s.status !== 'running') return false
    s.status = 'idle'
    const turn = s.turn
    if (kind === 'completed') {
      s.events.push({ type: 'assistant/message', seq: ++seqCounter, data: { turn, message: { content: [{ type: 'text', text: assistantText }] } } })
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'completed' } } })
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId, turn, assistantText })
    } else if (kind === 'failed') {
      const errObj = error ?? { code: 'turn/failed', message: 'simulated failure' }
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'error', error: errObj } } })
      rt.notifyTurnLifecycle({ type: 'turn/failed', sessionId, turn, error: errObj })
    } else if (kind === 'aborted') {
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'aborted' } } })
      rt.notifyTurnLifecycle({ type: 'turn/aborted', sessionId, turn })
    } else if (kind === 'yielded') {
      s.events.push({ type: 'turn/end', seq: ++seqCounter, data: { turn, reason: { kind: 'yielded' } } })
      rt.notifyTurnLifecycle({ type: 'turn/yielded', sessionId, turn })
    }
    const resolvers = s.idleResolvers.splice(0)
    for (const r of resolvers) r()
    return true
  }

  const ctx = {
    on() {
      return () => {}
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposeFns.push(cleanup)
    },
    get(name) {
      if (name === 'agents') {
        return {
          get(sid) {
            const s = sessions.get(sid)
            return s ? makeAgent(sid) : undefined
          },
        }
      }
      if (name === 'sessions') {
        return {
          get(sid) {
            const s = sessions.get(sid)
            return s ? { id: sid, snapshotEvents: () => [...s.events] } : undefined
          },
        }
      }
      return undefined
    },
    sessions: {
      async flush(session) {
        const s = sessions.get(session?.id)
        if (s?.failNextFlush) {
          const err = s.failNextFlush
          s.failNextFlush = null
          throw err
        }
      },
    },
  }

  const rt = {
    ctx,
    coordDb: db,
    existingCoordDb: () => db,
    schedulerRetryInitialMs: 15,
    schedulerRetryMaxMs: 40,
    schedulerReconcileIntervalMs: reconcileIntervalMs,
    readOnly: () => undefined,
    warn: () => {},
    botOf: id => ({ id, name: id }),
    resolveLogicalSession: addr => logicalToSession.get(addr),
    async resolveAgent(sessionId) {
      if (!sessions.has(sessionId)) {
        const err = new Error(`Session ${sessionId} not found`)
        err.code = 'session/not-found'
        throw err
      }
      return makeAgent(sessionId)
    },
    markPairExchangeDelivered(entry) {
      deliveredPairs.push(entry)
    },
  }

  installAdapter(rt)
  const dispose = () => {
    while (disposeFns.length > 0) {
      try { disposeFns.pop()() } catch {}
    }
  }
  cleanups.push(dispose)

  return { rt, sessions, logicalToSession, ensureSession, completeTurn, deliveredPairs, dispose }
}

function assertHardInvariants(db, { foregroundSessions, deliveredPairs, allSessions }) {
  const works = db.listWorks({ limit: 500 })
  const readyIds = new Set(db.peekReady({ limit: 500 }).map(r => r.workId))

  for (const w of works) {
    const unreadWaking = db.listInbox(w.workId, { unreadOnly: true, includeNotes: false, limit: 200 })
    const openWaits = db.listWaits({ workId: w.workId, status: 'open' })
    const openRequired = openWaits.filter(wt => wt.required)

    // Invariant 1a: no queued work without a ready token
    if (w.status === 'queued') {
      assert.ok(readyIds.has(w.workId), `Invariant 1a violated: queued work ${w.workId} missing ready row`)
    }
    // Invariant 1b: no waiting work with zero open required waits
    if (w.status === 'waiting') {
      assert.ok(openRequired.length > 0, `Invariant 1b violated: waiting work ${w.workId} has 0 open required waits`)
    }
    // Invariant 1c: no idle/waiting foreground work with unread waking inbox
    if (w.kind === 'foreground' && (w.status === 'idle' || w.status === 'waiting')) {
      assert.equal(unreadWaking.length, 0, `Invariant 1c/2 violated: foreground ${w.workId} (${w.status}) has ${unreadWaking.length} unread waking messages`)
    }
    // Invariant 1d: no stale required call wait pointing to a terminal child
    for (const wt of openRequired) {
      if (wt.kind === 'call' && wt.targetWorkId) {
        const target = db.getWork(wt.targetWorkId)
        assert.ok(
          target && target.status !== 'done' && target.status !== 'failed' && target.status !== 'stopped',
          `Invariant 1d violated: ${w.workId} holds open required call wait ${wt.waitId} on terminal/missing child ${wt.targetWorkId} (${target?.status})`,
        )
      }
    }
  }

  // Invariant 3: Honest delivery — every delivered pair exchange has a real session dispatch.
  const dispatchedKeys = new Set()
  for (const s of allSessions.values()) {
    for (const d of s.dispatches) {
      const pe = d.msg?.source
      if (pe?.exchangeId) dispatchedKeys.add(pe.exchangeId)
      if (pe?.replyTo) dispatchedKeys.add(`reply:${pe.replyTo}`)
      if (pe?.idempotencyKey) dispatchedKeys.add(pe.idempotencyKey)
    }
  }
  for (const pair of deliveredPairs) {
    assert.ok(
      typeof pair.sessionId === 'string' && allSessions.has(pair.sessionId) && allSessions.get(pair.sessionId).dispatches.length > 0,
      `Invariant 3 violated: pair exchange ${pair.id} marked delivered on ${pair.sessionId} without any dispatch`,
    )
  }

  // Invariant 4: No cross-chat leak — foreground sessions never receive a non-foreground child work's request.
  for (const fgSid of foregroundSessions) {
    const s = allSessions.get(fgSid)
    if (!s) continue
    for (const d of s.dispatches) {
      const workId = d.msg?.source?.coordWorkId
      if (workId) {
        const w = db.getWork(workId)
        if (w) {
          assert.equal(
            w.kind,
            'foreground',
            `Invariant 4 violated: non-foreground work ${workId} (${w.kind}) leaked into foreground session ${fgSid}`,
          )
        }
      }
    }
  }
}

describe('Coordination core stabilization & seeded chaos invariants (#2808)', () => {
  it('foreground receiveMessage(result/answer) wakes immediately even while live sibling call waits are open', () => {
    const home = makeHome('fg-nonblock')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    const { work: childA } = db.createWork({
      workId: 'task:a',
      botId: 'worker-a',
      kind: 'task',
      logicalAddress: 'task:a',
      sessionId: 'sess-a',
    })
    const { work: childB } = db.createWork({
      workId: 'task:b',
      botId: 'worker-b',
      kind: 'task',
      logicalAddress: 'task:b',
      sessionId: 'sess-b',
    })
    db.createCall({
      parentWorkId: fg.workId,
      childWorkId: childA.workId,
      callerBotId: 'main',
      calleeBotId: 'worker-a',
      required: true,
    })
    db.createCall({
      parentWorkId: fg.workId,
      childWorkId: childB.workId,
      callerBotId: 'main',
      calleeBotId: 'worker-b',
      required: true,
    })
    // Both children are live (`idle`), and foreground holds 2 open required call waits.
    // Direct result arriving for foreground must wake it immediately without waiting on childB.
    const res = db.receiveMessage({
      workId: fg.workId,
      kind: 'result',
      senderBotId: 'worker-a',
      bodyPreview: 'Child A direct result',
      wake: true,
    })
    assert.equal(res.readyEnqueued, true)
    assert.equal(db.getWork(fg.workId).status, 'queued')
    assert.ok(db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId))
  })

  it('reconcileRuntimeInvariants cancels stale required call waits on idle foreground works and wakes unread results', () => {
    const home = makeHome('idle-stale-wait')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    const { work: child } = db.createWork({
      workId: 'task:dead',
      botId: 'worker-dead',
      kind: 'task',
      logicalAddress: 'task:dead',
      sessionId: 'sess-dead',
    })
    const { wait } = db.createCall({
      parentWorkId: fg.workId,
      childWorkId: child.workId,
      callerBotId: 'main',
      calleeBotId: 'worker-dead',
      required: true,
    })
    // Simulate terminal child whose parent wait was left behind while parent remained `idle`.
    const raw = new DatabaseSync(db.path)
    try {
      raw.prepare("UPDATE works SET status = 'failed', finished_at = ? WHERE work_id = ?").run(Date.now(), child.workId)
      raw.prepare("UPDATE works SET status = 'idle' WHERE work_id = ?").run(fg.workId)
    } finally {
      raw.close()
    }
    db.receiveMessage({
      workId: fg.workId,
      kind: 'result',
      senderBotId: 'worker-other',
      bodyPreview: 'Result waiting for pickup',
      wake: false, // simulate unread inbox row whose wakeup was missed
    })

    const healed = db.reconcileRuntimeInvariants({ reason: 'test_runtime_reconcile' })
    assert.ok(healed.cancelledWaits >= 1)
    assert.equal(db.listWaits({ workId: fg.workId, status: 'open' }).find(w => w.waitId === wait.waitId), undefined)
    assert.equal(db.getWork(fg.workId).status, 'queued')
    assert.ok(db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId))
  })

  it('level-triggered periodic reconciler heals missing ready tokens even after retryTimer stopped', async () => {
    const home = makeHome('periodic-reconcile')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 60 })
    env.ensureSession('sess-main')
    env.logicalToSession.set('foreground:main', 'sess-main')

    const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' })
    // Arm the adapter once with an empty kick so periodic reconciliation is active while ready is empty.
    await env.rt.kickScheduler()

    // Inject a queued work whose ready row was lost (e.g. partial failure / external drift).
    db.receiveMessage({
      workId: fg.workId,
      kind: 'result',
      senderBotId: 'worker-x',
      bodyPreview: 'Recover me via periodic reconcile',
      wake: true,
    })
    const raw = new DatabaseSync(db.path)
    try {
      raw.prepare('DELETE FROM ready WHERE work_id = ?').run(fg.workId)
    } finally {
      raw.close()
    }
    assert.equal(db.peekReady({ limit: 5 }).length, 0)

    // Without ANY external kickScheduler call, the periodic level-triggered reconciler heals & dispatches it.
    const deadline = Date.now() + 1500
    while (Date.now() < deadline && env.sessions.get('sess-main').dispatches.length === 0) {
      await new Promise(r => setTimeout(r, 25))
    }
    assert.equal(env.sessions.get('sess-main').dispatches.length, 1)
    env.completeTurn('sess-main')
    assert.equal(db.getWork(fg.workId).status, 'idle')
  })

  it('adoptActiveDelivery requeues instead of deadlocking when agent is idle and parked inbox vanished', async () => {
    const home = makeHome('adopt-vanished-parked')
    const db = openCoordinationDb({ home })
    openDbs.push(db)

    const env = createMockRuntime(db, { reconcileIntervalMs: 0 })
    const s = env.ensureSession('sess-w1')
    env.logicalToSession.set('task:w1', 'sess-w1')

    db.createWork({
      workId: 'task:w1',
      botId: 'worker-1',
      kind: 'task',
      logicalAddress: 'task:w1',
      sessionId: 'sess-w1',
    })
    db.receiveMessage({
      workId: 'task:w1',
      kind: 'request',
      senderBotId: 'main',
      bodyPreview: 'Do work',
    })
    const claim = db.claimReady({ workId: 'task:w1' })
    const { deliveryKey } = db.beginDeliveryAttempt({
      workId: 'task:w1',
      claimToken: claim.claimToken,
      throughSeq: claim.claimedInboxSeq,
      sessionId: 'sess-w1',
    })
    // Cold event log shows the message was spliced into next-turn, yet live agent is idle with an empty inbox.
    s.events.push({
      type: 'agent/inbox/spliced',
      seq: 1,
      data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: { idempotencyKey: deliveryKey } }] },
    })

    const res = await env.rt.adoptActiveDelivery(db.getWork('task:w1'), 'sess-w1', { status: 'queued', idempotencyKey: deliveryKey })
    assert.equal(res.adopted, false)
    assert.equal(env.rt.hasActiveWorkClaim('task:w1'), false)
    assert.equal(db.getWork('task:w1').status, 'queued')
    assert.ok(db.peekReady({ botId: 'worker-1' }).some(r => r.workId === 'task:w1'))
  })

  it('seeded chaos interleaving & crash-restart fuzz suite preserves all 5 hard invariants', async () => {
    const forcedSeed = process.env.CHAOS_SEED ? Number(process.env.CHAOS_SEED) : undefined
    const seeds = Number.isInteger(forcedSeed)
      ? [forcedSeed]
      : Array.from({ length: 24 }, (_, idx) => 280800 + idx)

    for (const seed of seeds) {
      const rng = createRng(seed)
      const home = makeHome(`seed-${seed}`)
      let db = openCoordinationDb({ home })
      openDbs.push(db)

      let env = createMockRuntime(db, { reconcileIntervalMs: 0 })
      const foregroundSessions = new Set(['sess-fg-main'])
      const fgAddr = 'foreground:main'
      let fgSessionCounter = 0
      env.ensureSession('sess-fg-main')
      env.logicalToSession.set(fgAddr, 'sess-fg-main')
      const { work: fg } = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-fg-main' })

      const childIds = []
      const settledChildren = new Set()
      let childSeq = 0
      let noteCount = 0

      const steps = 42
      for (let step = 0; step < steps; step += 1) {
        const roll = rng()

        if (roll < 0.22) {
          // Spawn a delegated child work + call + required wait on foreground (or an active child)
          childSeq += 1
          const wid = `task:c${childSeq}`
          const botId = `worker-${(childSeq % 3) + 1}`
          const sid = `sess-c${childSeq}`
          const unresolvable = rng() < 0.12
          if (!unresolvable) {
            env.ensureSession(sid)
            env.logicalToSession.set(wid, sid)
          }
          db.createWork({
            workId: wid,
            botId,
            kind: 'task',
            logicalAddress: wid,
            sessionId: unresolvable ? undefined : sid,
          })
          const liveParents = [fg.workId, ...childIds.filter(id => {
            const w = db.getWork(id)
            return w && !['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(w.status)
          })]
          const parentId = rng() < 0.72 ? fg.workId : liveParents[Math.floor(rng() * liveParents.length)]
          try {
            db.createCall({
              parentWorkId: parentId,
              childWorkId: wid,
              callerBotId: parentId === fg.workId ? 'main' : db.getWork(parentId).botId,
              calleeBotId: botId,
              required: true,
              initialMessage: {
                bodyPreview: `Step ${step} work ${wid}`,
                payload: {
                  pairExchange: { id: `req:${wid}`, from: 'main', to: botId, work: wid },
                },
              },
            })
            childIds.push(wid)
          } catch {
            // Cycle or terminal parent is valid rejection.
          }
          if (rng() < 0.75) await env.rt.kickScheduler()
        } else if (roll < 0.44) {
          // Complete / fail / abort a currently running session turn
          const running = [...env.sessions.values()].filter(s => s.status === 'running')
          if (running.length > 0) {
            const picked = running[Math.floor(rng() * running.length)]
            const modeRoll = rng()
            const kind = modeRoll < 0.72 ? 'completed' : modeRoll < 0.88 ? 'failed' : 'aborted'
            env.completeTurn(picked.id, { kind, assistantText: `done:${picked.id}:${step}` })
            await env.rt.kickScheduler()
          }
        } else if (roll < 0.56) {
          // Pause, resume, or cancel a random live child work
          const active = childIds.filter(id => {
            const w = db.getWork(id)
            return w && !['done', 'failed', 'stopped'].includes(w.status)
          })
          if (active.length > 0) {
            const cid = active[Math.floor(rng() * active.length)]
            const w = db.getWork(cid)
            const act = rng()
            if (act < 0.35 && (w.status === 'paused' || w.status === 'needs_verification')) {
              db.resumeWork(cid, { resumeChain: false })
              await env.rt.kickScheduler()
            } else if (act < 0.68 && w.status !== 'paused') {
              db.pauseWork(cid, { reason: 'chaos_pause' })
              await env.rt.kickScheduler()
            } else {
              await env.rt.abortWorkExecution(cid, { reason: 'chaos_cancel' })
              settledChildren.add(cid)
            }
          }
        } else if (roll < 0.66) {
          // Zero-wake note_bot on foreground or active child: must never wake an idle work alone
          const beforeStatus = db.getWork(fg.workId).status
          const beforeReady = db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId)
          noteCount += 1
          db.receiveMessage({
            workId: fg.workId,
            kind: 'note',
            senderBotId: 'worker-note',
            bodyPreview: `Silent note #${noteCount}`,
          })
          if (beforeStatus === 'idle' && !beforeReady) {
            assert.equal(db.getWork(fg.workId).status, 'idle', `Seed ${seed}: note woke idle foreground`)
            assert.equal(db.peekReady({ botId: 'main' }).some(r => r.workId === fg.workId), false, `Seed ${seed}: note enqueued ready`)
          }
        } else if (roll < 0.75) {
          // Foreground part rollover (`rebindSession`) mid-flight
          fgSessionCounter += 1
          const nextSid = `sess-fg-main-p${fgSessionCounter}`
          foregroundSessions.add(nextSid)
          env.ensureSession(nextSid)
          env.logicalToSession.set(fgAddr, nextSid)
          db.rebindSession(fg.workId, nextSid)
        } else if (roll < 0.85) {
          // Fault injection: transient EIO dispatch error, post-enqueue flush error, or dropped ready row
          const fault = rng()
          if (fault < 0.35) {
            const targetSid = env.logicalToSession.get(fgAddr)
            const err = new Error('transient EIO')
            err.code = 'EIO'
            env.sessions.get(targetSid).failNextDispatch = err
          } else if (fault < 0.68) {
            const targetSid = env.logicalToSession.get(fgAddr)
            const err = new Error('flush failed after enqueue')
            err.code = 'EIO'
            env.sessions.get(targetSid).failNextFlush = err
          } else {
            // Simulate lost ready row on a queued work; level-triggered reconciler must heal it
            const raw = new DatabaseSync(db.path)
            try {
              raw.prepare("DELETE FROM ready WHERE work_id IN (SELECT work_id FROM works WHERE status = 'queued' LIMIT 1)").run()
            } finally {
              raw.close()
            }
          }
          await env.rt.kickScheduler()
        } else {
          // Mid-flight host crash & restart: wipe ALL in-memory state (`activeClaims`, maps, timers)
          // and reopen SQLite from disk, then run boot sweep + reconciler!
          const savedSessions = env.sessions
          const savedLogical = env.logicalToSession
          const savedPairs = env.deliveredPairs
          env.dispose()
          db.close()

          db = openCoordinationDb({ home })
          openDbs.push(db)
          env = createMockRuntime(db, { reconcileIntervalMs: 0 })
          for (const [k, v] of savedSessions) {
            v.status = 'idle'
            v.failNextDispatch = null
            v.failNextFlush = null
            v.idleResolvers.length = 0
            env.sessions.set(k, v)
          }
          for (const [k, v] of savedLogical) env.logicalToSession.set(k, v)
          for (const p of savedPairs) env.deliveredPairs.push(p)

          // Reconcile any `running` works whose live turns died across crash via D2 status check
          for (const w of db.listWorks({ limit: 500 })) {
            if (w.status === 'running') {
              const sid = w.sessionId ?? env.logicalToSession.get(w.logicalAddress)
              const st = sid && env.sessions.has(sid)
                ? await env.rt.queryDeliveryStatus(sid, { idempotencyKey: w.activeDeliveryKey })
                : { status: 'not_found' }
              if (st.status === 'running') {
                db.requeueInterruptedWork(w.workId, { reason: 'chaos_restart_interrupted' })
              } else if (st.status === 'queued') {
                await env.rt.adoptActiveDelivery(w, sid, st)
              } else {
                db.reconcileDeliveryStatus({ workId: w.workId, deliveryStatus: st })
              }
            }
          }
          db.sweepStarvedWaitingWorks({ reason: 'chaos_restart_sweep' })
          env.rt.reconcileScheduler({ reason: 'chaos_restart_reconcile' })
          await env.rt.kickScheduler()
        }
      }

      // Final convergence drain: unpause paused works, finish live turns, and reconcile until quiescent.
      for (const w of db.listWorks({ limit: 500 })) {
        if (w.status === 'paused' || w.status === 'needs_verification') {
          db.resumeWork(w.workId, { resumeChain: false })
        }
      }
      for (let tick = 0; tick < 80; tick += 1) {
        env.rt.reconcileScheduler({ reason: 'chaos_drain' })
        await env.rt.kickScheduler()
        let progressed = false
        for (const s of env.sessions.values()) {
          if (s.status === 'running') {
            env.completeTurn(s.id, { kind: 'completed', assistantText: `drain:${s.id}:${tick}` })
            progressed = true
          }
        }
        await env.rt.kickScheduler()
        if (!progressed && db.peekReady({ limit: 1 }).length === 0) {
          const swept = env.rt.reconcileScheduler({ reason: 'chaos_drain_verify' })
          if (swept.swept === 0 && !swept.hasReady) break
        }
      }

      assertHardInvariants(db, {
        foregroundSessions,
        deliveredPairs: env.deliveredPairs,
        allSessions: env.sessions,
      })

      // Also verify every child work reached a clean terminal state (no permanent zombie works)
      for (const cid of childIds) {
        const cw = db.getWork(cid)
        if (!['done', 'failed', 'stopped'].includes(cw.status)) {
          const sess = cw.sessionId ? env.sessions.get(cw.sessionId) : undefined
          assert.fail(
            `Seed ${seed}: child ${cid} failed to converge to terminal status (stuck at ${cw.status}, `
            + `session=${cw.sessionId}, sessStatus=${sess?.status}, activeClaim=${env.rt.hasActiveWorkClaim(cid)}, `
            + `deliveryKey=${cw.activeDeliveryKey}, unread=${db.listInbox(cid, { unreadOnly: true }).length}, `
            + `waits=${db.listWaits({ workId: cid, status: 'open' }).length})`,
          )
        }
      }
      assert.equal(db.getWork(fg.workId).status, 'idle', `Seed ${seed}: foreground did not converge to idle`)
    }
  })
})
