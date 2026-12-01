import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install } from '../src/host/permissions.js'

const PRESETS = { 'workspace-write': {}, 'danger-full-access': {} }
const SESSION_ONLY = ['auto']

function runtime({ presets = true, auto = false, fail = false, hold = false, more = [] } = {}) {
  const writes = []
  const releases = []
  const bots = {}
  const control = { fail }
  const names = [...Object.keys(PRESETS), ...more]
  const service = {
    catalog: () => ({ options: [...names, ...(auto ? SESSION_ONLY : [])].map(value => ({ value, name: value })), defaultOptions: [], defaultPreset: 'workspace-write' }),
    resolve: (name) => { if (!names.includes(name) && !(auto && SESSION_ONLY.includes(name))) throw new Error(`permission: unknown preset "${name}"`); return PRESETS[name] },
    // `fail` is true, a predicate on the Session, or a Session name.
    set: (session, name) => { if (control.fail === true || (typeof control.fail === 'function' && control.fail(session)) || control.fail === session) throw new Error('permission: rejected'); writes.push(`${session}=${name}`) },
  }
  const ctx = { get: name => (presets && name === 'permissionPresets' ? service : undefined) }
  const rt = {
    ctx,
    chatOf: id => `${id}-chat`,
    groupSessionsOf: id => [`${id}-group`],
    groupOwners: new Map(),
    roomOf: () => undefined,
    botOf: id => bots[id],
    resolveAgent: sessionId => (hold ? new Promise((resolve, reject) => releases.push({ sessionId, resolve, reject })) : Promise.resolve({ session: sessionId })),
    warn() {},
  }
  install(rt)
  // With `hold`, every Session's agent resolves only when its index here is settled,
  // so an earlier request can be made to apply after a later one.
  const settle = async (index) => {
    const [{ sessionId, resolve }] = releases.splice(index, 1)
    resolve({ session: sessionId })
    await new Promise(done => setImmediate(done))
  }
  const drop = async (index) => {
    const [{ reject }] = releases.splice(index, 1)
    reject(new Error('permission: session went away'))
    await new Promise(done => setImmediate(done))
  }
  // Settles the newest release of one Session, so a test can choose which request writes.
  const settleAt = async (sessionId) => {
    const at = releases.findLastIndex(release => release.sessionId === sessionId)
    assert.notEqual(at, -1, `no pending resolve for ${sessionId}`)
    const [{ resolve }] = releases.splice(at, 1)
    resolve({ session: sessionId })
    await new Promise(done => setImmediate(done))
  }
  return { rt, writes, releases, bots, settle, settleAt, drop, control }
}

test('a Bot\'s preset is set on its chat and its group Sessions', async () => {
  const { rt, writes } = runtime()
  const bot = { id: 'b1', name: 'Ada' }
  await rt.setPermission(bot, 'danger-full-access')
  assert.equal(bot.permission, 'danger-full-access')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-group=danger-full-access'])
})

test('a fresh Session gets the Bot\'s preset, and a Bot without one keeps the default', async () => {
  const { rt, writes } = runtime()
  await rt.applyPermission({ id: 'b1' }, 'fresh')
  await rt.applyPermission({ id: 'b1', permission: 'workspace-write' }, 'fresh')
  assert.deepEqual(writes, ['fresh=workspace-write'])
})

test('an unknown preset is refused and the Bot keeps its own', async () => {
  const { rt, writes } = runtime()
  const bot = { id: 'b1', permission: 'workspace-write' }
  await assert.rejects(rt.setPermission(bot, 'everything'), /unknown preset/)
  assert.equal(bot.permission, 'workspace-write')
  assert.deepEqual(writes, [])
})

test('the catalog lists the presets DSH offers, or nothing without the presets service', () => {
  assert.deepEqual(runtime().rt.permissionCatalog(), { options: [{ value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }], defaultPreset: 'workspace-write' })
  assert.equal(runtime({ presets: false }).rt.permissionCatalog(), undefined)
})

test('Auto review is not offered or kept as a Bot\'s preset', async () => {
  const { rt, writes } = runtime({ auto: true })
  assert.deepEqual(rt.permissionCatalog().options.map(option => option.value), ['workspace-write', 'danger-full-access'])
  const bot = { id: 'b1' }
  await assert.rejects(rt.setPermission(bot, 'auto'), /one Session only/)
  assert.equal(bot.permission, undefined)
  assert.deepEqual(writes, [])
})

