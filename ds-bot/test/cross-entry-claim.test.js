import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import {
  extractClaimKeys,
  normalizeClaimKey,
  normalizeGoalKey,
  openCoordinationDb,
  SCHEMA_VERSION,
} from '../src/host/coordination-db.js'
import { fakeContext } from './fake-ctx.js'

const tempHome = () => mkdtempSync(join(tmpdir(), 'ds-bot-cross-entry-'))
const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true }) } catch {} }

function team({ group = true, includePrivate = false } = {}) {
  const bots = {
    a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Dev', role: 'Engineer', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Ops', role: 'Ops', sessionId: 'c', createdAt: 3 },
  }
  if (includePrivate) {
    bots.p = { id: 'p', name: 'Vault', role: 'Private', sessionId: 'p', private: true, createdAt: 4 }
  }
  return {
    version: 1,
    mainBotIds: ['a'],
    bots,
    rooms: group
      ? {
          r1: {
            id: 'r1',
            name: 'Eng',
            members: ['a', 'b', 'c'],
            mode: 'admin',
            admin: 'a',
            named: true,
            sessions: { a: 'ga', b: 'gb', c: 'gc' },
          },
        }
      : {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
}

async function boot(home, seed) {
  if (seed !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      agents.set(sessionId, {
        session: { id: sessionId, requestHeader: () => undefined },
        id: sessionId,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]) },
        steer(message) { calls.push(['steer', message]) },
        inject(message) { calls.push(['inject', message]) },
        cancel(cause) { calls.push(['cancel', cause]) },
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          remove(id) {
            for (const list of [this.nextStep, this.nextTurn]) {
              const at = list.findIndex(message => message.id === id)
              if (at !== -1) return list.splice(at, 1).length === 1
            }
            return false
          },
        },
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
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const stop = async () => { await ctx.dispose() }
  await tool('list_bots', {}, 'a')
  return { ctx, rt, agents, agentOf, emit, tool, stop }
}

test('normalizeGoalKey and claim key helpers preserve case and repo scope while normalizing whitespace', () => {
  assert.equal(
    normalizeGoalKey('  Clean up   stale flags\r\nfor  #2551 '),
    normalizeGoalKey('Clean up stale flags for #2551'),
  )
  assert.notEqual(
    normalizeGoalKey('Inspect ./Config.json'),
    normalizeGoalKey('Inspect ./config.json'),
  )
  assert.equal(normalizeGoalKey('   '), undefined)

  assert.equal(normalizeClaimKey('#2551'), 'gh:2551')
  assert.equal(normalizeClaimKey('gh:2551'), 'gh:2551')
  assert.equal(normalizeClaimKey('Fei-Craft/DS-Bot#2551'), 'gh:fei-craft/ds-bot#2551')
  assert.equal(normalizeClaimKey('https://github.com/Fei-Craft/DS-Bot/issues/2551'), 'gh:fei-craft/ds-bot#2551')
  assert.equal(normalizeClaimKey('https://github.com/Fei-Craft/DS-Bot/pull/2551/'), 'gh:fei-craft/ds-bot#2551')
  assert.notEqual(
    normalizeClaimKey('org-a/repo-a#2551'),
    normalizeClaimKey('org-b/repo-b#2551'),
  )
  assert.equal(normalizeClaimKey('  Queue:Item-42  '), 'queue:item-42')

  assert.deepEqual(
    extractClaimKeys('Fix #2551 and see https://github.com/Fei-Craft/DS-Bot/issues/2551 plus Fei-Craft/DS-Bot#1234'),
    ['gh:fei-craft/ds-bot#2551', 'gh:fei-craft/ds-bot#1234'],
  )
  // Single-digit #1/#2 labels, work refs (#W1), and line anchors (#L3) are not GitHub issue refs.
  assert.deepEqual(extractClaimKeys('Check item #1, #2, work #W1, and notes.md#L3'), [])
})

