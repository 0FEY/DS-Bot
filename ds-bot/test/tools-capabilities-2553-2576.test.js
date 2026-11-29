// Regression tests for two host bugs:
//   #2553 — `new-part: ctx.tools.schemas is not a function` on DSH 0.2.3-alpha.3,
//     where the tools service renamed schemas()/definitions() to getAll(). Tool
//     scoping must enumerate through whichever API the host offers, never throw
//     a TypeError, and must not silently expose denied connector/plugin/hidden
//     tools when enumeration is unavailable.
//   #2576 — detach_capability reported success but never took effect and
//     state.json never updated: capability mutations rode non-required saves,
//     whose writes the store can skip silently, so the in-memory change never
//     reached the disk and `capabilitiesStateSaved` never fired the reconcile
//     that unmounts the capability. Mutations must ride required saves, roll
//     back in memory when the write fails, and detach must report honestly
//     (no-op detach, pack-inherited capability).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { toolSchemasOf } from '../src/host/tools.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

const team = () => ({
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', sessionId: 'chief', name: 'Chief', capabilities: [], createdAt: 1 },
    worker: { id: 'worker', sessionId: 'worker', name: 'Worker', capabilities: [], createdAt: 2 },
  },
  rooms: { room: { id: 'room', members: ['chief'], sessions: { chief: 'room-chief' }, admin: 'chief', mode: 'everyone' } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  revision: 1,
})

function home() {
  const directory = mkdtempSync(join(tmpdir(), 'dsb-2553-2576-'))
  writeFileSync(join(directory, 'state.json'), JSON.stringify(team()))
  return directory
}

// One scoped Agent whose ctx records every tools.restrict()/register() call.
function scopedAgent(sessionId, record) {
  const agent = {
    id: sessionId,
    session: { id: sessionId, header: { cwd: '/team' } },
    status: 'idle',
    ctx: {
      tools: {
        register: (tool) => { record.registrations.push({ sessionId, name: tool.name }); return () => {} },
        restrict: (filter) => {
          const entry = { sessionId, deny: [...(filter.deny ?? [])], lifted: false }
          record.restrictions.push(entry)
          return () => { entry.lifted = true }
        },
      },
      effect: execute => (typeof execute === 'function' ? execute() : undefined),
      on: () => () => {},
      extend(meta) { return Object.assign(Object.create(this), meta) },
    },
  }
  return agent
}

