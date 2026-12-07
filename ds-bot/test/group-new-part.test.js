import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function makeSession(id, { messages = [], cwd = '/tmp/work' } = {}) {
  const events = []
  return {
    id,
    seq: messages.length,
    header: { cwd, config: { provider: 'deepseek', model: 'deepseek-chat' } },
    messages,
    deriveMessages() { return this.messages },
    requestHeader() { return this.header },
    snapshotEvents() { return events },
    append(event) { events.push(event) },
  }
}

function makeAgent(id, options = {}) {
  const session = makeSession(id, options)
  const agent = {
    id,
    status: options.status ?? 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [], prepend() {}, remove() {} },
    followed: [],
    whenIdle: async () => {},
    async runMaintenance(fn) {
      return fn(new AbortController().signal)
    },
    followup(msg) { this.followed.push(msg) },
    send() {},
  }
  return agent
}

function baseTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1, failures: { 'g-b1-1': { code: 'SERVER', consecutive: 1 } } },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
      b3: { id: 'b3', sessionId: 'dm-b3', name: 'Reviewer', role: 'QA', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'Launch',
        named: true,
        members: ['b1', 'b2', 'b3'],
        admin: 'b1',
        mode: 'admin',
        notice: 'Keep changes focused.',
        todos: [{ id: 't1', text: 'Ship #3446', done: false, createdAt: 1 }],
        seq: 12,
        log: [
          { seq: 11, who: 'User', text: 'Old sensitive context CANARY-OLD-11' },
          { seq: 12, who: 'Chief', botId: 'b1', text: 'Ack old context' },
        ],
        sessions: { b1: 'g-b1-1', b2: 'g-b2-1' },
        segments: {},
        seen: { b1: 12, b2: 10 },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    ...extra,
  }
}

