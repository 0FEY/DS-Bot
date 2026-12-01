// Write-ahead journal for foreground transfers (#2231).
//
// A stale Desktop/Web tab can still post prompts to the OLD session while the
// foreground-to-background commit is in flight. `agent/inbox/inserted` is synchronous
// and `agent/pre-step` runs only after the old background task claimed the message, so
// the transfer can never wait for the asynchronous team write. Instead the prompt is
// journaled synchronously (temp file + fsync + rename under `<home>/transfer-wal/`)
// BEFORE its inbox removal; a host that crashes inside the commit window replays the
// surviving journal entries exactly once on restart, and a failed journal write leaves
// the prompt durable in the old inbox until the pre-step guard or the input rescue
// captures it.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as SessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(10)
  assert.ok(check(), label)
}

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')
const userPrompt = (text, rpcId) => createUserMessage({
  content: [{ type: 'text', text }], source: { kind: 'user', ...(rpcId === undefined ? {} : { rpcId }) },
})
const walFiles = home => (existsSync(join(home, 'transfer-wal'))
  ? readdirSync(join(home, 'transfer-wal')).filter(name => name.endsWith('.json'))
  : [])
const readWal = (home, name) => JSON.parse(readFileSync(join(home, 'transfer-wal', name), 'utf8'))
const journal = home => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).pendingHandoffInputs ?? []

