import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// #732: a part switch must be visible to external consumers as a handoff, not only
// as a blocked turn followed by an archived Session. Two parts of the contract:
//
// 1. The old part's owner is registered in rt.pastOwners no later than its
//    archiveSession call — a lookup in the archive window must never miss.
// 2. A completed switch emits one `bot.part-switched` event on the external API's
//    global event stream, naming the old and new Sessions, so consumers following
//    DSH's turn stream can re-target instead of telling the user to /new.
const TEAM = {
  version: 1,
  mainBotIds: ['a'],
  workspaceId: 'w1',
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

async function start({ services = {} } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-psignal-')))
  const home = join(root, 'dsh', 'bot')
  const team = join(home, 'workspace')
  const project = join(root, 'project')
  for (const dir of [team, project]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))

  const ctx = fakeContext({ services })
  ctx.logger = {
    warn: () => {},
    info: () => {},
  }
  const archived = []
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, seq: 0, header: { cwd: team }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {} } },
        calls: [],
        status: 'idle',
        followup() {},
        steer() {},
        inject() {},
        send() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep: [],
          nextTurn: [],
          prepend() {},
          append() {},
          remove: () => false,
        },
      })
    }
    return agents.get(sessionId)
  }
  const workspaces = new Map([['w1', { id: 'w1', path: team }]])
  // pastOwnersSeen records, for every archiveSession call, whether the archived
  // Session was already resolvable in rt.pastOwners at the moment of the call.
  // rt is assigned below; archiveSession runs after start() returns it.
  let rtRef
  const pastOwnersSeen = []
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      list: () => [...workspaces.values()],
      resolveByPath: async path => [...workspaces.values()].find(w => w.path === path),
      create: async path => {
        const workspace = { id: 'w-new', path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async (sessionId, options) => {
        pastOwnersSeen.push([sessionId, rtRef?.pastOwners?.has?.(sessionId) === true, rtRef?.pastOwners?.get?.(sessionId) ?? null])
        archived.push([sessionId, options])
      },
    },
    sessionController: {
      create: async (options) => ({ sessionId: `s${workspaces.size + agents.size}` }),
      resolveAgent: async (sessionId) => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const register = ctx.connection.fetch.register
  let route
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home })
  rtRef = rt
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: agentOf(sessionId), name, callId: 'c1' })
  const preStep = (sessionId, messages = [], step = 1) => ctx.listeners.get('agent/pre-step').at(-1)(
    { agent: agentOf(sessionId), messages, step, signal: AbortSignal.timeout(60_000) }, async () => 'next')
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  await tool('list_bots', {}, 'a')
  return { ctx, rt, root, home, team, project, archived, agentOf, tool, preStep, state, pastOwnersSeen, stop }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20))
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('until: the condition did not hold')
    await settle()
  }
}

const said = (id, body, exchangeId) => ({ id, role: 'user', content: [{ type: 'text', text: body }], source: { kind: 'user', ...(exchangeId ? { exchangeId } : {}) } })
const services = {
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
  approval: { request: async () => 'allowed-once' },
}

// Writer's chat gets a working folder while mid-turn; the next pre-step starts the
// switch, which creates a fresh part, hands the input on, and archives the old one.
async function runFolderSwitch(host) {
  host.agentOf('b').status = 'running'
  const answer = await host.tool('update_bot', { work_dir: host.project }, 'b')
  assert.equal(answer.includes('From your next step on'), true)
  assert.deepEqual(await host.preStep('b', [said('m1', 'keep working', 'e1')], 2), { kind: 'reject' })
  await until(() => host.archived.some(([id]) => id === 'b'))
  const freshId = host.state().bots.b.sessionId
  assert.notEqual(freshId, 'b')
  return freshId
}

test('the old part is registered in pastOwners before its archiveSession call', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  await runFolderSwitch(host)
  assert.equal(host.pastOwnersSeen.length > 0, true)
  for (const [sessionId, registered, owner] of host.pastOwnersSeen) {
    if (sessionId !== 'b') continue
    assert.equal(registered, true, 'the old part must be resolvable in pastOwners when archiveSession runs')
    assert.equal(owner?.botId, 'b')
  }
  // And it stays resolvable after the switch settled.
  assert.equal(host.rt.pastOwners.get('b')?.botId, 'b')
})

test('a completed part switch emits one bot.part-switched event naming both parts', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  const freshId = await runFolderSwitch(host)
  const events = emitted.filter(([event]) => event === 'bot.part-switched')
  assert.equal(events.length, 1, `expected exactly one bot.part-switched event, got ${events.length}: ${JSON.stringify(emitted.map(([e]) => e))}`)
  const [, data] = events[0]
  assert.equal(data.botId, 'b')
  assert.equal(data.fromSessionId, 'b')
  assert.equal(data.toSessionId, freshId)
  assert.equal(data.roomId, undefined)
  assert.equal(typeof data.part, 'number')
  assert.equal(typeof data.reason, 'string')
})

test('a switch that fails before moving emits no part-switched event', async (t) => {
  const host = await start({ services })
  t.after(host.stop)
  const emitted = []
  host.rt.apiEmitGlobal = (event, data) => { emitted.push([event, data]) }
  // The folder approval is never granted, so no switch ever starts or completes.
  host.agentOf('b').status = 'running'
  await host.tool('update_bot', { work_dir: host.project }, 'b')
  await settle()
  assert.equal(emitted.filter(([event]) => event === 'bot.part-switched').length, 0)
})
