import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as realDelay } from 'node:timers/promises'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const textOf = content => (Array.isArray(content) ? content.map(block => block?.text ?? '').join('\n') : String(content ?? ''))

const settle = async (check, ms = 4000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await realDelay(15)
  assert.ok(check(), label)
}

async function createRig(t, { flushImpl, deliveryStatusImpl, retryInitialMs = 40 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2761-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'dm-a', createdAt: 1 },
      b: { id: 'b', name: 'Writer', role: 'Dev', sessionId: 'dm-b', createdAt: 2 },
      c: { id: 'c', name: 'Tester', role: 'QA', sessionId: 'dm-c', createdAt: 3 },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  const ctx = fakeContext()
  const agents = new Map()
  const taskEvents = []
  let seqId = 0

  const makeAgent = (id, title = '') => {
    const events = []
    const calls = []
    const session = {
      id,
      title,
      get seq() { return events.length },
      events,
      header: { cwd: workDir },
      requestHeader: () => ({ cwd: workDir, config: { provider: 'mock', model: 'mock-1' } }),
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
      calls,
      inbox,
      onFollowup: undefined,
      send(msg, target = 'next-turn') {
        calls.push(['followup', msg])
        inbox.append(target, msg)
      },
      followup(msg) {
        if (typeof this.onFollowup === 'function') this.onFollowup(msg)
        calls.push(['followup', msg])
        inbox.append('next-turn', msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      steer(msg) {
        if (typeof this.onFollowup === 'function') this.onFollowup(msg)
        calls.push(['steer', msg])
        inbox.append('next-step', msg)
        events.push({ type: 'user/message', seq: events.length + 1, data: { source: msg.source, message: msg, content: msg.content } })
      },
      inject(msg) {
        calls.push(['inject', msg])
        inbox.append('next-step', msg)
      },
      cancel(cause) { calls.push(['cancel', cause]) },
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }

  for (const sid of ['dm-a', 'dm-b', 'dm-c']) makeAgent(sid)

  Object.assign(ctx, {
    get: name => (name === 'agents' ? agents : undefined),
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async ({ title }) => {
        const sessionId = `task-ses-${++seqId}`
        makeAgent(sessionId, title)
        return { sessionId }
      },
      fork: async () => {
        const sessionId = `fork-ses-${++seqId}`
        makeAgent(sessionId)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeAgent(sessionId) }),
      selectModel: async () => {},
      ...(deliveryStatusImpl ? { deliveryStatus: deliveryStatusImpl } : {}),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        if (flushImpl) return flushImpl(session)
        return true
      },
    },
  })
  ctx.connection.fetch.register = () => () => {}

  const rt = createRuntime(ctx, { home })
  rt.schedulerRetryInitialMs = retryInitialMs
  await rt.load()
  rt.onTaskEvent?.((evt) => { taskEvents.push(evt) })

  const emit = async (sessionId, type, data = {}) => {
    const agent = agents.get(sessionId) ?? makeAgent(sessionId)
    const event = { type, seq: agent.session.events.length + 1, data }
    agent.session.events.push(event)
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) await listener(agent.session, event)
    }
  }

  const makeWriterBusy = async () => {
    const dmB = agents.get('dm-b')
    dmB.status = 'running'
    await emit('dm-b', 'turn/start', { turn: 1 })
    await emit('dm-b', 'tool/call', { callId: 'tc-fg', name: 'bash', arguments: '{}' })
  }

  const delegate = (args, fromSessionId = 'dm-a') => {
    const fn = rt.teamTools.find(item => item.name === 'delegate_work')
    return fn.execute(args, { agent: agents.get(fromSessionId), callId: 'call-1', name: 'delegate_work', signal: AbortSignal.timeout(10_000) })
  }

  t.after(async () => {
    await ctx.dispose()
    try { rt.coordDb?.close?.() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  return { home, ctx, rt, agents, taskEvents, emit, makeWriterBusy, delegate }
}

test('#2761: normal when="now" delegation to busy Bot dispatches into background task and marks it running', async (t) => {
  const rig = await createRig(t)
  await rig.makeWriterBusy()

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Audit auth flow', when: 'now' })
  assert.match(receipt, /started in a background task while its foreground chat is busy/)

  const task = rig.rt.botOf('b').tasks.at(-1)
  assert.ok(task, 'background bot-handoff task created')
  assert.equal(task.status, 'running')
  assert.equal(rig.taskEvents.filter(e => e.type === 'task.started' && e.taskId === task.id).length, 1)

  const work = rig.rt.coordDb.getWork(task.exchangeId)
  assert.equal(work.status, 'running')
  assert.equal(rig.agents.get(task.sessionId).calls.filter(([k]) => k === 'followup').length, 1)
})

test('#2761: pre-enqueue EIO reports queued-for-retry instead of started, keeps task waiting_work, and auto-retries to completion', async (t) => {
  const rig = await createRig(t)
  await rig.makeWriterBusy()

  let failFirstTaskFollowup = true
  const origCreate = rig.ctx.sessionController.create
  rig.ctx.sessionController.create = async (opts) => {
    const res = await origCreate(opts)
    rig.agents.get(res.sessionId).onFollowup = () => {
      if (failFirstTaskFollowup) {
        throw Object.assign(new Error('transient disk I/O error'), { code: 'EIO' })
      }
    }
    return res
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Fix flaky parser', when: 'now' })
  assert.doesNotMatch(receipt, /started in a background task/, 'must not falsely claim background task started on pre-enqueue EIO')
  assert.match(receipt, /queued for retry in a background task after a transient I\/O error; not delivered yet/)
  assert.match(receipt, /do not re-send/i)

  const task = rig.rt.botOf('b').tasks.at(-1)
  const work = rig.rt.coordDb.getWork(task.exchangeId)
  assert.equal(work.status, 'queued')
  assert.equal(task.status, 'waiting_work', 'undelivered handoff task must wait rather than appear running')
  assert.equal(rig.agents.get(task.sessionId).calls.length, 0)
  assert.equal(rig.taskEvents.filter(e => e.type === 'task.started' && e.taskId === task.id).length, 0)

  // Clear transient EIO without any manual kickScheduler: scheduler retry timer delivers automatically once.
  failFirstTaskFollowup = false
  await settle(
    () => rig.agents.get(task.sessionId).calls.filter(([k]) => k === 'followup').length === 1 && task.status === 'running',
    5000,
    'self-driving retry delivers work automatically',
  )
  assert.equal(rig.rt.coordDb.getWork(task.exchangeId).status, 'running')
  assert.equal(task.status, 'running')
  assert.equal(rig.taskEvents.filter(e => e.type === 'task.started' && e.taskId === task.id).length, 1)

  // Completing the recovered turn returns the result to Chief and closes the work.
  const msg = rig.agents.get(task.sessionId).calls[0][1]
  await rig.emit(task.sessionId, 'turn/start', { turn: 1 })
  await rig.emit(task.sessionId, 'user/message', { content: msg.content, source: msg.source })
  await rig.emit(task.sessionId, 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Parser fixed.' }] } })
  await rig.emit(task.sessionId, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => rig.rt.coordDb.getWork(task.exchangeId).status === 'done', 2000, 'work settles done')
  await settle(() => rig.agents.get('dm-a').calls.some(([, m]) => textOf(m.content).includes('Parser fixed.')), 2000, 'caller receives reply')
})

test('#2761: pre-enqueue EIO with unreadable delivery status reports needs_verification and prevents duplicate retry', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId.startsWith('task-ses-')) {
        throw Object.assign(new Error('unreadable session log'), { code: 'EIO' })
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  await rig.makeWriterBusy()

  const origCreate = rig.ctx.sessionController.create
  rig.ctx.sessionController.create = async (opts) => {
    const res = await origCreate(opts)
    rig.agents.get(res.sessionId).onFollowup = () => {
      throw Object.assign(new Error('followup EIO'), { code: 'EIO' })
    }
    return res
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Migrate schema', when: 'now' })
  assert.doesNotMatch(receipt, /started in a background task/)
  assert.match(receipt, /paused waiting for verification/)
  assert.match(receipt, /Do not re-send it \(to avoid duplicate execution\)/)

  const task = rig.rt.botOf('b').tasks.at(-1)
  const work = rig.rt.coordDb.getWork(task.exchangeId)
  assert.equal(work.status, 'needs_verification')
  assert.equal(task.status, 'waiting_work')
  assert.equal(rig.agents.get(task.sessionId).calls.length, 0)
})

test('#2761: post-enqueue flush EIO preserves single delivery, running state, and started receipt', async (t) => {
  let failTaskFlush = true
  const rig = await createRig(t, {
    flushImpl: async (session) => {
      if (failTaskFlush && session?.id?.startsWith('task-ses-')) {
        throw Object.assign(new Error('flush EIO after enqueue'), { code: 'EIO' })
      }
      return true
    },
  })
  await rig.makeWriterBusy()

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Run benchmark', when: 'now' })
  assert.match(receipt, /started in a background task while its foreground chat is busy/)

  const task = rig.rt.botOf('b').tasks.at(-1)
  const work = rig.rt.coordDb.getWork(task.exchangeId)
  assert.equal(work.status, 'running')
  assert.equal(task.status, 'running')
  assert.equal(rig.agents.get(task.sessionId).calls.filter(([k]) => k === 'followup').length, 1, 'delivered exactly once without duplicate retry')
  failTaskFlush = false
})

test('#2761: deferred background task behind workspace write lock reports queued instead of started until lock releases', async (t) => {
  const rig = await createRig(t)
  await rig.makeWriterBusy()

  // Tester starts a writable task in the shared workspace folder first.
  const firstReceipt = await rig.delegate({ to: 'Tester', goal: 'Update shared lockfile', when: 'now' })
  assert.match(firstReceipt, /^Delegated work #W1 to Tester\./)
  assert.equal(rig.agents.get('dm-c').calls.length, 1)

  // Writer's foreground is busy, so when="now" spawns a background task, which waits on the workspace write lock.
  const secondReceipt = await rig.delegate({ to: 'Writer', goal: 'Inspect module graph', when: 'now' })
  assert.doesNotMatch(secondReceipt, /started in a background task/)
  assert.match(secondReceipt, /queued in a background task while its foreground chat is busy/)

  const task = rig.rt.botOf('b').tasks.at(-1)
  const work = rig.rt.coordDb.getWork(task.exchangeId)
  assert.equal(work.status, 'queued')
  assert.equal(task.status, 'waiting_work')
  assert.equal(rig.agents.get(task.sessionId).calls.length, 0)

  // Tester finishes its turn -> workspace lock releases -> Writer's background task dispatches automatically.
  const testerMsg = rig.agents.get('dm-c').calls[0][1]
  await rig.emit('dm-c', 'turn/start', { turn: 1 })
  await rig.emit('dm-c', 'user/message', { content: testerMsg.content, source: testerMsg.source })
  await rig.emit('dm-c', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Lockfile updated.' }] } })
  await rig.emit('dm-c', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  await settle(() => rig.agents.get(task.sessionId).calls.filter(([k]) => k === 'followup').length === 1, 2000, 'Writer background task dispatches once workspace lock clears')
  assert.equal(rig.rt.coordDb.getWork(task.exchangeId).status, 'running')
  assert.equal(task.status, 'running')
})

test('#2761: non-EIO pre-enqueue failure on busy Bot settles spawned background task instead of leaving an active empty shell', async (t) => {
  const rig = await createRig(t)
  await rig.makeWriterBusy()

  const origEnsure = rig.rt.ensureCapabilities
  rig.rt.ensureCapabilities = async (sid) => {
    if (sid.startsWith('task-ses-')) throw new Error('capability mount failed')
    return origEnsure?.(sid)
  }

  await assert.rejects(
    () => rig.delegate({ to: 'Writer', goal: 'Will fail before enqueue', when: 'now' }),
    /capability mount failed/,
  )

  const task = rig.rt.botOf('b').tasks.at(-1)
  assert.ok(task, 'task record exists as settled history')
  assert.equal(task.status, 'failed', 'failed pre-enqueue spawn must settle failed rather than remain active')
  const activeWorks = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind !== 'foreground')
  assert.equal(activeWorks.length, 0, 'dropped work must not remain active in coordDb')
  assert.equal(rig.rt.coordDb.listWaits({ workId: 'fg:a', status: 'open' }).length, 0, 'caller open wait closed on rollback')
  assert.equal(rig.rt.coordDb.listInbox('fg:a', { unreadOnly: true }).length, 0, 'dropWork must not leave unread dropped result on caller')
  assert.equal(rig.rt.coordDb.peekReady({ limit: 10 }).length, 0, 'dropWork must not enqueue spurious caller wakeup')
})

test('#2761: idle foreground Bot pre-enqueue EIO reports queued-for-retry and auto-delivers once EIO clears', async (t) => {
  const rig = await createRig(t)
  let failWriter = true
  rig.agents.get('dm-b').onFollowup = () => {
    if (failWriter) throw Object.assign(new Error('transient foreground EIO'), { code: 'EIO' })
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Draft release summary', when: 'now' })
  assert.match(receipt, /queued for retry after a transient I\/O error; not delivered yet/)
  assert.equal(rig.agents.get('dm-b').calls.length, 0)

  const work = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).find(w => w.kind === 'task')
  assert.equal(work.status, 'queued')

  failWriter = false
  await settle(() => rig.agents.get('dm-b').calls.filter(([k]) => k === 'followup').length === 1, 5000, 'foreground work auto-delivers once EIO clears')
  assert.equal(rig.rt.coordDb.getWork(work.workId).status, 'running')
})

test('#2761: requeueInterruptedWork throw after spawnBotHandoffTask settles spawned task failed instead of leaving waiting_work shell', async (t) => {
  const rig = await createRig(t)
  await rig.makeWriterBusy()

  const origRequeue = rig.rt.coordDb.requeueInterruptedWork.bind(rig.rt.coordDb)
  rig.rt.coordDb.requeueInterruptedWork = (workId, opts) => {
    if (opts?.reason === 'bot_handoff_bound') {
      throw new Error('sqlite busy during handoff bind')
    }
    return origRequeue(workId, opts)
  }

  await assert.rejects(
    () => rig.delegate({ to: 'Writer', goal: 'Should clean up on requeue throw', when: 'now' }),
    /sqlite busy during handoff bind/,
  )

  const task = rig.rt.botOf('b').tasks.at(-1)
  assert.ok(task, 'spawned task exists only as settled history')
  assert.equal(task.status, 'failed', 'spawned handoff task must settle failed when requeueInterruptedWork throws')
  const activeWorks = rig.rt.coordDb.listWorks({ botId: 'b', activeOnly: true }).filter(w => w.kind !== 'foreground')
  assert.equal(activeWorks.length, 0, 'created work must be dropped on setup failure')
  assert.equal(rig.rt.coordDb.listInbox('fg:a', { unreadOnly: true }).length, 0, 'setup dropWork must not leave unread dropped result on caller')
  assert.equal(rig.rt.coordDb.peekReady({ limit: 10 }).length, 0, 'setup dropWork must not enqueue spurious caller wakeup')
})

test('#2761: adopt-live branch on non-EIO post-admission wrapper throw marks spawned handoff task running and returns receipt without throwing', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId.startsWith('task-ses-')) {
        return { status: 'queued', consumed: false, toolCalls: 0, interruptedTools: [] }
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  await rig.makeWriterBusy()

  const origCreate = rig.ctx.sessionController.create
  rig.ctx.sessionController.create = async (opts) => {
    const res = await origCreate(opts)
    const taskAgent = rig.agents.get(res.sessionId)
    taskAgent.followup = (msg) => {
      taskAgent.calls.push(['followup', msg])
      taskAgent.inbox.append('next-turn', msg)
      throw Object.assign(new Error('post-admission hook ENOSPC'), { code: 'ENOSPC' })
    }
    return res
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Verify adopt-live dispatch mark', when: 'now' })
  assert.match(receipt, /started in a background task while its foreground chat is busy/)

  const task = rig.rt.botOf('b').tasks.at(-1)
  assert.equal(task.status, 'running', 'adopt-live branch must promote pendingInitialDispatch to running')
  assert.equal(rig.taskEvents.filter(e => e.type === 'task.started' && e.taskId === task.id).length, 1)
  assert.equal(rig.rt.coordDb.getWork(task.exchangeId).status, 'running')
})

test('#2761: non-EIO dispatch error with unreadable delivery status returns needs_verification receipt instead of throwing', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId.startsWith('task-ses-')) {
        throw Object.assign(new Error('permission denied reading cold log'), { code: 'EACCES' })
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  await rig.makeWriterBusy()

  const origCreate = rig.ctx.sessionController.create
  rig.ctx.sessionController.create = async (opts) => {
    const res = await origCreate(opts)
    rig.agents.get(res.sessionId).onFollowup = () => {
      throw Object.assign(new Error('ENOSPC writing session event'), { code: 'ENOSPC' })
    }
    return res
  }

  const receipt = await rig.delegate({ to: 'Writer', goal: 'Handle non-EIO needs_verification safely', when: 'now' })
  assert.match(receipt, /paused waiting for verification/)
  assert.match(receipt, /Do not re-send it \(to avoid duplicate execution\)/)

  const task = rig.rt.botOf('b').tasks.at(-1)
  assert.equal(rig.rt.coordDb.getWork(task.exchangeId).status, 'needs_verification')
  assert.equal(task.status, 'waiting_work')
})

test('#2761: restart reconciles historical empty-shell running bot-handoff task instead of leaving it running', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-2761-legacy-'))
  const workDir = join(home, 'workspace')
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'dm-a', createdAt: 1 },
      b: {
        id: 'b',
        name: 'Writer',
        role: 'Dev',
        sessionId: 'dm-b',
        createdAt: 2,
        tasks: [{
          id: 'legacy-shell-1',
          title: 'From Chief: Legacy undelivered shell',
          brief: 'Legacy undelivered shell',
          from: 'dm-b',
          sessionId: 'task-legacy-1',
          origin: 'bot-handoff',
          exchangeId: 'ex-legacy-1',
          status: 'running',
          startedAt: 10,
          updatedAt: 10,
        }],
      },
    },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    works: {},
    questions: {},
    prefs: {},
    revision: 0,
  }))

  const ctx = fakeContext()
  const agents = new Map()
  const makeIdleAgent = (id) => {
    const events = []
    const session = {
      id,
      title: '',
      get seq() { return events.length },
      events,
      header: { cwd: workDir },
      requestHeader: () => ({ cwd: workDir, config: { provider: 'mock', model: 'mock-1' } }),
      snapshotEvents: () => [...events],
    }
    const agent = {
      id,
      session,
      status: 'idle',
      inbox: { nextStep: [], nextTurn: [], locate: () => undefined, prepend() {}, append() {}, remove: () => false },
      send() {},
      followup() {},
      steer() {},
      inject() {},
      cancel() {},
      async whenIdle() {},
      async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
    }
    agents.set(id, agent)
    return agent
  }
  for (const sid of ['dm-a', 'dm-b', 'task-legacy-1']) makeIdleAgent(sid)

  Object.assign(ctx, {
    get: name => (name === 'agents' ? agents : undefined),
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => ({ id: 'w1', path: workDir }),
      list: () => [{ id: 'w1', path: workDir }],
      resolveByPath: async () => undefined,
      create: async p => ({ id: 'w1', path: p }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 'unused' }),
      fork: async () => ({ sessionId: 'unused' }),
      resolveAgent: async sessionId => ({ agent: agents.get(sessionId) ?? makeIdleAgent(sessionId) }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })
  ctx.connection.fetch.register = () => () => {}

  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    try { rt.coordDb?.close?.() } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 })
  })

  await rt.load()
  await rt.reconcileTasksAfterRestart?.()

  const legacy = rt.botOf('b').tasks.find(item => item.id === 'legacy-shell-1')
  assert.ok(legacy)
  assert.notEqual(legacy.status, 'running', 'historical empty-shell task must not stay falsely running after restart')
  assert.equal(legacy.status, 'interrupted')
})