function setup({ tools, services = {} } = {}) {
  const directory = home()
  const ctx = fakeContext({ services })
  if (tools !== undefined) {
    for (const key of Object.keys(ctx.tools)) delete ctx.tools[key]
    Object.assign(ctx.tools, tools)
  }
  const rt = createRuntime(ctx, { home: directory, github: false, diagnosticsFile: false })
  ctx.sessionTitle = { rename: async () => {} }
  const record = { registrations: [], restrictions: [] }
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) agents.set(sessionId, scopedAgent(sessionId, record))
    return agents.get(sessionId)
  }
  rt.resolveAgent = async sessionId => agentOf(sessionId)
  return {
    ctx,
    rt,
    record,
    agentOf,
    home: directory,
    async stop() {
      ctx.dispose()
      rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

const stateFile = directory => JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'))

// ---------------------------------------------------------------------------
// #2553 — ctx.tools.schemas renamed/absent (DSH 0.2.3-alpha.3 compatibility)
// ---------------------------------------------------------------------------

test('#2553 toolSchemasOf reads schemas() on DSH 0.2.2 hosts', () => {
  let scoped
  const ctx = { tools: { schemas: agent => { scoped = agent?.id; return [{ name: 'seen', description: 'd', parameters: {} }] } } }
  const agent = { id: 'a' }
  assert.deepEqual(toolSchemasOf(ctx, agent), [{ name: 'seen', description: 'd', parameters: {} }])
  assert.equal(scoped, 'a', 'the agent scope is passed through')
})

test('#2553 toolSchemasOf reads getAll() on DSH 0.2.3 hosts and projects schema fields only', () => {
  const ctx = {
    tools: {
      getAll: () => [{
        name: 'seen',
        description: 'd',
        parameters: { type: 'object' },
        output: { schema: {}, render: () => [] },
        execute: async () => {},
        guidance: { order: 1 },
      }],
    },
  }
  const agent = { id: 'a' }
  const schemas = toolSchemasOf(ctx, agent)
  assert.equal(Array.isArray(schemas), true)
  assert.deepEqual(schemas, [{ name: 'seen', description: 'd', parameters: { type: 'object' } }])
})

test('#2553 toolSchemasOf reads definitions() when neither schemas nor getAll exist', () => {
  const ctx = { tools: { definitions: () => [{ name: 'seen', description: 'd', parameters: {}, execute: async () => {} }] } }
  assert.deepEqual(toolSchemasOf(ctx, { id: 'a' }), [{ name: 'seen', description: 'd', parameters: {} }])
})

test('#2553 toolSchemasOf returns undefined when the host offers no enumeration and when it throws', () => {
  assert.equal(toolSchemasOf({ tools: {} }, { id: 'a' }), undefined)
  assert.equal(toolSchemasOf({}, { id: 'a' }), undefined)
  assert.equal(toolSchemasOf({ tools: { getAll: () => { throw new Error('root unavailable') } } }, { id: 'a' }), undefined)
})

test('#2553 scoping a Bot Agent never throws when schemas is absent (DSH 0.2.3)', async t => {
  for (const variant of ['getAll', 'none']) {
    await t.test(variant, async t => {
      const tools = {
        register: () => () => {},
        restrict: () => () => {},
        guard: () => () => {},
        ...(variant === 'getAll'
          ? { getAll: () => [{ name: 'ask_user_question', description: '', parameters: {} }, { name: 'subagent', description: '', parameters: {} }] }
          : {}),
      }
      const env = setup({ tools })
      t.after(env.stop)
      await env.rt.load()
      const agent = env.agentOf('chief')
      // The exact crash path of #2553: hideBotUnusedTools ran unguarded ctx.tools.schemas().
      assert.doesNotThrow(() => env.rt.hideBotUnusedTools(agent))
      // Hidden global tools are masked — through getAll() enumeration, or
      // fail-closed blind deny when the host offers no enumeration at all.
      const denied = env.record.restrictions.flatMap(entry => entry.deny)
      assert.ok(denied.includes('ask_user_question'), `${variant}: ask_user_question is masked, got ${JSON.stringify(denied)}`)
      assert.ok(denied.includes('subagent'), `${variant}: subagent is masked, got ${JSON.stringify(denied)}`)
    })
  }
})

test('#2553 agent/created never crashes new-part flows when enumeration is missing or throwing', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => { throw new Error('ToolRegistryUnavailableError: no root') },
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const listener = env.ctx.listeners.get('agent/created').find(fn => String(fn).includes('hideBotUnusedTools'))
  assert.ok(listener)
  const agent = env.agentOf('chief')
  await assert.doesNotReject(listener({ agent }))
  // Even with enumeration throwing, hidden tools are blind-denied (fail closed).
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), `hidden tools masked despite enumeration failure, got ${JSON.stringify(denied)}`)
})

test('#2553 syncScopedTools sweeps live Agents without throwing when schemas is absent', async t => {
  const tools = { register: () => () => {}, restrict: () => () => {}, guard: () => () => {} }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.ctx.get = name => (name === 'agents' ? { list: () => [agent], get: () => agent } : undefined)
  assert.doesNotThrow(() => env.rt.syncScopedTools?.())
})

test('#2553 system-prompt assembly never throws when schemas is absent', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'ask_user_question', description: '', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.rt.hideBotUnusedTools(agent)
  const listener = env.ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(listener)
  const assembled = await listener({}, { agent }, async () => ({ tools: [{ name: 'unrelated' }] }))
  // Never throws; unrelated assembly shape is preserved.
  assert.deepEqual(assembled, { tools: [{ name: 'unrelated' }] })
})

// ---------------------------------------------------------------------------
// #2576 — detach reports success without effect; state.json never updates
// ---------------------------------------------------------------------------

test('#2576 attach then detach persists to state.json and reload shows the capability gone', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide', bot: 'Worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, ['guide'])
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities, ['guide'], 'attach lands in state.json')
  await rt.changeCapabilityAttachment('detach', { name: 'guide', bot: 'Worker' }, 'chief')
  assert.deepEqual(rt.state.bots.worker.capabilities, [])
  assert.deepEqual(stateFile(env.home).bots.worker.capabilities, [], 'detach lands in state.json')

  // Simulated restart: a fresh runtime over the same directory sees the capability gone.
  const ctx2 = fakeContext({ services: {} })
  const rt2 = createRuntime(ctx2, { home: env.home, github: false, diagnosticsFile: false })
  ctx2.sessionTitle = { rename: async () => {} }
  await rt2.load()
  assert.deepEqual(rt2.state.bots.worker.capabilities, [], 'a restart keeps the detach')
  ctx2.dispose()
})

