// Regression tests for the unbounded memory-review retry loop: a memory write or
// cursor write that keeps failing must stay bounded by memoryReviewRetryMax, new
// messages arriving while the cursor is stuck must neither reset the failure count
// nor bypass the backoff cooldown, and once the failure heals the review must
// recover, persist the cursor, and clear the failure state.
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', model: 'deepseek/v4', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function start({ home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-retry-')), replies = [], history, config = {} } = {}) {
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const warnings = []
  ctx.logger.warn = (...args) => warnings.push(format(...args))
  const requests = []
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 4_000 }),
      async* stream(request) {
        requests.push(request)
        const next = typeof replies === 'function' ? await replies(request) : await replies.shift()
        if (next instanceof Error) throw next
        const out = typeof next === 'object' && next !== null ? next : { text: next ?? '' }
        yield { type: 'text-delta', index: 0, text: out.text ?? '' }
        yield { type: 'finish', reason: { kind: out.finish ?? 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        const records = history[sessionId] ?? []
        const seq = (records.at(-1)?.event?.seq ?? 0) + 1
        return { agent: { id: sessionId, session: { id: sessionId, seq } } }
      },
      selectModel: async () => {},
      page: async ({ address, beforeSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(record => beforeSeq === undefined || record.event.seq < beforeSeq)
        const records = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records, hasMore: records.length < all.length }
      },
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, memoryReview: true, memoryReviewDelayMs: 0, ...config })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
    return response.json()
  }
  const read = (...path) => readFileSync(join(home, 'memory', ...path), 'utf8')
  const cleanup = []
  const stop = async () => {
    await ctx.dispose()
    for (const undo of cleanup.splice(0)) {
      try { undo() } catch { /* best effort */ }
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, home, rt, call, read, requests, warnings, cleanup, stop }
}

const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

async function reviewed(call) {
  for (let tries = 0; tries < 200; tries += 1) {
    await settle(15)
    if ((await call('state', {})).value.memoryReviews === 0) return
  }
  throw new Error('memory review did not settle')
}

// Every failed review logs exactly one `memory review of <key> failed` warning,
// which makes it a precise sync point: the failure record (count, cooldown) is in
// place once it appears.
async function failuresReached(r, count) {
  const failures = () => r.warnings.filter(line => line.includes('memory review of') && line.includes(' failed: ')).length
  for (let i = 0; i < 300 && failures() < count; i += 1) await settle(10)
  assert.equal(failures(), count, `expected ${count} recorded failures, saw ${failures()}: ${r.warnings.join('\n')}`)
}

function chatLog() {
  return [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please remember my deployment preference' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Saved.' }] } } } },
  ]
}

function pushMessages(log, userSeq, text) {
  log.push(
    { event: { seq: userSeq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } } },
    { event: { seq: userSeq + 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Noted.' }] } } } },
  )
}

const idleOf = (id) => ({ agent: { id }, status: 'idle' })

const RETRY_MS = 250

// A home whose memory root cannot be written: every publish fails at the pending
// record itself, so no half-written residue is left behind and every single retry
// attempt reaches the model — the LLM-call count IS the attempt count. The cursor
// is pre-seeded so no write has to succeed before the injection is in place.
function unwritableMemoryHome() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-retry-'))
  const memoryDir = join(home, 'memory')
  mkdirSync(memoryDir, { recursive: true })
  writeFileSync(join(memoryDir, 'reviewed.json'), JSON.stringify({ 'chat:b2': 9 }))
  chmodSync(memoryDir, 0o555)
  return { home, memoryDir }
}