test('#2761: external abandonWork and cancelWorkByUser on undelivered waiting_work handoff task settle task stopped immediately without double reply', async (t) => {
  const rig = await createRig(t, {
    deliveryStatusImpl: async ({ sessionId }) => {
      if (sessionId.startsWith('task-ses-')) {
        throw Object.assign(new Error('unreadable session log'), { code: 'EIO' })
      }
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    },
  })
  await rig.makeWriterBusy()

  const origCreate = rig.ctx.sessionController.create
  rig.ctx.sessionController.create = async (opts) => {
    const res = await origCreate(opts)
    rig.agents.get(res.sessionId).onFollowup = () => {
      throw Object.assign(new Error('followup EIO'), { code: 'EIO' })
    }
    return res
  }

  // 1) Undelivered needs_verification task externally abandoned via rt.abandonWork(workId).
  await rig.delegate({ to: 'Writer', goal: 'Abandon undelivered paused work', when: 'now' })
  const task1 = rig.rt.botOf('b').tasks.at(-1)
  assert.equal(rig.rt.coordDb.getWork(task1.exchangeId).status, 'needs_verification')
  assert.equal(task1.status, 'waiting_work')
  assert.equal(task1.pendingInitialDispatch, true)

  assert.equal(rig.rt.abandonWork(task1.exchangeId, 'user'), true)
  assert.equal(task1.status, 'stopped', 'abandonWork must settle undelivered waiting_work task in memory immediately')
  assert.equal(task1.pendingInitialDispatch, undefined)

  await settle(
    () => rig.taskEvents.some(e => e.type === 'task.stopped' && e.taskId === task1.id),
    2000,
    'task.stopped event emitted and state saved',
  )
  const persisted1 = JSON.parse(readFileSync(join(rig.home, 'state.json'), 'utf8'))
  const savedTask1 = persisted1.bots.b.tasks.find(item => item.id === task1.id)
  assert.equal(savedTask1.status, 'stopped', 'state.json must persist stopped status without waiting for restart')
  assert.equal(savedTask1.pendingInitialDispatch, undefined)

  await settle(() => rig.agents.get('dm-a').calls.length >= 1, 2000, 'caller receives single coordDb abandonment result')
  await realDelay(50)
  assert.equal(rig.agents.get('dm-a').calls.length, 1, 'must not double-send reply to caller')
  const firstReply = rig.agents.get('dm-a').calls[0][1]
  await rig.emit('dm-a', 'turn/start', { turn: 1 })
  await rig.emit('dm-a', 'user/message', { content: firstReply.content, source: firstReply.source })
  await rig.emit('dm-a', 'turn/end', { turn: 1, reason: { kind: 'completed' } })

  // 2) Undelivered needs_verification task cancelled from paused card via rt.cancelWorkByUser(workId).
  await rig.delegate({ to: 'Writer', goal: 'Cancel undelivered paused card work', when: 'now' })
  const task2 = rig.rt.botOf('b').tasks.at(-1)
  assert.equal(rig.rt.coordDb.getWork(task2.exchangeId).status, 'needs_verification')
  assert.equal(task2.status, 'waiting_work')
  assert.equal(task2.pendingInitialDispatch, true)

  const callsBeforeCancel = rig.agents.get('dm-a').calls.length
  assert.equal(await rig.rt.cancelWorkByUser(task2.exchangeId, 'Cancelled from paused card.'), true)
  assert.equal(task2.status, 'stopped', 'cancelWorkByUser must settle undelivered waiting_work task immediately')
  assert.equal(task2.pendingInitialDispatch, undefined)

  await settle(
    () => rig.taskEvents.some(e => e.type === 'task.stopped' && e.taskId === task2.id),
    2000,
    'task.stopped event emitted for cancelWorkByUser',
  )
  const persisted2 = JSON.parse(readFileSync(join(rig.home, 'state.json'), 'utf8'))
  const savedTask2 = persisted2.bots.b.tasks.find(item => item.id === task2.id)
  assert.equal(savedTask2.status, 'stopped')
  assert.equal(savedTask2.pendingInitialDispatch, undefined)

  await settle(() => rig.agents.get('dm-a').calls.length >= callsBeforeCancel + 1, 2000, 'caller receives single coordDb cancel result')
  await realDelay(50)
  assert.equal(rig.agents.get('dm-a').calls.length, callsBeforeCancel + 1, 'cancelWorkByUser must not double-send reply to caller')
})