test('#2576 detach unmounts the skill from the live Agent without a manual reconcile', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt, ctx } = env
  await rt.load()
  const mounts = []
  const skillsBySession = new Map()
  const skills = new Map()
  skillsBySession.set('chief', skills)
  const disposers = []
  const agentCtx = {
    extend(meta) { return Object.assign(Object.create(this), meta) },
    effect(execute) { const dispose = execute(); if (typeof dispose === 'function') disposers.push(dispose) },
    plugin(plugin, config) {
      const record = { plugin, config, disposed: false }
      mounts.push(record)
      if (plugin.inject?.includes('skills')) {
        plugin.apply({
          skills: { register(skill) { skills.set(skill.name, skill); return () => skills.delete(skill.name) } },
          effect: execute => { record.cleanup = execute() },
        })
      }
      return { await: async () => {}, dispose: () => { record.disposed = true; record.cleanup?.() } }
    },
    dispose() { for (const dispose of disposers.reverse()) dispose() },
  }
  const agent = { id: 'chief', session: { id: 'chief' }, ctx: agentCtx, status: 'running' }
  rt.resolveAgent = async () => agent
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const created = ctx.listeners.get('agent/created').find(listener => listener.name === 'prepareCapabilities')
  await created({ agent })
  assert.equal(skills.has('guide'), true, 'skill mounts on the live Agent')
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  // The save completing fires capabilitiesStateSaved, whose reconcile prunes the mount.
  for (let attempt = 0; attempt < 50 && skills.has('guide'); attempt += 1) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(skills.has('guide'), false, 'the skill unmounts after detach')
})

test('#2576 a failed save rejects the detach and rolls the attachment back in memory', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])

  // A write that cannot land (the store skipped or failed it) must surface as an
  // error — never as the silent success of #2576 — and leave the memory state intact.
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped: host is read-only')) : realSave(options))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /write skipped|cannot save/)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'memory keeps the attachment when the write fails')
  rt.save = realSave

  // Once writes go through again the detach succeeds — both in memory and on disk.
  await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, [])
  assert.deepEqual(stateFile(env.home).bots.chief.capabilities, [])
})

test('#2576 detach of a never-attached capability does not claim success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  const result = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(result.changed, false, 'nothing was attached, so nothing changed')
  assert.equal(result.attached, false)
})

test('#2576 detach of a pack-inherited skill reports the inheritance instead of success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  // The pack is attached always-on: guide is mounted only through the pack.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  const result = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(result.changed, false, 'guide was never directly attached')
  assert.deepEqual(result.inheritedVia, ['bundle'], 'the inheritance is reported')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['bundle'], 'the pack stays attached')

  // Even when the direct attachment really existed, detaching it must disclose the rest.
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const direct = await rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief')
  assert.equal(direct.changed, true)
  assert.deepEqual(direct.inheritedVia, ['bundle'], 'still mounted through the pack after the direct detach')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['bundle'])
})

test('#2576 the detach tool output is honest about no-ops and pack inheritance', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  const tool = rt.teamTools.find(def => def.name === 'detach_capability')
  const exec = { agent: { id: 'chief' } }

  // Never attached: no "Detached" claim.
  const noop = await tool.execute({ name: 'guide' }, exec)
  assert.doesNotMatch(String(noop), /^Detached/, `no-op detach must not claim success, got: ${noop}`)

  // Directly attached: honest detach.
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const detached = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(detached), /Detached guide/)

  // Inherited through an always-on pack: the inheritance is disclosed.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const inherited = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(inherited), /bundle/, `pack inheritance disclosed, got: ${inherited}`)
  assert.match(String(inherited), /still/)
})

test('#2576 read-only hosts refuse the detach instead of reporting success', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')

  // Hand the lock to a live foreign holder: this host turns read-only.
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  await rt.refresh()
  assert.notEqual(rt.readOnly(), undefined, 'a live foreign lock holder makes this host read-only')
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /open in another dsh|read-only|cannot/)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'a refused detach changes nothing')
})

