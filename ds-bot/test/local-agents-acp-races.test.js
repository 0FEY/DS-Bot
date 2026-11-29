import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AcpEngine, modelsFromProbe } from '../src/host/local-agents/acp.js'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function waitFor(condition) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('condition did not become true')
}

function sharedWorker() {
  const cwd = process.cwd()
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', cwdPerProcess: true, command: process.execPath,
  }, { findExecutable: path => path })
  const worker = engine.spawnWorker(cwd)
  engine.workers.set(cwd, worker)
  worker.keepWarm = true
  worker.committed.set('other', { session: worker.createSession('other'), ephemeral: false })
  return { engine, worker, cwd }
}

for (const order of ['old-first', 'replacement-first']) {
  test(`a forgotten ACP open cannot unregister its replacement (${order})`, async t => {
    const { engine, worker, cwd } = sharedWorker()
    t.after(() => engine.close())
    const peer = {}
    worker.ensure = async () => peer
    const opens = []
    worker.newSession = () => {
      const pending = deferred()
      opens.push(pending)
      return pending.promise
    }
    const args = { cwd, preset: undefined, model: 'default', ephemeral: false }
    const first = engine.open('target', args)
    const firstRejected = assert.rejects(first, /session closed while opening/)
    await waitFor(() => opens.length === 1)
    engine.forget('target')
    const replacement = engine.open('target', args)
    await waitFor(() => opens.length === 2)
    if (order === 'old-first') {
      opens[0].resolve({ sessionId: 'acp-old', configOptions: [] })
      await firstRejected
      opens[1].resolve({ sessionId: 'acp-new', configOptions: [] })
    } else {
      opens[1].resolve({ sessionId: 'acp-new', configOptions: [] })
      await replacement
      opens[0].resolve({ sessionId: 'acp-old', configOptions: [] })
      await firstRejected
    }
    const session = await replacement
    assert.equal(session.acpSessionId, 'acp-new')
    assert.equal(worker.sessions.get('target'), session)
    assert.equal(engine.workerOf(session), worker)
    assert.notEqual(session.acpSessionId, 'acp-old')
  })
}

test('parallel opens keep their own per-session config instead of stealing or discarding each other\'s replies (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = {}
  engine.ensure = async () => peer
  const opens = []
  engine.newSession = () => {
    const pending = deferred()
    opens.push(pending)
    return pending.promise
  }
  const configFor = model => [{
    id: 'model', category: 'model', name: 'Model', currentValue: model,
    options: [{ value: 'model-a', name: 'Model A' }, { value: 'model-b', name: 'Model B' }],
  }]
  const cwd = process.cwd()
  const openA = engine.open('session-a', { cwd, preset: undefined, model: 'default' })
  const openB = engine.open('session-b', { cwd, preset: undefined, model: 'default' })
  await waitFor(() => opens.length === 2)
  // Both replies carry different configs; session A's reply lands first and
  // writes the catalog, session B's lands second. With one shared generation
  // counter B's valid reply would be discarded and B would end up with A's
  // config; per-session ordering keeps each reply valid for its own session.
  opens[0].resolve({ sessionId: 'acp-a', configOptions: configFor('model-a') })
  const sessionA = await openA
  opens[1].resolve({ sessionId: 'acp-b', configOptions: configFor('model-b') })
  const sessionB = await openB
  assert.equal(sessionA.configOptions?.[0]?.currentValue, 'model-a', 'session A keeps its own config')
  assert.equal(sessionB.configOptions?.[0]?.currentValue, 'model-b', 'session B keeps its own config, not a copy of A\'s')
  assert.equal(engine.listed.configOptions?.[0]?.currentValue, 'model-b', 'the last-arriving valid reply still reaches the catalog')
})

test('a late setOption reply can overwrite neither the session config nor the cleared catalog evidence (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const session = engine.createSession('target')
  session.acpSessionId = 'acp-target'
  engine.sessions.set('target', session)
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] }
  // The session's config and the catalog's config are separate arrays: real
  // notice handling replaces the session array rather than mutating it.
  session.configOptions = [modelOption, thoughtOption, modeOption]
  engine.remember({
    configOptions: [modelOption, thoughtOption, modeOption],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }] },
  })

  // The model switch goes out; while it is in flight a complete notification
  // without thought_level arrives: the observed evidence clears, and the
  // notification is semantically newer than the pending reply.
  const pending = deferred()
  peer.request = async (method) => {
    if (method === 'session/set_config_option') return pending.promise
    return {}
  }
  const switching = engine.setOption(session, 'model', 'fake-small')
  session.configOptions = [modelOption, modeOption]
  session.configGeneration = (session.configGeneration ?? 0) + 1
  engine.remember({ configOptions: [modelOption, modeOption] })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [])

  // The late reply still carries the pre-notification snapshot: it must roll
  // back neither the session's config nor the catalog's cleared evidence. Its
  // config is its own array, distinct from the session's current one.
  pending.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switching
  assert.equal(configOptionsOfTest(session.configOptions, 'thought_level'), undefined, 'the session config keeps the newer notification state')
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'the cleared evidence stays cleared')
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'the catalog config keeps the newer notification state')
})