// A persistently failing memory write must burn at most memoryReviewRetryMax model
// calls in total: no retry timer re-arming past the cap, however long the failure lasts.
test('a persistently failing memory write is bounded by memoryReviewRetryMax instead of looping forever', async (t) => {
  const log = chatLog()
  const { home, memoryDir } = unwritableMemoryHome()
  const r = start({
    home,
    replies: () => JSON.stringify({ changes: [{ op: 'add', text: 'Deploy on Fridays only' }] }),
    history: { b2: log },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())
  r.cleanup.push(() => chmodSync(memoryDir, 0o755))

  await r.call('state', {})
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)
  // The failing batch must NOT advance the cursor past the pre-seeded position.
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 9 })

  // Automatic backoff retries fire and stop at retryMax = 3 total model calls.
  await failuresReached(r, 3)
  assert.equal(r.requests.length, 3, 'retries must stop at memoryReviewRetryMax; no infinite LLM loop')

  // New messages arriving while the cursor is stuck must NOT reset the failure
  // count or bypass the cooldown: failure 3 just landed, so its cooldown is still
  // active and idle is suppressed outright.
  pushMessages(log, 12, 'Also remember I hate Mondays')
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r.call)
  assert.equal(r.requests.length, 3, 'new messages during the backoff cooldown must not bypass it')

  // After the cooldown expires, a single probe runs for the new messages; it
  // fails again and does NOT re-arm a fresh retryMax-worth of timers.
  await settle(RETRY_MS + 100)
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 4)
  assert.equal(r.requests.length, 4, 'one cooldown-gated probe may run when new messages arrived past the failed batch')
  await settle(RETRY_MS * 2)
  assert.equal(r.requests.length, 4, 'no retry timer may be re-armed once retryMax is hit')

  // An unchanged batch past retryMax does not probe again on its own, even after
  // the cooldown expired.
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r.call)
  assert.equal(r.requests.length, 4, 'an unchanged batch past retryMax must not probe again on its own')

  // Once the failure heals, the next cooldown-gated probe succeeds, persists both
  // memory and cursor, and the failure state clears: no more reviews at all.
  pushMessages(log, 14, 'One more thing: prefer concise answers')
  chmodSync(memoryDir, 0o755)
  await settle(RETRY_MS + 100)
  r.ctx.emit('agent/status', idleOf('b2'))
  for (let i = 0; i < 300 && r.requests.length < 5; i += 1) await settle(15)
  await reviewed(r.call)
  assert.equal(r.requests.length, 5, 'the healed probe reviews the accumulated batch exactly once')
  assert.match(r.read('bots', 'b2', 'MEMORY.md'), /Deploy on Fridays only/)
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 15 }, 'cursor advances past everything once recovered')
  await settle(RETRY_MS * 2)
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r.call)
  assert.equal(r.requests.length, 5, 'success clears the failure state for good')
})

