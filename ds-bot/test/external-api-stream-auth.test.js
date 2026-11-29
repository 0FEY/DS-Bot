import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createApiAuth } from '../src/host/api/auth.js'
import { createApiRoutes } from '../src/host/api/routes.js'
import { createOpenAiHandler } from '../src/host/api/openai.js'

// Counts live token-change subscriptions so a test can prove every closed
// stream unsubscribed exactly once (zero listener leaks, zero double-removes).
function wrapTokenChangeCounter(auth) {
  let live = 0
  const original = auth.onTokenChange.bind(auth)
  return {
    live: () => live,
    install() {
      auth.onTokenChange = (listener) => {
        live += 1
        const off = original(listener)
        let active = true
        return () => {
          if (!active) return
          active = false
          live -= 1
          off()
        }
      }
    },
  }
}

function activeFiresAndIntervals() {
  const timers = process.getActiveResourcesInfo?.() ?? []
  return {
    intervals: timers.filter(name => name === 'Interval'),
    timeouts: timers.filter(name => name === 'Timeout'),
  }
}

async function openStream(t, transport, { rt, auth, runs, clients, principal, stallEnd = false }) {
  const routes = createApiRoutes(rt, { auth, runs, sseClients: clients })
  const req = transport === 'openai'
    ? new Readable({ autoDestroy: false, read() { this.push(JSON.stringify({ model: 'dsbot/bot/b1', stream: true, messages: [{ role: 'user', content: 'Go' }] })); this.push(null) } })
    : new EventEmitter()
  req.method = transport === 'openai' ? 'POST' : 'GET'
  req.headers = {}
  let output = ''
  // Real http responses are EventEmitters: modeling that here lets tests prove
  // late socket 'error' events never surface as unhandled crashes. end() flushes
  // and emits 'finish' asynchronously like a healthy socket, so teardown grace
  // timers are cancelled the way production sockets cancel them; tests that need
  // a stalled socket pass { stallEnd: true } to suppress the 'finish'/'close'.
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writableLength: 0,
    destroyed: false,
    writeHead() {},
    write(value) { output += value },
    end() {
      this.writableEnded = true
      if (stallEnd) return
      queueMicrotask(() => {
        this.emit('finish')
        this.emit('close')
      })
    },
    destroy() { this.destroyed = true },
  })
  t.after(() => { req.emit('close'); routes.dispose() })
  if (transport === 'openai') {
    const handler = createOpenAiHandler({ auth, runs, sseClients: clients, service: { sendToBot: async () => ({ run: runs.run }) } })
    await handler.handleOpenAi(req, res, new URL('http://localhost/compat/openai/v1/chat/completions'), principal, {})
  } else {
    await routes.handleV1(req, res, new URL(transport === 'events' ? 'http://localhost/v1/events/stream' : 'http://localhost/v1/runs/run_test/events'), principal, {})
  }
  return { req, res, output: () => output }
}

function streamHarness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-stream-auth-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const rt = { home, ctx: {}, state: {}, botOf: id => ({ id }) }
  const auth = createApiAuth(rt)
  auth.updateConfig({ openaiCompat: true })
  const counter = wrapTokenChangeCounter(auth)
  counter.install()
  const run = { runId: 'run_test', target: { kind: 'bot', id: 'b1' }, status: 'running', output: { text: '' } }
  let listener
  const runs = {
    run,
    getRunForPrincipal: () => ({ ok: true, run }),
    subscribeRun: (_id, cb) => { listener = cb; return () => { listener = undefined } },
  }
  return { home, rt, auth, counter, runs, clients: new Set(), emitRun: entry => listener?.(entry) }
}