// Real DSH ReactLoopAgent + JSONL persistence runtime, restartable over the same home:
// `crash()` disposes phase 1 without settling the crashed operation and `restart()`
// builds a fresh Context/runtime whose agents resume their persisted sessions, mirroring
// a host restart after a crash inside the foreground commit window.
async function createWalRig(t, { prefs = {}, holdFork = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-wal-'))
  const workDir = join(home, 'team')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    workspaceId: 'w1',
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'dm-a', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    views: {},
    prefs,
    revision: 0,
  }))

  const forkStarted = Promise.withResolvers()
  const forkGate = Promise.withResolvers()
  const toolStarted = Promise.withResolvers()
  const toolGate = Promise.withResolvers()
  let callSeq = 0
  let forkSeq = 0
  const repliesBySession = new Map()
  const modelCallsBySession = new Map()
  // Every user-authored text ever shown to the model, per session: the strongest
  // possible evidence of whether a stray prompt reached the task's conversation.
  const seenTextsBySession = new Map()
  const noteReply = (sessionId, reply) => {
    const list = repliesBySession.get(sessionId) ?? []
    list.push(reply)
    repliesBySession.set(sessionId, list)
  }
  const active = []
  let phase = 0

  class TestAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } }
    }
    async *stream(options) {
      modelCallsBySession.set(options.sessionId, (modelCallsBySession.get(options.sessionId) ?? 0) + 1)
      const seen = seenTextsBySession.get(options.sessionId) ?? []
      for (const message of options.messages) {
        if (message.role === 'user') seen.push(textOf(message))
      }
      seenTextsBySession.set(options.sessionId, seen)
      const lastUser = options.messages.findLast(m => m.role === 'user' && (m.source?.kind === 'user' || m.source?.role === 'task-report' || m.source?.role === 'request'))
      const lastText = textOf(lastUser ?? options.messages.at(-1))
      if (options.sessionId === 'dm-a' && !options.messages.some(m => m.role === 'tool') && lastText.includes('run slow work')) {
        const id = `call_${++callSeq}`
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: 'slow_check', argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: 'slow_check', arguments: '{}' } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const reply = options.sessionId === 'dm-a' && options.messages.some(m => m.role === 'tool')
        ? 'Background slow work finished.'
        : `Answered on ${options.sessionId}: ${lastText}`
      noteReply(options.sessionId, reply)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  const build = async () => {
    phase += 1
    const root = new Context()
    const rootWarnings = []
    const origWarn = root.logger.warn.bind(root.logger)
    root.logger.warn = (...args) => {
      rootWarnings.push(args.map(String).join(' '))
      return origWarn(...args)
    }
    await mountAgentLoopTestDependencies(root)
    await root.plugin(SessionPersistence, { root: join(home, 'sessions') })
    root.tools.register({
      name: 'slow_check',
      description: 'Pause mid-turn so a Desktop user message arrives while busy',
      parameters: {},
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(_args, exec) {
        toolStarted.resolve()
        await new Promise((resolve) => {
          if (exec?.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          exec?.signal?.addEventListener('abort', onAbort, { once: true })
          toolGate.promise.then(() => {
            exec?.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        return { ok: true, detail: 'background check done' }
      },
    })
    root.llm.registerAdapter(['fg-test'], new TestAdapter())
    await mountAgentLoopTestHarness(root)
    root.on('session/flush', async () => {})

    const agents = new Map()
    const makeRealAgent = async (sid) => {
      if (agents.has(sid)) return agents.get(sid)
      const agent = await root.agentLoop.create(SessionId(sid), { provider: 'fg-test', model: 'test', cwd: workDir })
      agents.set(sid, agent)
      return agent
    }
    // A restarted host materializes sessions from their persisted logs; a session that
    // was never persisted (e.g. a fork created but never committed before the crash) is
    // created fresh instead.
    const resumeRealAgent = async (sid) => {
      if (agents.has(sid)) return agents.get(sid)
      try {
        const resumed = await root.agentLoop.resume(root, { resumeSessionId: sid, agentOptions: { provider: 'fg-test', model: 'test', cwd: workDir } })
        const agent = resumed?.agent ?? resumed
        if (agent?.inbox !== undefined) {
          agents.set(sid, agent)
          return agent
        }
      } catch { /* fall through to a fresh session */ }
      return makeRealAgent(sid)
    }
    await resumeRealAgent('dm-a')

    const ctx = fakeContext({
      services: {
        agents: root.agents,
        llm: root.llm,
        sessions: root.sessions,
        tools: root.tools,
        workspaceRegistry: {
          get: () => ({ id: 'w1', path: workDir }),
          list: () => [{ id: 'w1', path: workDir }],
          resolveByPath: async () => undefined,
          create: async path => ({ id: 'w1', path }),
          archiveSession: async () => {},
        },
        sessionController: {
          resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? await resumeRealAgent(sessionId) }),
          create: async () => {
            const sid = `new-${phase}-${++forkSeq}`
            await makeRealAgent(sid)
            return { sessionId: sid }
          },
          fork: async () => {
            if (holdFork && phase === 1) {
              forkStarted.resolve()
              await forkGate.promise
            }
            const sid = `fork-${phase}-${++forkSeq}`
            await makeRealAgent(sid)
            return { sessionId: sid }
          },
          selectModel: async () => {},
          page: async () => ({ records: [], hasMore: false }),
          inspect: async sessionId => ({ events: (agents.get(sessionId) ?? root.agents.get(sessionId))?.session.snapshotEvents() ?? [] }),
        },
        sessionTitle: { rename: async () => {} },
      },
    })
    Object.assign(ctx, {
      agents: root.agents,
      llm: root.llm,
      sessions: root.sessions,
      tools: root.tools,
      workspaceRegistry: ctx.get('workspaceRegistry'),
      sessionController: ctx.get('sessionController'),
      sessionTitle: ctx.get('sessionTitle'),
    })

    // Forward real DSH events to the DS Bot runtime.
    root.on('session/event', (session, event) => {
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        if (listener.length >= 2) listener(session, event)
      }
    })
    root.on('agent/inbox/inserted', (payload) => {
      for (const listener of ctx.listeners.get('agent/inbox/inserted') ?? []) {
        listener(payload)
      }
    })
    root.on('agent/assistant-stream', (payload) => {
      for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
        listener(payload)
      }
    })
    root.on('agent/inbox/discarded', (payload) => {
      for (const listener of ctx.listeners.get('agent/inbox/discarded') ?? []) {
        listener(payload)
      }
    })
    root.on('agent/pre-step', (req, next) => {
      const chain = ctx.listeners.get('agent/pre-step') ?? []
      const run = index => (index < chain.length ? chain[index](req, () => run(index + 1)) : next())
      return run(0)
    })

    const rt = createRuntime(ctx, { home })
    await rt.load()
    const rig = { root, rootWarnings, rt, ctx, agents, makeRealAgent, resumeRealAgent, phase }
    active.push(rig)
    return rig
  }

  let rig = await build()
  const crash = async () => {
    // A crash never settles the crashed operation: dispose phase 1 without resolving
    // the fork/tool gates so any in-flight commit stays exactly where it froze.
    const crashed = rig
    for (const agent of crashed.agents.values()) {
      try { agent.cancel({ kind: 'disposed' }) } catch {}
    }
    await crashed.root.fiber.dispose()
    await crashed.ctx.dispose()
    active.splice(active.indexOf(crashed), 1)
  }
  const restart = async () => {
    // The crashed process never released its heartbeat; a restarted host takes the
    // stale lock over, emulated here by removing the lock file.
    rmSync(join(home, 'state.lock'), { force: true })
    rig = await build()
    return rig
  }
  t.after(async () => {
    toolGate.resolve()
    forkGate.resolve()
    for (const item of active.splice(0)) {
      for (const agent of item.agents.values()) {
        try { agent.cancel({ kind: 'disposed' }) } catch {}
      }
      try { await item.root.fiber.dispose() } catch {}
      try { await item.ctx.dispose() } catch {}
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  return {
    home,
    workDir,
    forkStarted,
    forkGate,
    toolStarted,
    toolGate,
    repliesBySession,
    modelCallsBySession,
    seenTextsBySession,
    crash,
    restart,
    get rig() { return rig },
  }
}

test('WAL: stale-tab prompt is journaled before inbox removal and unlinked only after durable delivery', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise

  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId
  assert.notEqual(fgSid, 'dm-a')
  assert.equal(walFiles(env.home).length, 0, 'a clean move without stale input must not leave journal files')

  // Hold delivery unconfirmed (flush reports failure) so the journal file can be
  // inspected in the window where it must exist.
  const flush = t.mock.method(rig.rt.ctx.sessions, 'flush', async () => false)
  const prompt = userPrompt('Journaled before removal', 'rpc-wal-happy-1')
  dmA.steer(prompt)
  assert.equal(dmA.inbox.nextStep.some(item => item.id === prompt.id), false, 'the intercepted prompt leaves the old inbox')

  // Until the destination session confirms a real flush, the journal entry AND its
  // write-ahead file both survive; the file names the transfer with everything replay needs.
  await settle(() => walFiles(env.home).length === 1, 2000, 'the transfer journal file must be written')
  const [name] = walFiles(env.home)
  assert.match(name, /^[A-Za-z0-9_-]+\.json$/, 'journal file names must be portable across platforms')
  const record = readWal(env.home, name)
  assert.equal(record.id, 'rpc-wal-happy-1')
  assert.equal(record.messageId, prompt.id)
  assert.equal(record.originalSessionId, 'dm-a')
  assert.equal(record.botId, 'a')
  assert.equal(record.target, 'next-step')
  assert.equal(textOf({ content: record.content }), 'Journaled before removal')
  assert.equal(record.source?.rpcId, 'rpc-wal-happy-1')
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(env.home, 'transfer-wal')).mode & 0o777, 0o700, 'journal directory must be private')
    assert.equal(statSync(join(env.home, 'transfer-wal', name)).mode & 0o777, 0o600, 'journal files must be private')
  }
  await settle(() => journal(env.home).some(item => item.messageId === prompt.id), 2000, 'the team journal must record the transfer')

  // Delivery completes on the new foreground; once the real flush confirms it, both the
  // state journal entry and the write-ahead file are cleared together.
  flush.mock.restore()
  await rig.rt.reconcileTasksAfterRestart()
  await settle(() => walFiles(env.home).length === 0 && journal(env.home).length === 0, 5000,
    'durable delivery must clear the journal state and file')
  const fresh = rig.agents.get(fgSid)
  assert.equal(
    fresh.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-happy-1').length,
    1,
    'the prompt is admitted exactly once on the new foreground',
  )
})