test('#2576 a mid-flight lock takeover rejects the save and rolls the detach back', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'])

  // writeCheck() passes — the lock file still shows this host's token — then a
  // foreign host takes the lock over before the required write runs: the write
  // fails with ELOCKLOST, so the detach must reject and restore memory (#2576).
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /lock|cannot save|read-only/i)
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'the detach is rolled back when the write cannot land')
})

test('#2576 capability approval and deletion also ride required saves', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'echo', kind: 'mcp', transport: 'stdio', command: 'node', args: [], env: {} }, { ui: true })
  const requiredSaves = []
  const realSave = rt.save
  rt.save = (options) => { if (options?.required === true) requiredSaves.push('required'); return realSave(options) }
  await rt.capabilityEndpoint('capability-approve', { name: 'echo' })
  await rt.capabilityEndpoint('capability-delete', { name: 'echo' })
  assert.ok(requiredSaves.length >= 2, `mutations use required saves (got ${requiredSaves.length})`)
})

// ---------------------------------------------------------------------------
// Review round 1 — PTC run_code masking, exact-name fail-closed, serialization
// ---------------------------------------------------------------------------

test('#2553 toolSchemasOf treats a PTC run_code-only list as non-enumerable', () => {
  const ptc = { tools: { getAll: () => [{ name: 'run_code', description: 'Run code', parameters: {} }] } }
  assert.equal(toolSchemasOf(ptc, { id: 'a' }), undefined, 'a sole run_code transport entry is not an enumeration')
  const mixed = { tools: { getAll: () => [{ name: 'run_code', parameters: {} }, { name: 'bash', parameters: {} }] } }
  assert.deepEqual(toolSchemasOf(mixed, { id: 'a' })?.map(schema => schema.name), ['run_code', 'bash'], 'run_code among other tools stays enumerable')
})

test('#2553 toolSchemasOf filters invalid entries and detaches parameters', () => {
  const parameters = { type: 'object', properties: { q: { type: 'string' } } }
  const ctx = {
    tools: {
      getAll: () => [
        null,
        'a-string',
        { description: 'no name' },
        { name: 'valid', description: 'd', parameters },
      ],
    },
  }
  const schemas = toolSchemasOf(ctx, { id: 'a' })
  assert.deepEqual(schemas?.map(schema => schema.name), ['valid'], 'entries without a string name are filtered')
  assert.notEqual(schemas[0].parameters, parameters, 'parameters are detached from the live definition')
  assert.deepEqual(schemas[0].parameters, parameters)
  parameters.properties.q.type = 'number'
  assert.equal(schemas[0].parameters.properties.q.type, 'string', 'later host mutations do not leak into the projection')
})

test('#2553 a PTC run_code-only transport list does not disarm the hidden or exact masks', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  env.rt.hideBotUnusedTools(agent)
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), `hidden tools are blind-denied under PTC, got ${JSON.stringify(denied)}`)
  assert.ok(denied.includes('subagent'), `delegation tools are blind-denied under PTC, got ${JSON.stringify(denied)}`)
})

test('#2553 exact-name masks apply blind under PTC and still lift when the rules clear', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')

  // Plugin exact-name denials are blind-applied even when enumeration is PTC-only.
  env.rt.pluginDeniedRules = () => ({ prefixes: [], exact: ['dangerous_tool'], scopedDenied: new Set(), protectedTools: new Set() })
  env.rt.hideBotUnusedTools(agent)
  let denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('dangerous_tool'), `exact plugin denials apply blind, got ${JSON.stringify(denied)}`)

  // The rules clearing lifts the blind denials again — enumeration or not.
  env.rt.pluginDeniedRules = () => ({ prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  const pluginMaskCalls = env.record.restrictions.length
  env.rt.reapplyToolMasks()
  denied = env.record.restrictions.slice(pluginMaskCalls).flatMap(entry => entry.deny)
  assert.ok(!denied.includes('dangerous_tool'), 'the cleared denial is not re-applied')
  assert.ok(env.record.restrictions.filter(entry => entry.deny.includes('dangerous_tool')).every(entry => entry.lifted), 'the blind denial lifts when the rules clear')

  // Task-only global tools are blind-denied while the session is a task...
  env.rt.toolScopeForTurn = () => ({ main: true, hasRooms: true, inRoom: true, isGroup: false, isTask: true, hasTaskRoom: false, preserveTaskPrefix: false, hasPacks: false })
  env.rt.hideBotUnusedTools(agent)
  denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('browser_handoff'), `task-global tools blind-denied, got ${JSON.stringify(denied)}`)
  assert.ok(denied.includes('schedule_create'), `schedule tools blind-denied for tasks, got ${JSON.stringify(denied)}`)

  // ...and lifted when the session stops being a task, without enumeration.
  env.rt.toolScopeForTurn = undefined
  const taskMaskCalls = env.record.restrictions.length
  env.rt.reapplyToolMasks()
  denied = env.record.restrictions.slice(taskMaskCalls).flatMap(entry => entry.deny)
  assert.ok(!denied.includes('browser_handoff'), 'the task mask is not re-applied off-task')
  assert.ok(env.record.restrictions.filter(entry => entry.deny.includes('browser_handoff')).every(entry => entry.lifted), 'the task mask lifts off-task even without enumeration')
})

