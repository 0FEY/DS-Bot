import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { afterRound, loopTurn } from './relay-rows.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { ROOM_WORK_GRACE_MS } from '../src/host/constants.js'
import { stripReasoning } from '../src/host/text.js'

let rt

// #2731: in group chats, on turns that use tools, the published assistant bubble must
// carry ONLY the final reply. Intermediate narration emitted beside tool calls is a
// step line of its own; model reasoning stays internal. Same runtime harness as
// group-work.test.js: Chief is the admin of group 'r1' and speaks from 'ga', Writer from 'gb'.
const seed = (room = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
    c: { id: 'c', name: 'Tester', role: 'Test', sessionId: 'c', createdAt: 3 },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['a', 'b', 'c'], mode: 'admin', admin: 'a', named: true, sessions: { a: 'ga', b: 'gb', c: 'gc' }, log: [], seq: 0, seen: {}, ...room } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start(t, room) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-reasoning-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed(room)))
  const ctx = fakeContext()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const cancelled = []
      const nextStep = []
      const nextTurn = []
      const inbox = {
        nextStep,
        nextTurn,
        remove(id) {
          for (const list of [nextStep, nextTurn]) {
            const at = list.findIndex(message => message.id === id)
            if (at !== -1) { list.splice(at, 1); return true }
          }
          return false
        },
      }
      const keep = list => message => { calls.push(message); list.push(message) }
      agents.set(sessionId, { session: { id: sessionId }, calls, cancelled, inbox, followup: keep(nextTurn), steer: keep(nextStep), cancel(reason) { cancelled.push(reason) } })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  rt = createRuntime(ctx, { home })
  const roundStops = []
  t.after(async () => {
    for (const stop of roundStops) stop.abort()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  let seq = 0
  const turns = new Map()
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const tool = (name, args, sessionId, exec = {}) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId }, ...exec })
  const begin = (sessionId) => {
    const message = agentOf(sessionId).calls.at(-1)
    agentOf(sessionId).inbox.nextTurn.length = 0
    agentOf(sessionId).inbox.nextStep.length = 0
    const turn = (turns.get(sessionId) ?? 0) + 1
    turns.set(sessionId, turn)
    emit(sessionId, 'turn/start', { turn })
    emit(sessionId, 'user/message', { content: message.content, source: message.source })
    return message
  }
  const finish = (sessionId, reply) => {
    emit(sessionId, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    emit(sessionId, 'turn/end', { turn: turns.get(sessionId), reason: { kind: 'completed' } })
  }
  const round = (callId, message, sessionId = 'r1') => {
    emit(sessionId, 'user/message', message)
    let result
    const stop = new AbortController()
    roundStops.push(stop)
    const done = tool('group_relay', {}, sessionId, { callId, signal: stop.signal })
      .then(async (value) => (result = await afterRound(rt, sessionId, value)))
    done.catch(() => {})
    const read = () => result
    read.cancel = () => { stop.abort(); rt.stopRoomRound(rt.roomOf(sessionId)?.id ?? sessionId) }
    return read
  }
  const say = text => ({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  await tool('list_bots', {}, 'a')
  return { home, ctx, agentOf, emit, tool, begin, finish, round, say }
}

const settle = async (check, ms = 15_000) => {
  const stop = Date.now() + ms
  let ok = await check()
  while (!ok && Date.now() < stop) {
    await loopTurn()
    ok = await check()
  }
  assert.ok(ok, 'condition not reached')
}
const logLines = host => JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8')).rooms.r1.log
const memberLines = (host, botId) => logLines(host).filter(line => line.botId === botId && line.kind === undefined)

// A fast in-round multi-step tool turn: narration beside each tool call, then the final
// answer. Every narration line must stay a step post of its own; the final bubble carries
// only the answer — never the narration glued in front of it.
test('a fast multi-step tool turn publishes only the final answer as the reply, narration as separate step lines', async (t) => {
  const host = await start(t)
  const first = host.round('leak-fast', host.say('@Writer measure the page'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'The user wants measurements; I should probe the tooling first, never say this aloud.' }, { type: 'text', text: 'Let me check if playwright core is available.' }, { type: 'tool-call', id: 'k1', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'No Lighthouse CLI here; the fallback is a direct measurement.' }, { type: 'text', text: 'Alternative: skip Lighthouse CLI and measure with Playwright directly.' }, { type: 'tool-call', id: 'k2', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k2' })
  host.finish('gb', 'Largest paint took 1.2s on the dev deployment.')
  await settle(() => first() !== undefined)

  const lines = memberLines(host, 'b')
  const finalLine = lines.at(-1)
  assert.equal(finalLine.text, 'Largest paint took 1.2s on the dev deployment.', 'final bubble is only the answer')
  assert.equal(lines.some(line => line.text.includes('Alternative') && line.text.includes('Largest paint')), false, 'narration is never glued into the final bubble')
  assert.equal(lines.some(line => line.text.includes('never say this aloud') || line.text.includes('the fallback is a direct measurement')), false, 'reasoning parts never reach the room')
  assert.equal(lines.some(line => line.text.includes('Let me check if playwright core is available')), true, 'the first narration went out as its own step line')
  assert.equal(lines.some(line => line.text.includes('Alternative: skip Lighthouse CLI')), true, 'the second narration went out as its own step line')
  // The narration steps precede the answer in the book.
  const seqOf = wanted => lines.find(line => line.text.includes(wanted))?.seq ?? 0
  assert.ok(seqOf('playwright core') < finalLine.seq, 'first step precedes the final reply')
  assert.ok(seqOf('Alternative') < finalLine.seq, 'second step precedes the final reply')
})

// A turn past the 15s work grace settles as a late reply: the separation contract is the
// same, and no step is glued into the final bubble there either.
test('a late multi-step tool turn keeps narration out of the final bubble too', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = await start(t)
  const first = host.round('leak-late', host.say('@Writer deploy and measure'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Let me trigger deploy-dev on develop and wait, then measure.' }, { type: 'tool-call', id: 'k1', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  t.mock.timers.tick(ROOM_WORK_GRACE_MS)
  await settle(() => first() !== undefined)
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'Deploy looks green, time to measure the LCP directly.' }, { type: 'text', text: 'Deploy is green; measuring now.' }, { type: 'tool-call', id: 'k2', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k2', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k2' })
  host.finish('gb', 'Measured: 1.2s LCP.')
  // A late final answer enters through the group Session relay (it can open a follow-up
  // round); drive that relay the way the group does, then the line lands in the book.
  await settle(() => host.agentOf('r1').calls.length === 1)
  const post = host.agentOf('r1').calls.shift()
  const second = host.round('leak-late-2', { content: post.content, source: post.source })
  await settle(() => second() !== undefined)

  const lines = memberLines(host, 'b')
  for (const line of lines) {
    assert.equal(line.text.includes('Measured') && line.text.includes('Deploy is green'), false, 'no bubble glues a step into the final answer')
    assert.equal(line.text.includes('Measured') && line.text.includes('trigger deploy-dev'), false, 'no bubble glues the first narration into the final answer')
  }
  assert.equal(lines.at(-1).text, 'Measured: 1.2s LCP.')
  assert.equal(lines.some(line => line.text.includes('Deploy is green; measuring now.')), true, 'the mid-turn narration is its own step line')
  assert.equal(lines.some(line => line.text.includes('time to measure the LCP directly')), false, 'reasoning parts never reach the room')
})

// Reasoning parts never reach the reply extraction (only text blocks do), and a single-step
// reply whose text carries gateway-inlined <think> markup publishes the answer without it.
test('a single-step reply strips reasoning markup and keeps the answer whole', async (t) => {
  const host = await start(t)
  const first = host.round('leak-think', host.say('@Writer quick check'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'assistant/message', {
    message: {
      content: [
        { type: 'reasoning', text: 'I should look at the page first, then compare the two numbers.' },
        { type: 'text', text: '<think>Let me reason about the deployment order here.</think>\n\nChecked both: dev is faster.' },
      ],
    },
  })
  host.emit('gb', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  await settle(() => first() !== undefined)

  const lines = memberLines(host, 'b')
  assert.equal(lines.length, 1, 'exactly one reply line, no reasoning anywhere')
  assert.equal(lines[0].text, 'Checked both: dev is faster.')
})

// <think> inside fenced code is content, not reasoning: the fence shields it.
test('stripReasoning keeps think tags inside fenced code blocks', () => {
  assert.equal(stripReasoning('<think>internal plan</think>\n\nThe answer is 42.'), 'The answer is 42.')
  assert.equal(stripReasoning('<think>only reasoning, no answer</think>'), '')
  assert.equal(stripReasoning('Use it like this:\n\n```html\n<think>not reasoning, literal html</think>\n```\n\nDone.'), 'Use it like this:\n\n```html\n<think>not reasoning, literal html</think>\n```\n\nDone.')
  assert.equal(stripReasoning('prefix <think>middle</think> suffix'), 'prefix suffix')
  assert.equal(stripReasoning('prefix<think>middle</think>suffix'), 'prefix suffix')
  assert.equal(stripReasoning('<think>cut off mid-reasoning never closed'), '')
  assert.equal(stripReasoning('<thinking>alternate tag</thinking>\n\nAnswer.'), 'Answer.')
  assert.equal(stripReasoning('plain text, nothing to strip'), 'plain text, nothing to strip')
})

// A tool-only turn whose last step said the result still posts no empty final bubble:
// the narration is out as step lines, the turn closes with a quiet done row or nothing more.
test('a tool-only turn with an empty final reply publishes no empty bubble and no glued reasoning', async (t) => {
  const host = await start(t)
  const first = host.round('leak-empty', host.say('@Writer tidy the docs'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: '整理好了，在 docs/ 下。' }, { type: 'tool-call', id: 'k1', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '')
  await settle(() => first() !== undefined)

  const lines = memberLines(host, 'b')
  assert.equal(lines.some(line => line.text === ''), false, 'no empty published bubble')
  assert.equal(lines.some(line => line.text === '整理好了，在 docs/ 下。'), true, 'the result narration is its own step line')
})

// Mentions in the final reply are display-only text: they must publish untouched.
test('a final reply with a mention publishes the mention verbatim and nothing else', async (t) => {
  const host = await start(t)
  const first = host.round('leak-mention', host.say('@Writer check with Tester'))
  await settle(() => host.agentOf('gb').calls.length === 1)
  host.begin('gb')
  host.emit('gb', 'assistant/message', { message: { content: [{ type: 'text', text: 'Let me verify this first.' }, { type: 'tool-call', id: 'k1', name: 'pwsh', arguments: '{}' }] } })
  host.emit('gb', 'tool/call', { callId: 'k1', name: 'pwsh', arguments: '{}' })
  host.emit('gb', 'tool/result', { callId: 'k1' })
  host.finish('gb', '@Tester verified on my side, please double-check.')
  await settle(() => first() !== undefined)

  const lines = memberLines(host, 'b')
  const finalLine = lines.at(-1)
  assert.equal(finalLine.text, '@Tester verified on my side, please double-check.')
  assert.equal(finalLine.text.includes('Let me verify this first'), false)
  assert.equal(host.agentOf('gc').calls.length, 0, 'a mention in the final reply is display-only and wakes nobody')
})
