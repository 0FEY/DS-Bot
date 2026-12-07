import assert from 'node:assert/strict'
import { request } from 'node:http'
import { test } from 'node:test'
import { DEFAULT_BODY_TIMEOUT_MS, DEFAULT_MAX_BODY_BYTES, LoopbackMcp } from '../src/host/local-agents/mcp.js'

// Bounded request bodies on the loopback MCP server: one JSON-RPC POST may
// carry large tool arguments, but an unbounded body must never grow until the
// host runs out of memory, and a stalled or trickling body must not hold a
// request open forever. Bytes are counted on the wire (UTF-8), not in UTF-16
// string length. A failed read still gets a real JSON-RPC answer on the wire
// (413/408), and a client that vanishes mid-body must not take the host down
// or break the next request.

const CAP = 2048
const TIMEOUT = 300

function openPost(mcp, { headers = {}, path = '/mcp' } = {}) {
  const url = new URL(mcp.url)
  const req = request({
    hostname: url.hostname,
    port: url.port,
    path,
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}`, ...headers },
  })
  const received = new Promise((resolve, reject) => {
    let responded = false
    req.on('response', (res) => {
      responded = true
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }))
    })
    // A client writing to a connection the server has already answered and
    // drained can still see a reset; that is the client side of a finished
    // exchange, not a server failure, so only pre-response errors reject.
    req.on('error', (error) => { if (!responded) reject(error) })
  })
  return { req, received }
}

function postJson(mcp, message, { headers = {} } = {}) {
  const { req, received } = openPost(mcp, { headers })
  req.end(JSON.stringify(message))
  return received
}

// Chunked transfer encoding carries no Content-Length, so these bodies exercise
// the streaming byte count rather than the header fast path.
function postChunked(mcp, body) {
  const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
  req.end(body)
  return received
}

// Pads the padding field of an initialize message so the serialized body is
// exactly `targetBytes` UTF-8 bytes. Mostly 3-byte characters, so the UTF-16
// length stays far below the byte length: a reader measuring string length
// instead of bytes misjudges every one of these bodies.
function initializeBodyOfBytes(targetBytes) {
  const build = padding => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' }, padding } })
  let padding = ''
  while (Buffer.byteLength(build(padding), 'utf8') < targetBytes - 3) padding += '€'
  while (Buffer.byteLength(build(padding), 'utf8') < targetBytes) padding += 'x'
  const body = build(padding)
  assert.equal(Buffer.byteLength(body, 'utf8'), targetBytes, 'padding must hit the exact byte target')
  assert.ok(body.length < targetBytes, 'the UTF-16 length must stay below the byte length for this test to mean anything')
  return body
}

async function withServer(run, { onCall, ...mcpOptions } = {}) {
  const mcp = new LoopbackMcp(
    () => [{ name: 'note_bot', description: 'd', parameters: { type: 'object', properties: {} } }],
    onCall ?? (async () => ({ text: 'done' })),
    { maxBodyBytes: CAP, bodyTimeoutMs: TIMEOUT, ...mcpOptions },
  )
  await mcp.listen()
  try {
    await run(mcp)
  } finally {
    mcp.close()
  }
}

test('loopback MCP body cap: defaults exist and constructor validation falls back to them', async () => {
  assert.equal(DEFAULT_MAX_BODY_BYTES, 16 * 1024 * 1024)
  assert.equal(DEFAULT_BODY_TIMEOUT_MS, 30_000)
  const plain = new LoopbackMcp(() => [], async () => ({ text: 'ok' }))
  assert.equal(plain.maxBodyBytes, DEFAULT_MAX_BODY_BYTES)
  assert.equal(plain.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS)
  for (const invalid of [0, -5, 1.5, Number.NaN, '2048', undefined]) {
    const mcp = new LoopbackMcp(() => [], async () => ({ text: 'ok' }), { maxBodyBytes: invalid, bodyTimeoutMs: invalid })
    assert.equal(mcp.maxBodyBytes, DEFAULT_MAX_BODY_BYTES, `maxBodyBytes ${invalid}`)
    assert.equal(mcp.bodyTimeoutMs, DEFAULT_BODY_TIMEOUT_MS, `bodyTimeoutMs ${invalid}`)
  }
  const custom = new LoopbackMcp(() => [], async () => ({ text: 'ok' }), { maxBodyBytes: 100, bodyTimeoutMs: 50 })
  assert.equal(custom.maxBodyBytes, 100)
  assert.equal(custom.bodyTimeoutMs, 50)
})

test('loopback MCP body cap: initialize, tools/list and tools/call within the limit work normally', async () => {
  await withServer(async (mcp) => {
    const init = await postJson(mcp, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    assert.equal(init.status, 200)
    assert.equal(JSON.parse(init.body).result.serverInfo.name, 'ds-bot')

    const list = await postJson(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    assert.equal(list.status, 200)
    assert.ok(JSON.parse(list.body).result.tools.some(tool => tool.name === 'note_bot'))

    // tools/call answers on a streamable HTTP SSE body.
    const call = await postJson(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'note_bot', arguments: {} } })
    assert.equal(call.status, 200)
    assert.match(call.headers['content-type'], /text\/event-stream/)
    const frame = call.body.split('\n\n').find(part => part.includes('"result"'))
    assert.ok(frame, 'an SSE data frame carries the tool result')
    const result = JSON.parse(frame.replace(/^data: /, ''))
    assert.equal(result.result.content[0].text, 'done:note_bot')
    assert.equal(result.result.isError, false)
  }, { onCall: async ({ name }) => ({ text: `done:${name}` }) })
})

test('loopback MCP body cap: exactly maxBodyBytes succeeds and maxBodyBytes + 1 is a 413, counted in UTF-8 bytes', async () => {
  await withServer(async (mcp) => {
    // Chunked both ways: the streaming count, not the Content-Length fast
    // path, decides these.
    const exact = await postChunked(mcp, initializeBodyOfBytes(CAP))
    assert.equal(exact.status, 200, 'exactly maxBodyBytes must pass')
    assert.equal(JSON.parse(exact.body).id, 1)

    const over = await postChunked(mcp, initializeBodyOfBytes(CAP + 1))
    assert.equal(over.status, 413, 'one byte over the cap must fail')
    assert.deepEqual(JSON.parse(over.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
  })
})

test('loopback MCP body cap: multi-byte characters cannot smuggle bytes past the cap through UTF-16 length', async () => {
  await withServer(async (mcp) => {
    // 1024 times 'é' is 2048 UTF-8 bytes but only 1024 UTF-16 units; with the
    // JSON frame the body is 2118 bytes (over the 2048 cap) while its string
    // length stays far below it. A reader measuring .length would accept it.
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { padding: 'é'.repeat(1024) } })
    assert.ok(Buffer.byteLength(body, 'utf8') > CAP)
    assert.ok(body.length < CAP)
    const res = await postChunked(mcp, body)
    assert.equal(res.status, 413)
  })
})

test('loopback MCP body cap: an oversized Content-Length fails fast with a 413 before the body is read', async () => {
  await withServer(async (mcp) => {
    const { req, received } = openPost(mcp, { headers: { 'content-length': String(CAP + 1) } })
    // Only the first bytes of the body are ever written, and the request is
    // never ended: the answer can only arrive because the server rejected the
    // declared length up front instead of reading.
    req.write('{"jsonrpc":"2.0"')
    const res = await received
    assert.equal(res.status, 413)
    assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
    req.destroy()
  })
})

test('loopback MCP body cap: a chunked body over the limit is rejected mid-stream with a 413', async () => {
  await withServer(async (mcp) => {
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    // One write already over the cap, and the request is never ended: the 413
    // must come from the streaming byte count while the body is still open,
    // which also proves the server does not buffer unboundedly first.
    req.write('x'.repeat(CAP + 256))
    const res = await received
    assert.equal(res.status, 413)
    assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body too large' } })
    req.destroy()
  })
})

test('loopback MCP body cap: a stalled body times out with a 408', async () => {
  await withServer(async (mcp) => {
    const started = Date.now()
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    req.write('{"jsonrpc":"2.0"')
    // The body never continues and the request never ends.
    const res = await received
    const elapsed = Date.now() - started
    assert.equal(res.status, 408)
    assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body timeout' } })
    assert.ok(elapsed < TIMEOUT + 2000, `the answer arrives near the deadline, not never (took ${elapsed} ms)`)
    req.destroy()
  })
})

test('loopback MCP body cap: trickling bytes cannot extend the total read deadline (slowloris)', async () => {
  await withServer(async (mcp) => {
    const started = Date.now()
    const { req, received } = openPost(mcp, { headers: { 'transfer-encoding': 'chunked' } })
    req.write('{"jsonrpc":"2.0"')
    // One byte every 40 ms: with a 300 ms deadline the body keeps receiving
    // data right up to the timeout, so only a total deadline — not an idle
    // timeout — can end it.
    const trickle = setInterval(() => {
      if (!req.destroyed) req.write('x')
    }, 40)
    const res = await received
    clearInterval(trickle)
    const elapsed = Date.now() - started
    assert.equal(res.status, 408)
    assert.deepEqual(JSON.parse(res.body), { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'request body timeout' } })
    assert.ok(elapsed < 1500, `a continuously trickling body must still hit the total deadline (took ${elapsed} ms)`)
    req.destroy()
  })
})

test('loopback MCP body cap: a client destroying its socket mid-body leaves the server healthy', async () => {
  const rejections = []
  const onUnhandled = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    await withServer(async (mcp) => {
      const { req, received } = openPost(mcp, { headers: { 'content-length': String(CAP * 4) } })
      // The client side of a destroyed socket errors; that is the point of the
      // scenario, not a failure, so the promise is consumed here.
      received.catch(() => {})
      req.write('{"jsonrpc":"2.0","id":1')
      // Let the server receive the headers and start reading the body before
      // the client vanishes, so the read is genuinely mid-flight.
      await new Promise(resolve => setTimeout(resolve, 100))
      req.destroy()
      // Give the server time to observe the reset and settle the read.
      await new Promise(resolve => setTimeout(resolve, TIMEOUT + 200))
      const health = await postJson(mcp, { jsonrpc: '2.0', id: 9, method: 'initialize', params: {} })
      assert.equal(health.status, 200, 'the server keeps answering after a client vanished mid-body')
      assert.equal(JSON.parse(health.body).id, 9)
    })
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(rejections, [], 'no unhandled rejection may escape the server')
})

test('loopback MCP body cap: transport guards and auth still answer before the body is read', async () => {
  await withServer(async (mcp) => {
    const oversized = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { padding: 'x'.repeat(CAP * 2) } }
    assert.ok(Buffer.byteLength(JSON.stringify(oversized), 'utf8') > CAP)
    // No token at all: 401, not 413 — an unauthenticated client must not even
    // probe the body limit.
    const unauthenticated = await postJson(mcp, oversized, { headers: { authorization: '' } })
    assert.equal(unauthenticated.status, 401)
    // A rebound Host header: 403 before auth and before the body limit.
    const rebind = await postJson(mcp, oversized, { headers: { host: 'attacker.example' } })
    assert.equal(rebind.status, 403)
  })
})