test('WAL: crash before the state commit replays the journal exactly once onto the restarting foreground', async (t) => {
  const env = await createWalRig(t, { holdFork: true })
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' }).catch(error => error)
  await env.forkStarted.promise

  // Every team write fails from here on, exactly like the slow or failing write in the
  // issue report: the transfer never reaches state.json before the crash.
  t.mock.method(rig.rt, 'save', async () => {
    throw Object.assign(new Error('State write blocked'), { code: 'EBUSY' })
  })
  // The stale prompt is intercepted (journaled + removed) while the commit is frozen mid-fork.
  const prompt = userPrompt('Crash before the commit wrote me', 'rpc-wal-crash-a')
  dmA.steer(prompt)
  await settle(() => walFiles(env.home).length === 1, 2000, 'the write-ahead journal must exist before the crash')
  assert.equal(dmA.inbox.nextStep.some(item => item.id === prompt.id), false)
  // The issue's exact precondition: the old Session persists the prompt's insert AND
  // removal, while the team write never lands.
  assert.equal(await rig.rt.ctx.sessions.flush(dmA.session), true, 'the inbox removal must be durable before the crash')

  // The host crashes mid-fork: the required team write never ran, so state.json still
  // names dm-a the foreground owner with NO transfer entry — the #2231 loss window.
  await env.crash()
  assert.equal(JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')).bots.a.sessionId, 'dm-a')
  assert.equal(journal(env.home).length, 0, 'state.json must not know the transfer yet')
  assert.equal(walFiles(env.home).length, 1, 'the write-ahead journal must survive the crash')
  void moved

  // Restart: the journal entry is the only record of the prompt and must replay exactly
  // once onto the current foreground — which is dm-a again, the old session.
  const rig2 = await env.restart()
  const admittedOnDmA = () => rig2.agents.get('dm-a')?.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-crash-a').length ?? 0
  await settle(
    () => admittedOnDmA() === 1,
    6000,
    'the journaled prompt must be replayed exactly once onto the restarting foreground',
  )
  await rig2.rt.reconcileTasksAfterRestart()
  await realDelay(100)
  assert.equal(admittedOnDmA(), 1, 'the journaled prompt must never be duplicated')
  await settle(() => walFiles(env.home).length === 0 && journal(env.home).length === 0, 4000,
    'replayed journal entries must clear from both the state and the write-ahead file')
  assert.equal(rig2.rt.state.pendingHandoffInputs, undefined)
})

test('WAL: crash after the commit deduplicates state and journal, replaying once onto the new foreground', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  // Freeze the delivery chain after interception (flush unconfirmed + capability
  // resolution pending) so the crash provably lands AFTER the committed move but
  // BEFORE the destination admits anything.
  t.mock.method(rig.rt.ctx.sessions, 'flush', async () => false)
  const ensureGate = Promise.withResolvers()
  t.mock.method(rig.rt, 'ensureCapabilities', async () => { await ensureGate.promise })
  const prompt = userPrompt('Crash after the commit wrote the move', 'rpc-wal-crash-b')
  dmA.steer(prompt)
  await settle(() => walFiles(env.home).length === 1 && journal(env.home).some(item => item.messageId === prompt.id), 2000,
    'both the team journal and the write-ahead file must record the transfer')
  await realDelay(60)

  await env.crash()
  assert.equal(JSON.parse(readFileSync(join(env.home, 'state.json'), 'utf8')).bots.a.sessionId, fgSid,
    'state.json must point at the new foreground after the committed move')
  const preCrash = rig.agents.get(fgSid)
  assert.equal(
    preCrash.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-crash-b').length,
    0,
    'the destination must not have admitted the prompt before the crash',
  )

  // Restart: state entry and journal file describe the SAME transfer; it must be
  // merged without duplication and delivered exactly once onto the new foreground.
  ensureGate.resolve()
  const rig2 = await env.restart()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).filter(r => r.includes('Crash after the commit wrote the move')).length === 1,
    6000,
    'the transfer must replay exactly once onto the new foreground',
  )
  await realDelay(80)
  assert.equal(
    (env.repliesBySession.get(fgSid) ?? []).filter(r => r.includes('Crash after the commit wrote the move')).length,
    1,
    'state+journal dedup must never deliver the prompt twice',
  )
  assert.equal((env.repliesBySession.get('dm-a') ?? []).some(r => r.includes('Crash after the commit wrote the move')), false,
    'the prompt must never land back on the moved background session')
  await settle(() => walFiles(env.home).length === 0 && journal(env.home).length === 0, 4000,
    'replayed entries must clear from both stores')
  assert.equal(rig2.rt.state.pendingHandoffInputs, undefined)
})

