// Regression & real-runtime contract tests for #2947:
// `answer_work` returns ok on waiting work, but target Bot drops to idle without resuming.
import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { install as installCoordDb, openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installDelivery } from '../src/host/delivery.js'
import { install as installHandoffs } from '../src/host/handoffs.js'
import { install as installLedger } from '../src/host/ledger.js'
import { install as installTools } from '../src/host/tools.js'
import { REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { textOf } from '../src/host/text.js'

const tempDirs = []
const activeEnvs = []

function makeHome(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dsb-2947-${tag}-`))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop()
    try { await env.rt?.ledger?.flush?.() } catch {}
    try { env.rt?.coordDb?.close?.() } catch {}
    try { await env.ctx?.fiber?.dispose?.() } catch {}
    try { await env.ctx?.scope?.dispose?.() } catch {}
    try { env.ctx?.dispose?.() } catch {}
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 5 })
  }
})

async function waitUntil(predicate, timeoutMs = 6_000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
}

async function* textStream(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

async function* toolCallStream(id, name, args = {}) {
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) },
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

class RecordingStreamAdapter extends LlmAdapter {
  constructor(calls, handler) {
    super()
    this.calls = calls
    this.handler = handler
  }

  providerInfo(provider) {
    return { id: provider, name: provider }
  }

  async *stream(options) {
    const messages = options.messages ?? []
    const userTexts = messages.filter(m => m.role === 'user').map(m => textOf(m.content))
    const hasToolResults = messages.some(m => m.role === 'tool')
    const entry = {
      sessionId: options.sessionId,
      userTexts,
      hasToolResults,
      callIndex: this.calls.filter(c => c.sessionId === options.sessionId).length + 1,
    }
    this.calls.push(entry)
    yield* this.handler(options, entry)
  }
}

class RealSessionQuery extends SessionQueryEngine {
  async searchSessions() { return { items: [], hasMore: false } }
  async searchEvents() { throw new Error('unused') }
}

async function bootRealRuntime(tag, { bots, llmHandler, warn } = {}) {
  const home = makeHome(tag)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(jsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
  await ctx.plugin(RealSessionQuery)
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false })
  await ctx.plugin(ToolsService)
  await ctx.plugin(nativeToolExecutor)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })

  const llmCalls = []
  ctx.llm.registerAdapter(['mock'], new RecordingStreamAdapter(llmCalls, llmHandler))

  const state = {
    bots,
    rooms: {},
    exchanges: [],
    works: {},
    questions: {},
    views: {},
    switching: {},
  }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 120,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: (sid) => {
      for (const b of Object.values(state.bots)) {
        if (b.sessionId === sid || b.id === sid) return b.id
      }
      return undefined
    },
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: warn ?? (() => {}),
    teamFolder: () => home,
    sessionFolder: () => home,
    attachLong: async text => ({ text }),
    runningJobs: () => [],
    hasSubagents: () => false,
    waitsForApproval: () => false,
    resolveLogicalSession: (addr) => {
      if (typeof addr !== 'string') return undefined
      if (addr.startsWith('foreground:')) return rt.chatOf(addr.slice('foreground:'.length))
      if (addr.startsWith('task:')) {
        const w = rt.coordDb?.getWorkByLogicalAddress?.(addr) ?? rt.coordDb?.getWork?.(addr.slice('task:'.length))
        return w?.sessionId ?? (w?.botId ? rt.chatOf(w.botId) : undefined)
      }
      return undefined
    },
    returnAddress: ({ botId, workId }) => {
      if (workId && !workId.startsWith('fg:')) return `task:${workId}`
      return `foreground:${botId}`
    },
  }
  for (const b of Object.values(state.bots)) {
    rt.chatOwners.set(b.sessionId, b.id)
  }

  installCoordDb(rt)
  installLedger(rt)
  installAdapter(rt)
  installDelivery(rt)
  installHandoffs(rt)
  rt.resolveAgent = async (sessionId) => {
    const live = ctx.agents.get(sessionId)
    if (live) return live
    return (await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'm' } })).agent
  }
  installTools(rt)
  for (const tool of rt.teamTools) {
    ctx.tools.register(tool)
  }

  const openTurn = new Map()
  const lastText = new Map()
  ctx.on('session/event', (session, event) => {
    const sid = session.id
    if (event.type === 'turn/start') {
      openTurn.set(sid, event.data.turn)
      lastText.delete(sid)
      rt.live.set(sid, { turn: event.data.turn, kind: 'direct' })
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: sid, turn: event.data.turn })
    } else if (event.type === 'user/message') {
      const src = event.data.source
      const entry = rt.live.get(sid)
      if (entry) {
        if (src?.kind === SOURCE_KIND) {
          entry.info = src
          entry.kind = src.role === 'reply' ? 'reply' : 'request'
        } else if (src?.kind === REPLY_KIND && src.coordDirectContinuation === true) {
          entry.info = src
          entry.userInput = true
        } else if (src?.kind === 'user') {
          entry.kind = 'direct'
          entry.userInput = true
        }
      }
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: sid, turn: openTurn.get(sid), source: src })
    } else if (event.type === 'assistant/message') {
      const text = textOf(event.data.message.content).trim()
      if (text !== '') lastText.set(sid, text)
    } else if (event.type === 'turn/end') {
      const text = lastText.get(sid) ?? ''
      openTurn.delete(sid)
      rt.live.delete(sid)
      const kind = event.data.reason.kind
      rt.notifyTurnLifecycle({
        type: kind === 'yielded' ? 'turn/yielded' : kind === 'error' ? 'turn/failed' : kind === 'aborted' ? 'turn/aborted' : 'turn/ended',
        sessionId: sid,
        turn: event.data.turn,
        reasonKind: kind,
        text,
      })
    }
  })

  for (const bot of Object.values(state.bots)) {
    const h = await ctx.agents.create({ sessionId: bot.sessionId, agentOptions: { provider: 'mock', model: 'm' } })
    await ctx.sessions.flush(h.agent.session)
  }

  const env = { ctx, rt, home, state, llmCalls }
  activeEnvs.push(env)
  return env
}

function makeFakeAgent(sessionId, { status = 'idle' } = {}) {
  const followups = []
  return {
    id: sessionId,
    status,
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    capabilities: { zeroWakeNote: false },
    followup(msg, opts) { followups.push({ msg, opts }) },
    steer(msg, opts) { followups.push({ msg, opts, steer: true }) },
    whenIdle: () => Promise.resolve(),
    followups,
  }
}

function makeFakeCtx(agentsMap) {
  const cleanups = []
  return {
    sessionController: {
      capabilities: {},
      async resolveAgent(id) {
        const agent = agentsMap.get(id)
        return agent ? { agent } : { error: { code: 'session/not-found', message: `missing ${id}` } }
      },
    },
    sessions: { async flush() {} },
    tools: { guard: () => () => {} },
    on() { return () => {} },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return { get: id => agentsMap.get(id), list: () => [...agentsMap.values()] }
      }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

function makeHostStub(tag, { bots, agentsMap, resolveAgentOverride } = {}) {
  const home = makeHome(tag)
  const ctx = makeFakeCtx(agentsMap)
  const state = { bots, rooms: {}, exchanges: [], works: {}, questions: {}, views: {}, switching: {} }
  const rt = {
    ctx,
    home,
    state,
    live: new Map(),
    teamTools: [],
    chatOwners: new Map(Object.values(bots).map(b => [b.sessionId, b.id])),
    groupOwners: new Map(),
    taskOwners: new Map(),
    pastOwners: new Map(),
    schedulerReconcileIntervalMs: 0,
    schedulerRetryInitialMs: 40,
    schedulerRetryMaxMs: 120,
    botOf: id => state.bots[id],
    bots: () => Object.values(state.bots),
    findBot: name => Object.values(state.bots).find(b => b.name === name || b.id === name),
    isMain: id => state.bots[id]?.role === 'main',
    isBotSession: sid => rt.chatOwners.has(sid),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    roomOf: id => state.rooms[id],
    roomsOf: () => [],
    groupSessionsOf: () => [],
    ensureCapabilities: async () => {},
    shouldSpawnPeerTask: () => false,
    selfOf: sid => Object.values(state.bots).find(b => b.sessionId === sid || b.id === sid)?.id,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    ensureReady: async () => {},
    touch: () => {},
    warn: () => {},
    teamFolder: () => home,
    sessionFolder: () => home,
    attachLong: async text => ({ text }),
    runningJobs: () => [],
    hasSubagents: () => false,
    waitsForApproval: () => false,
    resolveLogicalSession: (addr) => {
      if (typeof addr !== 'string') return undefined
      if (addr.startsWith('foreground:')) return rt.chatOf(addr.slice('foreground:'.length))
      if (addr.startsWith('task:')) {
        const w = rt.coordDb?.getWorkByLogicalAddress?.(addr) ?? rt.coordDb?.getWork?.(addr.slice('task:'.length))
        return w?.sessionId ?? (w?.botId ? rt.chatOf(w.botId) : undefined)
      }
      return undefined
    },
    returnAddress: ({ botId, workId }) => (workId && !workId.startsWith('fg:') ? `task:${workId}` : `foreground:${botId}`),
    resolveAgent: resolveAgentOverride ?? (async (sid) => {
      const a = agentsMap.get(sid)
      if (!a) {
        const err = new Error(`Session not found: ${sid}`)
        err.code = 'session/not-found'
        throw err
      }
      return a
    }),
  }
  installCoordDb(rt)
  installLedger(rt)
  installAdapter(rt)
  installDelivery(rt)
  installHandoffs(rt)
  installTools(rt)
  const env = { ctx, rt, home, state, agentsMap }
  activeEnvs.push(env)
  return env
}

describe('#2947 answer_work reliable resume and stranded running work recovery', () => {
  it('real-runtime contract: ask_back -> answer_work resumes worker and delivers final result even with stale fallback yield marker', async () => {
    let workerPhase = 0
    let mainPhase = 0
    let injectedStaleFallback = false
    let envRef

    const env = await bootRealRuntime('real-ask-answer', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      llmHandler: async function* (options, entry) {
        if (options.sessionId === 'sess-main') {
          const lastUser = entry.userTexts.at(-1) ?? ''
          if (mainPhase === 0) {
            mainPhase = 1
            yield* toolCallStream('tc-del-1', 'delegate_work', { to: 'Builder', goal: 'Ship feature X' })
            return
          }
          if (mainPhase === 1 && entry.hasToolResults) {
            mainPhase = 2
            yield* textStream('Delegated to Builder.')
            return
          }
          if (lastUser.includes('asks before continuing')) {
            if (mainPhase === 2) {
              mainPhase = 3
              // Simulate a stale fallbackYieldedSessions marker left on sess-worker
              // before answer_work wakes Builder's resumed turn.
              if (!injectedStaleFallback) {
                injectedStaleFallback = true
                envRef.rt.yieldToolTurn({ sessionId: 'sess-worker' }, 'stale_prior_yield')
              }
              yield* toolCallStream('tc-ans-1', 'answer_work', { answer: 'Use PostgreSQL.' })
              return
            }
            yield* textStream('[PASS]')
            return
          }
          if (lastUser.includes('FINAL_REPORT_2947')) {
            yield* textStream('Main received FINAL_REPORT_2947.')
            return
          }
          yield* textStream('Main idle.')
          return
        }

        if (options.sessionId === 'sess-worker') {
          const lastUser = entry.userTexts.at(-1) ?? ''
          if (workerPhase === 0) {
            workerPhase = 1
            yield* toolCallStream('tc-ask-1', 'ask_back', { question: 'Which DB should I use?' })
            return
          }
          if (lastUser.includes('Use PostgreSQL.')) {
            // Exercise a multi-step tool call after answer_work so a stale fallback yield
            // marker at step > 1 would have aborted this turn without settling if not cleared.
            if (workerPhase === 1) {
              workerPhase = 2
              yield* toolCallStream('tc-list-1', 'list_bots', {})
              return
            }
            workerPhase = 3
            yield* textStream('FINAL_REPORT_2947: shipped with PostgreSQL.')
            return
          }
          yield* textStream('Unexpected worker turn.')
        }
      },
    })
    envRef = env

    const mainAgent = env.ctx.agents.get('sess-main')
    mainAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Ask Builder to ship feature X' }], source: { kind: 'user' } }))

    await waitUntil(() => {
      const works = env.rt.coordDb.listWorks({ botId: 'worker', limit: 10 }).filter(w => w.kind !== 'foreground')
      return works.length === 1 && works[0].status === 'done'
    })

    const workerWork = env.rt.coordDb.listWorks({ botId: 'worker', limit: 10 }).find(w => w.kind !== 'foreground')
    assert.equal(workerWork.status, 'done')
    assert.match(workerWork.resultSummary ?? '', /FINAL_REPORT_2947/)

    await waitUntil(() => env.llmCalls.some(c => c.sessionId === 'sess-main' && c.userTexts.some(t => t.includes('FINAL_REPORT_2947'))))
  })

  it('recovers a work stranded in running with an open ask wait when answer_work runs', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('stranded-running-answer', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-stranded',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Investigate bug',
      initialMessage: { text: 'Investigate bug', payload: { role: 'request', text: 'Investigate bug' } },
    })
    const work = { id: delegated.childWork.workId }

    // Worker claims work (status = 'running', claimed_inbox_seq = 1) and calls ask_back,
    // but suppose turn/end missed so status stayed `running` even though worker session is idle.
    const claim = env.rt.coordDb.claimReady({ workId: work.id })
    assert.ok(claim)
    env.rt.coordDb.beginDeliveryAttempt({ workId: work.id, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    const asked = env.rt.askBackWork(work.id, 'Need confirmation?')
    assert.equal(asked.status, 'asked')
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')

    const answerTool = env.rt.teamTools.find(t => t.name === 'answer_work')
    const reply = await answerTool.execute(
      { work_id: work.id, answer: 'Confirmed, proceed.' },
      { agent: { id: 'sess-main', session: { id: 'sess-main' } } },
    )

    assert.match(reply, /will resume and return the result when done/)
    assert.equal(workerAgent.followups.length, 1, 'answer must be dispatched immediately to worker')
    assert.match(textOf(workerAgent.followups[0].msg.content), /Confirmed, proceed\./)
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')
  })

  it('resolveWait directly wakes a running work whose claim_token is already null', () => {
    const dbPath = join(makeHome('null-claim'), 'coordination.sqlite')
    const db = openCoordinationDb({ path: dbPath })
    try {
      const fg = db.ensureForegroundWork({ botId: 'main', sessionId: 'sess-main' }).work
      db.createWork({ workId: 'w-null-claim', botId: 'worker', kind: 'task', logicalAddress: 'task:w-null-claim', sessionId: 'sess-worker', status: 'queued' })
      db.createCall({ parentWorkId: fg.workId, childWorkId: 'w-null-claim', callerBotId: 'main', calleeBotId: 'worker', returnAddress: 'foreground:main', initialMessage: { text: 'go' } })
      const claim = db.claimReady({ workId: 'w-null-claim' })
      assert.ok(claim)
      const ask = db.askBack({ askerWorkId: 'w-null-claim', targetWorkId: fg.workId, bodyPreview: 'q?' })
      // Simulate corrupted/cleared claim_token while status stayed `running`.
      const raw = new DatabaseSync(dbPath)
      raw.prepare('UPDATE works SET claim_token = NULL, active_delivery_key = NULL WHERE work_id = ?').run('w-null-claim')
      raw.close()

      const res = db.resolveWait({
        waitId: ask.wait.waitId,
        status: 'resolved',
        inboxMessage: { kind: 'answer', bodyPreview: 'yes', payload: { role: 'answer', text: 'yes' } },
      })
      assert.equal(res.resolved, true)
      assert.equal(res.workWoken, true)
      assert.equal(res.work.status, 'queued')
      assert.equal(db.peekReady({ botId: 'worker' }).some(r => r.workId === 'w-null-claim'), true)
    } finally {
      db.close()
    }
  })

  it('reconcileScheduler recovers stranded running work with unread answer while protecting live turns', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker', { status: 'running' })
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('reconcile-running-guard', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-reconcile',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Check reconcile',
      initialMessage: { text: 'Check reconcile', payload: { role: 'request', text: 'Check reconcile' } },
    })
    const work = { id: delegated.childWork.workId }
    const claim = env.rt.coordDb.claimReady({ workId: work.id })
    env.rt.coordDb.beginDeliveryAttempt({ workId: work.id, claimToken: claim.claimToken, throughSeq: claim.claimedInboxSeq, sessionId: 'sess-worker' })
    env.rt.askBackWork(work.id, 'Question?')
    env.rt.answerWork(work.id, 'Answer!')
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')

    // While worker agent is still running a live turn, reconcileScheduler must NOT touch it.
    const whileLive = env.rt.reconcileScheduler({ reason: 'test_live', kick: false })
    assert.equal(whileLive.swept, 0)
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'running')

    // Once the live turn is gone (session idle, inbox empty), reconcileScheduler heals and wakes it.
    workerAgent.status = 'idle'
    const afterIdle = env.rt.reconcileScheduler({ reason: 'test_idle', kick: false })
    assert.ok(afterIdle.swept >= 1)
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'queued')
    assert.equal(env.rt.coordDb.peekReady({ botId: 'worker' }).some(r => r.workId === work.id), true)
  })

  it('answer_work reports dispatch failure honestly instead of returning ok, and statusOf surfaces queued works instead of idle', async () => {
    const mainAgent = makeFakeAgent('sess-main')
    const workerAgent = makeFakeAgent('sess-worker')
    const agentsMap = new Map([['sess-main', mainAgent], ['sess-worker', workerAgent]])
    const env = makeHostStub('honest-answer-outcome', {
      bots: {
        main: { id: 'main', name: 'Chief', role: 'main', sessionId: 'sess-main' },
        worker: { id: 'worker', name: 'Builder', role: 'member', sessionId: 'sess-worker' },
      },
      agentsMap,
    })

    const fgMain = env.rt.ensureForegroundWorkForBot('main')
    const delegated = env.rt.createCall({
      workId: 'w-2947-fail',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Fail resume test',
      initialMessage: { text: 'Fail resume test', payload: { role: 'request', text: 'Fail resume test' } },
    })
    const work = { id: delegated.childWork.workId }
    const claim = env.rt.coordDb.claimReady({ workId: work.id })
    env.rt.askBackWork(work.id, 'Need input')
    env.rt.coordDb.yieldWork({ workId: work.id, claimToken: claim.claimToken, expectedRevision: claim.claimedRevision, expectedInboxSeq: claim.claimedInboxSeq })
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'waiting')

    // Remove worker session so dispatch fails with session/not-found.
    agentsMap.delete('sess-worker')
    const answerTool = env.rt.teamTools.find(t => t.name === 'answer_work')
    await assert.rejects(
      () => answerTool.execute(
        { work_id: work.id, answer: 'Go ahead' },
        { agent: { id: 'sess-main', session: { id: 'sess-main' } } },
      ),
      /resuming failed|could not wake/i,
    )
    assert.equal(env.rt.coordDb.getWork(work.id).status, 'failed')

    // Verify statusOf surfaces a queued delegated work instead of reporting `idle`.
    const queuedDelegated = env.rt.createCall({
      workId: 'w-2947-queued',
      parentWorkId: fgMain.workId,
      callerBotId: 'main',
      calleeBotId: 'worker',
      sessionId: 'sess-worker',
      title: 'Queued task',
      initialMessage: { text: 'Queued task', payload: { role: 'request', text: 'Queued task' } },
    })
    assert.equal(env.rt.coordDb.getWork(queuedDelegated.childWork.workId).status, 'queued')
    assert.match(env.rt.statusOf('worker'), /queued work .*waiting to run/)
  })
})
