import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/agent-commands.js'
import { install as installPermissions } from '../src/host/permissions.js'

// A small host `commands` registry with the same contract the real one gives the
// shield: global definitions, per-agent scoped definitions that shadow them, a merged
// list(agent), find/execute, and a `commands/change` event on every registration.
function world({ config = {} } = {}) {
  let dshRuns = 0
  const global = new Map()
  const scoped = new Map()
  const listeners = new Map()
  const agents = []
  const emit = (event, payload) => { for (const listener of listeners.get(event) ?? []) listener(payload) }
  const notify = () => emit('commands/change', {})
  const effective = (sessionId) => {
    const map = new Map(global)
    for (const [name, definition] of scoped.get(sessionId) ?? []) map.set(name, definition)
    return map
  }
  const registerGlobal = (name) => {
    global.set(name, { name, description: `global ${name}`, handler: () => { dshRuns += 1; return { kind: 'success', text: 'DSH ran' } } })
    notify()
  }
  const service = {
    list: agent => [...effective(agent.session.id).values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
    find: (agent, name) => effective(agent.session.id).get(name),
    async execute(agent, line) {
      const at = line.indexOf(' ')
      const name = (at === -1 ? line : line.slice(0, at)).replace(/^\//, '')
      const rawInput = at === -1 ? '' : line.slice(at)
      const definition = effective(agent.session.id).get(name)
      if (definition === undefined) return undefined
      return { result: await definition.handler({ agent, rawInput }) }
    },
  }
  // The child context a plugin mounted under an agent's context gets. The shield reads
  // the service through reflection (`get`), as it does in the real host.
  const childOf = (sessionId) => {
    const commands = {
      list: agent => service.list(agent),
      find: (agent, name) => service.find(agent, name),
      register(definition) {
        const map = scoped.get(sessionId) ?? new Map()
        if (map.has(definition.name)) throw new Error(`duplicate command ${definition.name}`)
        map.set(definition.name, definition)
        scoped.set(sessionId, map)
        notify()
        return () => { map.delete(definition.name); notify() }
      },
    }
    return { commands, get: name => (name === 'commands' ? commands : undefined) }
  }
  const cleanups = []
  const ctx = {
    effect(run) { cleanups.push(run()) },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    },
    get: name => (name === 'commands' ? service : name === 'agents' ? { list: () => agents } : undefined),
  }
  const saved = []
  const rt = {
    ctx,
    config,
    onSaved: listener => { saved.push(listener); return () => {} },
    saved,
    chatOwners: new Map(),
    rooms: new Map(),
    roomOf: id => rt.rooms.get(id),
    warn: (...args) => rt.warnings.push(args.join(' ')),
    warnings: [],
  }
  const agent = (sessionId) => {
    const entry = {
      session: { id: sessionId },
      ctx: {
        plugin(definition) {
          definition.apply(childOf(sessionId))
          return { dispose() { /* the agent scope disposes the fiber */ } }
        },
      },
    }
    agents.push(entry)
    return entry
  }
  return { cleanups, ctx, rt, service, registerGlobal, emit, agent, agents, runs: () => dshRuns }
}

test('the shield shadows every command a Bot sees and refuses a typed command with its arguments', () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  w.registerGlobal('compact')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  assert.equal(w.service.find(a, 'plan').description, 'Not available in a Bot chat — use the Bot’s own controls')
  assert.equal(w.service.list(a).length, 2, 'every command the Bot sees has a shadow')
  return w.service.execute(a, '/plan 明天上线').then(({ result }) => {
    assert.equal(result.kind, 'error')
    assert.match(result.text, /DSH \/plan command does not run in a Bot's chat/)
    assert.equal(w.runs(), 0, 'the DSH handler never ran')
  })
})

test('one Bot\u2019s shadow stays out of another Bot\u2019s commands', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a').set('b', 'b')
  w.registerGlobal('plan')
  const a = w.agent('a')
  const b = w.agent('b')
  // Only a's agent is mounted, so only a is shadowed; b's scope is untouched.
  w.emit('agent/created', { agent: a })
  assert.match(w.service.find(a, 'plan').description, /Not available/)
  assert.equal(w.service.find(b, 'plan').description, 'global plan')
  const { result } = await w.service.execute(b, '/plan 明天上线')
  assert.equal(result.kind, 'success')
  assert.equal(w.runs(), 1, 'the other Bot still runs the DSH command')
})

