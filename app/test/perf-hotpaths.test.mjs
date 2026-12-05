import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { clearDetectedAppsCache, detectInstalledAppsCached } from '../src/open-in-app.mjs'
import { createProxyBridge } from '../src/proxy-bridge.mjs'

const appDir = dirname(dirname(fileURLToPath(import.meta.url)))
const req = createRequire(`${appDir}/package.json`)
const { build } = req('esbuild')

test('detectInstalledAppsCached caches frozen list and refreshes on force or clear', () => {
  clearDetectedAppsCache()
  const first = detectInstalledAppsCached({ ttlMs: 60_000 })
  const second = detectInstalledAppsCached({ ttlMs: 60_000 })
  assert.equal(first, second, 'cache hit returns identical frozen list')
  assert.equal(Object.isFrozen(first), true)
  if (first.length > 0) assert.equal(Object.isFrozen(first[0]), true)

  const forced = detectInstalledAppsCached({ force: true })
  assert.notEqual(forced, first, 'force: true refreshes cache')
  clearDetectedAppsCache()
  const afterClear = detectInstalledAppsCached()
  assert.notEqual(afterClear, forced, 'clearDetectedAppsCache() invalidates cache')
})

test('proxy-bridge readHeaderBlock handles large CONNECT headers without dropping tunneled bytes and caches system proxy lookups', async (t) => {
  const sockets = new Set()
  const track = (s) => { sockets.add(s); s.once('close', () => sockets.delete(s)) }
  t.after(() => { for (const s of sockets) s.destroy() })

  // Echo server behind an upstream CONNECT proxy that returns a 12KB header + immediate tunneled bytes.
  const targetServer = net.createServer((sock) => {
    track(sock)
    sock.write('BANNER_FIRST_BYTES\n')
    sock.on('data', (chunk) => sock.write(chunk))
    sock.on('error', () => sock.destroy())
  })
  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve))
  t.after(() => targetServer.close())
  const targetPort = targetServer.address().port

  const upstreamProxy = http.createServer()
  upstreamProxy.on('connect', (_req, clientSocket) => {
    track(clientSocket)
    const target = net.connect(targetPort, '127.0.0.1', () => {
      track(target)
      const largeHeader = `HTTP/1.1 200 Connection Established\r\nX-Pad: ${'a'.repeat(12_000)}\r\n\r\n`
      clientSocket.write(largeHeader)
      target.pipe(clientSocket)
      clientSocket.pipe(target)
    })
    target.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => target.destroy())
  })
  await new Promise(resolve => upstreamProxy.listen(0, '127.0.0.1', resolve))
  t.after(() => upstreamProxy.close())
  const upstreamPort = upstreamProxy.address().port

  let systemLookups = 0
  const bridge = await createProxyBridge({
    allowLoopbackTargets: true,
    getPrefs: () => ({ mode: 'system', url: '', bypass: '' }),
    getEnvProxy: () => null,
    resolveSystemProxy: async () => {
      systemLookups += 1
      return `PROXY 127.0.0.1:${upstreamPort}`
    },
  })
  t.after(() => bridge.close())

  const openTunnel = () => new Promise((resolve, reject) => {
    const parsed = new URL(bridge.proxyUrl)
    const auth = Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')
    const sock = net.connect(Number(parsed.port), '127.0.0.1', () => {
      sock.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`)
    })
    let text = ''
    let sentPing = false
    sock.on('data', (chunk) => {
      text += chunk.toString('utf8')
      if (!sentPing && text.includes('BANNER_FIRST_BYTES\n')) {
        sentPing = true
        sock.write('PING_BODY\n')
      }
      if (text.includes('PING_BODY\n')) {
        sock.destroy()
        resolve(text)
      }
    })
    sock.on('error', reject)
  })

  const [r1, r2] = await Promise.all([openTunnel(), openTunnel()])
  assert.match(r1, /200 Connection Established/)
  assert.match(r1, /BANNER_FIRST_BYTES\nPING_BODY\n/)
  assert.match(r2, /BANNER_FIRST_BYTES\nPING_BODY\n/)
  assert.equal(systemLookups, 1, 'concurrent lookups for same target coalesce and hit 5s TTL cache')
})

test('session-transcript buildSessionRowParts keeps stable committed reference across streaming ticks with suppressedCommittedKeys', async () => {
  const bundled = await build({
    stdin: {
      contents: `
        export { buildSessionRowParts } from './ui/src/session-transcript.js'
        export { emptyLog, applyFrame } from '../ds-bot/src/client/session-log.js'
      `,
      resolveDir: appDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    nodePaths: [`${appDir}/node_modules`],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', 'react-dom/*', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const m = { exports: {} }
  runInNewContext(bundled.outputFiles[0].text, {
    module: m,
    exports: m.exports,
    require: id => (id === '@deepseek-ai/dsh-client-ui-primitives' ? { MarkdownText: () => null } : req(id)),
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    URL, URLSearchParams, TextEncoder, TextDecoder,
  })
  const { buildSessionRowParts, emptyLog, applyFrame } = m.exports

  const events = [
    { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
    { seq: 2, type: 'user/message', time: 1001, data: { turn: 1, content: [{ type: 'text', text: 'Go' }] } },
    { seq: 3, type: 'assistant/message', time: 1002, data: { turn: 1, step: 1, content: [{ type: 'reasoning', text: 'Thinking step 1' }] } },
  ]
  const roster = { bots: [{ id: 'b1', name: 'Main' }], byId: { b1: { id: 'b1', name: 'Main', sessionId: 'b1' } }, rooms: [], roomsById: {}, prefs: {} }
  let log = applyFrame(emptyLog(), { type: 'snapshot', header: { id: 'b1' }, records: events.map(event => ({ event })), hasMore: false }).log
  log = applyFrame(log, { type: 'stream/start', attemptId: 'a1', turn: 1, step: 2, startedAfterSeq: 3 }).log
  log = applyFrame(log, { type: 'stream/chunk', attemptId: 'a1', chunk: { type: 'reasoning-delta', index: 0, text: 'More thought ' } }).log
  const p1 = buildSessionRowParts(log, { roster, sessionId: 'b1' })
  log = applyFrame(log, { type: 'stream/chunk', attemptId: 'a1', chunk: { type: 'reasoning-delta', index: 0, text: 'and more' } }).log
  const p2 = buildSessionRowParts(log, { roster, sessionId: 'b1' })
  assert.equal(p1.committed, p2.committed, 'streaming ticks with unchanged suppressedCommittedKeys must reuse committed array reference')
})