function openGroupHost(t, team = baseTeam()) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-group-new-part-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const agents = new Map()
  const archived = []
  let seqCounter = 0

  for (const room of Object.values(team.rooms ?? {})) {
    agents.set(room.sessionId ?? room.id, makeAgent(room.sessionId ?? room.id))
    for (const sid of Object.values(room.sessions ?? {})) {
      agents.set(sid, makeAgent(sid, { messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier group turn' }] }] }))
    }
  }
  for (const bot of Object.values(team.bots ?? {})) {
    agents.set(bot.sessionId ?? bot.id, makeAgent(bot.sessionId ?? bot.id))
  }

  ctx.workspaceRegistry = {
    get: id => (agents.has(id) ? { id, archived: archived.includes(id) } : undefined),
    list: () => [...agents.keys()].map(id => ({ id, archived: archived.includes(id) })),
    resolveByPath: async path => ({ id: 'ws-1', path }),
    createSession: async (_title, opts = {}) => {
      const id = `fresh-${++seqCounter}`
      agents.set(id, makeAgent(id, { cwd: opts.cwd ?? '/tmp/work' }))
      return { id }
    },
    archiveSession: async (id) => { archived.push(id) },
    unarchiveSession: async () => {},
    renameSession: async () => {},
  }
  ctx.sessionController = {
    create: async (request = {}) => {
      const sessionId = `fresh-${++seqCounter}`
      agents.set(sessionId, makeAgent(sessionId, { cwd: request.cwd ?? '/tmp/work' }))
      return { sessionId }
    },
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) return { error: { code: 'session/not-found', message: `session ${id} not found` } }
      return { agent }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = {
    rename: async () => {},
  }
  ctx.sessions = {
    flush: async () => {},
  }

  const rt = apply(ctx, { home, github: false })
  const lifecycle = []
  const origClose = rt.closeLocalAgentSession
  const origForget = rt.forgetLocalAgentSession
  rt.closeLocalAgentSession = async (id) => {
    lifecycle.push(['close', id])
    return origClose?.(id)
  }
  rt.forgetLocalAgentSession = (id) => {
    lifecycle.push(['forget', id])
    return origForget?.(id)
  }
  rt.applyPermission = async () => {}

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  return { home, ctx, rt, agents, archived, lifecycle }
}

test('group-new-part rotates all idle members cleanly, anchors room.seen, preserves room state, and forgets local CLI threads', async (t) => {
  const { home, rt, agents, archived, lifecycle } = openGroupHost(t)
  const res = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(res.ok, true)
  const val = res.value
  assert.equal(val.roomId, 'r1')
  assert.equal(val.explicit, false)
  assert.deepEqual(val.skipped, [])
  assert.deepEqual(val.alreadyClean, [])
  assert.equal(val.switched.length, 3)

  const byBot = new Map(val.switched.map(entry => [entry.botId, entry]))
  assert.equal(byBot.get('b1').previousSessionId, 'g-b1-1')
  assert.match(byBot.get('b1').sessionId, /^fresh-/)
  assert.equal(byBot.get('b2').previousSessionId, 'g-b2-1')
  assert.match(byBot.get('b2').sessionId, /^fresh-/)
  // b3 had no session yet, but room.seq === 12 > seen; anchoring prevents pre-reset backfill.
  assert.equal(byBot.get('b3').sessionId, null)
  assert.equal(byBot.get('b3').anchored, true)

  // Old sessions archived and local-agent sessions closed + forgotten (clean thread across all 4 runtimes).
  assert.ok(archived.includes('g-b1-1'))
  assert.ok(archived.includes('g-b2-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === 'g-b1-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b1-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === 'g-b2-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b2-1'))

  // No handoff package injected into fresh sessions (truly clean part).
  assert.deepEqual(agents.get(byBot.get('b1').sessionId).followed, [])
  assert.deepEqual(agents.get(byBot.get('b2').sessionId).followed, [])

  // Room state, history, notice, todos, and membership remain intact; room.seen anchored to room.seq.
  const room = rt.roomOf('r1')
  assert.equal(room.notice, 'Keep changes focused.')
  assert.equal(room.todos.length, 1)
  assert.equal(room.log.length, 2)
  assert.deepEqual(room.members, ['b1', 'b2', 'b3'])
  assert.equal(room.seen.b1, 12)
  assert.equal(room.seen.b2, 12)
  assert.equal(room.seen.b3, 12)
  assert.equal(room.segments.b1.at(-1)?.cleanPart, true)
  assert.equal(room.segments.b2.at(-1)?.cleanPart, true)
  assert.equal(rt.botOf('b1').failures, undefined, 'cleared failure record on rotated old group session')
  assert.equal(rt.groupOwners.get(byBot.get('b1').sessionId)?.botId, 'b1')
  assert.equal(rt.groupOwners.has('g-b1-1'), false)

  // Persisted state on disk matches live state.
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.sessions.b1, byBot.get('b1').sessionId)
  assert.equal(persisted.rooms.r1.sessions.b2, byBot.get('b2').sessionId)
  assert.equal(persisted.rooms.r1.seen.b1, 12)
  assert.equal(persisted.rooms.r1.seen.b2, 12)
  assert.equal(persisted.rooms.r1.seen.b3, 12)

  // Calling again immediately for b3 (no session, room.seen === room.seq) reports alreadyClean.
  const again = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b3'] })
  assert.equal(again.ok, true)
  assert.deepEqual(again.value.switched, [])
  assert.deepEqual(again.value.skipped, [])
  assert.deepEqual(again.value.alreadyClean, [{ botId: 'b3', name: 'Reviewer' }])
})

test('group-new-part with botIds rotates only specified members and deduplicates targets', async (t) => {
  const { rt } = openGroupHost(t)
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2', 'b2'] })
  assert.equal(res.ok, true)
  assert.equal(res.value.explicit, true)
  assert.equal(res.value.switched.length, 1)
  assert.equal(res.value.switched[0].botId, 'b2')
  const room = rt.roomOf('r1')
  assert.equal(room.sessions.b1, 'g-b1-1', 'untargted b1 session must remain untouched')
  assert.notEqual(room.sessions.b2, 'g-b2-1')
  assert.equal(room.seen.b2, 12)
  assert.equal(room.seen.b3, undefined, 'untargeted b3 seen cursor must remain untouched')
})

test('group-new-part skips busy members (running turn, active room slot, queued inbox) without interrupting work', async (t) => {
  const { rt, agents } = openGroupHost(t)
  // b1 is mid-turn; b2 has queued input; b3 is idle (unspoken with unseen room.seq=12).
  agents.get('g-b1-1').status = 'running'
  agents.get('g-b2-1').inbox.nextTurn.push({ id: 'm-queued', role: 'user', content: [{ type: 'text', text: 'queued' }] })

  const partial = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.value.switched.map(s => s.botId), ['b3'])
  assert.deepEqual(partial.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
  ])
  assert.equal(rt.roomOf('r1').sessions.b1, 'g-b1-1')
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')

  // Active roomProgress waiting slot also marks a member busy even when its DSH agent is idle.
  agents.get('g-b2-1').inbox.nextTurn.length = 0
  rt.roomProgress.set('round-1', { roomId: 'r1', slots: [{ id: 'b2', status: 'waiting' }] })
  const onlyBusy = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(onlyBusy.ok, true)
  assert.deepEqual(onlyBusy.value.switched, [])
  assert.deepEqual(onlyBusy.value.alreadyClean, [])
  assert.deepEqual(onlyBusy.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  rt.roomProgress.delete('round-1')

  // Once idle, b2 rotates cleanly.
  const nowIdle = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(nowIdle.ok, true)
  assert.equal(nowIdle.value.switched.length, 1)
  assert.equal(nowIdle.value.switched[0].botId, 'b2')
})