for (const transport of ['events', 'run', 'openai']) {
  for (const change of ['paused', 'revoked', 'scopes']) {
    test(`${transport} streams close instantly on token ${change} push, faster than any 1 Hz poll`, async t => {
      const { rt, auth, counter, runs, clients, emitRun } = streamHarness(t)
      const created = auth.createToken({ name: 'Streaming', scopes: ['read', 'message'], targetScope: 'all_public' })
      const checked = await auth.authenticate({
        headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
        socket: { remoteAddress: 'local' },
      })
      assert.equal(checked.ok, true)
      const principal = checked.token
      const baseline = activeFiresAndIntervals()
      const stream = await openStream(t, transport, { rt, auth, runs, clients, principal })
      assert.equal(stream.res.writableEnded, false)
      assert.equal(clients.size, 1)
      assert.equal(counter.live(), 1, 'one push subscription per stream, no polling')

      const opened = activeFiresAndIntervals()
      // The only per-stream interval is the SSE keepalive; the old 1 Hz auth
      // poll is gone, and no per-stream timeout exists for a non-expiring token.
      assert.ok(opened.intervals.length - baseline.intervals.length <= 1, 'at most the keepalive interval')
      assert.equal(opened.timeouts.length - baseline.timeouts.length, 0, 'no polling or expiry timeout per stream')

      const startedAt = performance.now()
      if (change === 'revoked') auth.revokeToken(created.meta.keyId)
      else auth.updateToken(created.meta.keyId, change === 'paused' ? { paused: true } : { scopes: ['read'] })
      assert.equal(principal.isCurrent(), false)
      // Push-on-revoke is synchronous: the stream must already be closed in the
      // same microtask turn, orders of magnitude faster than the old 1 s poll.
      assert.equal(stream.res.writableEnded, true, 'stream closes instantly on revoke push')
      assert.ok(performance.now() - startedAt < 1_000)
      assert.equal(clients.size, 0)
      assert.equal(counter.live(), 0, 'revoke cleanup unsubscribed the token listener')

      // After close, no further frames may leak into the dead stream.
      emitRun({ event: 'delta', data: { text: 'MUST_NOT_LEAK' } })
      rt.apiEmitGlobal('notice', { text: 'MUST_NOT_LEAK' })
      assert.equal(stream.output().includes('MUST_NOT_LEAK'), false)
      const after = activeFiresAndIntervals()
      assert.equal(after.intervals.length - baseline.intervals.length, 0, 'keepalive timer is cleaned up')
    })
  }

  test(`${transport} stream close by the client unsubscribes without leaks`, async t => {
    const { rt, auth, counter, runs, clients } = streamHarness(t)
    const created = auth.createToken({ name: 'Streaming', scopes: ['read', 'message'], targetScope: 'all_public' })
    const checked = await auth.authenticate({
      headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
      socket: { remoteAddress: 'local' },
    })
    assert.equal(checked.ok, true)
    const stream = await openStream(t, transport, { rt, auth, runs, clients, principal: checked.token })
    assert.equal(counter.live(), 1)
    stream.req.emit('close')
    assert.equal(counter.live(), 0, 'client close unsubscribes the token listener')
    assert.equal(clients.size, 0)
    // A later revoke must not touch the dead stream nor throw on stale listeners.
    auth.revokeToken(created.meta.keyId)
    assert.equal(counter.live(), 0)
    assert.equal(clients.size, 0)
  })
}

test('streams close themselves when the token expires, without any polling timer', async t => {
  const { rt, auth, counter, runs, clients } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const expiresAt = Date.now() + 1_000
  const created = auth.createToken({ name: 'Expiring', scopes: ['read', 'message'], targetScope: 'all_public', expiresAt })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  // No 1 Hz auth poll exists: advancing just below expiry keeps the stream open.
  t.mock.timers.tick(999)
  assert.equal(stream.res.writableEnded, false, 'stream survives until the expiry instant')
  // A single-shot timer armed at the expiry time fires exactly there.
  t.mock.timers.tick(1)
  assert.equal(stream.res.writableEnded, true, 'stream closes at expiry time')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
  // Further time passing must not error on stale timers or listeners.
  t.mock.timers.tick(10_000)
  assert.equal(counter.live(), 0)
})

