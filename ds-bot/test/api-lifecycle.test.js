// Lifecycle regression tests for the external API gateway: disposing (or
// disabling) while a start is still in flight must never leak a listening
// server or a stale api-endpoint.json, a redundant reconcile must never
// re-bind a healthy server, and disposing mid-rebind must never start a
// second server. Uses a minimal rt stub instead of the full createRuntime
// harness so rt.load(), listen() and close() can be held open at exact
// points — the race windows are invisible to a fully-loaded harness.
//
// Fidelity note for the listen gate: a real node:http server starts binding
// synchronously inside listen(), and close() cancels that pending bind — a
// closed server NEVER binds afterwards. The gate models exactly this
// observable contract: a gated listen completes normally when released, but
// is dropped entirely once close() was called, so a closed server can never
// re-bind the way the old mock (realListen replayed after close) did.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install } from '../src/host/api/index.js'
import { fakeContext } from './fake-ctx.js'

const ENDPOINT_FILE = 'api-endpoint.json'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// macrotask flushes only — never a wall-clock sleep. One setImmediate turn
// drains every chained microtask; two cover a real bind completing.
async function flush(turns = 2) {
  for (let at = 0; at < turns; at++) await new Promise((resolve) => setImmediate(resolve))
}

function probePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

async function canBind(port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, '127.0.0.1')
  })
}

async function disposeContext(ctx) {
  const results = await ctx.dispose()
  const failures = results.filter(r => r.status === 'rejected')
  assert.deepEqual(failures, [], 'effect cleanup must not reject')
}

// Tracks every server the gateway creates and — when armed — holds listen()
// or close() open at the exact race window. Per server it records whether
// 'listening' ever fired (everListening), whether close() was invoked, and
// the live node state remains available on record.server.
function createServerControl({ holdListen = false, holdClose = false } = {}) {
  const records = []
  const pendingListens = []
  const pendingCloses = []
  const firstListen = deferred()
  const firstClose = deferred()
  // The gate models ONE held-open listen/close: once released, later calls
  // pass straight through so a regression surfaces as an assertion failure
  // instead of a gate artifact deadlocking the test.
  let listenReleased = false
  let closeReleased = false
  const factory = (handler) => {
    const server = createServer(handler)
    const record = { server, everListening: false, closeInvoked: false }
    records.push(record)
    server.on('listening', () => { record.everListening = true })
    const realListen = server.listen.bind(server)
    server.listen = (...args) => {
      firstListen.resolve()
      if (!holdListen || listenReleased) return realListen(...args)
      pendingListens.push({ record, start: () => realListen(...args) })
      return server
    }
    const realClose = server.close.bind(server)
    server.close = (callback) => {
      record.closeInvoked = true
      firstClose.resolve()
      if (!holdClose || closeReleased) return realClose(callback)
      pendingCloses.push(() => realClose(callback))
      return server
    }
    return server
  }
  return {
    records,
    createServer: factory,
    listenInvoked: firstListen.promise,
    closeInvoked: firstClose.promise,
    // A gated listen is replayed ONLY when the server was never closed: a
    // real server's close() synchronously cancels its pending bind, so the
    // listen of an already-closed server is dropped here instead of binding.
    releaseListen() {
      listenReleased = true
      for (const pending of pendingListens.splice(0)) {
        if (!pending.record.closeInvoked) pending.start()
      }
    },
    releaseClose() {
      closeReleased = true
      for (const start of pendingCloses.splice(0)) start()
    },
  }
}

// Minimal rt: the api modules only read rt.home / rt.ctx / rt.state / rt.readOnly
// at construction and rt.refresh per request; everything else is optional chaining.
function createApiHarness({ config, holdListen = false, holdClose = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-lifecycle-'))
  if (config) writeFileSync(join(home, 'api-config.json'), JSON.stringify(config))
  const ctx = fakeContext()
  const loadGate = deferred()
  const rt = {
    home,
    ctx,
    state: { bots: {}, rooms: {}, exchanges: [], exchangeTurns: {}, revision: 1 },
    readOnly: () => undefined,
    refresh: async () => {},
    load: () => loadGate.promise,
    onSaved: () => {},
  }
  const servers = createServerControl({ holdListen, holdClose })
  return {
    home,
    ctx,
    rt,
    servers,
    endpointPath: join(home, ENDPOINT_FILE),
    gates: { load: loadGate },
    deps: { createServer: servers.createServer },
    stop: async () => {
      servers.releaseListen()
      servers.releaseClose()
      await disposeContext(ctx)
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('dispose while rt.load() is pending never starts the server', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 } })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  // rt.load() is still pending, so the initial reconcile has not even been
  // queued. Disposing now must be terminal: nothing may start afterwards.
  await disposeContext(h.ctx)
  h.gates.load.resolve()
  // The post-load reconcile and every chained continuation are pure
  // microtasks — two macrotask turns drain them without any wall-clock sleep.
  await flush()

  assert.equal(h.servers.records.length, 0, 'no server may be created after dispose')
  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must never be written after dispose')
  assert.equal(h.rt.apiView().status, 'off')
})

