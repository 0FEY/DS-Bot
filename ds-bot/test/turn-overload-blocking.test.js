import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BLOCKING_CODES, install as installTurns, turnFailure } from '../src/host/turns.js'

test('temporary overload codes are never in BLOCKING_CODES', () => {
  for (const code of ['LOCAL_AGENT_BUSY', 'SERVER', 'RATE_LIMIT', 'TRANSPORT', 'TIMEOUT']) {
    assert.equal(BLOCKING_CODES.has(code), false, `${code} must not block a Bot`)
  }
  assert.equal(BLOCKING_CODES.has('LOCAL_AGENT_QUOTA'), true)
  assert.equal(BLOCKING_CODES.has('LOCAL_AGENT_ERROR'), true)
})

test('turnFailure classifies provider overload on PI_AI_ERROR as SERVER and on LOCAL_AGENT_ERROR as LOCAL_AGENT_BUSY', () => {
  assert.equal(
    turnFailure({ code: 'PI_AI_ERROR', message: 'The servers are currently overloaded, please try again.' }).code,
    'SERVER',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Selected model is at capacity. Please try a different model.' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', status: 503, message: 'Service error' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', status: 529, message: 'Overloaded' }).code,
    'LOCAL_AGENT_BUSY',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_BUSY', message: 'Provider busy' }).code,
    'LOCAL_AGENT_BUSY',
  )
  // Real quota and generic errors keep their original blocking codes.
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_QUOTA', message: 'Usage limit exceeded' }).code,
    'LOCAL_AGENT_QUOTA',
  )
  assert.equal(
    turnFailure({ code: 'LOCAL_AGENT_ERROR', message: 'Unexpected binary crash' }).code,
    'LOCAL_AGENT_ERROR',
  )
})

test('a Bot turn ending with LOCAL_AGENT_BUSY or overload LOCAL_AGENT_ERROR does not set bot.blocked', () => {
  const listeners = new Map()
  const bot = { id: 'b1', name: 'Codex', appliedModel: 'local-codex/gpt-5.4' }
  const rt = {
    ctx: {
      on(name, fn) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
      },
      get: () => undefined,
    },
    state: { bots: { b1: bot }, rooms: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners: new Map([['b1', 'b1']]),
    groupOwners: new Map([['g1', { roomId: 'r1', botId: 'b1' }]]),
    isBotSession: id => id === 'b1' || id === 'g1',
    roomOf: () => undefined,
    selfOf: () => 'b1',
    botOf: id => (id === 'b1' ? bot : undefined),
    noteFailure: () => {},
    save: async () => {},
    warn: () => {},
    switchJobs: () => [],
  }
  installTurns(rt)
  const emitEvent = (session, event) => {
    for (const fn of listeners.get('session/event') ?? []) fn(session, event)
  }
  const session = { id: 'g1', requestHeader: () => ({ config: { provider: 'local-codex', model: 'gpt-5.4' } }) }

  // 1) Explicit LOCAL_AGENT_BUSY does not block the Bot.
  emitEvent(session, { type: 'turn/start', data: { turn: 1 } })
  emitEvent(session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_BUSY', message: 'Selected model is at capacity.' } } },
  })
  assert.equal(bot.blocked, undefined)
  assert.equal(bot.failures?.g1?.code, 'LOCAL_AGENT_BUSY')

  // 2) Capacity LOCAL_AGENT_ERROR is normalized to LOCAL_AGENT_BUSY and does not block the Bot.
  emitEvent(session, { type: 'turn/start', data: { turn: 2 } })
  emitEvent(session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_ERROR', message: 'Selected model is at capacity. Please try a different model.' } } },
  })
  assert.equal(bot.blocked, undefined)
  assert.equal(bot.failures?.g1?.code, 'LOCAL_AGENT_BUSY')

  // 3) Real quota failure still blocks the Bot.
  emitEvent(session, { type: 'turn/start', data: { turn: 3 } })
  emitEvent(session, {
    type: 'turn/end',
    data: { reason: { kind: 'error', error: { code: 'LOCAL_AGENT_QUOTA', message: 'Out of quota' } } },
  })
  assert.equal(bot.blocked?.code, 'LOCAL_AGENT_QUOTA')
})