test('two mounted agents are both shielded, each with its own Session\u2019s refusal', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.rt.rooms.set('r1', { id: 'r1' })
  w.registerGlobal('plan')
  w.registerGlobal('goal')
  // Both agents arrive after install, like the second and later Bots in a running team:
  // the reflection (not `inject`) is what makes the second mount find the service too.
  const a = w.agent('a')
  const room = w.agent('r1')
  w.emit('agent/created', { agent: a })
  w.emit('agent/created', { agent: room })

  assert.match(w.service.find(a, 'plan').description, /Bot chat/)
  assert.match(w.service.find(room, 'plan').description, /group chat/)

  const fromBot = await w.service.execute(a, '/plan 明天上线')
  const fromGroup = await w.service.execute(room, '/goal 明天上线')
  assert.equal(fromBot.result.kind, 'error')
  assert.equal(fromGroup.result.kind, 'error')
  // Each shadow answers for its own Session: neither refusal leaks into the other's
  // surface, and no DSH handler ran for either agent.
  assert.match(fromBot.result.text, /Bot's chat/)
  assert.doesNotMatch(fromBot.result.text, /group chat/)
  assert.match(fromGroup.result.text, /group chat/)
  assert.doesNotMatch(fromGroup.result.text, /Bot's chat/)
  assert.equal(w.runs(), 0)
})

test('a group chat\u2019s own Session is covered and its /goal points at the group goal', async () => {
  const w = world()
  install(w.rt)
  w.rt.rooms.set('r1', { id: 'r1' })
  w.registerGlobal('goal')
  const room = w.agent('r1')
  w.emit('agent/created', { agent: room })
  assert.match(w.service.find(room, 'goal').description, /group chat/)
  const { result } = await w.service.execute(room, '/goal 明天上线')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /Use the group Goal in the group details panel instead/)
  assert.equal(w.runs(), 0)
})

test('a command registered after the agent is covered by the next commands/change', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  w.registerGlobal('model')
  assert.match(w.service.find(a, 'model').description, /Not available/)
  const { result } = await w.service.execute(a, '/model cheap')
  assert.equal(result.kind, 'error')
  assert.equal(w.runs(), 0)
})

test('a Bot whose agent arrives before its state entry gets the shield on the next save', async () => {
  const w = world()
  install(w.rt)
  w.registerGlobal('plan')
  const a = w.agent('a')
  // The agent is created first, like a Bot created a moment ago: the state does not know
  // the chat yet, so the shield mounts and registers nothing.
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  // The Bot is saved; the shield re-checks and registers its shadows.
  w.rt.chatOwners.set('a', 'a')
  for (const listener of w.rt.saved) listener()
  assert.match(w.service.find(a, 'plan').description, /Not available/)
  const { result } = await w.service.execute(a, '/plan 明天上线')
  assert.equal(result.kind, 'error')
  assert.equal(w.runs(), 0)
})

test('the shield switch turns it off and leaves the DSH commands alone', async () => {
  const w = world({ config: { commandShield: false } })
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  const { result } = await w.service.execute(a, '/plan 明天上线')
  assert.equal(result.kind, 'success')
  assert.equal(w.runs(), 1)
})


test('unloading the plugin lifts commands from agents that stay alive', async () => {
  const w = world()
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })
  assert.match(w.service.find(a, 'plan').description, /Not available/)
  for (const cleanup of w.cleanups) cleanup?.()
  assert.equal(w.service.find(a, 'plan').description, 'global plan')
  for (const saved of w.rt.saved) saved()
  assert.equal((await w.service.execute(a, '/plan')).result.kind, 'success')
})

test('/permission in a Bot chat routes through updateBot instead of rebounding', async () => {
  const w = world()
  const updates = []
  const bot = { id: 'a', name: 'Ada', permission: undefined }
  w.rt.state = { bots: { a: bot }, rooms: {} }
  w.rt.botOf = id => (id === 'a' ? bot : undefined)
  w.rt.chatOf = id => id
  w.rt.permissionCatalog = () => ({
    defaultPreset: 'workspace-write',
    options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'danger-full-access' }],
  })
  w.rt.updateBot = async (id, patch) => {
    if (patch.permission === 'auto') throw new Error('Auto review applies to one Session only and cannot be a Bot\'s permission')
    updates.push([id, patch])
    bot.permission = patch.permission
    return bot
  }
  install(w.rt)
  w.rt.chatOwners.set('a', 'a')
  w.registerGlobal('permission')
  w.registerGlobal('plan')
  const a = w.agent('a')
  w.emit('agent/created', { agent: a })

  assert.equal(w.service.find(a, 'permission').description, 'Switch this Bot’s permission preset')
  assert.match(w.service.find(a, 'plan').description, /Not available/)

  const query = await w.service.execute(a, '/permission')
  assert.equal(query.result.kind, 'success')
  assert.match(query.result.text, /workspace-write/)

  const switched = await w.service.execute(a, '/permission danger-full-access')
  assert.equal(switched.result.kind, 'success')
  assert.equal(switched.result.text, 'preset danger-full-access')
  assert.equal(bot.permission, 'danger-full-access')
  assert.deepEqual(updates, [['a', { permission: 'danger-full-access' }]])
  assert.equal(w.runs(), 0, 'DSH raw /permission handler did not run directly')

  const rejected = await w.service.execute(a, '/permission auto')
  assert.equal(rejected.result.kind, 'error')
  assert.match(rejected.result.text, /one Session only/)
  assert.equal(bot.permission, 'danger-full-access')

  w.rt.readOnly = () => 'This window is read-only'
  const readOnly = await w.service.execute(a, '/permission read-only')
  assert.equal(readOnly.result.kind, 'error')
  assert.match(readOnly.result.text, /read-only/)
  assert.equal(bot.permission, 'danger-full-access')
})