test('group-new-part handles brand-new empty rooms and recovers missing group sessions', async (t) => {
  const emptyTeam = baseTeam({
    rooms: {
      r1: {
        id: 'r1', sessionId: 'r1', name: 'Fresh', named: true,
        members: ['b1', 'b2'], admin: 'b1', mode: 'admin', notice: '',
        seq: 0, log: [], sessions: {}, segments: {}, seen: {},
      },
    },
  })
  const empty = openGroupHost(t, emptyTeam)
  const emptyRes = await empty.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(emptyRes.ok, true)
  assert.deepEqual(emptyRes.value.switched, [])
  assert.deepEqual(emptyRes.value.skipped, [])
  assert.deepEqual(emptyRes.value.alreadyClean.map(item => item.botId), ['b1', 'b2'])
  assert.deepEqual(empty.rt.roomOf('r1').sessions, {}, 'must not spawn unused sessions in an empty room')

  // Missing session on disk is retired and anchored cleanly instead of failing.
  const broken = openGroupHost(t)
  broken.agents.delete('g-b1-1')
  const recovered = await broken.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.switched.length, 1)
  assert.equal(recovered.value.switched[0].botId, 'b1')
  assert.equal(recovered.value.switched[0].recovered, true)
  assert.equal(broken.rt.roomOf('r1').sessions.b1, undefined)
  assert.equal(broken.rt.roomOf('r1').seen.b1, 12)
})

test('group-new-part enforces read-only window and input validation, and recoverNewPart accepts idle group member sessions', async (t) => {
  const { rt, agents } = openGroupHost(t)

  // Invalid inputs fail cleanly with structured error codes.
  assert.equal((await rt.channelCall('group-new-part', { roomId: '' })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'no-such-room' })).error.code, 'bot/not-found')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'r1', botIds: [] })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['unknown-bot'] })).error.code, 'bot/invalid')

  // Direct recoverNewPart with manual+clean also supports a group member's current session when idle.
  const direct = await rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true })
  assert.match(direct.sessionId, /^fresh-/)
  assert.equal(rt.roomOf('r1').sessions.b1, direct.sessionId)
  assert.equal(rt.roomOf('r1').seen.b1, 12)

  // Direct recoverNewPart rejects busy group member.
  agents.get('g-b2-1').status = 'running'
  await assert.rejects(rt.recoverNewPart('b2', 'g-b2-1', { manual: true, clean: true }), /Wait for the current turn to finish/)

  // Read-only window refuses group-new-part at the channel registry boundary.
  rt.readOnly = () => 'The team is open elsewhere'
  const ro = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(ro.ok, false)
  assert.equal(ro.error.code, 'bot/read-only')
})