test('#2553 maskHiddenTools does not latch restricted when every blind restrict() throws', async t => {
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    guard: () => () => {},
    // No enumeration at all: the hidden mask runs blind.
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  const agent = env.agentOf('chief')
  // The Agent's own restrict throws — a host mid-scope swap: the first mask
  // applies nothing, so it must not latch restricted and never retry.
  let restrictCalls = 0
  const originalRestrict = agent.ctx.tools.restrict
  agent.ctx.tools.restrict = () => { restrictCalls += 1; throw new Error('scope swap in progress') }
  env.rt.hideBotUnusedTools(agent)
  assert.ok(restrictCalls > 0, 'restrict was attempted')
  const before = restrictCalls
  env.rt.hideBotUnusedTools(agent)
  assert.ok(restrictCalls > before, 'a failed blind mask does not latch restricted, so scoping retries')
  // Once the host accepts restrictions again, the retried mask applies.
  agent.ctx.tools.restrict = originalRestrict
  env.rt.hideBotUnusedTools(agent)
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(denied.includes('ask_user_question'), 'the retried mask lands once restrict works again')
})

test('#2553 the tools guard denies connector-off tools even when masking cannot enumerate', async t => {
  const capturedGuards = []
  const tools = {
    register: () => () => {},
    restrict: () => () => {},
    // The host keeps the guards it registers, like the real tools service.
    guard(guard) { capturedGuards.push(guard); return () => {} },
    // PTC-only enumeration: the connector mask can never prefix-deny mail_*.
    getAll: () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }],
  }
  const env = setup({ tools })
  t.after(env.stop)
  await env.rt.load()
  env.rt.connectorOffFor = () => ['mail_']
  env.rt.hideBotUnusedTools(env.agentOf('chief'))
  const denied = env.record.restrictions.flatMap(entry => entry.deny)
  assert.ok(!denied.includes('mail_send'), 'the prefix mask cannot apply without enumeration')
  const verdicts = capturedGuards.map(guard => guard({ agent: { id: 'chief' }, name: 'mail_send', arguments: {} }))
  assert.ok(verdicts.some(verdict => typeof verdict === 'string' && /disabled/.test(verdict)), `the guard denies the execution, got ${JSON.stringify(verdicts)}`)
  // Tools of connectors that are on, and non-bot sessions, pass through.
  const allowed = capturedGuards.map(guard => guard({ agent: { id: 'chief' }, name: 'calendar_read', arguments: {} }))
  assert.ok(allowed.every(verdict => verdict === undefined), 'unaffected tools pass')
})

test('#2553 the local-agent bridge falls back to stream tools under a PTC run_code-only list', async t => {
  const ctx = fakeContext()
  const rt = {
    ctx,
    state: { bots: {}, localAgents: { custom: [{ id: 'x', name: 'X', command: process.execPath, args: [] }], sessions: {} } },
    teamTools: [{ name: 'message_bot' }, { name: 'bot_remember' }],
    warn() {},
    save: async () => {},
  }
  installLocalAgents(rt)
  t.after(() => ctx.dispose())
  const adapter = ctx.adapters?.[0]?.adapter
  assert.ok(adapter !== undefined, 'the local-agent adapter registered')
  // The live Agent's host enumerates a sole run_code (PTC-rooted): treating it
  // as the tool list used to strip every bridged team tool to nothing.
  ctx.tools.schemas = undefined
  ctx.tools.getAll = () => [{ name: 'run_code', description: 'PTC transport', parameters: {} }]
  const liveAgent = { id: 's1', session: { id: 's1' } }
  const realGet = ctx.get
  ctx.get = name => (name === 'agents' ? { get: () => liveAgent, list: () => [liveAgent] } : realGet(name))
  const given = ['message_bot', 'bash', 'run_code'].map(name => ({ name, description: name, parameters: { type: 'object', properties: {} } }))
  const bridged = adapter.deps.toolsFor({ tools: given, sessionId: 's1' }).map(tool => tool.name)
  assert.ok(bridged.includes('message_bot'), `team tools cross under PTC, got ${JSON.stringify(bridged)}`)
  assert.ok(!bridged.includes('bash'), 'host-native tools stay out')
})