test('/permission in a group chat updates room permission, syncs relay projection with Group Settings, and blocks overridden group tasks cleanly', async () => {
  const w = world()
  const roomUpdates = []
  const sessionPresets = new Map([['r1', 'workspace-write'], ['g1', 'workspace-write']])
  const bot = { id: 'b1', name: 'Ada' }
  const room = { id: 'r1', name: 'Ops', permission: undefined, members: ['b1'], sessions: { b1: 'g1' } }
  const roomAgent = w.agent('r1')
  const memberAgent = w.agent('g1')
  const taskAgent = w.agent('t1')
  const agents = new Map([['r1', roomAgent], ['g1', memberAgent], ['t1', taskAgent]])
  const presetService = {
    catalog: () => ({
      defaultPreset: 'workspace-write',
      options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'danger-full-access' }],
    }),
    resolve: name => {
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(name)) throw new Error('unknown preset')
      return { sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }
    },
    current: session => sessionPresets.get(session.id),
    set: (session, preset) => { sessionPresets.set(session.id, preset) },
  }
  w.rt.state = { bots: { b1: bot }, rooms: { r1: room } }
  w.rt.botOf = id => (id === 'b1' ? bot : undefined)
  w.rt.chatOf = () => 'b1-chat'
  w.rt.groupSessionsOf = () => ['g1']
  w.rt.groupOwners = new Map([['g1', { botId: 'b1', roomId: 'r1' }]])
  w.rt.sessionOfRoom = target => target?.sessionId ?? target?.id
  w.rt.resolveAgent = async id => agents.get(id)
  w.rt.warn = () => {}
  w.rt.rooms.set('r1', room)
  w.rt.taskOwners = new Map([['t1', { botId: 'b1', roomId: 'r1', taskId: 'task-1' }]])
  w.rt.chatOwners.set('t1', 'b1')
  const origGet = w.ctx.get
  w.ctx.get = name => (name === 'permissionPresets' ? presetService : name === 'agents' ? agents : origGet(name))
  installPermissions(w.rt)
  w.rt.updateRoom = async (id, patch) => {
    roomUpdates.push([id, patch])
    if (patch.permission !== undefined) await w.rt.setRoomPermission(room, patch.permission)
    return { room }
  }
  install(w.rt)
  w.registerGlobal('permission')
  w.emit('agent/created', { agent: roomAgent })
  w.emit('agent/created', { agent: taskAgent })

  // Simulates DSH's native permission chip, which skips submission when clicking the current relay projection.
  const chooseNativeChip = async (preset) => {
    if (presetService.current(roomAgent.session) === preset) return { skipped: true }
    return { skipped: false, ...(await w.service.execute(roomAgent, `/permission ${preset}`)) }
  }

  const groupResult = await chooseNativeChip('danger-full-access')
  assert.equal(groupResult.skipped, false)
  assert.equal(groupResult.result.kind, 'success')
  assert.equal(room.permission, 'danger-full-access')
  assert.equal(sessionPresets.get('r1'), 'danger-full-access')
  assert.deepEqual(roomUpdates, [['r1', { permission: 'danger-full-access' }]])

  // Changing the group preset via Group Settings updates the relay projection so
  // re-selecting Full access in the native chip is NOT skipped as a no-op.
  await w.rt.updateRoom('r1', { permission: 'workspace-write' })
  assert.equal(room.permission, 'workspace-write')
  assert.equal(sessionPresets.get('r1'), 'workspace-write')

  const reselected = await chooseNativeChip('danger-full-access')
  assert.equal(reselected.skipped, false, 'native chip must not treat former preset as still selected')
  assert.equal(reselected.result.kind, 'success')
  assert.equal(room.permission, 'danger-full-access')
  assert.equal(sessionPresets.get('r1'), 'danger-full-access')

  // Clearing the group override in Group Settings also resets the relay projection.
  await w.rt.updateRoom('r1', { permission: null })
  assert.equal(room.permission, undefined)
  assert.equal(sessionPresets.get('r1'), 'workspace-write')
  const reselectedAfterClear = await chooseNativeChip('danger-full-access')
  assert.equal(reselectedAfterClear.skipped, false)
  assert.equal(room.permission, 'danger-full-access')

  const taskResult = await w.service.execute(taskAgent, '/permission read-only')
  assert.equal(taskResult.result.kind, 'error')
  assert.match(taskResult.result.text, /Group "Ops" enforces "danger-full-access"/)
})