test('same task arriving via private delegate_work, group @mention, and heartbeat self-check is admitted once (#2551)', async (t) => {
  const home = tempHome()
  const { rt, agents, tool, stop } = await boot(home, team({ group: true }))
  t.after(async () => { await stop(); cleanup(home) })

  // 1. Entry point 1: Private delegate_work from Chief -> Dev with explicit claim_key.
  const first = await tool('delegate_work', {
    to: 'Dev',
    goal: 'Clean up stale feature flags for #2551',
    claim_key: 'Fei-Craft/DS-Bot#2551',
    request_id: 'priv-1',
  }, 'a')
  assert.match(first, /^Delegated work #W1 to Dev/)
  assert.equal(agents.get('b').calls.length, 1)

  // 2. Entry point 2a: Group delegate_work from Ops -> Dev with the same goal (different caller & no shared request_id).
  await assert.rejects(
    tool('delegate_work', {
      to: 'Dev',
      goal: '  Clean up stale feature flags   for #2551 ',
      request_id: 'grp-1',
    }, 'gc'),
    /Not sent: Dev is already executing this task \(work #W1\)/,
  )

  // 2b. Entry point 2b: Group post_to_group @Dev with different wording claiming the same issue.
  await assert.rejects(
    tool('post_to_group', {
      group: 'Eng',
      message: '@Dev please pick up https://github.com/Fei-Craft/DS-Bot/issues/2551',
      claim_key: 'https://github.com/Fei-Craft/DS-Bot/issues/2551',
    }, 'c'),
    /Not sent: task claim "gh:fei-craft\/ds-bot#2551" is already held by Dev \(work #W1\)/,
  )

  // 3. Entry point 3: Scheduled self-check from another session/entry point tries to claim #2551.
  await assert.rejects(
    tool('claim_task', { key: 'gh:2551', note: 'hourly heartbeat pickup' }, 'gb'),
    /Not sent: task claim "gh:fei-craft\/ds-bot#2551" is already held by Dev \(work #W1\)/,
  )
  await assert.rejects(
    tool('claim_task', { key: 'Fei-Craft/DS-Bot#2551', note: 'ops heartbeat pickup' }, 'c'),
    /Not sent: task claim "gh:fei-craft\/ds-bot#2551" is already held by Dev \(work #W1\)/,
  )
  // Calling claim_task from inside W1's own executing session is idempotent (no duplicate).
  const selfClaim = await tool('claim_task', { key: 'Fei-Craft/DS-Bot#2551' }, 'b')
  assert.match(selfClaim, /already held by this work/)

  // list_claims shows the active claim with owner and work ref.
  const listed = await tool('list_claims', {}, 'c')
  assert.match(listed, /gh:fei-craft\/ds-bot#2551: Dev #W1 \[auto\]/)

  // Only one active non-foreground work exists on Dev across the whole ledger.
  const activeDevWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true })
    .filter(w => w.kind !== 'foreground')
  assert.equal(activeDevWorks.length, 1)
  assert.equal(activeDevWorks[0].workRef, 'W1')
  assert.equal(agents.get('gb')?.calls.length ?? 0, 0)
})

test('group @mention admitted first blocks subsequent private delegate_work and foreground heartbeat claim_task', async (t) => {
  const home = tempHome()
  const { rt, agents, tool, stop } = await boot(home, team({ group: true }))
  t.after(async () => { await stop(); cleanup(home) })

  // 1. Group @Dev delegation admitted first with explicit claim_key.
  const grp = await tool('delegate_work', {
    to: 'Dev',
    goal: 'Clean up stale feature flags for #2551',
    claim_key: 'gh:2551',
  }, 'gc')
  assert.match(grp, /Called Dev in "Eng"/)

  // 2. Private delegate_work from Chief -> Dev with same goal is refused.
  await assert.rejects(
    tool('delegate_work', {
      to: 'Dev',
      goal: '  Clean up stale feature flags for #2551  ',
    }, 'a'),
    /Not sent: Dev is already executing this task/,
  )
  assert.equal(agents.get('b')?.calls.length ?? 0, 0)

  // 3. Dev's foreground scheduled self-check calling claim_task for gh:2551 is refused.
  await assert.rejects(
    tool('claim_task', { key: 'gh:2551', note: 'hourly self-check' }, 'b'),
    /Not sent: task claim "gh:2551" is already held by Dev/,
  )

  const activeDevWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true })
    .filter(w => w.kind !== 'foreground')
  assert.equal(activeDevWorks.length, 1)
})

test('whitespace drift deduplicates across callers, case-sensitive paths stay distinct, and settling releases the goal', async (t) => {
  const home = tempHome()
  const { rt, agents, emit, tool, stop } = await boot(home, team({ group: false }))
  t.after(async () => { await stop(); cleanup(home) })

  await tool('delegate_work', { to: 'Dev', goal: '  Audit  ./Config.json\nnow  ' }, 'a')
  await assert.rejects(
    tool('delegate_work', { to: 'Dev', goal: 'Audit ./Config.json now' }, 'c'),
    /Not sent: Dev is already executing this task \(work #W1\)/,
  )
  // Different case (./config.json vs ./Config.json) is NOT falsely merged.
  const lower = await tool('delegate_work', { to: 'Dev', goal: 'Audit ./config.json now' }, 'c')
  assert.match(lower, /^Delegated work #W2 to Dev/)
  assert.equal(
    rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind !== 'foreground').length,
    2,
  )

  // Complete W1 on Dev.
  const firstMsg = agents.get('b').calls[0][1]
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: firstMsg.content, source: firstMsg.source })
  emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Audit finished.' }] } })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // Once settled, delegating the same goal again succeeds as a new work (#W3).
  const second = await tool('delegate_work', { to: 'Dev', goal: 'Audit ./Config.json now' }, 'c')
  assert.match(second, /^Delegated work #W3 to Dev/)
})

test('explicit claim_key blocks duplicate delegation across Bots while contextual issue refs stay parallel', async (t) => {
  const home = tempHome()
  const { rt, tool, stop } = await boot(home, team({ group: false }))
  t.after(async () => { await stop(); cleanup(home) })

  // Separate frontend/backend tasks citing the same issue as context (without claim_key) run in parallel.
  const fe = await tool('delegate_work', { to: 'Dev', goal: 'Implement frontend for Fei-Craft/DS-Bot#7723' }, 'a')
  const be = await tool('delegate_work', { to: 'Ops', goal: 'Implement backend for Fei-Craft/DS-Bot#7723' }, 'a')
  assert.match(fe, /^Delegated work #W1 to Dev/)
  assert.match(be, /^Delegated work #W2 to Ops/)

  // Explicit claim_key locks the repo-qualified issue team-wide.
  await tool('delegate_work', {
    to: 'Dev',
    goal: 'Investigate regression in https://github.com/Fei-Craft/DS-Bot/issues/1234',
    claim_key: 'https://github.com/Fei-Craft/DS-Bot/issues/1234',
  }, 'a')

  // Different wording + different target Bot (Ops) claiming the same repo-qualified issue is blocked.
  await assert.rejects(
    tool('delegate_work', {
      to: 'Ops',
      goal: 'Patch Fei-Craft/DS-Bot#1234 immediately',
      claim_key: 'Fei-Craft/DS-Bot#1234',
    }, 'a'),
    /Not sent: task claim "gh:fei-craft\/ds-bot#1234" is already held by Dev \(work #W3\)/,
  )
  // Unqualified #1234 shorthand also conflicts with the active qualified claim.
  await assert.rejects(
    tool('delegate_work', {
      to: 'Ops',
      goal: 'Patch #1234 immediately',
      claim_key: '#1234',
    }, 'a'),
    /Not sent: task claim "gh:fei-craft\/ds-bot#1234" is already held by Dev \(work #W3\)/,
  )

  // Unrelated repository with the same issue number is NOT blocked.
  const otherRepo = await tool('delegate_work', {
    to: 'Ops',
    goal: 'Patch other-org/other-repo#1234 immediately',
    claim_key: 'other-org/other-repo#1234',
  }, 'a')
  assert.match(otherRepo, /^Delegated work #W4 to Ops/)

  // Cancelling #W3 auto-releases gh:fei-craft/ds-bot#1234 so Ops can take it over.
  await tool('cancel_work', { target: 'W3', reason: 'reassigning to Ops' }, 'a')
  const reassigned = await tool('delegate_work', {
    to: 'Ops',
    goal: 'Patch Fei-Craft/DS-Bot#1234 immediately',
    claim_key: 'Fei-Craft/DS-Bot#1234',
  }, 'a')
  assert.match(reassigned, /^Delegated work #W5 to Ops/)
  assert.equal(
    rt.coordDb.listWorks({ botId: 'c', activeOnly: true }).filter(w => w.kind !== 'foreground').length,
    3,
  )
})

test('parallel distinct sub-batches and short numbered items are NOT falsely deduplicated', async (t) => {
  const home = tempHome()
  const { rt, tool, stop } = await boot(home, team({ group: false }))
  t.after(async () => { await stop(); cleanup(home) })

  const b1 = await tool('delegate_work', { to: 'Dev', goal: 'Batch 1: refactor auth middleware (item #1)' }, 'a')
  const b2 = await tool('delegate_work', { to: 'Dev', goal: 'Batch 2: refactor billing middleware (item #2)' }, 'a')
  assert.match(b1, /^Delegated work #W1 to Dev/)
  assert.match(b2, /^Delegated work #W2 to Dev/)

  const activeDevWorks = rt.coordDb.listWorks({ botId: 'b', activeOnly: true })
    .filter(w => w.kind !== 'foreground')
  assert.equal(activeDevWorks.length, 2)
})

test('explicit claim_task / release_claim / list_claims enforce first-write-wins, ownership, and privacy', async (t) => {
  const home = tempHome()
  const { tool, stop } = await boot(home, team({ group: false, includePrivate: true }))
  t.after(async () => { await stop(); cleanup(home) })

  // Dev heartbeat claims a queue item explicitly.
  const claimed = await tool('claim_task', { key: 'queue:cleanup-42', note: 'nightly sweep' }, 'b')
  assert.match(claimed, /Claimed "queue:cleanup-42" for Dev/)

  // Second concurrent claim from Ops or Dev's own foreground fails (first-write-wins).
  await assert.rejects(
    tool('claim_task', { key: 'queue:cleanup-42' }, 'c'),
    /Not sent: task claim "queue:cleanup-42" is already held by Dev/,
  )
  await assert.rejects(
    tool('claim_task', { key: 'queue:cleanup-42' }, 'b'),
    /Not sent: task claim "queue:cleanup-42" is already held by Dev/,
  )

  // Non-owner non-Main Bot (Ops) cannot release Dev's claim.
  await assert.rejects(
    tool('release_claim', { key: 'queue:cleanup-42' }, 'c'),
    /Cannot release claim "queue:cleanup-42": it is held by Dev/,
  )

  // Private Bot's claim is hidden from non-private Bots in list_claims AND conflict refusals (including repo name).
  await tool('claim_task', { key: 'secret-org/secret-repo#9999' }, 'p')
  const opsList = await tool('list_claims', {}, 'c')
  assert.match(opsList, /queue:cleanup-42: Dev/)
  assert.doesNotMatch(opsList, /secret-org/)
  await assert.rejects(
    tool('claim_task', { key: '#9999' }, 'c'),
    (err) => /already claimed by another Bot/.test(err.message) && !/Vault/.test(err.message) && !/secret-org/.test(err.message),
  )
  const privateList = await tool('list_claims', {}, 'p')
  assert.match(privateList, /gh:secret-org\/secret-repo#9999: Vault/)

  // Owner releases claim, then Ops can acquire it.
  const released = await tool('release_claim', { key: 'queue:cleanup-42' }, 'b')
  assert.match(released, /Released task claim "queue:cleanup-42"/)
  const opsClaim = await tool('claim_task', { key: 'queue:cleanup-42' }, 'c')
  assert.match(opsClaim, /Claimed "queue:cleanup-42" for Ops/)
})

test('external post_to_group reserves invite work, resolveAgent failure strands no claim, duplicate refusal preserves request_id, and deleting a Bot releases its claims', async (t) => {
  const home = tempHome()
  const cfg = team({ group: true })
  // Make Chief (a) an external caller outside room r1 so post_to_group enters the invite path.
  cfg.rooms.r1.members = ['b', 'c']
  cfg.rooms.r1.admin = 'b'
  delete cfg.rooms.r1.sessions.a
  const { ctx, rt, tool, stop } = await boot(home, cfg)
  t.after(async () => { await stop(); cleanup(home) })

  // 0. If room resolveAgent fails transiently, no room work or claim is stranded, and retry succeeds.
  const origResolve = ctx.sessionController.resolveAgent
  let failOnce = true
  ctx.sessionController.resolveAgent = async (sessionId) => {
    if (failOnce) {
      failOnce = false
      throw new Error('room agent temporarily unavailable')
    }
    return origResolve(sessionId)
  }
  const failedPost = await tool('post_to_group', {
    group: 'Eng',
    message: '@Dev audit external invite path for #2551',
    claim_key: 'Fei-Craft/DS-Bot#2551',
    report_back: false,
  }, 'a')
  assert.match(failedPost, /Could not post in "Eng"/)
  assert.equal(rt.coordDb.listWorks({ botId: 'b', kind: 'room_work', activeOnly: true }).length, 0)
  assert.equal(rt.coordDb.getClaim('Fei-Craft/DS-Bot#2551'), undefined)

  // 1. Retry after resolveAgent recovers succeeds and reserves invite work for Dev.
  const posted = await tool('post_to_group', {
    group: 'Eng',
    message: '@Dev audit external invite path for #2551',
    claim_key: 'Fei-Craft/DS-Bot#2551',
    report_back: false,
  }, 'a')
  assert.match(posted, /Posted in "Eng"/)

  // 2. Duplicate delegate_work (both deliver_to me and deliver_to user) with request_id fails without poisoning request_id as uncertain.
  await assert.rejects(
    tool('delegate_work', {
      to: 'Dev',
      goal: 'audit external invite path for #2551',
      deliver_to: 'user',
      request_id: 'req-dup-user-1',
    }, 'c'),
    /Not sent:/,
  )
  await assert.rejects(
    tool('delegate_work', {
      to: 'Dev',
      goal: 'audit external invite path for #2551',
      request_id: 'req-dup-retry-1',
    }, 'c'),
    /Not sent:/,
  )

  // Once the invite work settles, the SAME request_id can be reused cleanly.
  const inviteWork = rt.coordDb.listWorks({ botId: 'b', kind: 'room_work' }).find(w => w.status === 'queued')
  assert.ok(inviteWork, 'expected queued room_invite work in SQLite')
  rt.coordDb.settleWork({ workId: inviteWork.workId, outcome: 'done', summary: 'done' })

  const retried = await tool('delegate_work', {
    to: 'Dev',
    goal: 'audit external invite path for #2551',
    request_id: 'req-dup-retry-1',
  }, 'c')
  assert.match(retried, /^Delegated work #W/)

  // 3. Deleting a Bot releases its unbound foreground manual claims.
  await tool('claim_task', { key: 'queue:ops-only-77' }, 'c')
  assert.equal(rt.coordDb.getClaim('queue:ops-only-77')?.botId, 'c')
  await rt.deleteBot('c')
  assert.equal(rt.coordDb.getClaim('queue:ops-only-77'), undefined)
  const reclaimed = await tool('claim_task', { key: 'queue:ops-only-77' }, 'b')
  assert.match(reclaimed, /Claimed "queue:ops-only-77" for Dev/)
})

test('active-room post_to_group reserves claim, orphaned room_invite releases claim on restart, and deliver_to="user" acquires and releases its claim', async (t) => {
  const home = tempHome()
  const cfg = team({ group: true })
  cfg.rooms.r1.members = ['b', 'c']
  cfg.rooms.r1.admin = 'b'
  delete cfg.rooms.r1.sessions.a
  const { rt, tool, stop, agentOf, emit } = await boot(home, cfg)
  t.after(async () => { await stop(); cleanup(home) })

  // 1. post_to_group into an ALREADY ACTIVE room reserves room_invite work and claim_key.
  const activeRound = {
    roomId: 'r1',
    closed: false,
    starting: false,
    abort: new AbortController(),
    slots: [],
    failed: [],
    batches: 0,
    nudge: () => {},
  }
  rt.roomProgress.set('active-round-1', activeRound)
  try {
    const activePost = await tool('post_to_group', {
      group: 'Eng',
      message: '@Dev fix active room task #8801',
      claim_key: 'Fei-Craft/DS-Bot#8801',
      report_back: false,
    }, 'a')
    assert.match(activePost, /Posted in "Eng"/)
    assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#8801')?.botId, 'b')

    await assert.rejects(
      tool('delegate_work', {
        to: 'Ops',
        goal: 'also fix #8801',
        claim_key: 'Fei-Craft/DS-Bot#8801',
      }, 'a'),
      /already held by Dev/i,
    )
  } finally {
    rt.roomProgress.delete('active-round-1')
  }

  // 2. Orphaned room_invite work releases its claim during startup reconciliation (`settleRoomBatches`).
  const orphanInvite = rt.coordDb.listWorks({ botId: 'b', kind: 'room_work' }).find(w => w.meta?.role === 'room_invite' && w.status === 'queued')
  assert.ok(orphanInvite, 'expected queued room_invite work from active-room post_to_group')
  await rt.settleRoomBatches()
  assert.equal(rt.coordDb.getWork(orphanInvite.workId)?.status, 'stopped')
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#8801'), undefined)

  // 3. deliver_to="user" acquires its claim_key atomically and releases it when the foreground turn finishes.
  const userDelegation = await tool('delegate_work', {
    to: 'Dev',
    goal: 'deliver user report for #8803',
    deliver_to: 'user',
    claim_key: 'Fei-Craft/DS-Bot#8803',
  }, 'c')
  assert.match(userDelegation, /Delegated to Dev/)
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#8803')?.botId, 'b')

  // Duplicate delegation (both private and deliver_to="user") is refused while active.
  await assert.rejects(
    tool('delegate_work', {
      to: 'Ops',
      goal: 'duplicate report for #8803',
      claim_key: 'Fei-Craft/DS-Bot#8803',
    }, 'a'),
    /already held by Dev/i,
  )
  await assert.rejects(
    tool('delegate_work', {
      to: 'Dev',
      goal: 'deliver user report for #8803',
      deliver_to: 'user',
    }, 'c'),
    /already executing this task/i,
  )

  // Complete Dev's foreground turn and verify the claim and tracking work are released.
  const devAgent = agentOf('b')
  assert.ok(devAgent && devAgent.calls.length > 0, 'expected foreground delivery to Dev')
  const userMsg = devAgent.calls[0][1]
  emit('b', 'turn/start', { turn: 1 })
  emit('b', 'user/message', { content: userMsg.content, source: userMsg.source })
  emit('b', 'assistant/message', { message: { content: [{ type: 'text', text: 'Report delivered to the user.' }] } })
  emit('b', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#8803'), undefined)

  const afterRelease = await tool('delegate_work', {
    to: 'Ops',
    goal: 'follow-up report for #8803',
    claim_key: 'Fei-Craft/DS-Bot#8803',
  }, 'a')
  assert.match(afterRelease, /^Delegated work #W/)
})

test('queued room relays survive settleRoomBatches with claims intact, multi-recipient claims hand off until last settles, and request_id covers claim_key and group retries', async (t) => {
  const home = tempHome()
  const cfg = team({ group: true })
  cfg.rooms.r1.members = ['b', 'c']
  cfg.rooms.r1.admin = 'b'
  delete cfg.rooms.r1.sessions.a
  const { rt, tool, stop, agentOf, emit } = await boot(home, cfg)
  t.after(async () => { await stop(); cleanup(home) })

  // 1a. External post_to_group queued in room inbox survives settleRoomBatches with claim intact.
  const extPosted = await tool('post_to_group', {
    group: 'Eng',
    message: '@Dev fix queued external invite #9901',
    claim_key: 'Fei-Craft/DS-Bot#9901',
  }, 'a')
  assert.match(extPosted, /^Posted in "Eng"/)
  const roomAgent = agentOf('r1')
  const extCall = roomAgent.calls.at(-1)?.[1]
  assert.ok(extCall?.source?.preopenedChildren, 'expected preopenedChildren on queued external relay')
  assert.deepEqual(extCall?.source?.claimKeys, ['Fei-Craft/DS-Bot#9901'])
  roomAgent.inbox.nextTurn.push(extCall)

  await rt.settleRoomBatches()
  const extClaimAfter = rt.coordDb.getClaim('gh:fei-craft/ds-bot#9901')
  assert.ok(extClaimAfter, 'queued external invite claim must survive settleRoomBatches')
  assert.equal(extClaimAfter.botId, 'b')

  // Stopped/cancelled preopened relays must NOT reopen fresh work when group_relay runs later.
  rt.coordDb.stopWork(extClaimAfter.workId, { reason: 'cancelled before delivery' })
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#9901'), undefined)
  roomAgent.inbox.nextTurn.length = 0
  emit('r1', 'user/message', { content: extCall.content, source: extCall.source })
  assert.deepEqual(rt.roomInbox.get('r1')?.at(-1)?.claimKeys, ['Fei-Craft/DS-Bot#9901'])
  const relayPromise = tool('group_relay', { roundId: 'round-replay-9901' }, 'r1')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#9901'), undefined, 'cancelled preopened invite must not reopen')
  rt.stopRoomRound?.('r1')
  await relayPromise.catch(() => {})

  // 1b. In-group delegate_work queued in room inbox also survives settleRoomBatches with claim intact.
  const grpPosted = await tool('delegate_work', {
    to: 'Ops',
    goal: 'handle queued group delegation #9902',
    claim_key: 'Fei-Craft/DS-Bot#9902',
  }, 'gb')
  assert.match(grpPosted, /Called Ops in "Eng"/)
  const grpCall = roomAgent.calls.at(-1)?.[1]
  assert.ok(grpCall?.source?.preopenedChildren, 'expected preopenedChildren on queued group call relay')
  roomAgent.inbox.nextTurn.push(grpCall)

  await rt.settleRoomBatches()
  const grpClaimAfter = rt.coordDb.getClaim('gh:fei-craft/ds-bot#9902')
  assert.ok(grpClaimAfter, 'queued in-group delegation claim must survive settleRoomBatches')
  assert.equal(grpClaimAfter.botId, 'c')
  roomAgent.inbox.nextTurn.length = 0
  rt.coordDb.settleWork({ workId: grpClaimAfter.workId, outcome: 'done', force: true })

  // 2. Multi-recipient post_to_group holds task-wide claim until the LAST recipient settles.
  const multiPosted = await tool('post_to_group', {
    group: 'Eng',
    message: '@Dev @Ops coordinate multi-recipient fix #9903',
    claim_key: 'Fei-Craft/DS-Bot#9903',
  }, 'a')
  assert.match(multiPosted, /^Posted in "Eng"/)
  const multiCall = roomAgent.calls.at(-1)?.[1]
  const devWorkId = multiCall?.source?.preopenedChildren?.b
  const opsWorkId = multiCall?.source?.preopenedChildren?.c
  assert.ok(devWorkId && opsWorkId, 'both named recipients must be admitted')
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#9903')?.botId, 'b')

  // Unrelated manual claim bound to Dev's work must be released when Dev settles,
  // NOT handed off to Ops along with the shared multi-recipient claim.
  rt.coordDb.claimTask({ key: 'Fei-Craft/DS-Bot#9909', botId: 'b', workId: devWorkId, source: 'manual' })
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#9909')?.workId, devWorkId)

  // First recipient finishes while second is still active -> shared claim hands off to Ops,
  // while Dev's unrelated manual claim is released.
  rt.coordDb.settleWork({ workId: devWorkId, outcome: 'done', force: true })
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#9909'), undefined, 'unrelated claim must not hand off to sibling')
  const handedOff = rt.coordDb.getClaim('gh:fei-craft/ds-bot#9903')
  assert.ok(handedOff, 'claim must stay held while second recipient is still active')
  assert.equal(handedOff.botId, 'c')
  assert.equal(handedOff.workId, opsWorkId)
  await assert.rejects(
    tool('claim_task', { key: 'Fei-Craft/DS-Bot#9903' }, 'a'),
    /already held by Ops/i,
  )

  // Last recipient finishes -> claim is finally released.
  rt.coordDb.settleWork({ workId: opsWorkId, outcome: 'done', force: true })
  assert.equal(rt.coordDb.getClaim('gh:fei-craft/ds-bot#9903'), undefined)
  const claimedAfterAll = await tool('claim_task', { key: 'Fei-Craft/DS-Bot#9903' }, 'a')
  assert.match(claimedAfterAll, /Claimed/)
  await tool('release_claim', { key: 'Fei-Craft/DS-Bot#9903' }, 'a')

  // 3. request_id fingerprint includes claim_key: same key replays, different/missing key conflicts.
  const reqFirst = await tool('delegate_work', {
    to: 'Chief',
    goal: 'verify request fingerprint with claim #9904',
    claim_key: 'Fei-Craft/DS-Bot#9904',
    request_id: 'req-claim-9904',
  }, 'c')
  assert.match(reqFirst, /^Delegated work #W/)
  const reqReplay = await tool('delegate_work', {
    to: 'Chief',
    goal: 'verify request fingerprint with claim #9904',
    claim_key: 'Fei-Craft/DS-Bot#9904',
    request_id: 'req-claim-9904',
  }, 'c')
  assert.equal(reqReplay, reqFirst)
  await assert.rejects(
    tool('delegate_work', {
      to: 'Chief',
      goal: 'verify request fingerprint with claim #9904',
      claim_key: 'Fei-Craft/DS-Bot#9999',
      request_id: 'req-claim-9904',
    }, 'c'),
    /already used for a different request/i,
  )
  await assert.rejects(
    tool('delegate_work', {
      to: 'Chief',
      goal: 'verify request fingerprint with claim #9904',
      request_id: 'req-claim-9904',
    }, 'c'),
    /already used for a different request/i,
  )

  // 4. Refused group delegate_work marks request.unsent so same request_id can be retried after release.
  await tool('claim_task', { key: 'Fei-Craft/DS-Bot#9905' }, 'a')
  await assert.rejects(
    tool('delegate_work', {
      to: 'Ops',
      goal: 'group retry after claim release #9905',
      claim_key: 'Fei-Craft/DS-Bot#9905',
      request_id: 'grp-retry-9905',
    }, 'gb'),
    /already held by Chief/i,
  )
  await tool('release_claim', { key: 'Fei-Craft/DS-Bot#9905' }, 'a')
  const grpRetryOk = await tool('delegate_work', {
    to: 'Ops',
    goal: 'group retry after claim release #9905',
    claim_key: 'Fei-Craft/DS-Bot#9905',
    request_id: 'grp-retry-9905',
  }, 'gb')
  assert.match(grpRetryOk, /Called Ops in "Eng"/)
})

test('schema migration v3 -> v4 preserves existing works and enables goal_key dedup and task_claims', (t) => {
  const home = tempHome()
  t.after(() => cleanup(home))
  const dbPath = join(home, 'coordination.sqlite')

  // Seed a v3 database without goal_key or task_claims.
  const legacy = new DatabaseSync(dbPath)
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE works (
      work_id TEXT PRIMARY KEY,
      work_ref TEXT UNIQUE,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      logical_address TEXT NOT NULL,
      status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'background',
      revision INTEGER NOT NULL DEFAULT 1,
      root_work_id TEXT NOT NULL,
      parent_work_id TEXT,
      room_id TEXT,
      title TEXT,
      origin_kind TEXT,
      im_origin_json TEXT,
      api_run_id TEXT UNIQUE,
      api_idempotency_key TEXT UNIQUE,
      api_meta_json TEXT,
      visibility TEXT NOT NULL DEFAULT 'direct',
      privacy_scoped INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      execution_kind TEXT NOT NULL DEFAULT 'dsh',
      workspace_dir TEXT,
      workspace_mode TEXT NOT NULL DEFAULT 'write',
      claim_token TEXT,
      claim_owner TEXT,
      claimed_at INTEGER,
      active_delivery_key TEXT,
      active_turn INTEGER,
      stagnation_count INTEGER NOT NULL DEFAULT 0,
      last_progress_sig TEXT,
      result_summary TEXT,
      result_ref TEXT,
      error_json TEXT,
      meta_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    INSERT INTO works (
      work_id, work_ref, bot_id, kind, logical_address, status, priority, revision,
      root_work_id, title, visibility, privacy_scoped, execution_kind, workspace_mode,
      stagnation_count, created_at, updated_at
    ) VALUES (
      'w_legacy', 'W1', 'b', 'task', 'task:w_legacy', 'running', 'interactive', 1,
      'w_legacy', 'legacy task', 'direct', 0, 'dsh', 'write', 0, 1000, 1000
    );
    PRAGMA user_version = 3;
  `)
  legacy.close()

  const db = openCoordinationDb({ path: dbPath })
  t.after(() => db.close())

  assert.equal(db.schemaVersion(), SCHEMA_VERSION)
  assert.equal(SCHEMA_VERSION, 4)

  const existing = db.getWork('w_legacy')
  assert.equal(existing?.workId, 'w_legacy')
  assert.equal(existing?.goalKey, null)

  // New goal_key dedup & task_claims work immediately on the migrated DB.
  const created = db.createWork({
    workId: 'w_new',
    workRef: 'W2',
    botId: 'b',
    kind: 'task',
    status: 'running',
    goal: 'Fix #2551 after migration',
    claimKeys: ['gh:2551'],
  })
  assert.equal(created.work.goalKey, normalizeGoalKey('Fix #2551 after migration'))
  assert.equal(db.getClaim('gh:2551')?.workId, 'w_new')

  assert.throws(
    () => db.createWork({
      workId: 'w_dup',
      workRef: 'W3',
      botId: 'b',
      kind: 'task',
      status: 'running',
      goal: '  Fix   #2551 after migration  ',
    }),
    error => error?.code === 'coordination/duplicate_goal',
  )
})