test('a stale setOption reply cannot pin the default tier a newer notification already moved past (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtAt = currentValue => ({ id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue, options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] })
  const switching = deferred()
  let switchRequests = 0
  const peer = {
    request: async (method) => {
      if (method === 'session/new') return { sessionId: 'acp-1', configOptions: [modelOption, thoughtAt('low'), modeOption] }
      if (method === 'session/set_config_option') { switchRequests += 1; return switching.promise }
      if (method === 'session/prompt') return { stopReason: 'end_turn' }
      return {}
    },
  }
  engine.ensure = async () => peer
  const opening = engine.open('target', { cwd: process.cwd(), preset: undefined, model: 'fake-small' })
  await waitFor(() => switchRequests === 1)

  // While the model switch is in flight, the CLI's own notification reports the
  // session now sits at high: semantically newer than the pending reply.
  engine.onNotice('session/update', {
    sessionId: 'acp-1',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOption, thoughtAt('high'), modeOption] },
  })
  // The late reply still carries the pre-notification snapshot at low.
  switching.resolve({ configOptions: [modelOption, thoughtAt('low'), modeOption] })
  const session = await opening
  assert.equal(session.defaultEffort, 'high', 'the stale reply must not record its outdated tier as the session default')

  // The next turn asking for low must actually switch: the session sits at high.
  const sent = []
  peer.request = async (method, params) => {
    if (method === 'session/set_config_option') { sent.push(params); return { configOptions: [modelOption, thoughtAt(params.value), modeOption] } }
    if (method === 'session/prompt') return { stopReason: 'end_turn' }
    return {}
  }
  await engine.prompt(session, [{ type: 'text', text: 'hi' }], { effort: 'low' })
  assert.ok(
    sent.some(params => params.configId === 'thought_level' && params.value === 'low'),
    'a turn requesting low must send the thought_level switch instead of trusting the stale default',
  )
})

test('one session\'s late reply cannot restore shared catalog efforts another session already cleared (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] }
  engine.remember({
    configOptions: [modelOption, thoughtOption, modeOption],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }] },
  })
  const sessionA = engine.createSession('session-a')
  sessionA.acpSessionId = 'acp-a'
  sessionA.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-a', sessionA)
  const sessionB = engine.createSession('session-b')
  sessionB.acpSessionId = 'acp-b'
  sessionB.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-b', sessionB)

  // Session A's model switch goes out; while it is in flight, session B's
  // complete notification without thought_level clears the shared evidence.
  const pending = deferred()
  let switchRequests = 0
  peer.request = async (method) => {
    if (method === 'session/set_config_option') { switchRequests += 1; return pending.promise }
    return {}
  }
  const switching = engine.setOption(sessionA, 'model', 'fake-small')
  await waitFor(() => switchRequests === 1)
  engine.onNotice('session/update', {
    sessionId: 'acp-b',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOption, modeOption] },
  })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [])

  // Session A's late reply still carries the pre-clear snapshot: session A's
  // own per-session ordering does not see session B's notification as newer,
  // yet the shared per-model catalog ordering must refuse the restore.
  pending.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switching
  assert.deepEqual(
    engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts,
    [],
    'the efforts session B cleared must not be restored by session A\'s older in-flight reply',
  )

  // Per-model ordering is not a global freeze: the very same stale generation
  // may still contribute evidence for a model nobody touched since.
  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-large', options: [{ value: 'fake-large', name: 'Fake Large' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
      modeOption,
    ],
  }, { configSeq: 0 })
  assert.deepEqual(
    engine.listed.models.find(entry => entry.modelId === 'fake-large')?._meta?.reasoningEfforts?.map(effort => effort.id),
    ['low', 'high'],
    'evidence for a different, untouched model still applies',
  )
})

test('a notification that clears a never-listed model keeps a late in-flight reply from resurrecting its efforts through the shared fallback (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }] }
  const sessionA = engine.createSession('session-a')
  sessionA.acpSessionId = 'acp-a'
  sessionA.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-a', sessionA)
  const sessionB = engine.createSession('session-b')
  sessionB.acpSessionId = 'acp-b'
  sessionB.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-b', sessionB)

  // Session A's model switch goes out while the catalog holds NO entry for
  // fake-small at all. Session B's complete notification without thought_level
  // then confirms the model has no efforts: it must record an explicit empty
  // list even though no prior evidence existed to clear.
  const pending = deferred()
  let switchRequests = 0
  peer.request = async (method) => {
    if (method === 'session/set_config_option') { switchRequests += 1; return pending.promise }
    return {}
  }
  const switching = engine.setOption(sessionA, 'model', 'fake-small')
  await waitFor(() => switchRequests === 1)
  assert.equal(engine.listed.models.some(entry => entry.modelId === 'fake-small'), false, 'no catalog entry exists before the notification')
  engine.onNotice('session/update', {
    sessionId: 'acp-b',
    update: { sessionUpdate: 'config_option_update', configOptions: [modelOption, modeOption] },
  })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'the clearing notification records an explicit empty list for a never-listed model')

  // Session A's late reply still carries the pre-notification snapshot with
  // thought_level: its older send-time sequence must lose to the notification,
  // so it can neither overwrite the explicit empty list nor roll the shared
  // config slot back to a snapshot whose session-wide thought_level would
  // resurrect low for fake-small.
  pending.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switching
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'the explicit empty list survives the late reply')
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'the shared config slot is not rolled back to the stale snapshot')
  const discovered = engine.discoveredModels({})
  assert.equal(discovered.find(model => model.id === 'fake-small')?.reasoning, undefined, 'discoveredModels shows no efforts for fake-small')
  // Even against a config that still carries a session-wide thought_level, the
  // explicit empty list blocks the shared fallback.
  const parsed = modelsFromProbe({ configOptions: [modelOption, thoughtOption, modeOption], models: { availableModels: engine.listed.models } })
  assert.equal(parsed.find(model => model.id === 'fake-small')?.reasoning, undefined, 'the explicit empty list blocks the shared thought_level fallback')
})

