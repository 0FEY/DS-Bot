// Lifecycle regression tests for the external API gateway: disposing (or
// disabling) while a start is still in flight must never leak a listening
// server or a stale api-endpoint.json. Uses a minimal rt stub instead of the
// full createRuntime harness so rt.load() and listen() can be held open at
// exact points — the two race windows are invisible to a fully-loaded harness.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { install } from '../src/host/api/index.js'
import { fakeContext } from './fake-ctx.js'

const ENDPOINT_FILE = 'api-endpoint.json'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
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

// Minimal rt: the api modules only read rt.home / rt.ctx / rt.state / rt.readOnly
// at construction and rt.refresh per request; everything else is optional chaining.
function createApiHarness({ config, gateListen = false } = {}) {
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
  const deps = {}
  if (gateListen) {
    // A real node:http server whose actual listen() is deferred until the test
    // releases the gate — the in-flight-listen window, held open deterministically.
    const gate = deferred()
    const listenCalled = deferred()
    deps.createServer = (handler) => {
      const server = createServer(handler)
      const realListen = server.listen.bind(server)
      server.listen = (...args) => {
        listenCalled.resolve()
        void gate.promise.then(() => {
          try { realListen(...args) } catch { /* listen on a closed server may throw */ }
        })
        return server
      }
      return server
    }
    return {
      home,
      ctx,
      rt,
      endpointPath: join(home, ENDPOINT_FILE),
      gates: { load: loadGate, listen: gate, listenCalled },
      deps,
      stop: async () => {
        await disposeContext(ctx)
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      },
    }
  }
  return {
    home,
    ctx,
    rt,
    endpointPath: join(home, ENDPOINT_FILE),
    gates: { load: loadGate },
    deps,
    stop: async () => {
      await disposeContext(ctx)
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

test('dispose while rt.load() is pending never starts the server', async (t) => {
  const port = await probePort()
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port } })
  t.after(async () => {
    h.gates.load.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  // rt.load() is still pending, so the initial reconcile has not even been
  // queued. Disposing now must be terminal: nothing may start afterwards.
  await disposeContext(h.ctx)
  h.gates.load.resolve()
  // Let the post-load reconcile and every chained continuation drain.
  await delay(100)

  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must never be written after dispose')
  assert.equal(await canBind(port), true, 'the port must be free for a fresh server after dispose')
  assert.equal(h.rt.apiView().status, 'off')
})

test('dispose while listen() is in flight closes the half-bound server', async (t) => {
  const port = await probePort()
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port }, gateListen: true })
  t.after(async () => {
    h.gates.load.resolve()
    h.gates.listen.resolve()
    await h.stop()
  })

  install(h.rt, h.deps)
  h.gates.load.resolve()
  // Wait until startServer is genuinely inside listen() — the second race window.
  await h.gates.listenCalled.promise
  await disposeContext(h.ctx)
  // Only now does the real listen() land — on the already-abandoned server.
  h.gates.listen.resolve()
  // Give a late-binding server plus its guard re-close time to settle.
  await delay(150)

  assert.equal(existsSync(h.endpointPath), false, 'api-endpoint.json must not exist after dispose')
  assert.equal(await canBind(port), true, 'the half-bound port must be released after dispose')
})

test('disable while startServer is in flight leaves nothing listening', async (t) => {
  const port = await probePort()
  const h = createApiHarness({ config: { enabled: true, host: '127.0.0.1', port }, gateListen: true })
  t.after(h.stop)

  install(h.rt, h.deps)
  h.gates.load.resolve()
  await h.gates.listenCalled.promise

  // Toggle the API off while the enable-start is still inside listen(). The
  // awaiting caller must only observe completion once nothing is listening.
  const disabling = h.rt.apiEndpoint('api-set', { enabled: false })
  h.gates.listen.resolve()
  const view = await disabling

  assert.equal(view.enabled, false)
  assert.equal(view.status, 'off', `expected off, got ${view.status} (${view.error ?? 'no error'})`)
  assert.equal(existsSync(h.endpointPath), false, 'disabling must remove api-endpoint.json')
  assert.equal(await canBind(port), true, 'the port must be reusable after disable completes')
})

test('enable → dispose → re-check: endpoint file and port are clean in the normal path', async (t) => {
  const port = await probePort()
  const h = createApiHarness({ config: { enabled: false, host: '127.0.0.1', port } })
  t.after(h.stop)

  install(h.rt, h.deps)
  h.gates.load.resolve()
  const view = await h.rt.apiEndpoint('api-set', { enabled: true, port })
  assert.equal(view.status, 'running')
  assert.ok(view.boundPort > 0, `expected a real bound port, got ${view.boundPort}`)
  assert.equal(existsSync(h.endpointPath), true)

  await disposeContext(h.ctx)
  assert.equal(existsSync(h.endpointPath), false)
  assert.equal(await canBind(port), true, 'the port must be released when dispose settles')
})