test('WAL: a journal entry surviving delivery is deduplicated by destination admission, never replayed twice', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  // Hold delivery unconfirmed so the file can be copied in the window where it exists.
  const flush = t.mock.method(rig.rt.ctx.sessions, 'flush', async () => false)
  const prompt = userPrompt('Delivered but the journal file survived', 'rpc-wal-crash-c')
  dmA.steer(prompt)
  await settle(() => walFiles(env.home).length === 1, 2000)
  const [name] = walFiles(env.home)
  const content = readFileSync(join(env.home, 'transfer-wal', name), 'utf8')
  const fresh = rig.agents.get(fgSid)
  flush.mock.restore()
  await rig.rt.reconcileTasksAfterRestart()
  await settle(
    () => fresh.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-crash-c')
      && walFiles(env.home).length === 0 && journal(env.home).length === 0,
    5000,
    'durable delivery must clear the transfer first',
  )

  // Crash after admission but before the unlink resurrected the file: replay must find
  // the prompt already admitted on the destination and clear the journal without duplicating.
  writeFileSync(join(env.home, 'transfer-wal', name), content, { encoding: 'utf8' })
  await rig.rt.reconcileTasksAfterRestart()
  await realDelay(100)
  assert.equal(
    fresh.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-crash-c').length,
    1,
    'an already-admitted prompt must not be injected again',
  )
  assert.equal(
    (env.repliesBySession.get(fgSid) ?? []).filter(r => r.includes('Delivered but the journal file survived')).length,
    1,
    'an already-admitted prompt must not be answered again',
  )
  await settle(() => walFiles(env.home).length === 0, 2000, 'the deduplicated journal file must be cleared')
})