// A cursor write that never succeeds (applyReview itself works) must fail the same
// bounded way: clearing the failure state before the cursor is persisted is what
// used to restart the count from scratch on every pass forever.
test('a persistently failing cursor write is bounded by memoryReviewRetryMax instead of looping forever', async (t) => {
  const log = chatLog()
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mem-retry-'))
  const memoryDir = join(home, 'memory')
  mkdirSync(memoryDir, { recursive: true })
  writeFileSync(join(memoryDir, 'reviewed.json'), JSON.stringify({ 'chat:b2': 9 }))
  // The first reply is gated: reviewed.json is swapped for a directory only after
  // the cursor cache has been loaded (the first model call is already in flight),
  // and before the post-apply cursor write lands.
  let releaseFirst
  const firstReplyGate = new Promise(resolve => { releaseFirst = resolve })
  let calls = 0
  const r = start({
    home,
    replies: async () => {
      calls += 1
      if (calls === 1) await firstReplyGate
      return JSON.stringify({ changes: [{ op: 'add', text: 'Deploy on Fridays only' }] })
    },
    history: { b2: log },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())
  await r.call('state', {})

  r.ctx.emit('agent/status', idleOf('b2'))
  for (let i = 0; i < 300 && r.requests.length < 1; i += 1) await settle(10)
  assert.equal(r.requests.length, 1, 'the first model call should be in flight')
  // Every cursor write from here on fails: a file cannot be renamed over a directory.
  const cursorsPath = join(memoryDir, 'reviewed.json')
  const savedPath = join(memoryDir, 'reviewed.saved')
  renameSync(cursorsPath, savedPath)
  mkdirSync(cursorsPath)
  let healed = false
  const healCursors = () => {
    if (healed) return
    healed = true
    rmdirSync(cursorsPath)
    renameSync(savedPath, cursorsPath)
  }
  r.cleanup.push(() => {
    try { rmdirSync(cursorsPath) } catch { /* already healed */ }
    if (existsSync(savedPath)) renameSync(savedPath, cursorsPath)
  })
  releaseFirst()

  // The in-flight first review applies memory fine, then fails writing the cursor.
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)
  // Automatic backoff retries fire and stop at retryMax total, exactly like a
  // memory-write failure: the failing cursor write keeps the failure count alive.
  await failuresReached(r, 3)
  assert.equal(r.requests.length, 3, 'cursor-write retries must stop at memoryReviewRetryMax; no infinite LLM loop')

  // New messages during the still-active cooldown are suppressed; after it a
  // single probe fails again and re-arms nothing.
  pushMessages(log, 12, 'Also remember I hate Mondays')
  r.ctx.emit('agent/status', idleOf('b2'))
  await reviewed(r.call)
  assert.equal(r.requests.length, 3, 'new messages during the backoff cooldown must not bypass it')
  await settle(RETRY_MS + 100)
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 4)
  assert.equal(r.requests.length, 4, 'one cooldown-gated probe may run for new messages')
  await settle(RETRY_MS * 2)
  assert.equal(r.requests.length, 4, 'no retry timer may be re-armed once retryMax is hit')

  // Healing the cursor write lets the next probe persist everything and settle.
  pushMessages(log, 14, 'One more thing: prefer concise answers')
  healCursors()
  await settle(RETRY_MS + 100)
  r.ctx.emit('agent/status', idleOf('b2'))
  for (let i = 0; i < 300 && r.requests.length < 5; i += 1) await settle(15)
  await reviewed(r.call)
  assert.equal(r.requests.length, 5)
  assert.deepEqual(JSON.parse(r.read('reviewed.json')), { 'chat:b2': 15 }, 'cursor advances past everything once the write heals')
  assert.match(r.read('bots', 'b2', 'MEMORY.md'), /Deploy on Fridays only/)
  await settle(RETRY_MS * 2)
  assert.equal(r.requests.length, 5, 'success clears the failure state for good')
})

// While retries are still below retryMax, new messages must not reset the failure
// count either: continuity keys on the stuck cursor position, not on how far the
// unread batch reaches.
test('new messages during active retries never reset the failure count below retryMax', async (t) => {
  const log = chatLog()
  const { home, memoryDir } = unwritableMemoryHome()
  const r = start({
    home,
    replies: () => JSON.stringify({ changes: [{ op: 'add', text: 'Deploy on Fridays only' }] }),
    history: { b2: log },
    config: { memoryReviewRetryMs: RETRY_MS, memoryReviewRetryMax: 3 },
  })
  t.after(() => r.stop())
  r.cleanup.push(() => chmodSync(memoryDir, 0o755))

  await r.call('state', {})
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 1)
  assert.equal(r.requests.length, 1)

  // Feed new messages right after the first failure. Under the count-reset bug
  // each new message restarted count at 1, granting three fresh automatic retries
  // per message forever; here the total must stay capped at retryMax = 3.
  pushMessages(log, 12, 'Also remember I hate Mondays')
  r.ctx.emit('agent/status', idleOf('b2'))
  pushMessages(log, 14, 'And I prefer concise answers')
  r.ctx.emit('agent/status', idleOf('b2'))
  await failuresReached(r, 3)
  await settle(RETRY_MS * 2)
  assert.equal(r.requests.length, 3, 'new messages must not reset the count: the total stays bounded by retryMax')
})
