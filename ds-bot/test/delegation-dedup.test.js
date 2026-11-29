// Regression tests for #2551 (the same task admitted through several entry points starts
// parallel executors) and #2359 (a peer message to a busy Bot is turned into a background
// executor which re-runs the same side effects).
//
// The fix is admission dedup inside the coordination ledger: delegations carry a normalized
// goal key plus external-reference claim keys in the work's meta, and admission refuses a
// second active executor for the same goal or overlapping claims — merging the content as a
// revision into the single running execution instead of spawning a parallel one.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { extractClaimKeys, normalizeGoalKey, stripLeadingMentions } from '../src/host/handoffs.js'
import { fakeContext } from './fake-ctx.js'

const waitFor = async (check, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(r => setTimeout(r, 10))
  }
}

const makeTeam = (over = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    b: { id: 'b', name: 'Helper', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'dm-c', createdAt: 3 },
    ...over.bots,
  },
  rooms: over.rooms ?? {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  works: over.works ?? {},
  questions: {},
  views: {},
  prefs: over.prefs ?? {},
  revision: 0,
})

async function startEnv({ team = makeTeam(), forkImpl, resolveAgentImpl } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-dedup-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const agentMap = new Map()
  const prompts = []
  const forkedCalls = []
  const createdSessions = []
  const deliveries = []
  let seqId = 0

  const makeAgent = (id) => {
    const events = []
    const followups = []
    const injected = []
    const cancelled = []
    const session = {
      id,
      header: { cwd: workDir },
      events,
      _appending: false,
      requestHeader: () => undefined,
      snapshotEvents: () => [...events],
    }
    const inbox = {
      nextStep: [],
      nextTurn: [],
      locate(msgId) {
        for (const [target, list] of [['next-turn', this.nextTurn], ['next-step', this.nextStep]]) {
          const index = list.findIndex(item => item?.id === msgId)
          if (index !== -1) return { target, index }
        }
        return undefined
      },
      prepend(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).unshift(msg) },
      append(queue, msg) { (queue === 'next-step' ? this.nextStep : this.nextTurn).push(msg) },
      remove(msgId) {
        if (session._appending) throw new Error('session append cannot reenter while another append is being published')
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(item => item?.id === msgId)
          if (at !== -1) { list.splice(at, 1); return true }
        }
        return false
      },
    }
    const agent = {
      id,
      session,
      status: 'idle',
      ctx: {
        tools: { register: () => () => {}, restrict: () => () => {} },
        on: () => () => {},
        effect: fn => fn?.(),
      },
      inbox,
      send: (msg, target = 'next-turn') => { inbox.append(target, msg) },
      followup: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer: (msg) => {
        followups.push(msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject: (msg) => { injected.push(msg) },
      cancel: (cause) => cancelled.push(cause),
      followups,
      injected,
      cancelled,
    }
    agentMap.set(id, agent)
    return agent
  }

  for (const bot of Object.values(team.bots)) makeAgent(bot.sessionId ?? bot.id)

  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async ({ title, cwd }) => {
        const sessionId = `ses-${++seqId}`
        createdSessions.push({ sessionId, title, cwd })
        makeAgent(sessionId)
        return { sessionId }
      },
      fork: async (opts) => {
        forkedCalls.push(opts)
        if (forkImpl !== undefined) {
          return forkImpl(opts, () => {
            const sessionId = `fork-${++seqId}`
            makeAgent(sessionId)
            return sessionId
          })
        }
        const sessionId = `fork-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async (sessionId) => {
        if (resolveAgentImpl !== undefined) return resolveAgentImpl(sessionId, () => agentMap.get(sessionId) ?? makeAgent(sessionId))
        return { agent: agentMap.get(sessionId) ?? makeAgent(sessionId) }
      },
      selectModel: async () => {},
      prompt: async (req) => { prompts.push(req) },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  const origGet = ctx.get
  ctx.connection.fetch.register = () => () => {}
  Object.assign(ctx, { get: name => (name === 'agents' ? agentMap : origGet(name)) })

  const rt = createRuntime(ctx, { home })
  await rt.load()
  const origDeliver = rt.deliver
  rt.deliver = async (opts) => {
    deliveries.push(opts)
    return origDeliver(opts)
  }

  const tool = name => rt.teamTools.find(item => item.name === name)
  const emit = async (sessionId, type, data = {}) => {
    const agent = agentMap.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    agent.session._appending = true
    try {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) await listener(agent.session, event)
      }
    } finally {
      agent.session._appending = false
    }
    if (type === 'agent/inbox/spliced') {
      for (const message of data.inserted ?? []) {
        for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
          listener({ agent, message })
        }
      }
    }
    await new Promise(r => setTimeout(r, 0))
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { home, ctx, rt, agentMap, prompts, forkedCalls, createdSessions, deliveries, tool, emit, stop }
}

const execOf = (agent, callId = 'c1') => ({ agent, callId, name: 'delegate_work', signal: AbortSignal.timeout(10_000) })

const activeNonFgWorks = rt => rt.coordDb.listWorks({ activeOnly: true, limit: 5000 }).filter(w => w.kind !== 'foreground')

// Marks Helper (b) busy in its foreground chat the way #2359 describes: a running turn
// with tool activity, so peer delegations go to a `bot-handoff` background task.
async function makeHelperBusy(env) {
  const dmB = env.agentMap.get('dm-b')
  dmB.status = 'running'
  await env.emit('dm-b', 'turn/start', { turn: 1 })
  await env.emit('dm-b', 'tool/call', { callId: 'tc-fg', name: 'bash', arguments: '{}' })
}

test('normalizeGoalKey and extractClaimKeys key one task across entry-point phrasings', () => {
  assert.equal(normalizeGoalKey('  Clean  up   the stale branches  '), 'clean up the stale branches')
  assert.equal(normalizeGoalKey('Clean up the stale branches'), 'clean up the stale branches')
  assert.equal(normalizeGoalKey(''), undefined)
  assert.equal(normalizeGoalKey(undefined), undefined)
  assert.deepEqual(extractClaimKeys('Fix the failures in #2551 first'), ['#2551'])
  assert.deepEqual(extractClaimKeys('Look at Fei-Craft/DS-Bot#2359 and close #2400'), ['fei-craft/ds-bot#2359', '#2400'])
  assert.deepEqual(extractClaimKeys('See https://github.com/Fei-Craft/DS-Bot/issues/2359 for details'), ['fei-craft/ds-bot#2359'])
  assert.equal(stripLeadingMentions('@Helper Clean up the branches'), 'Clean up the branches')
  assert.equal(stripLeadingMentions('@Helper, @Tester: run the suite'), 'run the suite')
  assert.equal(stripLeadingMentions('No mention here'), 'No mention here')
})

test('#2551: the exact same goal delegated twice to a busy Bot starts ONE executor; the repeat merges as a revision', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  const first = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  assert.match(first, /background task while its foreground chat is busy/)
  assert.equal(env.rt.botOf('b').tasks.length, 1)
  const workId = env.rt.botOf('b').tasks[0].exchangeId
  const firstWork = env.rt.coordDb.getWork(workId)
  assert.equal(typeof firstWork.meta?.goalKey, 'string', 'admitted work must carry its normalized goal key')

  // The same batch dispatched again (a second entry point) must NOT spawn a second executor.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.match(error.message, /already executing this exact task/)
      assert.match(error.message, /added as a revision/)
      assert.equal(error.details?.existingWorkId, workId)
      assert.equal(error.details?.merged, true)
      return true
    },
  )
  assert.equal(env.rt.botOf('b').tasks.length, 1, 'no second bot-handoff task may be spawned')
  assert.equal(env.createdSessions.length, 1, 'no second background session may be created')
  assert.equal(activeNonFgWorks(env.rt).length, 1, 'exactly one active delegation work exists')

  // The repeated content is not lost: it sits in the existing work's inbox as a revision
  // which blocks settlement until consumed, so the single execution reads it once.
  const inbox = env.rt.coordDb.listInbox?.(workId) ?? []
  const revise = inbox.find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined, 'the repeated content must be merged as a revision, not dropped')
  assert.match(revise.payload?.renderedText ?? '', /not a new task · do not restart/)
  assert.match(revise.payload?.renderedText ?? '', /Clean up the stale branches/)
})

test('#2551: whitespace and case drift in the repeated goal is caught by normalization', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: '  clean   up the stale   branches ' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal',
  )
  assert.equal(env.rt.botOf('b').tasks.length, 1)
})

test('#2551: settled work releases the key, and different goals or different bots are unaffected', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  const workId = env.rt.botOf('b').tasks[0].exchangeId

  // A different task for the same Bot is a different assignment: admitted in parallel.
  const other = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the release notes' }, execOf(dmA))
  assert.match(other, /Delegated/)
  assert.equal(env.rt.botOf('b').tasks.length, 2)

  // The same task for a DIFFERENT Bot is unaffected (goal dedup is per callee).
  const tester = await env.tool('delegate_work').execute({ to: 'Tester', goal: 'Clean up the stale branches' }, execOf(dmA))
  assert.match(tester, /Delegated/)

  // Once the first work settles, re-assignment of the same goal is admitted again.
  env.rt.coordDb.settleWork({ workId, outcome: 'done', force: true, summary: 'done' })
  const again = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  assert.match(again, /Delegated/)
})

test('#2551: a differently-phrased repeat naming the same issue collides through claim keys (#2359 approval-notice shape)', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Apply the cleanup batch for #2551: reset, reinstall, restart' }, execOf(dmA))
  const workId = env.rt.botOf('b').tasks[0].exchangeId

  // The follow-up is phrased completely differently but names the same reference:
  // it must never become a second executor, and its content merges into the running one.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'The user approved the plan in #2551, you may proceed' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.via, 'claim')
      assert.equal(error.details?.existingWorkId, workId)
      assert.equal(error.details?.merged, true)
      return true
    },
  )
  assert.equal(env.rt.botOf('b').tasks.length, 1, 'no second executor for the approval notice')
  const inbox = env.rt.coordDb.listInbox?.(workId) ?? []
  assert.ok(inbox.some(msg => msg.kind === 'revise' && (msg.payload?.renderedText ?? '').includes('you may proceed')))
})

test('#2551: disjoint sibling sub-batches parallelize while overlapping scopes collide', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Handle the epic #100' }, execOf(dmA))

  // A narrower scope fully inside the epic collides (subset overlap).
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Do the #100 cleanup now' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.via === 'claim',
  )

  // Sibling sub-batches of the same epic are disjoint scopes: both are admitted.
  const s1 = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Sub-batch one: #101' }, execOf(dmA))
  assert.match(s1, /Delegated/)
  const s2 = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Sub-batch two: #102' }, execOf(dmA))
  assert.match(s2, /Delegated/)
})

test('#2551: a claim collision across Bots is refused naming the owner and merges nothing', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Tester already runs the cleanup of #2551.
  await env.tool('delegate_work').execute({ to: 'Tester', goal: 'Run the cleanup batch of #2551' }, execOf(dmA))

  // Handing overlapping scope to Helper too is refused: first-write-wins, team-wide.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up everything in #2551' }, execOf(dmA)),
    (error) => {
      assert.equal(error.code, 'coordination/duplicate_goal')
      assert.equal(error.details?.via, 'claim')
      assert.equal(error.details?.executorBotId, 'c')
      assert.match(error.message, /already claimed/)
      assert.match(error.message, /Nothing was delivered/)
      return true
    },
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'the refused delegation spawns no executor')
  const helperWorks = activeNonFgWorks(env.rt).filter(w => w.botId === 'b')
  assert.equal(helperWorks.length, 0)
})

test('#2359: a duplicate notice to a busy Bot is merged as input, never executed by a parallel background session', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  const dmB = env.agentMap.get('dm-b')
  await makeHelperBusy(env)

  // Entry 1: the coordinator delegates the side-effecting batch while Helper is busy.
  const first = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Reset the checkout, reinstall dependencies and restart the service for #2359' }, execOf(dmA))
  assert.match(first, /background task while its foreground chat is busy/)
  const task = env.rt.botOf('b').tasks[0]
  const workId = task.exchangeId

  // Entry 2: the approval notice repeats the same command sequence. Before the fix it was
  // turned into a second bot-handoff session which re-ran the commands in parallel.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'User approved. Reset the checkout, reinstall dependencies and restart the service for #2359' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.merged === true,
  )
  assert.equal(env.rt.botOf('b').tasks.length, 1, 'exactly one executor exists')
  assert.equal(env.createdSessions.length, 1, 'exactly one background session exists')

  // The single executor finishes its work; the merged revision blocks silent settlement,
  // and exactly one reply returns to the caller — no duplicated execution chain.
  const taskSid = task.sessionId
  const taskAgent = env.agentMap.get(taskSid)
  const deliveredReq = taskAgent.followups.find(m => m.source?.role === 'request')
  assert.ok(deliveredReq !== undefined)
  await env.emit(taskSid, 'turn/start', { turn: 1 })
  await env.emit(taskSid, 'user/message', { content: deliveredReq.content, source: deliveredReq.source })
  await env.emit(taskSid, 'assistant/message', { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'Service restarted cleanly.' }] } })
  await env.emit(taskSid, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await waitFor(() => {
    const w = env.rt.coordDb.getWork(workId)
    return w !== undefined && (w.status === 'done' || w.status === 'queued' || w.status === 'running')
  })
  // Helper's foreground session was never disturbed and no extra session consumed the notice as a fresh instruction.
  assert.equal(env.rt.botOf('b').sessionId, 'dm-b')
  assert.equal(dmB.followups.filter(m => m.source?.role === 'request').length, 0, 'the notice never reaches the busy foreground as a new request')
})

test('#2551: a group mention repeating a privately delegated goal opens no second room work', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Private entry point: the cleanup batch goes to Helper as a tracked work.
  await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA))
  const privateWorkId = env.rt.botOf('b').tasks[0].exchangeId
  assert.ok(privateWorkId !== undefined)

  // Group entry point: the same batch repeated as a room call must not open a second work.
  const room = env.rt.roomOf('r1')
  const opened = env.rt.openRoomCall(room, 'a', [env.rt.botOf('b')], { goalText: '@Helper Clean up the stale branches' })
  assert.equal(opened.duplicate, true, 'the repeated group call is a duplicate, not a new admission')
  assert.equal(opened.children.length, 0)
  assert.equal(opened.parentWork, undefined, 'no orphaned caller barrier is created for a fully duplicate call')

  // Its content merged into the private execution as a revision — one executor, no input lost.
  const inbox = env.rt.coordDb.listInbox?.(privateWorkId) ?? []
  const revise = inbox.find(msg => msg.kind === 'revise')
  assert.ok(revise !== undefined)
  assert.match(revise.payload?.text ?? '', /Clean up the stale branches/)

  // A genuinely different group call is still admitted normally.
  const fresh = env.rt.openRoomCall(room, 'a', [env.rt.botOf('c')], { goalText: '@Tester Write the load-test plan' })
  assert.equal(fresh.duplicate, undefined)
  assert.equal(fresh.children.length, 1)
  assert.equal(fresh.children[0].work.meta?.goalKey, 'write the load-test plan')

  // A duplicate inside the SAME room adds no revision either: the mention is already in
  // the room log the callee reads, so a revision would only churn the orchestration.
  const sameRoom = env.rt.openRoomCall(room, 'a', [env.rt.botOf('c')], { goalText: '@Tester Write the load-test plan' })
  assert.equal(sameRoom.duplicate, true)
  const testerInbox = env.rt.coordDb.listInbox?.(fresh.children[0].work.workId) ?? []
  assert.equal(testerInbox.filter(msg => msg.kind === 'revise').length, 0, 'no revision churn for same-room duplicates')
})

test('#2551: reverse cross-entry order — a group-admitted goal dedups the later private repeat', async (t) => {
  const env = await startEnv({
    team: makeTeam({
      rooms: {
        r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {} },
      },
    }),
  })
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')
  await makeHelperBusy(env)

  // Group entry point first.
  const room = env.rt.roomOf('r1')
  const opened = env.rt.openRoomCall(room, 'a', [env.rt.botOf('b')], { goalText: '@Helper Clean up the stale branches' })
  assert.equal(opened.children.length, 1)
  assert.equal(opened.children[0].work.meta?.goalKey, 'clean up the stale branches')

  // The private repeat collides with the room work and spawns no bot-handoff executor.
  await assert.rejects(
    () => env.tool('delegate_work').execute({ to: 'Helper', goal: 'Clean up the stale branches' }, execOf(dmA)),
    (error) => error.code === 'coordination/duplicate_goal' && error.details?.merged === true,
  )
  assert.equal((env.rt.botOf('b').tasks ?? []).length, 0, 'no private executor is spawned for the duplicate')
  const inbox = env.rt.coordDb.listInbox?.(opened.children[0].work.workId) ?? []
  assert.ok(inbox.some(msg => msg.kind === 'revise'), 'the private repeat merged into the room work as a revision')
})

test('normal delegations to an idle Bot still work unchanged', async (t) => {
  const env = await startEnv()
  t.after(env.stop)
  const dmA = env.agentMap.get('dm-a')

  const res = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Check the API contract' }, execOf(dmA))
  assert.match(res, /Delegated work #W\d+ to Helper/)
  const works = activeNonFgWorks(env.rt)
  assert.equal(works.length, 1)
  assert.equal(works[0].meta?.goalKey, 'check the api contract')

  // A different goal right after is admitted in parallel, as before.
  const second = await env.tool('delegate_work').execute({ to: 'Helper', goal: 'Write the release notes' }, execOf(dmA))
  assert.match(second, /Delegated work #W\d+ to Helper/)
  assert.equal(activeNonFgWorks(env.rt).length, 2)
})