test('WAL: a failed journal write keeps the prompt in the task inbox and the pre-step guard redirects it once writes recover', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  // Journal writes fail: the wal path is blocked by a plain file so mkdir/rename fail.
  const walPath = join(env.home, 'transfer-wal')
  rmSync(walPath, { recursive: true, force: true })
  writeFileSync(walPath, 'blocked', 'utf8')
  const prompt = userPrompt('Journal writes are failing', 'rpc-wal-fail-1')
  dmA.steer(prompt)
  assert.equal(dmA.inbox.nextStep.some(item => item.id === prompt.id), true,
    'a failed journal write must NOT remove the prompt from the old inbox')

  // Writes heal before the running background task reaches its next step: the pre-step
  // guard captures the claimed prompt through the ordinary transfer path instead of
  // letting the task consume it.
  rmSync(walPath, { force: true })
  env.toolGate.resolve()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Journal writes are failing')),
    6000,
    'the pre-step guard must redirect the prompt onto the foreground once writes recover',
  )
  assert.equal((env.repliesBySession.get('dm-a') ?? []).some(r => r.includes('Journal writes are failing')), false,
    'the background task must never consume the stale prompt')
  await settle(() => journal(env.home).length === 0, 3000)
})

test('WAL: a still-failing journal write parks the claimed prompt durably and rejects the step', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  const walPath = join(env.home, 'transfer-wal')
  rmSync(walPath, { recursive: true, force: true })
  writeFileSync(walPath, 'blocked', 'utf8')
  const prompt = userPrompt('Still failing journal writes', 'rpc-wal-park-1')
  dmA.steer(prompt)
  assert.equal(dmA.inbox.nextStep.some(item => item.id === prompt.id), true)

  // The task claims the prompt at its next step while journal writes still fail: the
  // pre-step guard parks it back into the durable inbox and refuses the step, so the
  // prompt is neither consumed nor dropped.
  env.toolGate.resolve()
  await settle(() => dmA.status === 'idle'
    && [...dmA.inbox.nextStep, ...dmA.inbox.nextTurn].some(item => item.id === prompt.id), 5000,
  'the task turn must end with the prompt parked back in the durable inbox')
  assert.equal(
    dmA.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.id === prompt.id),
    false,
    'the parked prompt must never enter the task session log',
  )
  const lastEnd = dmA.session.snapshotEvents().findLast(ev => ev.type === 'turn/end')
  assert.equal(lastEnd?.data?.reason?.kind, 'blocked', 'the guard must reject the step instead of completing an empty turn')
  const parked = [...dmA.inbox.nextStep, ...dmA.inbox.nextTurn].some(item => item.id === prompt.id)
  assert.equal(parked, true, 'the parked prompt must be restored to the durable inbox')

  // Writes recover: the input rescue captures the parked prompt and forwards it.
  rmSync(walPath, { force: true })
  await rig.rt.reconcileTasksAfterRestart()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Still failing journal writes')),
    6000,
    'the parked prompt must be rescued onto the foreground once writes recover',
  )
  assert.equal((env.repliesBySession.get('dm-a') ?? []).some(r => r.includes('Still failing journal writes')), false)
})

test('WAL: read-only windows never write or unlink journal files', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  const readOnly = t.mock.method(rig.rt, 'readOnly', () => 'test read-only window')
  const prompt = userPrompt('Read-only interception', 'rpc-wal-ro-1')
  dmA.steer(prompt)
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Read-only interception')),
    5000,
    'read-only windows still redirect in memory without journaling',
  )
  assert.equal(existsSync(join(env.home, 'transfer-wal')), false, 'read-only windows must never write journal files')
  readOnly.mock.restore()
})

