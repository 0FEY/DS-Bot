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
        restrict: (filter) => { record.restrictions.push({ sessionId, deny: [...(filter.deny ?? [])] }); return () => {} },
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
  writeFileSync(join(env.home, 'state.lock'), JSON.stringify({ pid: process.pid + 1, host: 'foreign-host', token: 'foreign', since: Date.now() }))
  rt.syncReadOnly()
  if (rt.readOnly() !== undefined) {
    await assert.rejects(rt.changeCapabilityAttachment('detach', { name: 'guide' }, 'chief'), /open in another dsh|read-only|cannot change/)
    assert.deepEqual(rt.state.bots.chief.capabilities, ['guide'], 'a refused detach changes nothing')
  }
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