// ---------------------------------------------------------------------------
// Review round 1 — serialized capability mutations and honest rollback
// ---------------------------------------------------------------------------

test('#2576 concurrent attach/detach mutations serialize and roll back independently', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'extra', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')

  // Every required save fails: both concurrent mutations must reject, each
  // rolling back only its own change — the detach never sticks, the attach
  // never half-applies.
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped: host is read-only')) : realSave(options))
  const [detached, attached] = await Promise.allSettled([
    rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'),
    rt.changeCapabilityAttachment('attach', { name: 'extra' }, 'chief'),
  ])
  assert.equal(detached.status, 'rejected', 'the failing detach rejects')
  assert.equal(attached.status, 'rejected', 'the failing attach rejects')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'both rollbacks restore the committed state')
  assert.deepEqual(rt.state.bots.chief.packs ?? [], [], 'no pack half-applies')

  // The queue survives rejections: once writes land again, mutations succeed.
  rt.save = realSave
  await rt.changeCapabilityAttachment('attach', { name: 'extra' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.capabilities, ['guide', 'extra'])
})

test('#2576 a rolled-back catalog detach re-syncs the scoped pack tools', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  assert.deepEqual(rt.state.bots.chief.packs, ['bundle'])

  let syncs = 0
  const realSync = rt.syncScopedTools
  rt.syncScopedTools = () => { syncs += 1; return realSync?.() }
  const realSave = rt.save
  rt.save = options => (options?.required === true ? Promise.reject(new Error('write skipped')) : realSave(options))
  await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'bundle' }, 'chief'))
  assert.deepEqual(rt.state.bots.chief.packs, ['bundle'], 'the catalog pack is restored')
  assert.ok(syncs > 0, 'syncScopedTools re-runs so use_pack/drop_pack stay served')
})

test('#2576 a catalog-only pack reads as available, not mounted, after a detach', async t => {
  const env = setup()
  t.after(env.stop)
  const { rt } = env
  await rt.load()
  await rt.capabilitySave({ name: 'guide', kind: 'skill', content: 'Instructions' }, { ui: true })
  await rt.capabilitySave({ name: 'bundle', kind: 'pack', items: ['guide'] }, { ui: true })
  const tool = rt.teamTools.find(def => def.name === 'detach_capability')
  const exec = { agent: { id: 'chief' } }

  // Catalog attachment plus direct attachment: detaching the direct one must
  // not claim the skill is still mounted — use_pack would only load it on demand.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle', mode: 'catalog' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const detached = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(detached), /Detached guide/)
  assert.doesNotMatch(String(detached), /still mounted/, `a catalog-only pack is not mounted, got: ${detached}`)
  assert.match(String(detached), /available/, `the catalog availability is disclosed, got: ${detached}`)

  // A no-op detach with catalog-only inheritance does not call it mounted either.
  const noop = await tool.execute({ name: 'guide' }, exec)
  assert.doesNotMatch(String(noop), /mounted/, `no-op detach stays honest about catalog-only packs, got: ${noop}`)
  assert.match(String(noop), /available/, `the catalog is disclosed, got: ${noop}`)

  // An always-on pack, by contrast, really keeps it mounted.
  await rt.changeCapabilityAttachment('attach', { name: 'bundle' }, 'chief')
  await rt.changeCapabilityAttachment('attach', { name: 'guide' }, 'chief')
  const mounted = await tool.execute({ name: 'guide' }, exec)
  assert.match(String(mounted), /still mounted/, `an always-on pack keeps it mounted, got: ${mounted}`)
})