test('WAL: malformed journal files are ignored and valid entries beside them still merge and replay', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig

  mkdirSync(join(env.home, 'transfer-wal'), { recursive: true })
  writeFileSync(join(env.home, 'transfer-wal', 'garbage.json'), 'not json', 'utf8')
  writeFileSync(join(env.home, 'transfer-wal', 'mismatched-name.json'), JSON.stringify({
    id: 'rpc-wal-orphan', messageId: 'm-orphan', originalSessionId: 'dm-a', target: 'next-turn',
    botId: 'a', content: [{ type: 'text', text: 'Wrongly named but valid' }], source: { kind: 'user', rpcId: 'rpc-wal-orphan' }, at: Date.now(),
  }), 'utf8')
  // A properly named entry: produced through the real capture path, then kept by
  // interrupting delivery with a failing flush.
  const dmA = rig.agents.get('dm-a')
  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const prompt = userPrompt('Valid entry beside garbage', 'rpc-wal-valid-1')
  const flush = t.mock.method(rig.rt.ctx.sessions, 'flush', async () => false)
  dmA.steer(prompt)
  await settle(() => walFiles(env.home).some(name => name !== 'garbage.json' && name !== 'mismatched-name.json'), 2000)
  flush.mock.restore()
  env.toolGate.resolve()

  // Drop the in-memory journal entry so the merge — not the live transfer — owns the replay.
  rig.rt.state.pendingHandoffInputs = undefined
  await rig.rt.reconcileTasksAfterRestart()
  await settle(
    () => (env.repliesBySession.get(moved.sessionId) ?? []).some(r => r.includes('Valid entry beside garbage')),
    6000,
    'the valid journal entry must merge and replay despite malformed neighbors',
  )
  await realDelay(80)
  assert.equal(
    (env.repliesBySession.get(moved.sessionId) ?? []).filter(r => r.includes('Valid entry beside garbage')).length,
    1,
    'the merged journal entry must replay exactly once',
  )
  assert.equal(existsSync(join(env.home, 'transfer-wal', 'garbage.json')), true, 'malformed files are left for inspection')
  assert.equal(existsSync(join(env.home, 'transfer-wal', 'mismatched-name.json')), true, 'misnamed files are left for inspection')
})

test('WAL: deleting a Bot drops its stranded journal entries', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const flush = t.mock.method(rig.rt.ctx.sessions, 'flush', async () => false)
  dmA.steer(userPrompt('Orphaned by bot deletion', 'rpc-wal-delete-1'))
  await settle(() => walFiles(env.home).length === 1, 2000)
  flush.mock.restore()

  const bot = rig.rt.botOf('a')
  rig.rt.forgetBotTasks(bot)
  assert.equal(walFiles(env.home).length, 0, 'deleting a Bot must drop its stranded journal entries')
})

// Regression: the pre-step guard must strip captured strays from the step the task
// actually runs. DSH's pre-step continuation closes over the original claimed array,
// so only an in-place splice keeps the stray out of the task's conversation — a
// reassigned `payload.messages` leaves it in the step AND forwards it to the
// foreground, answering one user prompt in two conversations at once.
test('WAL: a stray captured at pre-step never enters the task session or its model context', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  // Journal writes fail at insert time, so the stray stays in the task inbox and is
  // claimed by the running turn; they heal before the claim, so the pre-step guard
  // captures it through the ordinary transfer path.
  const walPath = join(env.home, 'transfer-wal')
  rmSync(walPath, { recursive: true, force: true })
  writeFileSync(walPath, 'blocked', 'utf8')
  const prompt = userPrompt('Stray stripped in place', 'rpc-wal-inplace-1')
  dmA.steer(prompt)
  assert.equal(dmA.inbox.nextStep.some(item => item.id === prompt.id), true)
  rmSync(walPath, { force: true })

  env.toolGate.resolve()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Stray stripped in place')),
    6000,
    'the captured stray must be delivered onto the foreground exactly once',
  )
  assert.equal(
    (env.repliesBySession.get(fgSid) ?? []).filter(r => r.includes('Stray stripped in place')).length,
    1,
    'the stray must reach the foreground exactly once',
  )
  assert.equal(
    dmA.session.snapshotEvents().some(ev => ev.type === 'user/message'
      && (ev.data?.source?.rpcId === 'rpc-wal-inplace-1' || ev.data?.id === prompt.id)),
    false,
    'the stray must never land in the task session log',
  )
  assert.equal(
    (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Stray stripped in place')),
    false,
    'the task model must never see the stray text',
  )
  assert.equal(
    (env.repliesBySession.get('dm-a') ?? []).some(r => r.includes('Stray stripped in place')),
    false,
    'the background task must never answer the stray',
  )
})

