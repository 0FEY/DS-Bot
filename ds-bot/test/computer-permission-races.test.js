import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 },
    w1: { id: 'w1', sessionId: 'w1', name: 'Writer', role: '', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function setup(team) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-computer-race-'))
  const { writeFileSync } = process.getBuiltinModule('node:fs')
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext({ services: {} })
  const rt = createRuntime(ctx, { home })
  return { ctx, home, rt }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

async function boot(t, computer) {
  const team = structuredClone(TEAM)
  if (computer !== undefined) team.bots.w1.computer = computer
  const { ctx, home, rt } = setup(team)
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  await rt.computerEndpoint('set-enabled', { enabled: true })
  const gate = ctx.listeners.get('tools/pre-execute').find(fn => fn.name === 'computerGate')
  const execute = ctx.listeners.get('tools/execute').find(fn => fn.name === 'computerTrack')
  await execute({ name: 'cua_driver_native__list_windows', arguments: {}, agent: { id: 'w1' }, callId: 'lw-race' },
    async () => ({ windows: [{ pid: 60, name: 'Notes', path: '/Applications/Notes.app' }] }))
  return { ctx, home, rt, gate }
}

async function openAsk(rt, gate, { signal, callId = `c-${Math.random()}` } = {}) {
  const pending = gate({ name: 'cua_driver_native__click', arguments: { pid: 60 }, agent: { id: 'w1' }, callId, ...(signal === undefined ? {} : { signal }) }, async () => 'allowed')
  await tick()
  const ask = Object.values(rt.computerLive().asks).find(item => item.callId === callId) ?? Object.values(rt.computerLive().asks).at(-1)
  assert.notEqual(ask, undefined)
  return { pending, ask }
}

function controlTransactionalSaves(rt, { failFirst = false } = {}) {
  const realSave = rt.save
  let releaseWrite
  let markStarted
  const writeGate = new Promise(resolve => { releaseWrite = resolve })
  const started = new Promise(resolve => { markStarted = resolve })
  const commits = []
  let transactional = 0
  rt.save = async (options = {}) => {
    if (typeof options.stage !== 'function') return realSave(options)
    transactional++
    markStarted()
    const undo = options.stage()
    undo?.()
    options.beforeCommit?.()
    await writeGate
    if (failFirst && transactional === 1) throw new Error('disk full')
    options.beforeCommit?.()
    options.commit?.()
    commits.push(rt.botOf('w1')?.computer?.level ?? 'background')
  }
  return {
    started,
    commits,
    release: () => releaseWrite(),
    restore: () => { rt.save = realSave },
  }
}

test('a cancelled Full answer does not commit or overwrite the queued downgrade and grants', async (t) => {
  const grant = { name: 'Notes', id: 'com.apple.Notes', grantedAt: 1 }
  const { rt, gate } = await boot(t, { level: 'foreground', apps: { 'com.apple.Notes': grant } })
  const ac = new AbortController()
  const { pending, ask } = await openAsk(rt, gate, { signal: ac.signal, callId: 'c-cancel-race' })
  const save = controlTransactionalSaves(rt)
  const answering = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
  await save.started
  ac.abort()
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  save.release()
  assert.equal(await answering, false)
  assert.equal(await off, true)
  assert.equal((await pending).kind, 'deny')
  assert.deepEqual(save.commits, ['off'])
  assert.equal(rt.botOf('w1').computer?.level, 'off')
  assert.deepEqual(rt.botOf('w1').computer?.apps, { 'com.apple.Notes': grant })
  save.restore()
})

test('a queued downgrade supersedes an in-flight Full answer and the old card cannot bypass it', async (t) => {
  const { rt, gate } = await boot(t, { level: 'foreground' })
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-downgrade-race' })
  const save = controlTransactionalSaves(rt)
  const answering = rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' })
  await save.started
  const off = rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' })
  save.release()
  assert.equal(await answering, false)
  assert.equal(await off, true)
  assert.deepEqual(save.commits, ['off'])
  assert.equal(rt.botOf('w1').computer?.level, 'off')
  assert.equal(Object.keys(rt.computerLive().asks).length, 1, 'the unanswered card stays open instead of being approved under Full')
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'once' }), true)
  const outcome = await pending
  assert.equal(outcome.kind, 'deny')
  assert.match(outcome.reason, /cannot run click/)
  save.restore()
})

test('a failed transactional save leaves no speculative level for the next mutation', async (t) => {
  const { rt } = await boot(t)
  const save = controlTransactionalSaves(rt, { failFirst: true })
  const failing = rt.computerEndpoint('set-level', { botId: 'w1', level: 'view' })
  await save.started
  assert.equal(rt.botOf('w1').computer?.level, undefined, 'the in-flight write must not be visible in memory')
  save.release()
  await assert.rejects(failing, /disk full/)
  assert.equal(rt.botOf('w1').computer?.level, undefined)
  save.restore()
  assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'foreground' }), true)
  assert.equal(rt.botOf('w1').computer?.level, 'foreground')
})

test('Full access and downgrade persist through the real store without speculative rollback writes', async (t) => {
  const { home, rt, gate } = await boot(t)
  const { pending, ask } = await openAsk(rt, gate, { callId: 'c-real-store' })
  assert.equal(await rt.computerEndpoint('app-answer', { id: ask.id, answer: 'full' }), true)
  assert.equal(await pending, 'allowed')
  let saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.w1.computer?.level, 'full')
  assert.equal(await rt.computerEndpoint('set-level', { botId: 'w1', level: 'off' }), true)
  saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.bots.w1.computer?.level, 'off')
})