test('a later concurrent request wins over an earlier one even when the earlier reply lands first (#2564)', async t => {
  const engine = new AcpEngine('local-test', {
    name: 'Test ACP', kind: 'acp', command: process.execPath,
  }, { findExecutable: path => path })
  t.after(() => engine.close())
  const peer = { request: async () => ({}) }
  engine.ensure = async () => peer
  const modelOption = { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] }
  const modeOption = { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] }
  const thoughtOption = { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] }
  const sessionA = engine.createSession('session-a')
  sessionA.acpSessionId = 'acp-a'
  sessionA.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-a', sessionA)
  const sessionB = engine.createSession('session-b')
  sessionB.acpSessionId = 'acp-b'
  sessionB.configOptions = [modelOption, thoughtOption, modeOption]
  engine.sessions.set('session-b', sessionB)

  // A's request goes out first, B's second; both target the same model. With a
  // captured-at-apply generation both read the same value, so the first reply
  // to land would win and the semantically newer request would be rejected.
  const pendingA = deferred()
  const pendingB = deferred()
  const calls = []
  peer.request = async (method, params) => {
    if (method !== 'session/set_config_option') return {}
    calls.push(params)
    return calls.length === 1 ? pendingA.promise : pendingB.promise
  }
  const switchingA = engine.setOption(sessionA, 'model', 'fake-small')
  const switchingB = engine.setOption(sessionB, 'model', 'fake-small')
  await waitFor(() => calls.length === 2)

  // A replies first with thought_level evidence; B replies second with a
  // complete empty-efforts snapshot. B's send-time sequence is strictly newer,
  // so B must clear what A just applied — first-reply-wins must not happen.
  pendingA.resolve({ configOptions: [modelOption, thoughtOption, modeOption] })
  await switchingA
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts?.map(effort => effort.id), ['low', 'high'], 'A\'s earlier reply applies first')
  pendingB.resolve({ configOptions: [modelOption, modeOption] })
  await switchingB
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [], 'B\'s newer complete snapshot clears A\'s efforts')
  assert.equal(configOptionsOfTest(engine.listed.configOptions, 'thought_level'), undefined, 'the shared config slot ends on B\'s newer snapshot')
  const discovered = engine.discoveredModels({})
  assert.equal(discovered.find(model => model.id === 'fake-small')?.reasoning, undefined, 'discoveredModels shows no efforts for fake-small')
})

const configOptionsOfTest = (options, category) => (Array.isArray(options) ? options : []).find(option => option?.category === category)

test('closing a coordinator during mode setup cannot spawn a replacement worker for model setup', async t => {
  const { engine, worker, cwd } = sharedWorker()
  t.after(() => engine.close())
  const mode = deferred()
  let starts = 0
  let modelRequests = 0
  const peer = {
    async request(method, params) {
      if (method === 'session/set_config_option' && params.configId === 'mode') return mode.promise
      if (method === 'session/set_model' || (method === 'session/set_config_option' && params.configId === 'model')) {
        modelRequests += 1
        return {}
      }
      return {}
    },
  }
  worker.peer = peer
  worker.startPeer = async () => { starts += 1; return peer }
  worker.newSession = async () => ({
    sessionId: 'acp-target', configOptions: [],
    modes: { availableModes: [{ id: 'ask' }, { id: 'accept-edits' }] },
  })
  const opening = engine.open('target', { cwd, preset: 'workspace-write', model: 'named', ephemeral: true })
  const rejected = assert.rejects(opening, /worker is closed|did not switch to the model/)
  await waitFor(() => worker.sessions.has('target'))
  await engine.close()
  assert.equal(worker.retired, true)
  mode.reject(new Error('the old process exited'))
  await rejected
  assert.equal(starts, 0, 'a retired worker never starts a new child')
  assert.equal(modelRequests, 0, 'model setup never reaches a replacement peer')
  assert.equal(engine.workers.size, 0)
})
