import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installChatGPT } from '../src/host/chatgpt.js'
import { sessionComplete } from '../src/host/browser/session-model.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installBuiltinPacks } from '../src/host/builtin-packs.js'
import { fakeContext } from './fake-ctx.js'
import { inspect, review, setupV2 } from './approval-v2-helpers.js'

function chatGPTCacheHook() {
  const listeners = []
  const rewritten = []
  const ctx = {
    on(name, listener) { if (name === 'llm/stream') listeners.push(listener) },
    llm: { stream(options) { rewritten.push(options); return options } },
  }
  const rt = {
    ctx,
    cacheAffinityOf: id => ({ child: 'parent', aside: 'parent', compact: 'parent', longchild: longRoot }[id]),
    ownRequest: () => false,
    isLocalAgentRoute: () => false,
  }
  installChatGPT(rt, { env: {}, request: async () => ({ state: 'unsupported' }), ipc: { on() {}, off() {} } })
  const listener = listeners.find(fn => fn.name === 'cacheAffinitySession')
  assert.ok(listener)
  const invoke = options => listener({ messages: [{ role: 'user', content: [] }], ...options }, () => 'passed')
  return { rt, rewritten, invoke }
}

const longRoot = `parent-${'x'.repeat(90)}`

test('cache affinity isolates titles, inherits aside and prefix-preserving compaction, and clamps rewritten keys', () => {
  const { rt, rewritten, invoke } = chatGPTCacheHook()

  invoke({ sessionId: 'child', purpose: 'session-title' })
  assert.equal(rewritten.at(-1).sessionId, 'title:child', 'session-title uses an isolated title namespace')
  const longTitle = `session-${'t'.repeat(90)}`
  invoke({ sessionId: longTitle, purpose: 'session-title' })
  const title = rewritten.at(-1)
  assert.ok(title.sessionId.startsWith('title:'), 'session-title uses an isolated title namespace')
  assert.ok(title.sessionId.length <= 64)
  assert.notEqual(title.sessionId, `title:${longRoot}`)
  assert.equal(rt.originalSessionId(title), longTitle)

  rewritten.length = 0
  invoke({ sessionId: 'aside', purpose: 'aside' })
  assert.equal(rewritten[0].sessionId, 'parent', '/btw inherits the parent cache affinity root')
  assert.equal(rt.originalSessionId(rewritten[0]), 'aside')

  rewritten.length = 0
  invoke({ sessionId: 'compact', purpose: 'compaction', system: undefined, messages: [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }] })
  assert.equal(rewritten[0].sessionId, 'parent', 'prefix-preserving compaction inherits the parent cache affinity root')

  const before = rewritten.length
  assert.equal(invoke({ sessionId: 'compact', purpose: 'compaction', system: 'Standalone decision', messages: [{ role: 'user' }] }), 'passed')
  assert.equal(rewritten.length, before, 'standalone compaction stays isolated')
  assert.equal(invoke({ sessionId: 'child', purpose: 'memory-review' }), 'passed', 'unrelated auxiliary purposes stay isolated')

  rewritten.length = 0
  invoke({ sessionId: 'longchild' })
  const clamped = rewritten[0].sessionId
  assert.ok(clamped.length <= 64, 'rewritten cache keys fit pi-ai\'s prompt_cache_key clamp')
  assert.equal(rt.originalSessionId(rewritten[0]), 'longchild')
})

test('browser_task uses one stable isolated cache key per tool loop while usage stays on the real session', async () => {
  const requests = []
  const tags = []
  const ctx = { get: () => undefined, llm: { resolveModelInfo: async () => ({}) } }
  const rt = {
    assembleLlm: async options => {
      requests.push(options)
      return { finish: { kind: 'stop' }, blocks: () => [] }
    },
    tagUsage(messages, tag) { tags.push(tag); return messages },
  }
  const session = { id: 'real-browser-session', requestHeader: () => ({ config: { provider: 'mock', model: 'vision' } }) }
  const callId = `call-${'c'.repeat(90)}`
  const complete = sessionComplete(ctx, { agent: { session }, callId, signal: new AbortController().signal }, rt)
  await complete({ messages: [{ role: 'user', content: 'open' }], tools: [] })
  await complete({ messages: [{ role: 'user', content: 'open' }, { role: 'assistant', content: 'opened' }], tools: [] })

  assert.equal(requests.length, 2)
  assert.equal(requests[1].sessionId, requests[0].sessionId, 'steps 2..8 of one loop share one cache key')
  assert.ok(requests[0].sessionId.startsWith('browser-task:'))
  assert.ok(requests[0].sessionId.length <= 64)
  assert.notEqual(requests[0].sessionId, session.id, 'the nested loop must not collide with the parent Bot session')
  assert.deepEqual(tags, [
    { sessionId: 'real-browser-session', kind: 'browser-task' },
    { sessionId: 'real-browser-session', kind: 'browser-task' },
  ])
})