test('a token change unrelated to the stream token closes nothing', async t => {
  const { rt, auth, counter, runs, clients } = streamHarness(t)
  const first = auth.createToken({ name: 'First', scopes: ['read', 'message'], targetScope: 'all_public' })
  const second = auth.createToken({ name: 'Second', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${first.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  // The push fires for every token change; the stream survives because its own
  // principal is still current.
  auth.revokeToken(second.meta.keyId)
  assert.equal(stream.res.writableEnded, false, 'unrelated revoke does not close the stream')
  assert.equal(counter.live(), 1)
  auth.revokeToken(first.meta.keyId)
  assert.equal(stream.res.writableEnded, true)
  assert.equal(counter.live(), 0)
})

test('expiresAt beyond the 32-bit setTimeout clamp keeps the stream open and still closes at expiry', async t => {
  const { rt, auth, runs, clients } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  // 40 days out: longer than the 2_147_483_647 ms (~24.8 days) 32-bit setTimeout
  // clamp, so the stream must be re-armed, not closed early nor overflow-fired.
  const expiresAt = Date.now() + 40 * 24 * 60 * 60 * 1_000
  const created = auth.createToken({ name: 'FarFuture', scopes: ['read', 'message'], targetScope: 'all_public', expiresAt })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token })
  assert.equal(stream.res.writableEnded, false)
  // The first clamp-length timer fires and re-arms instead of closing.
  t.mock.timers.tick(2_147_483_647)
  assert.equal(stream.res.writableEnded, false, 'stream stays open past the 32-bit clamp')
  assert.equal(clients.size, 1)
  // Advancing to the real expiry closes the stream exactly there.
  t.mock.timers.tick(40 * 24 * 60 * 60 * 1_000 - 2_147_483_647)
  assert.equal(stream.res.writableEnded, true, 'stream closes at the real far-future expiry')
  assert.equal(clients.size, 0)
})

test('a late error event on the response after stream close never crashes', async t => {
  const { rt, auth, counter, runs, clients } = streamHarness(t)
  const created = auth.createToken({ name: 'LateError', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token })
  assert.equal(counter.live(), 1)
  auth.revokeToken(created.meta.keyId)
  assert.equal(stream.res.writableEnded, true)
  assert.equal(clients.size, 0)
  // EPIPE/ECONNRESET arriving after teardown is routine on half-closed sockets:
  // the absorbed error must neither throw nor resurrect listeners.
  stream.res.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
  stream.res.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
  assert.equal(counter.live(), 0)
  assert.equal(clients.size, 0)
})

test('SSE backpressure beyond the 2 MiB high-water mark tears the stream down', async t => {
  const { rt, auth, counter, runs, clients } = streamHarness(t)
  const created = auth.createToken({ name: 'SlowSocket', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token })
  assert.equal(clients.size, 1)
  // A stalled consumer leaves megabytes of unsent bytes buffered: the next write
  // must close the stream and destroy the socket instead of growing memory.
  stream.res.writableLength = 2 * 1024 * 1024 + 1
  rt.apiEmitGlobal('notice.info', { botId: 'b1', text: 'backpressure probe' })
  assert.equal(stream.res.destroyed, true, 'socket is destroyed once buffered bytes exceed the cap')
  assert.equal(clients.size, 0, 'stream is removed from the shared client set')
  assert.equal(counter.live(), 0, 'token listener is unsubscribed')
})

test('a revoked stream whose stalled socket never closes is destroyed after the grace window', async t => {
  const { rt, auth, counter, runs, clients } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'RevokedStall', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  // stallEnd: end() never flushes and the socket never emits 'finish'/'close',
  // exactly what a frozen client connection looks like.
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token, stallEnd: true })
  assert.equal(clients.size, 1)
  auth.revokeToken(created.meta.keyId)
  assert.equal(stream.res.writableEnded, true, 'end() was attempted synchronously on revoke')
  assert.equal(stream.res.destroyed, false, 'healthy sockets still get the grace window')
  t.mock.timers.tick(1_499)
  assert.equal(stream.res.destroyed, false)
  t.mock.timers.tick(1)
  assert.equal(stream.res.destroyed, true, 'fallback timer destroys the stalled socket')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})

test('a revoked stream on a healthy socket never triggers the destroy fallback', async t => {
  const { rt, auth, counter, runs, clients } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'RevokedHealthy', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)
  const stream = await openStream(t, 'events', { rt, auth, runs, clients, principal: checked.token })
  auth.revokeToken(created.meta.keyId)
  assert.equal(stream.res.writableEnded, true)
  // The harness socket flushes end() and emits 'finish'/'close' on a microtask.
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(5_000)
  assert.equal(stream.res.destroyed, false, 'no destroy once the socket closed inside the grace window')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})

test('openai streaming transport applies the same backpressure and destroy-grace guards', async t => {
  const { rt, auth, counter, runs, clients, emitRun } = streamHarness(t)
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  const created = auth.createToken({ name: 'OpenAiGuards', scopes: ['read', 'message'], targetScope: 'all_public' })
  const checked = await auth.authenticate({
    headers: { host: 'localhost', authorization: `Bearer ${created.token}` },
    socket: { remoteAddress: 'local' },
  })
  assert.equal(checked.ok, true)

  // Backpressure: a delta write into a backed-up socket destroys it.
  const slow = await openStream(t, 'openai', { rt, auth, runs, clients, principal: checked.token })
  assert.equal(clients.size, 1)
  slow.res.writableLength = 2 * 1024 * 1024 + 1
  emitRun({ event: 'delta', data: { text: 'backed up' } })
  assert.equal(slow.res.destroyed, true, 'openai stream is destroyed once buffered bytes exceed the cap')
  assert.equal(clients.size, 0)

  // Revoke on a stalled socket: destroy fallback fires after the grace window.
  const stalled = await openStream(t, 'openai', { rt, auth, runs, clients, principal: checked.token, stallEnd: true })
  assert.equal(clients.size, 1)
  auth.revokeToken(created.meta.keyId)
  assert.equal(stalled.res.writableEnded, true)
  assert.equal(stalled.res.destroyed, false)
  t.mock.timers.tick(1_499)
  assert.equal(stalled.res.destroyed, false)
  t.mock.timers.tick(1)
  assert.equal(stalled.res.destroyed, true, 'openai transport destroys the stalled socket after the grace window')
  assert.equal(clients.size, 0)
  assert.equal(counter.live(), 0)
})
