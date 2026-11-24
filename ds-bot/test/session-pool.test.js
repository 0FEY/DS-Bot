import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), label)
}

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

// Boots a real DSH 0.2.2-rc.5 host stack (JSONL persistence on disk, SQLite
// SessionQuery, WorkspaceRegistry, SessionTitle, AgentRegistry, AgentLoop) with
// a minimal ApiSessionController surface backed by the real DSH services.
async function createRealDshHost(t, {
  idleUnloadMs = 60_000,
  sessionIdleSweepMs = 50,
  holdTurnFor,
  onStream,
  existingHome,
  existingRootDir,
} = {}) {
  const baseDir = existingRootDir ?? mkdtempSync(join(tmpdir(), 'ds-bot-pool-'))
  if (!existingRootDir) tempDirs.push(baseDir)
  const home = existingHome ?? join(baseDir, 'bot-home')
  const dshDir = join(baseDir, 'dsh')
  const teamDir = join(baseDir, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(dshDir, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(dshDir, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)

  const seenPrompts = new Map()
  const holdGate = Promise.withResolvers()
  const holdStarted = Promise.withResolvers()
  let heldOnce = false

  class PoolTestAdapter extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'm1', name: 'm1', inputModalities: ['text'], context: { contextWindow: 128_000 } }]
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128_000 } }
    }
    async *stream(options) {
      const history = options.messages.map(m => ({ role: m.role, text: textOf(m) }))
      const list = seenPrompts.get(options.sessionId) ?? []
      list.push(history)
      seenPrompts.set(options.sessionId, list)
      onStream?.(options)

      const lastUser = options.messages.findLast(m => m.role === 'user')
      const lastText = textOf(lastUser)

      if (holdTurnFor && !heldOnce && lastText.includes(holdTurnFor)) {
        heldOnce = true
        holdStarted.resolve(options.sessionId)
        await new Promise((resolve) => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          holdGate.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
      }

      const reply = `Reply(${options.sessionId}): ${lastText.slice(-80)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['pool-test'], new PoolTestAdapter())
  await mountAgentLoopTestHarness(root)

  const defaultSelection = { provider: 'pool-test', model: 'm1' }
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ ...defaultSelection }),
    saveSelection: async (next) => { Object.assign(defaultSelection, next) },
  })
  root.provide('connection', {
    fetch: { register: () => () => {} },
    listen: () => () => {},
  })

  // Track whether DSH's fallback controller.resolveAgent/create/fork were called
  // directly (when SessionPool owns agents, these stay 0 for team Sessions!).
  const controllerCalls = { create: 0, resolveAgent: 0, fork: 0, followActivateTrue: 0 }
  const sessionController = {
    async create() {
      controllerCalls.create += 1
      throw new Error('sessionController.create should not be used when SessionPool owns agents')
    },
    async resolveAgent(sessionId) {
      controllerCalls.resolveAgent += 1
      const live = root.agents.get(sessionId)
      if (live) return { agent: live }
      return { error: { code: 'session/not-found', message: `not live: ${sessionId}` } }
    },
    async fork() {
      controllerCalls.fork += 1
      throw new Error('sessionController.fork should not be used when SessionPool owns agents')
    },
    async selectModel({ sessionId, provider, model, reasoningEffort }) {
      const agent = root.agents.get(sessionId)
      if (!agent) throw new Error(`selectModel called on cold session ${sessionId}`)
      const selected = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
      agent.model.select(selected)
      return { selected }
    },
    async prompt({ sessionId, content, requestId }) {
      const agent = root.agents.get(sessionId)
      if (!agent) throw new Error(`prompt called on cold session ${sessionId}`)
      const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
      agent.followup(createUserMessage({ content, source: { kind: 'user', rpcId: requestId } }))
      await root.sessions.flush(agent.session)
      return { accepted: true }
    },
    async page({ address, throughSeq, beforeSeq, maxMessages = 50 }) {
      const obs = await root.sessionQuery.observeSession(address.sessionId, { projectionMode: 'none' })
      try {
        const end = throughSeq !== undefined ? Math.min(throughSeq, obs.cursor) : obs.cursor
        const filtered = obs.events.filter(ev => ev.seq <= end && (beforeSeq === undefined || ev.seq < beforeSeq))
        const slice = filtered.slice(-maxMessages)
        return {
          records: slice.map(event => ({ event })),
          hasMore: filtered.length > slice.length,
        }
      } finally {
        obs[Symbol.dispose]()
      }
    },
    async *follow(request, signal) {
      if (request.activate === true) controllerCalls.followActivateTrue += 1
      const obs = await root.sessionQuery.observeSession(request.address.sessionId, { projectionMode: 'none' })
      const opening = { type: 'opening', cursor: obs.cursor }
      obs[Symbol.dispose]()
      yield opening
      await new Promise((resolve) => {
        if (signal?.aborted) { resolve(); return }
        signal?.addEventListener('abort', resolve, { once: true })
      })
    },
  }
  root.provide('sessionController', sessionController)

  const workspace = await root.workspaceRegistry.resolveByPath(teamDir) ?? await root.workspaceRegistry.create(teamDir, 'DS Bot')

  let rt
  const plugin = {
    name: 'ds-bot-test-wrapper',
    inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection'],
    apply(ctx) {
      rt = createRuntime(ctx, { home, idleUnloadMs, sessionIdleSweepMs, memory: false })
    },
  }
  const fiber = root.plugin(plugin)

  await settle(() => rt !== undefined, 2000, 'runtime created')
  t.after(async () => {
    await root.fiber.dispose()
  })

  return {
    root,
    fiber,
    rt,
    home,
    baseDir,
    teamDir,
    workspace,
    seenPrompts,
    controllerCalls,
    holdGate,
    holdStarted,
  }
}

let nextReqId = 0
const sendUser = (root, sessionId, text) => root.sessionController.prompt({
  sessionId,
  content: [{ type: 'text', text }],
  requestId: `req-${++nextReqId}`,
})

const waitKickoffs = async (root, rt, seenPrompts, sessionIds, label = 'kickoffs settled') => {
  await settle(
    () => rt.sessionPoolStats().activeLeases === 0
      && sessionIds.every(id => (seenPrompts.get(id)?.length ?? 0) >= 1 && (root.agents.get(id)?.status ?? 'idle') === 'idle'),
    5000,
    label,
  )
}

test('real DSH: idle Bots, groups, and forked tasks automatically unload to 0 live Agents and transparently resume with full history', async (t) => {
  const { root, rt, seenPrompts, controllerCalls } = await createRealDshHost(t, {
    idleUnloadMs: 250,
    sessionIdleSweepMs: 40,
  })
  await rt.load()

  // Create 8 Bots via DS Bot (all routed through createManagedSession -> owned handles).
  const bots = []
  for (let i = 0; i < 8; i += 1) {
    const bot = await rt.createBot({ name: `Worker ${i}`, role: 'Engineer', model: 'pool-test/m1' })
    bots.push(bot)
  }
  const firstBot = bots[0]
  const firstSid = rt.chatOf(firstBot.id)

  // Wait for initial kickoff greetings to finish, then send a concrete turn on Bot 0.
  await waitKickoffs(root, rt, seenPrompts, bots.map(b => rt.chatOf(b.id)))
  await sendUser(root, firstSid, 'Remember secret token ALPHA-99')
  await settle(
    () => (seenPrompts.get(firstSid) ?? []).some(msgs => msgs.some(m => m.text.includes('ALPHA-99')))
      && root.agents.get(firstSid)?.status === 'idle',
    4000,
    'first turn completed',
  )

  // Fork Bot 0's session into a background task through SessionPool.
  const forked = await rt.forkManagedSession({ sessionId: firstSid })
  assert.ok(forked.sessionId && forked.sessionId !== firstSid, 'forked session created')
  assert.equal(controllerCalls.create, 0, 'create went through SessionPool, not fallback controller')
  assert.equal(controllerCalls.fork, 0, 'fork went through SessionPool, not fallback controller')

  // Create a group chat across 2 Bots.
  const room = await rt.createRoom({ members: [bots[1].id, bots[2].id], name: 'Ops' })
  assert.ok(room.id)
  await settle(() => root.agents.list().every(a => a.status === 'idle'), 4000, 'all turns idle')
  assert.equal(rt.sessionPoolStats().owned, root.agents.list().length, 'every live agent is owned by SessionPool')

  // Wait for automatic idle unload sweep to reclaim ALL dormant Agents and Sessions.
  await settle(
    () => root.agents.list().length === 0 && root.sessions.list().length === 0,
    4000,
    'all idle agents and sessions unloaded from V8 memory',
  )
  assert.equal(rt.sessionPoolStats().owned, 0)
  assert.ok(rt.sessionPoolStats().unloadedCount >= 10, `expected >=10 unloaded handles, got ${rt.sessionPoolStats().unloadedCount}`)

  // Send a second message to Bot 0 via `sessionController.prompt`: must transparently
  // resume from JSONL on disk with full prior history intact (`ALPHA-99` present!).
  const resumedBefore = rt.sessionPoolStats().resumedCount
  await sendUser(root, firstSid, 'What was the secret token?')
  await settle(
    () => (seenPrompts.get(firstSid) ?? []).some(msgs => msgs.some(m => m.text.includes('What was the secret token?')))
      && root.agents.get(firstSid)?.status === 'idle',
    4000,
    'resumed turn completed',
  )
  const resumedPrompt = seenPrompts.get(firstSid).at(-1)
  assert.ok(
    resumedPrompt.some(m => m.text.includes('ALPHA-99')),
    'resumed Agent restored full prior conversation history from JSONL',
  )
  assert.equal(rt.sessionPoolStats().resumedCount, resumedBefore + 1)
  assert.equal(root.agents.list().length, 1, 'only the messaged Bot woke; all other Bots stay cold at 0 RAM')

  // After going idle again, the resumed Bot unloads cleanly a second time.
  await settle(() => root.agents.list().length === 0, 4000, 'resumed Bot unloaded again after idle')
})

test('real DSH: cold reads (boot catchUp, capabilities, chatPage, roomChat, readSessionHeader/Seq/Folder/Inbox, stopChat) wake 0 Agents', async (t) => {
  const { root, rt, baseDir, home, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Reader', role: 'Analyst', model: 'pool-test/m1' })
  const peer = await rt.createBot({ name: 'Peer', role: 'QA', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  const peerSid = rt.chatOf(peer.id)
  await waitKickoffs(root, rt, seenPrompts, [sid, peerSid])

  await sendUser(root, sid, 'Archive test line')
  await settle(
    () => (seenPrompts.get(sid) ?? []).some(msgs => msgs.some(m => m.text.includes('Archive test line')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'turn completed',
  )
  const room = await rt.createRoom({ members: [bot.id, peer.id], name: 'Review' })
  await settle(() => root.agents.list().every(a => a.status === 'idle'), 4000, 'all idle')

  // Unload all Agents to cold disk state.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.list().length, 0)
  assert.equal(root.sessions.list().length, 0)

  // Exercise every cold-read & live-only path — NONE may wake any Agent!
  const header = await rt.readSessionHeader(sid)
  assert.equal(header?.id, sid)
  assert.ok(header?.cwd)

  const seq = await rt.readSessionSeq(sid)
  assert.ok(typeof seq === 'number' && seq > 1, `expected cold seq > 1, got ${seq}`)

  const folder = await rt.readSessionFolder(sid)
  assert.ok(typeof folder === 'string' && folder.length > 0)

  const inbox = await rt.readSessionInbox(sid)
  assert.equal(inbox?.live, false)
  assert.equal(inbox?.inboxPresent, true)

  const page = await rt.chatPage(bot.id)
  assert.ok(page.items.length > 0, 'chatPage returned persisted items cold')

  const roomPage = await rt.channelCall('room-chat', { roomId: room.id })
  assert.equal(roomPage.ok, true)

  const stopped = await rt.stopChat(bot.id)
  assert.equal(stopped, false)

  assert.equal(root.agents.list().length, 0, 'all cold reads woke 0 Agents')
  assert.equal(root.sessions.list().length, 0, 'all cold reads published 0 live Sessions')

  // Simulate a fresh restart on the same disk state with a Bot that has attached capabilities:
  // boot-time `capabilities` startup and `memory-review` catchUp must wake 0 dormant Bots.
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...rt.state,
    capabilities: {
      'skill-a': { kind: 'skill', name: 'skill-a', content: 'Be helpful.', updatedAt: 1 },
    },
    bots: {
      ...rt.state.bots,
      [bot.id]: { ...rt.state.bots[bot.id], capabilities: ['skill-a'] },
    },
  }))
  await root.fiber.dispose()

  const restarted = await createRealDshHost(t, {
    existingHome: home,
    existingRootDir: baseDir,
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await restarted.rt.load()
  await delay(120)
  assert.equal(restarted.root.agents.list().length, 0, 'cold restart with Bot capabilities woke 0 dormant Bots')
  assert.equal(restarted.root.sessions.list().length, 0, 'cold restart published 0 live Sessions')
})

test('real DSH: workspace/session-archived immediately disposes archived Session handles even with long idle grace', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 10 * 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Disposable', role: 'Temp', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])
  assert.ok(root.agents.get(sid) !== undefined, 'agent is live before archive')

  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  await settle(
    () => root.agents.get(sid) === undefined && root.sessions.get(sid) === undefined,
    3000,
    'archived session immediately unloaded from V8 memory',
  )
  assert.equal(rt.sessionPoolStats().owned, 0)
})

test('real DSH: active holds (running turn, lease, DSH job/subagent, UI follow) block eviction while dormant schedule allows it', async (t) => {
  const { root, rt, seenPrompts, holdGate, holdStarted, controllerCalls } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
    holdTurnFor: 'HOLD_ME',
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Busy', role: 'Runner', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  // 1. Running turn blocks eviction.
  await sendUser(root, sid, 'HOLD_ME please')
  await holdStarted.promise
  assert.equal(root.agents.get(sid)?.status, 'running')
  const whileRunning = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileRunning.evicted, [], 'running turn must never be evicted')
  holdGate.resolve()
  await settle(() => root.agents.get(sid)?.status === 'idle', 4000, 'turn finished')

  // 2. Active lease blocks eviction.
  await rt.withSessionLease(sid, async () => {
    const whileLeased = await rt.evictIdleSessions({ idleUnloadMs: 0 })
    assert.deepEqual(whileLeased.evicted, [], 'leased session must never be evicted')
  })

  // 3. DSH `workspace/session-activity` with `kind: 'job'` blocks eviction.
  let syntheticActivity = [{ kind: 'job' }]
  const offActivity = root.on('workspace/session-activity', async ({ sessionId }, next) => {
    const rest = await next()
    return sessionId === sid ? [...syntheticActivity, ...rest] : rest
  })
  t.after(() => offActivity())
  const whileJob = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileJob.evicted, [], 'running DSH background job must block eviction')

  // 4. DSH `workspace/session-activity` with `kind: 'subagent'` blocks eviction.
  syntheticActivity = [{ kind: 'subagent' }]
  const whileSubagent = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileSubagent.evicted, [], 'running DSH subagent must block eviction')

  // 5. Active UI `follow` stream blocks non-forced eviction AND promotes through SessionPool.
  syntheticActivity = [{ kind: 'schedule' }]
  const followAbort = new AbortController()
  const stream = root.sessionController.follow({ address: { kind: 'session', sessionId: sid }, activate: true }, followAbort.signal)
  const firstFrame = await stream.next()
  assert.equal(firstFrame.value?.type, 'opening')
  assert.equal(controllerCalls.followActivateTrue, 0, 'follow stripped activate:true to route promotion through SessionPool')
  const whileFollowed = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(whileFollowed.evicted, [], 'actively viewed UI session stays warm')

  // 6. Once UI switches away (follow aborts), dormant `kind: 'schedule'` DOES allow eviction!
  followAbort.abort()
  await stream.next().catch(() => {})
  const afterClose = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(afterClose.evicted, [sid], 'dormant schedule must not pin idle session after UI closes')
  assert.equal(root.agents.get(sid), undefined)

  // 7. Re-opening via UI `follow({ activate: true })` promotes cold Session back through SessionPool!
  const reopenAbort = new AbortController()
  const reopened = root.sessionController.follow({ address: { kind: 'session', sessionId: sid }, activate: true }, reopenAbort.signal)
  await reopened.next()
  await settle(() => root.agents.get(sid) !== undefined && rt.sessionPoolStats().owned === 1, 3000, 'follow promoted through SessionPool')
  reopenAbort.abort()
  await reopened.next().catch(() => {})
})

test('real DSH: concurrent resolveAgent and delivery during handle.dispose() wait cleanly with 0 lost messages and 0 errors', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const sender = await rt.createBot({ name: 'Boss', role: 'Lead', model: 'pool-test/m1' })
  const bot = await rt.createBot({ name: 'Racer', role: 'Tester', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [rt.chatOf(sender.id), sid])

  // Fire disposal and concurrent resolveAgent + Bot-to-Bot deliver in the same event-loop turn.
  const eviction = rt.evictIdleSessions({ forceIds: [sid] })
  const [r1, r2] = await Promise.all([
    rt.resolveAgent(sid),
    rt.resolveAgent(sid),
    rt.deliver({ fromId: sender.id, fromName: sender.name, toId: bot.id, text: 'CONCURRENT_SURVIVOR', role: 'note' }),
    eviction,
  ])

  assert.equal(r1, r2, 'concurrent resolves coalesce to the same live Agent instance')
  await settle(
    () => (seenPrompts.get(sid) ?? []).some(msgs => msgs.some(m => m.text.includes('CONCURRENT_SURVIVOR')))
      && root.agents.get(sid)?.status === 'idle',
    4000,
    'concurrent delivery executed after teardown without loss',
  )
  assert.ok(rt.sessionPoolStats().ownedIds.includes(sid), 'resumed Agent handle is owned by SessionPool')
})

test('real DSH: loaded feature packs survive idle unload + resume and clear on permanent archive', async (t) => {
  const { root, rt, seenPrompts } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'Packer', role: 'Specialist', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  await rt.capabilitySave({ name: 'docs-skill', kind: 'skill', description: 'Docs', content: 'Read docs.' })
  await rt.capabilityEndpoint('bot-capability', { botId: bot.id, name: 'docs-skill', attached: true, mode: 'catalog' })
  const useResult = await rt.usePack(sid, 'docs-skill')
  assert.match(useResult, /docs-skill/)
  assert.equal(rt.hasLoadedPacks(sid), true)

  // Idle unload disposes live Agent & mounts while preserving loaded pack intent.
  const evicted = await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.deepEqual(evicted.evicted, [sid])
  assert.equal(root.agents.get(sid), undefined)
  assert.equal(rt.hasLoadedPacks(sid), true, 'loaded pack survives idle unload')

  // Resuming the Bot re-activates the Agent with loaded packs intact.
  const resumed = await rt.resolveAgent(sid)
  assert.ok(resumed)
  assert.equal(rt.hasLoadedPacks(sid), true)

  // Unload again, then permanently archive while cold -> pack state must be purged (no leak).
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.get(sid), undefined)
  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  await settle(() => rt.hasLoadedPacks(sid) === false, 2000, 'cold archive cleared pack state')
})

test('real DSH: in-place plugin hot reload keeps running Bot turns alive via root context ownership', async (t) => {
  const { root, fiber, rt, seenPrompts, holdGate, holdStarted } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
    holdTurnFor: 'SURVIVE_RELOAD',
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'HotReload', role: 'Daemon', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  await sendUser(root, sid, 'SURVIVE_RELOAD')
  await holdStarted.promise
  assert.equal(root.agents.get(sid)?.status, 'running')

  // Dispose ONLY the DS Bot plugin fiber (simulating in-place hot reload).
  await fiber.dispose()
  assert.equal(root.agents.get(sid)?.status, 'running', 'running Agent survived plugin hot reload')

  holdGate.resolve()
  await settle(() => root.agents.get(sid)?.status === 'idle', 4000, 'Agent completed turn cleanly after reload')
})

test('real DSH: external sessionController.resolveAgent wakes route through SessionPool and archived follow stays cold', async (t) => {
  const { root, rt, seenPrompts, controllerCalls } = await createRealDshHost(t, {
    idleUnloadMs: 60_000,
    sessionIdleSweepMs: 60_000,
  })
  await rt.load()

  const bot = await rt.createBot({ name: 'CronBot', role: 'Scheduled', model: 'pool-test/m1' })
  const sid = rt.chatOf(bot.id)
  await waitKickoffs(root, rt, seenPrompts, [sid])

  // Unload to cold state.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  assert.equal(root.agents.list().length, 0)

  // External DSH plugin (e.g. schedule runner) calls `sessionController.resolveAgent(sid)`.
  const resolved = await root.sessionController.resolveAgent(sid)
  assert.ok(resolved.agent !== undefined, 'external resolveAgent woke cold Bot')
  assert.equal(controllerCalls.resolveAgent, 0, 'routed through SessionPool rather than raw controller')
  assert.equal(rt.sessionPoolStats().owned, 1, 'woken handle is owned and unloadable by SessionPool')

  // Unload again, archive, and open via `follow({ activate: true })`: archived Session stays cold.
  await rt.evictIdleSessions({ idleUnloadMs: 0 })
  await root.workspaceRegistry.archiveSession(sid, { stopActivity: true })
  const abort = new AbortController()
  const stream = root.sessionController.follow({ address: { kind: 'session', sessionId: sid }, activate: true }, abort.signal)
  const first = await stream.next()
  assert.equal(first.value?.type, 'opening')
  await delay(60)
  assert.equal(root.agents.list().length, 0, 'viewing an archived Session via follow never wakes an Agent')
  assert.equal(controllerCalls.followActivateTrue, 0, 'activate:true stripped on archived team Session')
  abort.abort()
  await stream.next().catch(() => {})
})