// Regression: a mixed claim batch (stray kind:user prompt + legitimate task relay)
// while journal writes fail must never lose the legitimate input — it runs in the
// same step, because the stray alone is parked back into the durable inbox.
test('WAL: a failed journal write in a mixed claim batch never loses the legitimate relay', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  const walPath = join(env.home, 'transfer-wal')
  rmSync(walPath, { recursive: true, force: true })
  writeFileSync(walPath, 'blocked', 'utf8')
  const stray = userPrompt('Mixed batch stray', 'rpc-wal-mixed-1')
  dmA.steer(stray)
  const relay = createUserMessage({
    content: [{ type: 'text', text: 'Legitimate relayed follow-up' }],
    source: { kind: 'bot', form: 'relay', role: 'task-followup', exchangeId: 'ex-mixed-1' },
  })
  dmA.steer(relay)
  assert.equal(dmA.inbox.nextStep.some(item => item.id === stray.id), true)
  assert.equal(dmA.inbox.nextStep.some(item => item.id === relay.id), true)

  env.toolGate.resolve()
  // Journal writes keep failing through the claim: the stray is parked back into the
  // durable inbox, but the legitimate relay runs in the very same step.
  await settle(
    () => (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Legitimate relayed follow-up')),
    6000,
    'the legitimate relay must reach the task model in the same turn',
  )
  assert.equal(
    dmA.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.source?.exchangeId === 'ex-mixed-1'),
    true,
    'the legitimate relay must land in the task session log',
  )
  assert.equal(
    (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Mixed batch stray')),
    false,
    'the stray must never reach the task model',
  )
  assert.equal(
    dmA.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-mixed-1'),
    false,
    'the stray must never land in the task session log',
  )

  // Writes recover: the input rescue captures the parked stray onto the foreground,
  // and the task settles from its real completed turn instead of hanging active.
  rmSync(walPath, { force: true })
  await rig.rt.reconcileTasksAfterRestart()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Mixed batch stray')),
    6000,
    'the parked stray must be rescued onto the foreground once writes recover',
  )
  await settle(() => dmA.status === 'idle', 4000)
  await realDelay(150)
  assert.equal(
    [...dmA.inbox.nextStep, ...dmA.inbox.nextTurn].some(item => item.id === stray.id || item.id === relay.id),
    false,
    'neither input may be left behind in the task inbox',
  )
})

// Regression: a mid-turn claim that is nothing but unjournalable strays refuses the
// step (the turn ends blocked), and once journal writes recover the input rescue
// drains the parked copy AND re-drives the interrupted task with a continue-role
// follow-up — a refused step must never stall a task mid-work forever.
test('WAL: a mid-turn refuse re-drives the blocked task once the rescue drains the stray', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  const walPath = join(env.home, 'transfer-wal')
  rmSync(walPath, { recursive: true, force: true })
  writeFileSync(walPath, 'blocked', 'utf8')
  const prompt = userPrompt('Blocked mid-turn stray', 'rpc-wal-redrive-1')
  dmA.steer(prompt)

  env.toolGate.resolve()
  await settle(() => dmA.status === 'idle', 5000, 'the refused step ends the turn as blocked and the driver goes idle')
  const blockedEnd = dmA.session.snapshotEvents().findLast(ev => ev.type === 'turn/end')
  assert.equal(blockedEnd?.data?.reason?.kind, 'blocked', 'the stray-only mid-turn claim must be refused, not consumed')
  assert.equal(
    (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Blocked mid-turn stray')),
    false,
    'the stray must never reach the task model',
  )

  // Writes recover: the rescue captures the stray onto the foreground and re-drives
  // the interrupted task; the continue-role follow-up restarts its work honestly.
  rmSync(walPath, { force: true })
  await rig.rt.reconcileTasksAfterRestart()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Blocked mid-turn stray')),
    6000,
    'the parked stray must be rescued onto the foreground once writes recover',
  )
  await settle(
    () => dmA.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.source?.role === 'continue'),
    6000,
    'the blocked task must be re-driven with a continue-role follow-up',
  )
  await settle(
    () => dmA.session.snapshotEvents().filter(ev => ev.type === 'turn/end')
      .some(ev => ev.data?.reason?.kind === 'completed'),
    6000,
    'the re-driven task must finish a real turn instead of stalling forever',
  )
  await settle(() => dmA.status === 'idle', 4000)
  assert.equal(
    (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Blocked mid-turn stray')),
    false,
    'the stray must never reach the task model, before or after the re-drive',
  )
})