test('bot-extra-folders renders after the static DSH prefix and per-Bot identity', t => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = {
    ctx,
    roomOf: () => undefined,
    botOf: () => undefined,
    selfOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
  }
  installExtraFolders(rt)
  assert.equal(ctx.sections.get('bot-extra-folders').order, 10315)
  assert.ok(ctx.sections.get('bot-extra-folders').order > 10300, 'per-Bot folder text stays out of the cross-Bot static prefix')
})

test('approval inspections are append-only on a stable isolated key with real usage attribution', async t => {
  const inspection = inspect('inspect_project')
  const setup = setupV2(t, { script: [inspection, review({ risk: 'medium', auth: 'unknown' })] })
  const tags = []
  setup.rt.tagUsage = (messages, tag) => { tags.push({ messages, tag }); return messages }
  const result = setup.ask()
  assert.equal(await setup.outcome(result), 'allowed-once')
  assert.equal(setup.calls.length, 2)

  const [first, second] = setup.calls
  assert.equal(first.messages.length, 1)
  assert.deepEqual(second.messages[0], first.messages[0], 'round 2 preserves round 1 byte-for-byte')
  assert.deepEqual(second.messages.map(message => message.role), ['user', 'assistant', 'user'])
  assert.equal(second.messages[1].content[0].text, inspection, 'the exact inspection request joins the transcript once')
  const delta = JSON.parse(second.messages[2].content[0].text)
  assert.equal(delta.evidence.length, 1)
  assert.equal(delta.evidence[0].kind, 'inspect_project')
  assert.equal(first.sessionId, second.sessionId, 'every inspection round shares one stable cache key')
  assert.ok(first.sessionId.length <= 64)
  assert.ok(first.sessionId.startsWith('approval:'), 'approval review cache keys use an isolated namespace')
  assert.notEqual(first.sessionId, 'b', 'approval review must not collide with the owner chat session')
  assert.equal(tags.length, 2)
  assert.deepEqual(tags.map(entry => entry.tag), [
    { sessionId: 'b', kind: 'approval' },
    { sessionId: 'b', kind: 'approval' },
  ], 'usage attribution remains the real owner session on every round')
  assert.equal(tags[0].messages, first.messages, 'round 1 usage follows its immutable transcript prefix')
  assert.equal(tags[1].messages, second.messages, 'round 2 usage follows its append-only transcript')
})

test('built-in pack scope stays frozen during a turn but refreshes after create_group and next turn', t => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const state = { rooms: {} }
  const synced = []
  const rt = {
    ctx,
    state,
    selfOf: id => id,
    botOf: () => ({ name: 'Bot' }),
    isMain: () => true,
    isBotSession: () => true,
    roomsOf: () => [],
    groupOwners: new Map(),
    taskOwners: new Map(),
    hasLoadedPacks: () => false,
    syncScopedSession: id => synced.push(id),
  }
  installBuiltinPacks(rt)
  const freeze = ctx.listeners.get('session/event').find(listener => listener.name === 'freezeBuiltinPacks')
  freeze({ id: 'b' }, { type: 'turn/start' })
  const frozen = rt.toolScopeForTurn('b')
  assert.equal(frozen.hasRooms, false)

  state.rooms.r1 = { id: 'r1' }
  assert.equal(rt.toolScopeForTurn('b'), frozen, 'unrelated mid-turn scope reads stay frozen')
  rt.refreshToolScopeForSession('b')
  assert.equal(rt.toolScopeForTurn('b').hasRooms, true, 'create_group can explicitly refresh scope in the same turn (#2565)')
  assert.deepEqual(synced, ['b'])

  state.rooms.r2 = { id: 'r2' }
  assert.equal(rt.toolScopeForTurn('b').hasRooms, true)
  freeze({ id: 'b' }, { type: 'turn/end' })
  freeze({ id: 'b' }, { type: 'turn/start' })
  assert.notEqual(rt.toolScopeForTurn('b'), frozen, 'the next turn recomputes the scope snapshot')
  assert.equal(rt.toolScopeForTurn('b').hasRooms, true)
})