test('a preset the Bot\'s own chat refuses is not kept', async () => {
  const { rt } = runtime({ fail: true })
  const bot = { id: 'b1', permission: 'workspace-write' }
  await assert.rejects(rt.setPermission(bot, 'danger-full-access'), /rejected/)
  assert.equal(bot.permission, 'workspace-write')
})

test('the last preset asked for wins when two Bot changes overlap', async () => {
  const { rt, writes, releases, settle } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada' }
  const first = rt.setPermission(bot, 'workspace-write')
  const second = rt.setPermission(bot, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // the later request applies to the chat, then to the group Session
  await settle(1)
  while (releases.length) await settle(0) // the earlier request writes nothing more
  await first
  await second
  assert.equal(bot.permission, 'danger-full-access')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-group=danger-full-access'])
})

test('a failed change does not roll back a newer one that already applied', async () => {
  const { rt, releases, settle, drop } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada', permission: 'workspace-write' }
  // Two windows ask for the same preset; the newer applies everywhere first.
  const first = rt.setPermission(bot, 'danger-full-access')
  const second = rt.setPermission(bot, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // the newer request applies to the chat, then to the group Session
  await settle(1)
  await second
  const refused = assert.rejects(first, /went away/)
  await drop(0) // the older request's apply resolves only now, and fails
  await refused
  assert.equal(bot.permission, 'danger-full-access')
})

test('a failed change rolls back to the last applied preset, not to a failed request', async () => {
  const { rt, releases, settle, drop, control } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada', permission: 'workspace-write' }
  const first = rt.setPermission(bot, 'danger-full-access')
  const second = rt.setPermission(bot, 'danger-full-access')
  const firstFails = assert.rejects(first, /went away/)
  await drop(0) // the superseded request fails and leaves the field to the newer one
  await firstFails
  control.fail = true
  const secondFails = assert.rejects(second, /rejected/)
  while (releases.length) await settle(0) // the newest one fails too and rolls back
  await secondFails
  assert.equal(bot.permission, 'workspace-write')
})

test('a superseded change leaves no Session on a preset that lost', async () => {
  const { rt, writes, releases, settle, control } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada' }
  const first = rt.setPermission(bot, 'workspace-write')
  await settle(0) // the older request sets the chat, then waits on the group Session
  const second = rt.setPermission(bot, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(0) // the older request's group apply resolves: a newer one owns it now
  control.fail = true
  const refused = assert.rejects(second, /rejected/)
  await settle(0) // the newer request's chat apply fails and rolls the field back
  control.fail = false
  while (releases.length) await settle(0) // the rollback puts the restored preset back
  await refused
  await first
  assert.equal(bot.permission, 'workspace-write')
  assert.deepEqual(writes, ['b1-chat=workspace-write', 'b1-chat=workspace-write', 'b1-group=workspace-write'])
})

test('the last preset asked for wins when two group changes overlap', async () => {
  const { rt, writes, releases, bots, settle } = runtime({ hold: true })
  bots.b1 = { id: 'b1', name: 'Ada' }
  bots.b2 = { id: 'b2', name: 'Ben' }
  const room = { name: 'Ops', sessions: { b1: 's1', b2: 's2' } }
  const first = rt.setRoomPermission(room, 'workspace-write')
  const second = rt.setRoomPermission(room, 'danger-full-access')
  assert.equal(releases.length, 2)
  await settle(1) // the later request reaches s1, then s2, before the earlier one does
  await settle(1)
  await settle(0) // the superseded request stops before writing or resolving the next member
  await first
  await second
  assert.equal(room.permission, 'danger-full-access')
  assert.deepEqual(writes, ['s1=danger-full-access', 's2=danger-full-access'])
  assert.equal(releases.length, 0)
})

test('a change that fails on one active task puts the sessions already changed back', async () => {
  // The Bot had no preset of its own: the chat takes the wider one, then the active task
  // refuses it. Rolling the field back alone would leave the chat wide while the user is
  // told the Bot is strict again.
  const { rt, writes, releases, settle, control } = runtime({ hold: true })
  const bot = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  const change = rt.setPermission(bot, 'danger-full-access')
  const refused = assert.rejects(change, /rejected/)
  await settle(0) // the chat takes the wider preset
  control.fail = session => session === 'b1-task'
  await settle(0) // the active task refuses it, so the change rolls back
  control.fail = false
  while (releases.length) await settle(0) // the chat, that task and the group go back
  await refused
  assert.equal(bot.permission, undefined)
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-chat=workspace-write', 'b1-task=workspace-write', 'b1-group=workspace-write'])
})

test('a rollback that is still applying does not write over a newer, stricter request', async () => {
  // The older request widens the Bot and fails on an active task. Its rollback waits on
  // the chat's agent; a newer, stricter request applies to that chat meanwhile. The
  // rollback's write must not land on it: the Bot and that Session would disagree.
  const { rt, writes, releases, settle, settleAt, control } = runtime({ hold: true, more: ['read-only'] })
  const bot = { id: 'b1', name: 'Ada', permission: 'workspace-write', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  const first = rt.setPermission(bot, 'danger-full-access')
  const firstFails = assert.rejects(first, /rejected/)
  await settle(0) // the chat takes the wider preset
  control.fail = 'b1-task'
  await settle(0) // the active task refuses it, so the rollback starts
  assert.deepEqual(releases.map(release => release.sessionId), ['b1-chat'])
  control.fail = false
  const second = rt.setPermission(bot, 'read-only')
  await settleAt('b1-chat') // the newer request takes the chat
  await settleAt('b1-task') // and the active task
  await settleAt('b1-group')
  await second
  await settleAt('b1-chat') // the older rollback's first write resolves only now
  await firstFails
  assert.equal(bot.permission, 'read-only')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-chat=read-only', 'b1-task=read-only', 'b1-group=read-only'])
})

test('a Bot\'s preset reaches a group task Session whose room asked for a preset before', async () => {
  // The room once had a permission request, later cleared: roomRequests keeps a
  // marker while room.permission is gone. A task Session not in the snapshot would
  // read the marker as a newer room request and never get the Bot's new preset.
  const { rt, writes, bots } = runtime()
  const room = { id: 'r1', name: 'Ops', sessions: {} }
  bots.b1 = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 'b1-task', roomId: 'r1', status: 'running' }] }
  rt.roomOf = id => id === 'r1' ? room : undefined
  rt.taskOwners = new Map([['b1-task', { botId: 'b1', taskId: 't1', roomId: 'r1' }]])
  await rt.setRoomPermission(room, 'workspace-write')
  await rt.setRoomPermission(room, null)
  writes.length = 0
  await rt.setPermission(bots.b1, 'danger-full-access')
  assert.equal(bots.b1.permission, 'danger-full-access')
  assert.deepEqual(writes, ['b1-chat=danger-full-access', 'b1-group=danger-full-access', 'b1-task=danger-full-access'])
})

test('a stricter preset reaches active background tasks too', async () => {
  // Active background tasks must not keep the old, wider preset after the user was told
  // the Bot was made stricter.
  const { rt, writes } = runtime()
  const bot = { id: 'b1', name: 'Ada', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running', segments: [] }] }
  await rt.setPermission(bot, 'workspace-write')
  assert.equal(bot.permission, 'workspace-write')
  assert.deepEqual(writes, ['b1-chat=workspace-write', 'b1-task=workspace-write', 'b1-group=workspace-write'])
})

test('permission updates flush modified sessions and syncSessionPermission heals drifted sessions', async () => {
  const flushed = []
  const sessionPresets = new Map([
    ['b1-chat', 'workspace-write'],
    ['b1-task', 'workspace-write'],
    ['b1-group', 'workspace-write'],
    ['sub-child', 'read-only'],
  ])
  const listeners = new Map()
  const agents = new Map([
    ['b1-chat', { id: 'b1-chat', session: { id: 'b1-chat', header: {} } }],
    ['b1-task', { id: 'b1-task', session: { id: 'b1-task', header: {} } }],
    ['b1-group', { id: 'b1-group', session: { id: 'b1-group', header: {} } }],
    ['sub-child', { id: 'sub-child', session: { id: 'sub-child', header: { parentSession: 'b1-chat', origin: 'subagent' } } }],
  ])
  const service = {
    catalog: () => ({ options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'danger-full-access' }], defaultOptions: [], defaultPreset: 'workspace-write' }),
    resolve: name => ({ sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }),
    current: session => sessionPresets.get(session.id),
    set: (session, name) => { sessionPresets.set(session.id, name) },
  }
  const bot = { id: 'b1', name: 'Ada', permission: 'danger-full-access', tasks: [{ id: 't1', sessionId: 'b1-task', status: 'running' }] }
  const room = { id: 'r1', name: 'Ops', sessions: { b1: 'b1-group' } }
  const ctx = {
    get: name => (name === 'permissionPresets' ? service : name === 'agents' ? agents : undefined),
    sessions: { flush: async session => { flushed.push(session.id) } },
    on: (event, fn) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]) },
  }
  const rt = {
    ctx,
    chatOf: () => 'b1-chat',
    groupSessionsOf: () => ['b1-group'],
    chatOwners: new Map([['b1-chat', 'b1'], ['b1-task', 'b1']]),
    taskOwners: new Map([['b1-task', { botId: 'b1', taskId: 't1' }]]),
    groupOwners: new Map([['b1-group', { botId: 'b1', roomId: 'r1' }]]),
    roomOf: id => (id === 'r1' ? room : undefined),
    botOf: id => (id === 'b1' ? bot : undefined),
    resolveAgent: async id => agents.get(id),
    warn() {},
  }
  install(rt)

  // Reads the live session's actual preset without waking cold sessions.
  assert.equal(rt.sessionPermissionOf('b1-chat'), 'workspace-write')
  assert.equal(rt.sessionPermissionOf('cold-session'), undefined)

  // agent/created reconciles a session that woke with stale workspace-write.
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent: agents.get('b1-chat') })
  assert.equal(sessionPresets.get('b1-chat'), 'danger-full-access')

  // agent/pre-step reconciles a drifted background task session before the model runs.
  for (const fn of listeners.get('agent/pre-step') ?? []) await fn({ agent: agents.get('b1-task') }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(sessionPresets.get('b1-task'), 'danger-full-access')

  // tools/pre-execute reconciles a drifted group session before any tool executes.
  for (const fn of listeners.get('tools/pre-execute') ?? []) await fn({ agent: agents.get('b1-group') }, async () => 'ok')
  assert.equal(sessionPresets.get('b1-group'), 'danger-full-access')

  // Delegated subagent children are never widened by parent sync.
  for (const fn of listeners.get('tools/pre-execute') ?? []) await fn({ agent: agents.get('sub-child') }, async () => 'ok')
  assert.equal(sessionPresets.get('sub-child'), 'read-only')

  // Staged prepareBotPermission flushes every applied session on commit.
  flushed.length = 0
  const staged = await rt.prepareBotPermission(bot, 'read-only')
  await staged.refresh()
  await staged.apply()
  staged.dispose()
  assert.deepEqual(flushed.sort(), ['b1-chat', 'b1-group', 'b1-task'])
})