test('dispose while listen() is in flight closes the half-bound server', async (t) => {
  const port = await probePort()
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port }, holdListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  // Wait until startServerLocked is genuinely inside listen() — the race window.
  await h.servers.listenInvoked
  assert.equal(h.servers.records.length, 1)
  const record = h.servers.records[0]

  // Dispose must cancel the suspended bind and settle WITHOUT waiting for the
  // listen to complete: the gate is still closed here, so awaiting the
  // disposal deadlocks the test unless the cancellation path is prompt.
  await disposeContext(h.ctx)
  // The in-flight server must already have been closed when dispose settles —
  // deterministic proof that no post-dispose close window exists.
  assert.equal(record.closeInvoked, true, 'dispose must close the in-flight server before settling')
  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must not exist after dispose')

  // Only now is the suspended listen released. A closed server never binds in
  // a real node:http server, and the harness drops the replayed listen the
  // same way — unless production regressed and never closed it, in which case
  // the replay binds and everListening flips true.
  h.servers.releaseListen()
  await flush()

  assert.equal(record.everListening, false, 'the abandoned server must never bind after dispose')
  assert.equal(record.server.listening, false)
  assert.equal(await canBind(port), true, 'the port must be free immediately after dispose settles')
})

test('disable while startServer is in flight leaves nothing listening', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 }, holdListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  await h.servers.listenInvoked

  // Toggle the API off while the enable-start is still inside listen(). The
  // awaiting caller must only observe completion once nothing is listening.
  const disabling = h.rt.apiEndpoint('api-set', { enabled: false })
  h.servers.releaseListen()
  const view = await disabling
  await flush()

  assert.equal(view.enabled, false)
  assert.equal(view.status, 'off', `expected off, got ${view.status} (${view.error ?? 'no error'})`)
  assert.equal(existsSync(h.endpointPath), false, 'disabling must remove api-endpoint.json')
  assert.equal(h.servers.records.length, 1, 'disabling must not create another server')
  assert.equal(h.servers.records[0].server.listening, false, 'the abandoned server must be closed')
})

test('enable → dispose → re-check: endpoint file and port are clean in the normal path', async (t) => {
  const h = createApiHarness({ config: { enabled: false, host: '127.0.0.1', port: 0 } })
  t.after(h.stop)

  install(h.rt, h.deps)
  h.gates.load.resolve()
  // Port 0 keeps parallel test runs collision-free; boundPort reports the pick.
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  assert.equal(view.status, 'running')
  assert.ok(view.boundPort > 0, `expected a real bound port, got ${view.boundPort}`)
  assert.equal(existsSync(h.endpointPath), true)
  const record = h.servers.records[0]

  await disposeContext(h.ctx)
  assert.equal(existsSync(h.endpointPath), false)
  assert.equal(record.closeInvoked, true)
  assert.equal(record.server.listening, false, 'the server must be closed when dispose settles')
})

test('dispose while stopServerLocked() is in flight never starts a second server', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 }, holdClose: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  const running = await h.rt.apiEndpoint('api-set', { enabled: true, port: 0 })
  assert.equal(running.status, 'running')
  assert.equal(h.servers.records.length, 1)

  // Rebinding to a new port closes the running server first; the close gate
  // holds stopServerLocked open at exactly the point where disposal used to be
  // overwritten by the pending start.
  const targetPort = await probePort()
  const rebinding = h.rt.apiEndpoint('api-set', { port: targetPort })
  await h.servers.closeInvoked

  // Dispose lands in the stop→start gap: no start step is in flight, so the
  // cancel handle is a no-op and only the post-stop re-check can prevent the
  // rebind. When the close is released, the reconcile must observe `disposed`
  // and return instead of binding the target port.
  const disposing = disposeContext(h.ctx)
  h.servers.releaseClose()
  await disposing
  await rebinding
  await flush()

  assert.equal(h.servers.records.length, 1, 'no second server may be created once disposal intervened')
  assert.equal(h.servers.records[0].server.listening, false, 'the original server stays closed')
  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must not be rewritten after dispose')
})

test('back-to-back startup reconciles and an unrelated config change bind exactly once', async (t) => {
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port: 0 }, holdListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  // Mirror the real startup sequence: a store sync fires reconcile #1, then
  // the load continuation queues reconcile #2 behind it — while #1 is still
  // suspended inside listen(). A generation fence would invalidate #1's bind
  // and force a second server onto a fresh port; the desired-state fence must
  // adopt #1's and let #2 recognize it as its own.
  h.rt.onApiStoreSync()
  h.gates.load.resolve()
  await h.servers.listenInvoked

  // An unrelated (non-bind) config change mid-listen must not cause a rebind
  // either: openaiCompat never enters the bind parameters.
  const updating = h.rt.apiEndpoint('api-set', { openaiCompat: true })
  h.servers.releaseListen()
  const view = await updating
  await flush()

  assert.equal(h.servers.records.length, 1, 'redundant reconciles must adopt, not re-bind')
  const record = h.servers.records[0]
  assert.equal(record.everListening, true)
  assert.equal(record.closeInvoked, false, 'the adopted server must never have been closed')
  assert.equal(view.status, 'running')
  assert.equal(view.openaiCompat, true)
  assert.ok(view.boundPort > 0)
  assert.ok(view.openaiUrl?.endsWith('/compat/openai/v1'), `unexpected openaiUrl: ${view.openaiUrl}`)
  assert.equal(existsSync(h.endpointPath), true, 'the adopted server writes api-endpoint.json')
})