// Regression: a refused noise turn bypasses the driver's chain-continuation check
// (`turn()` returns before the `hasPending` look) and ordinary wakes are not latched
// behind a running turn, so legitimate input queued behind a parked stray can sit at
// the head of an idle inbox with its wake consumed forever. The post-idle recovery
// must wake the driver so the stranded relay is claimed and run in place — while the
// stray still never enters the task conversation and reaches the foreground once.
test('WAL: legitimate input stranded behind a guard noise turn is woken and processed', async (t) => {
  const env = await createWalRig(t)
  const rig = env.rig
  const dmA = rig.agents.get('dm-a')

  dmA.followup(userPrompt('Please run slow work'))
  await env.toolStarted.promise
  const moved = await rig.rt.moveForegroundToBackground({ botId: 'a', expectedSessionId: 'dm-a' })
  const fgSid = moved.sessionId

  // Journal writes fail at insert time. Both the stray and the legitimate relay are
  // follow-ups, so they queue in next-turn behind the running turn — deterministically
  // unreachable by any mid-turn step, which only ever claims next-step.
  const walPath = join(env.home, 'transfer-wal')
  rmSync(walPath, { recursive: true, force: true })
  writeFileSync(walPath, 'blocked', 'utf8')
  const stray = userPrompt('Noise turn stray', 'rpc-wal-stranded-1')
  dmA.followup(stray)
  const relay = createUserMessage({
    content: [{ type: 'text', text: 'Stranded legitimate relay' }],
    source: { kind: 'bot', form: 'relay', role: 'task-followup', exchangeId: 'ex-stranded-1' },
  })
  dmA.followup(relay)
  assert.deepEqual(
    dmA.inbox.nextTurn.map(item => item.source?.kind),
    ['user', 'bot'],
    'the stray must head the queue with the legitimate relay behind it',
  )

  // The slow-work turn completes; the chain continuation opens one noise turn that
  // claims the stray alone (one next-turn item per turn), re-parks it at the tail and
  // is refused — ending the driver chain with the relay stranded at the head.
  env.toolGate.resolve()
  await settle(
    () => dmA.session.snapshotEvents().some(ev => ev.type === 'turn/end' && ev.data?.reason?.kind === 'blocked'),
    5000,
    'the noise turn must be refused, never consuming the stray',
  )
  await settle(() => dmA.status === 'idle', 4000)

  // The post-idle recovery wakes the stranded relay: it is claimed and processed by
  // the task model without any fabricated input.
  await settle(
    () => (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Stranded legitimate relay')),
    6000,
    'the stranded legitimate relay must be woken, claimed, and processed by the task model',
  )
  assert.equal(
    dmA.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.source?.exchangeId === 'ex-stranded-1'),
    true,
    'the legitimate relay must land in the task session log',
  )
  assert.equal(
    (env.seenTextsBySession.get('dm-a') ?? []).some(text => text.includes('Noise turn stray')),
    false,
    'the stray must never reach the task model, before or after the wake',
  )
  assert.equal(
    dmA.session.snapshotEvents().some(ev => ev.type === 'user/message' && ev.data?.source?.rpcId === 'rpc-wal-stranded-1'),
    false,
    'the stray must never land in the task session log',
  )

  // Writes recover: the input rescue captures the parked stray onto the foreground,
  // and every input leaves the task inbox exactly once.
  rmSync(walPath, { force: true })
  await rig.rt.reconcileTasksAfterRestart()
  await settle(
    () => (env.repliesBySession.get(fgSid) ?? []).some(r => r.includes('Noise turn stray')),
    6000,
    'the parked stray must be rescued onto the foreground once writes recover',
  )
  assert.equal(
    (env.repliesBySession.get(fgSid) ?? []).filter(r => r.includes('Noise turn stray')).length,
    1,
    'the stray must reach the foreground exactly once',
  )
  await settle(() => dmA.status === 'idle', 4000)
  await realDelay(150)
  assert.equal(
    [...dmA.inbox.nextStep, ...dmA.inbox.nextTurn].some(item => item.id === stray.id || item.id === relay.id),
    false,
    'neither input may be left behind in the task inbox',
  )
})