test('group relay permission projection stays synced across Group Settings updates, clears, review, unloaded relays, and fresh parts', async () => {
  const flushed = []
  const sessionPresets = new Map([
    ['r1-relay', 'workspace-write'],
    ['r1-relay-2', 'workspace-write'],
    ['b1-group', 'workspace-write'],
  ])
  const listeners = new Map()
  const agents = new Map([
    ['r1-relay', { id: 'r1-relay', session: { id: 'r1-relay', header: {} } }],
    ['r1-relay-2', { id: 'r1-relay-2', session: { id: 'r1-relay-2', header: {} } }],
    ['b1-group', { id: 'b1-group', session: { id: 'b1-group', header: {} } }],
  ])
  const service = {
    catalog: () => ({
      options: [{ value: 'read-only' }, { value: 'workspace-write' }, { value: 'danger-full-access' }],
      defaultOptions: [],
      defaultPreset: 'workspace-write',
    }),
    resolve: name => {
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(name)) throw new Error('unknown preset')
      return { sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }
    },
    current: session => sessionPresets.get(session.id),
    set: (session, name) => { sessionPresets.set(session.id, name) },
  }
  const approval = { setPolicy() {}, overrideOf: () => 'ask' }
  const sandboxPolicy = { resolve: ({ session }) => ({ mode: sessionPresets.get(session.id) ?? 'workspace-write' }) }
  const bot = { id: 'b1', name: 'Ada', permission: 'read-only' }
  const room = { id: 'r1', sessionId: 'r1-relay', name: 'Ops', members: ['b1'], sessions: { b1: 'b1-group' } }
  const ctx = {
    get: name => ({ permissionPresets: service, agents, approval, sandboxPolicy })[name],
    sessions: { flush: async session => { flushed.push(session.id) } },
    on: (event, fn) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]) },
  }
  const rt = {
    ctx,
    state: { rooms: { r1: room }, bots: { b1: bot } },
    chatOf: () => 'b1-chat',
    groupSessionsOf: () => ['b1-group'],
    groupOwners: new Map([['b1-group', { botId: 'b1', roomId: 'r1' }]]),
    roomOf: id => (id === 'r1' ? room : undefined),
    sessionOfRoom: target => target?.sessionId ?? target?.id,
    botOf: id => (id === 'b1' ? bot : undefined),
    resolveAgent: async id => {
      if (!agents.has(id)) throw new Error(`unloaded session ${id}`)
      return agents.get(id)
    },
    warn() {},
  }
  install(rt)

  // 1. Setting Full access updates both member and relay projections and flushes the relay.
  await rt.setRoomPermission(room, 'danger-full-access')
  assert.equal(sessionPresets.get('b1-group'), 'danger-full-access')
  assert.equal(sessionPresets.get('r1-relay'), 'danger-full-access')
  assert.ok(flushed.includes('r1-relay'))

  // 2. Changing via Group Settings to Workspace updates and flushes the relay projection.
  flushed.length = 0
  await rt.setRoomPermission(room, 'workspace-write')
  assert.equal(sessionPresets.get('b1-group'), 'workspace-write')
  assert.equal(sessionPresets.get('r1-relay'), 'workspace-write')
  assert.deepEqual(flushed, ['b1-group', 'r1-relay'])

  // 3. Changing to review maps the relay projection to workspace-write (not stale Full access).
  await rt.setRoomPermission(room, 'danger-full-access')
  assert.equal(sessionPresets.get('r1-relay'), 'danger-full-access')
  flushed.length = 0
  await rt.setRoomPermission(room, 'review')
  assert.equal(sessionPresets.get('r1-relay'), 'workspace-write')
  assert.ok(flushed.includes('r1-relay'))

  // 4. Clearing the group override resets the relay projection back to the profile default.
  await rt.setRoomPermission(room, 'danger-full-access')
  assert.equal(sessionPresets.get('r1-relay'), 'danger-full-access')
  flushed.length = 0
  await rt.setRoomPermission(room, null)
  assert.equal(room.permission, undefined)
  assert.equal(sessionPresets.get('b1-group'), 'read-only')
  assert.equal(sessionPresets.get('r1-relay'), 'workspace-write')
  assert.ok(flushed.includes('r1-relay'))

  // 5. Unloaded / missing relay session never fails setRoomPermission.
  room.sessionId = 'r1-unloaded'
  await rt.setRoomPermission(room, 'danger-full-access')
  assert.equal(room.permission, 'danger-full-access')
  assert.equal(sessionPresets.get('b1-group'), 'danger-full-access')

  // 6. Fresh relay part aligns to room.permission on switch.
  room.sessionId = 'r1-relay-2'
  await rt.syncRoomRelayPermission(room, { sessionId: 'r1-relay-2' })
  assert.equal(sessionPresets.get('r1-relay-2'), 'danger-full-access')

  // 7. Cold relay session waking on agent/created reconciles drifted projection.
  sessionPresets.set('r1-relay-2', 'workspace-write')
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent: agents.get('r1-relay-2') })
  assert.equal(sessionPresets.get('r1-relay-2'), 'danger-full-access')

  // Clearing room.permission while relay is drifted also heals on agent/created back to default.
  delete room.permission
  for (const fn of listeners.get('agent/created') ?? []) fn({ agent: agents.get('r1-relay-2') })
  assert.equal(sessionPresets.get('r1-relay-2'), 'workspace-write')
})