test('#2761: external failed settlement of queued pendingInitialDispatch work settles waiting_work handoff task failed immediately', async (t) => {
  const rig = await createRig(t)
  await rig.makeWriterBusy()

  // Tester holds the shared workspace write lock so Writer's spawned background task stays queued.
  await rig.delegate({ to: 'Tester', goal: 'Hold workspace write lock', when: 'now' })
  assert.equal(rig.agents.get('dm-c').calls.length, 1)

  await rig.delegate({ to: 'Writer', goal: 'Queued behind lock before quota failure', when: 'now' })
  const task = rig.rt.botOf('b').tasks.at(-1)
  const work = rig.rt.coordDb.getWork(task.exchangeId)
  assert.equal(work.status, 'queued')
  assert.equal(task.status, 'waiting_work')
  assert.equal(task.pendingInitialDispatch, true)

  // External BLOCKING_CODES batch failure settles the queued work in coordDb and emits onWorkSettled.
  const failure = { code: 'QUOTA', message: 'Account quota exhausted' }
  const qRes = rig.rt.coordDb.settleWork({
    workId: work.workId,
    outcome: 'failed',
    force: true,
    error: failure,
    resultMeta: {
      role: 'reply',
      replyTo: work.workId,
      workRef: work.workRef,
      senderName: 'Writer',
      renderedText: '[Work failed · Writer]\nWriter could not complete this work (QUOTA: Account quota exhausted).',
      source: { replyTo: work.workId, workRef: work.workRef, senderName: 'Writer' },
    },
  })
  assert.equal(qRes.settled, true)
  rig.rt.emitWorkSettled({ outcome: 'failed', ...qRes })
  void rig.rt.kickScheduler()

  assert.equal(task.status, 'failed', 'external failed work settlement must immediately fail undelivered waiting_work task')
  assert.equal(task.error, 'Account quota exhausted')
  assert.equal(task.pendingInitialDispatch, undefined)

  await settle(
    () => rig.taskEvents.some(e => e.type === 'task.failed' && e.taskId === task.id),
    2000,
    'task.failed event emitted and state saved',
  )
  const persisted = JSON.parse(readFileSync(join(rig.home, 'state.json'), 'utf8'))
  const savedTask = persisted.bots.b.tasks.find(item => item.id === task.id)
  assert.equal(savedTask.status, 'failed', 'state.json must persist failed status without waiting for restart')
  assert.equal(savedTask.error, 'Account quota exhausted')
  assert.equal(savedTask.pendingInitialDispatch, undefined)

  await settle(() => rig.agents.get('dm-a').calls.length >= 1, 2000, 'caller receives single coordDb failed result')
  await realDelay(50)
  assert.equal(rig.agents.get('dm-a').calls.length, 1, 'must not double-send failure reply to caller')
})
