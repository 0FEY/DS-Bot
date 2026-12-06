import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import discord from '../src/host/im/platforms/discord.js'
import { rawWsServer } from './fake-ws.js'

// In-memory Discord harness: a fake WebSocket class that records every constructor
// URL, greets with an op-10 hello, and can be told to drop, refuse writes or skip
// heartbeat ACKs; plus a fake fetch routed by `METHOD path`, whose routes can hang
// (answerable to the abort signal, exactly like a connection the server accepted
// but never responds to) until the test releases them.
const jsonResponse = (value, status = 200, headers = {}) => new Response(JSON.stringify(value ?? {}), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
})

const until = async (fn, tries = 100) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 30))
  }
  return undefined
}

const sleep = ms => new Promise(done => setTimeout(done, ms))

// A route that never answers on its own: it rejects when the request's abort
// signal fires (recording it did) and resolves once the test releases the gate.
const hanging = () => {
  const state = { aborted: false }
  let open
  const gate = new Promise((resolve) => { open = resolve })
  const fn = init => new Promise((resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) {
      state.aborted = true
      reject(signal.reason)
      return
    }
    // In Node 22, AbortSignal.timeout() uses an unref'd timer, so an in-memory
    // route waiting only on signal abort has no ref'd handle and causes
    // node:test to exit early ("event loop has already resolved"). Hold a
    // bounded ref'd timer until the request aborts or releases.
    const keepalive = signal ? setTimeout(() => {}, 30_000) : null
    let settled = false
    const finish = (cb) => {
      if (settled) return
      settled = true
      if (keepalive !== null) clearTimeout(keepalive)
      signal?.removeEventListener('abort', abort)
      cb()
    }
    const abort = () => finish(() => {
      state.aborted = true
      reject(signal.reason)
    })
    signal?.addEventListener('abort', abort, { once: true })
    void gate.then(value => finish(() => resolve(jsonResponse(value ?? {}))))
  })
  return { fn, state, release: value => open(value ?? {}) }
}

function fixture(t, {
  gatewayUrl = 'wss://gw.fixture',
  routes = {},
  heartbeatInterval = 60_000,
  fetchTimeoutMs,
  failConstruct = () => false,
  onConstruct,
} = {}) {
  const sockets = []
  const attempts = []
  const restLog = []
  const warnings = []
  const throwOnSend = new WeakSet()
  const noAck = new WeakSet()

  class Socket extends EventTarget {
    constructor(url) {
      super()
      attempts.push(url)
      if (failConstruct(url) === true) throw new Error('socket unavailable')
      this.url = url
      this.readyState = 1
      this.sent = []
      this.closeCalls = []
      this.closed = false
      sockets.push(this)
      onConstruct?.(this, sockets.length - 1)
      queueMicrotask(() => {
        if (!this.closed) this.receive({ op: 10, d: { heartbeat_interval: heartbeatInterval } })
      })
    }

    send(data) {
      if (this.closed) return
      if (throwOnSend.has(this)) throw new Error('write broken')
      const packet = JSON.parse(data)
      this.sent.push(packet)
      if (!noAck.has(this) && packet.op === 1) {
        queueMicrotask(() => { if (!this.closed) this.receive({ op: 11, d: null }) })
      }
    }

    emitClose(code, reason) {
      const event = new Event('close')
      event.code = code
      event.reason = reason
      this.dispatchEvent(event)
    }

    close(code, reason) {
      if (this.closed) return
      this.closeCalls.push({ code, reason })
      this.closed = true
      this.readyState = 3
      queueMicrotask(() => this.emitClose(code, reason))
    }

    // The transport drops without a close handshake: only the close event remains.
    lose(code = 1006, reason = 'lost') {
      if (this.closed) return
      this.closed = true
      this.readyState = 3
      this.emitClose(code, reason)
    }

    receive(packet) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(packet) }))
    }
  }

  const fetchImpl = async (url, init) => {
    const path = new URL(String(url)).pathname
    const method = init?.method ?? 'GET'
    let body
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined } catch { body = undefined }
    restLog.push({ method, path, body })
    const route = routes[`${method} ${path}`] ?? routes[path]
    if (typeof route === 'function') return route(init)
    if (route !== undefined) return jsonResponse(route.json, route.status ?? 200, route.headers)
    if (method === 'GET' && path === '/api/v10/gateway/bot') return jsonResponse({ url: gatewayUrl })
    return jsonResponse({ id: '900' })
  }

  const config = { api: 'https://rest.fixture/api/v10', gateway: gatewayUrl }
  if (fetchTimeoutMs !== undefined) config.fetchTimeoutMs = fetchTimeoutMs
  const env = {
    fetch: fetchImpl,
    WebSocket: Socket,
    config,
    log: { warn: (...args) => warnings.push(args.join(' ')) },
  }
  t.after(() => {})
  return { env, sockets, attempts, restLog, warnings, throwOnSend, noAck }
}

// Connects and drives the first socket through the identify handshake up to READY.
const connectReady = async (t, fix, { handlers = {}, readyData } = {}) => {
  const statuses = []
  const messages = []
  const actions = []
  const deliveries = []
  const handle = discord.connect({ token: 'tok' }, fix.env, {
    onStatus: (status) => { statuses.push(status); handlers.onStatus?.(status) },
    onMessage: async (message) => {
      if (handlers.onMessage !== undefined) return handlers.onMessage(message, { messages, deliveries })
      messages.push(message)
      deliveries.push(['message', message.messageId])
    },
    onAction: async (action) => {
      if (handlers.onAction !== undefined) return handlers.onAction(action, { actions, deliveries })
      actions.push(action)
      deliveries.push(['action', action.data])
    },
  })
  t.after(() => handle.stop())
  const socket = await until(() => fix.sockets[0]?.sent.some(packet => packet.op === 2) ? fix.sockets[0] : undefined)
  assert.ok(socket, 'the first socket identifies')
  socket.receive({
    op: 0, t: 'READY', s: 1,
    d: readyData ?? { session_id: 's1', resume_gateway_url: 'wss://resume.discord.example', user: { id: '81', username: 'fakebot' } },
  })
  await until(() => statuses.some(status => status.state === 'ready'))
  return { handle, statuses, messages, actions, deliveries, socket }
}

const guildMessage = (id, channel = 'g1') => ({
  op: 0, t: 'MESSAGE_CREATE', s: Number(id) + 10,
  d: { id, channel_id: channel, guild_id: 'w1', content: `text ${id}`, author: { id: 'u1', username: 'Fei' }, mentions: [] },
})

const directMessage = id => ({
  op: 0, t: 'MESSAGE_CREATE', s: Number(id) + 10,
  d: { id, channel_id: 'dm1', content: `text ${id}`, author: { id: 'u2', username: 'Yan' } },
})

test('a bare resume_gateway_url is dialed back with the version and encoding parameters', async (t) => {
  const fix = fixture(t)
  const { socket, statuses } = await connectReady(t, fix)
  assert.equal(socket.url, 'wss://gw.fixture/?v=10&encoding=json', 'the gateway URL itself is normalized')
  socket.lose()
  const resumed = await until(() => fix.sockets[1])
  assert.ok(resumed, 'a dropped socket reconnects')
  assert.equal(resumed.url, 'wss://resume.discord.example/?v=10&encoding=json', 'the bare resume address gains ?v=10&encoding=json')
  const identify = await until(() => resumed.sent.some(packet => packet.op === 6))
  assert.ok(identify, 'the reconnect resumes the session')
  resumed.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
})

test('a malformed resume_gateway_url is forgotten and the reconnect dials the gateway URL', async (t) => {
  const fix = fixture(t)
  const { socket } = await connectReady(t, fix, {
    readyData: { session_id: 's1', resume_gateway_url: ':::not a url', user: { id: '81', username: 'fakebot' } },
  })
  socket.lose()
  const resumed = await until(() => fix.sockets[1])
  assert.ok(resumed, 'a dropped socket reconnects')
  assert.equal(resumed.url, 'wss://gw.fixture/?v=10&encoding=json', 'an unparsable resume address is never dialed')
  await until(() => resumed.sent.some(packet => packet.op === 6))
  assert.ok(resumed.sent.some(packet => packet.op === 6), 'the session itself is still resumed on the main gateway')
})

test('a WebSocket constructor that throws forgets the resume address and retries instead of stranding the connection', async (t) => {
  let failed = 0
  const fix = fixture(t, {
    failConstruct: (url) => {
      if (!url.includes('resume.discord.example')) return false
      failed += 1
      return true
    },
  })
  const { socket, statuses } = await connectReady(t, fix)
  socket.lose()
  // The first reconnect dials the resume address and the constructor throws: no
  // socket, no close event. Before the fix the connection died here for good.
  await until(() => failed === 1)
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the failure schedules another reconnect instead of stranding the connection')
  assert.equal(recovered.url, 'wss://gw.fixture/?v=10&encoding=json', 'a resume address that cannot be dialed is forgotten')
  assert.ok(fix.attempts.filter(url => url.includes('resume.discord.example')).length === 1, 'the poisoned address is not retried forever')
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
  assert.ok(fix.warnings.some(line => line.includes('could not open a socket')), 'the cause is logged, not swallowed')
})

test('a heartbeat write that throws closes the socket and reconnects instead of crashing the process', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 40 })
  const { socket, statuses } = await connectReady(t, fix)
  await until(() => socket.sent.filter(packet => packet.op === 1).length >= 1)
  fix.throwOnSend.add(socket)
  // The next beat's send() throws. Before the fix that exception escaped the
  // beat timer uncaught and took the process down with it.
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the connection recovers')
  assert.ok(socket.closeCalls.some(call => call.code === 4000 && call.reason === 'Send failed'), 'the broken socket is closed so the close event drives the reconnect')
  assert.equal(fix.sockets.length >= 1 && fix.sockets.at(-1), recovered)
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(status => status.state === 'ready').length === 2)
  // Heartbeats continue on the new socket only; the dead one stays silent.
  const silent = socket.sent.length
  await until(() => recovered.sent.filter(packet => packet.op === 1).length >= 1)
  assert.equal(socket.sent.length, silent, 'a replaced socket never writes again')
})

test('a heartbeat that stays unacknowledged closes the socket, and stop() freezes every timer', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 40 })
  const { handle, socket } = await connectReady(t, fix)
  fix.noAck.add(socket)
  await until(() => socket.closeCalls.some(call => call.code === 4000 && call.reason === 'Heartbeat lost'), 200)
  assert.ok(socket.closeCalls.some(call => call.reason === 'Heartbeat lost'), 'a lost heartbeat closes the socket for the reconnect path')
  const recovered = await until(() => fix.sockets[1], 200)
  assert.ok(recovered, 'the connection recovers')
  await until(() => recovered.sent.filter(packet => packet.op === 1).length >= 1)
  handle.stop()
  const sentOnLive = recovered.sent.length
  const closesOnLive = recovered.closeCalls.length
  await sleep(150)
  assert.equal(recovered.sent.length, sentOnLive, 'no heartbeat fires after stop()')
  assert.equal(recovered.closeCalls.length, closesOnLive, 'no stale timer closes the socket after stop()')
})

test('inbound messages are delivered in socket order even when a channel lookup is slow', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { socket, messages, deliveries } = await connectReady(t, fix)
  socket.receive(guildMessage(1))
  socket.receive(directMessage(2))
  // Message 2 needs nothing but microtasks: without the inbound queue it would
  // reach the core while message 1 is still waiting on its channel's name.
  await sleep(120)
  assert.equal(messages.length, 0, 'the fast message waits behind the slow one')
  lookup.release({ id: 'g1', name: 'general' })
  await until(() => messages.length === 2)
  assert.deepEqual(deliveries, [['message', '1'], ['message', '2']], 'delivery follows socket order')
  assert.equal(messages[0].chat.title, 'general')
})

test('a message whose handler rejects does not stall the messages behind it', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { socket, messages } = await connectReady(t, fix, {
    handlers: {
      onMessage: async (message, { messages: into, deliveries }) => {
        if (message.messageId === '1') throw new Error('core is having a bad day')
        into.push(message)
        deliveries.push(['message', message.messageId])
      },
    },
  })
  socket.receive(guildMessage(1))
  socket.receive(directMessage(2))
  lookup.release({ id: 'g1', name: 'general' })
  await until(() => messages.length === 1)
  assert.equal(messages[0].messageId, '2', 'the next message is delivered even though the first one failed')
  assert.ok(fix.warnings.some(line => line.includes('core is having a bad day')), 'the failure is logged, not swallowed')
})

test('an interaction is ACKed inside its three seconds while the action itself keeps socket order', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { socket, messages, actions, deliveries } = await connectReady(t, fix)
  socket.receive(guildMessage(1))
  socket.receive({
    op: 0, t: 'INTERACTION_CREATE', s: 20,
    d: { type: 3, id: 'i1', token: 'tk', channel_id: 'dm1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } },
  })
  // The ACK must not queue behind message 1's slow lookup: Discord answers an
  // interaction within three seconds, and the message may take far longer.
  const ack = await until(() => fix.restLog.find(call => call.path === '/api/v10/interactions/i1/tk/callback'))
  assert.ok(ack, 'the deferred-update ACK goes out immediately')
  assert.equal(ack.body?.type, 6)
  assert.equal(messages.length, 0, 'the slow message is still pending when the ACK leaves')
  assert.equal(actions.length, 0, 'the action itself waits its turn behind the message')
  lookup.release({ id: 'g1', name: 'general' })
  await until(() => actions.length === 1)
  assert.deepEqual(deliveries, [['message', '1'], ['action', 'q:q1:0']], 'the action keeps socket order behind the message')
})

test('stop() during a pending lookup suppresses delivery and aborts the background read', async (t) => {
  const lookup = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': lookup.fn } })
  const { handle, socket, messages, actions } = await connectReady(t, fix)
  socket.receive(guildMessage(1))
  socket.receive({
    op: 0, t: 'INTERACTION_CREATE', s: 20,
    d: { type: 3, id: 'i1', token: 'tk', channel_id: 'dm1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } },
  })
  await until(() => fix.restLog.some(call => call.path === '/api/v10/interactions/i1/tk/callback'))
  handle.stop()
  lookup.release({ id: 'g1', name: 'general' })
  await sleep(150)
  assert.equal(messages.length, 0, 'a stopped connection delivers no message')
  assert.equal(actions.length, 0, 'a stopped connection delivers no action')
  assert.equal(lookup.state.aborted, true, 'the channel lookup dies with the connection')
})

test('stop() aborts a pending /gateway/bot read and no socket is ever opened', async (t) => {
  const gateway = hanging()
  const fix = fixture(t, { routes: { 'GET /api/v10/gateway/bot': gateway.fn } })
  const handle = discord.connect({ token: 'tok' }, fix.env, { onMessage: () => {}, onAction: () => {}, onStatus: () => {} })
  t.after(() => handle.stop())
  await until(() => fix.restLog.some(call => call.path === '/api/v10/gateway/bot'))
  handle.stop()
  assert.equal(gateway.state.aborted, true, 'the startup read dies with the connection')
  await sleep(400)
  assert.equal(fix.attempts.length, 0, 'no socket is opened after stop()')
})

test('send and edit time out as unknown so the core never double-posts a maybe-delivered reply', async (t) => {
  const posts = hanging()
  const patches = hanging()
  const fix = fixture(t, {
    fetchTimeoutMs: 60,
    routes: {
      'POST /api/v10/channels/ch1/messages': posts.fn,
      'PATCH /api/v10/channels/ch1/messages/55': patches.fn,
    },
  })
  const { handle } = await connectReady(t, fix)
  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }),
    error => error.unknown === true && error.permanent !== true,
  )
  assert.equal(posts.state.aborted, true, 'the stalled POST is aborted by the deadline')
  await assert.rejects(
    () => handle.edit({ key: 'ch1', kind: 'group' }, '55', { text: 'edited', buttons: [] }),
    error => error.unknown === true && error.permanent !== true,
  )
  assert.equal(patches.state.aborted, true, 'the stalled PATCH is aborted by the deadline')
})

test('a plain REST failure keeps its verdict instead of being read as a timeout', async (t) => {
  const fix = fixture(t, {
    routes: { 'POST /api/v10/channels/ch1/messages': { json: { message: 'Missing Access' }, status: 403 } },
  })
  const { handle } = await connectReady(t, fix)
  await assert.rejects(
    () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }),
    error => error.permanent === true && error.unknown === undefined && error.status === 403,
  )
})

test('check() is bounded by the same REST deadline', async (t) => {
  const me = hanging()
  const fix = fixture(t, { fetchTimeoutMs: 60, routes: { 'GET /api/v10/users/@me': me.fn } })
  await assert.rejects(
    () => discord.check({ token: 'tok' }, fix.env),
    error => error?.name === 'TimeoutError' || error?.name === 'AbortError',
  )
})

test('rate-limit hints are finite seconds from the body or the Retry-After header, never NaN', async (t) => {
  const replies = []
  const fix = fixture(t, {
    routes: {
      'POST /api/v10/channels/ch1/messages': () => {
        const reply = replies.shift() ?? {}
        return jsonResponse(reply.json ?? { message: 'rate limited' }, 429, reply.headers)
      },
    },
  })
  const { handle } = await connectReady(t, fix)
  const send = () => handle.send({ key: 'ch1', kind: 'group' }, { text: 'hello' }).then(() => undefined, error => error)

  replies.push({ json: { message: 'rate limited', retry_after: 0.4 } })
  const fractional = await send()
  assert.equal(fractional.retryAfter, 0.4, 'fractional seconds survive')
  assert.equal(fractional.permanent, false, 'a 429 is retryable')

  replies.push({ json: { message: 'rate limited', retry_after: 'abc' } })
  const invalid = await send()
  assert.ok(!('retryAfter' in invalid) || invalid.retryAfter === undefined, 'a non-numeric hint is no hint at all')
  assert.ok(!Number.isNaN(invalid.retryAfter), 'never NaN')

  replies.push({ json: { message: 'rate limited', errors: { retry_after: 1.5 } } })
  const nested = await send()
  assert.equal(nested.retryAfter, 1.5, 'the nested errors shape is read')

  replies.push({ json: { message: 'rate limited' }, headers: { 'retry-after': '3' } })
  const header = await send()
  assert.equal(header.retryAfter, 3, 'the header backs up a body without a hint')

  replies.push({ json: { message: 'rate limited' }, headers: { 'retry-after': new Date(Date.now() + 2000).toUTCString() } })
  const dated = await send()
  assert.ok(dated.retryAfter > 0 && dated.retryAfter <= 2, `an HTTP-date becomes a delta in seconds, got ${dated.retryAfter}`)

  replies.push({ json: { message: 'rate limited', retry_after: 0.25 }, headers: { 'retry-after': '9' } })
  const both = await send()
  assert.equal(both.retryAfter, 0.25, 'the body wins over the header')

  replies.push({ json: { message: 'rate limited', retry_after: -5 } })
  const negative = await send()
  assert.ok(!('retryAfter' in negative) || negative.retryAfter === undefined, 'a negative hint is no hint at all')
})

test('the bot mention is stripped by id even when the bot has no username', async (t) => {
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': { json: { id: 'g1', name: 'general' } } } })
  const { socket, messages } = await connectReady(t, fix, {
    readyData: { session_id: 's1', resume_gateway_url: 'wss://resume.discord.example', user: { id: '81' } },
  })
  socket.receive({
    op: 0, t: 'MESSAGE_CREATE', s: 12,
    d: { id: '1', channel_id: 'g1', guild_id: 'w1', content: '<@!81> ping <@81>', author: { id: 'u1', username: 'Fei' }, mentions: [{ id: '81' }] },
  })
  await until(() => messages.length === 1)
  assert.equal(messages[0].mentioned, true)
  assert.equal(messages[0].text, 'ping', 'both mention spellings are stripped without a username')
})

test('a group interaction is titled by its channel', async (t) => {
  const fix = fixture(t, { routes: { 'GET /api/v10/channels/g1': { json: { id: 'g1', name: 'general' } } } })
  const { socket, actions } = await connectReady(t, fix)
  socket.receive({
    op: 0, t: 'INTERACTION_CREATE', s: 12,
    d: { type: 3, id: 'i1', token: 'tk', channel_id: 'g1', guild_id: 'w1', user: { id: 'u1', username: 'Fei' }, data: { custom_id: 'q:q1:0' }, message: { id: '77' } },
  })
  await until(() => actions.length === 1)
  assert.equal(actions[0].chat.kind, 'group')
  assert.equal(actions[0].chat.title, 'general', 'a group press names its channel like a group message does')
})

test('a blackholed close handshake on heartbeat loss still reconnects', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 20 })
  const { socket, statuses } = await connectReady(t, fix)
  fix.noAck.add(socket)
  // Simulate a half-open TCP blackhole: close() never emits a 'close' event.
  socket.close = (code, reason) => { socket.closeCalls.push({ code, reason }); socket.readyState = 2 }
  assert.ok(await until(() => fix.sockets.length >= 2, 150), 'must reconnect even when close never fires')
  assert.equal(socket.closeCalls[0]?.reason, 'Heartbeat lost')
  assert.ok(statuses.some(s => s.state === 'connecting'))
  // A late 'close' from the dead socket must not trigger a second reconnect.
  const countBefore = fix.sockets.length
  socket.emitClose(1006, 'late')
  await sleep(60)
  assert.equal(fix.sockets.length, countBefore)
})

test('a body-read abort on a non-2xx reply preserves the HTTP status and Retry-After header', async (t) => {
  const aborted429 = () => ({
    ok: false,
    status: 429,
    headers: new Headers({ 'retry-after': '4.5' }),
    json: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
  })
  const fix = fixture(t, { routes: { 'POST /api/v10/channels/c1/messages': aborted429 } })
  const { handle } = await connectReady(t, fix)
  const err = await handle.send({ key: 'c1', kind: 'direct' }, { text: 'hi' }).then(() => null, e => e)
  assert.equal(err?.status, 429)
  assert.equal(err?.retryAfter, 4.5)
  assert.notEqual(err?.unknown, true, 'a 429 is a definitive rejection, never unknown')
  assert.equal(err?.permanent, false)
})

test('blank or boolean retry_after in body falls back to the Retry-After header', async (t) => {
  const replies = [
    { json: { message: 'rate limited', retry_after: '' }, headers: { 'retry-after': '3' } },
    { json: { message: 'rate limited', retry_after: '   ' }, headers: { 'retry-after': '7' } },
    { json: { message: 'rate limited', retry_after: false }, headers: { 'retry-after': '2.5' } },
  ]
  const fix = fixture(t, {
    routes: {
      'POST /api/v10/channels/c1/messages': () => {
        const next = replies.shift()
        return jsonResponse(next.json, 429, next.headers)
      },
    },
  })
  const { handle } = await connectReady(t, fix)
  for (const expected of [3, 7, 2.5]) {
    const err = await handle.send({ key: 'c1', kind: 'direct' }, { text: 'hi' }).then(() => null, e => e)
    assert.equal(err?.retryAfter, expected)
  }
})

test('a socket stuck in CLOSING without a close event is dropped after the bounded grace window and reconnects', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 25 })
  const { socket, statuses } = await connectReady(t, fix)
  const readyIndex = statuses.findIndex(s => s.state === 'ready')
  assert.ok(readyIndex >= 0)
  // Half-open TCP peer: socket moves to CLOSING (readyState 2) and never emits 'close'.
  socket.close = (code, reason) => { socket.closeCalls.push({ code, reason }) }
  socket.readyState = 2
  const recovered = await until(() => fix.sockets[1], 400)
  assert.ok(recovered, 'watchdog must drop the stuck CLOSING socket after the bounded grace window and open a new generation')
  assert.ok(
    socket.closeCalls.some(call => call.code === 4000 && call.reason === 'Heartbeat lost'),
    'dropSocket attempts close(4000, "Heartbeat lost") on the stuck socket',
  )
  assert.ok(
    statuses.slice(readyIndex + 1).some(s => s.state === 'connecting'),
    'connection transitions out of ready to connecting',
  )
  await until(() => recovered.sent.some(packet => packet.op === 6))
  recovered.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  await until(() => statuses.filter(s => s.state === 'ready').length === 2)
  // A late 'close' from the detached socket must not trigger another reconnect (wait past 250 ms retry floor).
  const countBefore = fix.sockets.length
  const attemptsBefore = fix.attempts.length
  socket.emitClose(1006, 'late')
  await sleep(380)
  assert.equal(fix.sockets.length, countBefore)
  assert.equal(fix.attempts.length, attemptsBefore)
})

test('op 10 arriving while the socket is not open drops after bounded grace and reconnects instead of wedging', async (t) => {
  const fix = fixture(t, {
    heartbeatInterval: 25,
    onConstruct: (sock, index) => {
      if (index !== 0) return
      // First socket enters CLOSING before op 10 arrives and never emits 'close'.
      sock.readyState = 2
      sock.close = (code, reason) => { sock.closeCalls.push({ code, reason }) }
    },
  })
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, fix.env, {
    onMessage: () => {},
    onAction: () => {},
    onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())
  const recovered = await until(() => fix.sockets[1], 400)
  assert.ok(recovered, 'op 10 on a non-open socket arms bounded watchdog fallback and opens a new generation')
  assert.equal(fix.sockets[0].sent.length, 0, 'IDENTIFY is not written to the non-open socket')
  assert.ok(
    fix.sockets[0].closeCalls.some(call => call.code === 4000 && call.reason === 'Heartbeat lost'),
    'first socket is closed via dropSocket after bounded grace',
  )
  await until(() => recovered.sent.some(packet => packet.op === 2))
  recovered.receive({
    op: 0, t: 'READY', s: 1,
    d: { session_id: 's1', resume_gateway_url: 'wss://resume.discord.example', user: { id: '81', username: 'fakebot' } },
  })
  await until(() => statuses.some(s => s.state === 'ready'))
})

test('a real WebSocket receiving fatal close 4004 with delayed TCP teardown stays in error even if heartbeat fires while CLOSING (with or without prior ACK)', async () => {
  const wsFrame = (opcode, payload) => {
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
    if (body.length < 126) return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body])
    const hdr = Buffer.alloc(4)
    hdr[0] = 0x80 | opcode
    hdr[1] = 126
    hdr.writeUInt16BE(body.length, 2)
    return Buffer.concat([hdr, body])
  }
  const runCase = async ({ leaveHeartbeatUnacked }) => {
    const openSockets = new Set()
    const timeline = []
    let upgrades = 0
    let observedClosingRead = false
    const server = createServer()
    server.on('upgrade', (req, sock) => {
      upgrades += 1
      openSockets.add(sock)
      sock.on('close', () => openSockets.delete(sock))
      const key = req.headers['sec-websocket-key']
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      sock.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      const interval = leaveHeartbeatUnacked ? 250 : 400
      sock.write(wsFrame(0x1, JSON.stringify({ op: 10, d: { heartbeat_interval: interval } })))
      let frames = 0
      sock.on('data', () => {
        frames += 1
        if (frames === 1) {
          sock.write(wsFrame(0x1, JSON.stringify({
            op: 0, t: 'READY', s: 1,
            d: { session_id: 'real-s1', resume_gateway_url: `ws://127.0.0.1:${server.address().port}`, user: { id: '81', username: 'realbot' } },
          })))
          if (!leaveHeartbeatUnacked) {
            const closePayload = Buffer.alloc(2)
            closePayload.writeUInt16BE(4004, 0)
            setTimeout(() => {
              if (sock.destroyed) return
              timeline.push('server-4004')
              sock.write(wsFrame(0x8, closePayload))
              setTimeout(() => {
                if (!sock.destroyed) {
                  timeline.push('server-fin')
                  sock.end()
                }
              }, 140)
            }, 20)
          }
          return
        }
        // In the unacked-heartbeat case, the 2nd client frame is op:1 heartbeat;
        // do NOT send op:11 ACK, instead send fatal close 4004 with delayed FIN so
        // the 2nd beat fires while heartbeatAcked === false AND readyState === CLOSING.
        if (leaveHeartbeatUnacked && frames === 2) {
          const closePayload = Buffer.alloc(2)
          closePayload.writeUInt16BE(4004, 0)
          setTimeout(() => {
            if (sock.destroyed) return
            timeline.push('server-4004')
            sock.write(wsFrame(0x8, closePayload))
            setTimeout(() => {
              if (!sock.destroyed) {
                timeline.push('server-fin')
                sock.end()
              }
            }, 160)
          }, 180)
        }
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const closeServer = () => new Promise((resolve) => {
      for (const sock of openSockets) sock.destroy()
      server.close(() => resolve())
    })
    const statuses = []
    const origRandom = Math.random
    Math.random = () => (leaveHeartbeatUnacked ? 0.08 : 0.15)
    // Spy on readyState reads on the real Node WebSocket to prove beat() observed CLOSING before FIN.
    const RealWS = globalThis.WebSocket
    class ObservedWebSocket extends RealWS {
      get readyState() {
        const value = super.readyState
        if (value === 2 && !observedClosingRead) {
          observedClosingRead = true
          timeline.push('beat-saw-closing')
        }
        return value
      }
    }
    const env = {
      fetch: async () => ({
        ok: true, status: 200,
        headers: { get: () => null },
        json: async () => ({ url: `ws://127.0.0.1:${port}` }),
        text: async () => JSON.stringify({ url: `ws://127.0.0.1:${port}` }),
      }),
      WebSocket: ObservedWebSocket,
      log: { warn() {} },
      baseUrl: 'https://discord.example/api/v10',
      gatewayUrl: `ws://127.0.0.1:${port}`,
    }
    const handle = discord.connect({ token: 'tok' }, env, {
      onMessage: () => {},
      onAction: () => {},
      onStatus: status => statuses.push(status),
    })
    try {
      await until(() => statuses.some(s => s.state === 'error'), 2500)
      const err = statuses.find(s => s.state === 'error')
      assert.match(err.error, /4004/)
      assert.equal(observedClosingRead, true, `beat() must observe readyState===CLOSING before FIN (timeline=${timeline.join(' -> ')})`)
      assert.ok(
        timeline.indexOf('server-4004') >= 0
          && timeline.indexOf('beat-saw-closing') > timeline.indexOf('server-4004')
          && timeline.indexOf('server-fin') > timeline.indexOf('beat-saw-closing'),
        `expected server-4004 -> beat-saw-closing -> server-fin order, got ${timeline.join(' -> ')}`,
      )
      await sleep(380)
      assert.equal(upgrades, 1, 'fatal close 4004 must never trigger a reconnect')
      assert.equal(statuses.at(-1)?.state, 'error')
    } finally {
      Math.random = origRandom
      await handle.stop()
      await closeServer()
    }
  }
  await runCase({ leaveHeartbeatUnacked: false })
  await runCase({ leaveHeartbeatUnacked: true })
})

test('a fatal close detaches the socket and ignores late op 7/9/dispatch messages', async (t) => {
  const fix = fixture(t, { heartbeatInterval: 25 })
  const { socket, statuses, messages } = await connectReady(t, fix)
  socket.lose(4004, 'Authentication failed')
  await until(() => statuses.some(s => s.state === 'error'))
  const errorIndex = statuses.findIndex(s => s.state === 'error')
  assert.match(statuses[errorIndex].error, /4004/)
  const sentBefore = socket.sent.length
  // Late packets arriving on the fatally closed socket must not resurrect the connection.
  socket.receive({ op: 7, d: null })
  socket.receive({ op: 9, d: true })
  socket.receive({ op: 9, d: false })
  socket.receive({ op: 10, d: { heartbeat_interval: 20 } })
  socket.receive({ op: 0, t: 'RESUMED', s: 9, d: {} })
  socket.receive(directMessage(99))
  await sleep(400)
  assert.equal(fix.sockets.length, 1, 'no reconnect socket is opened after a fatal close')
  assert.equal(fix.attempts.length, 1, 'zero reconnect attempts after a fatal close')
  assert.equal(statuses.length, errorIndex + 1, 'status stays in error with no further transitions')
  assert.equal(statuses.at(-1)?.state, 'error')
  assert.equal(socket.closeCalls.length, 0, 'late op 7/9 never invokes dropSocket on the detached socket')
  assert.equal(socket.sent.length, sentBefore, 'no heartbeats or identify frames fire after fatal close')
  assert.equal(messages.length, 0, 'late dispatch packets are ignored after fatal close')
})

// ---- real TCP blackhole tests ----------------------------------------------
// These run the production socket class (`ws`, chosen automatically because no
// fake WebSocket is injected) against a real loopback peer that blackholes
// close frames. The server-side `closed` flag proves the client reclaimed the
// TCP transport instead of leaking it in CLOSING forever; undici's WebSocket,
// which the host passes in without this fix, has no terminate() and leaks.

const rawDiscordEnv = (port, extraConfig = {}) => ({
  fetch: async () => ({
    ok: true, status: 200,
    headers: { get: () => null },
    json: async () => ({ url: `ws://127.0.0.1:${port}` }),
    text: async () => JSON.stringify({ url: `ws://127.0.0.1:${port}` }),
  }),
  config: Object.keys(extraConfig).length > 0 ? extraConfig : undefined,
  log: { warn() {} },
})

const discordHello = (interval = 150) => JSON.stringify({ op: 10, d: { heartbeat_interval: interval } })
const discordReady = () => JSON.stringify({
  op: 0, t: 'READY', s: 1,
  d: { session_id: 'raw-s1', resume_gateway_url: 'ws://127.0.0.1:1', user: { id: '81', username: 'realbot' } },
})
// Script for a healthy gateway connection: hello, READY on identify, RESUMED on
// resume, heartbeat ACKs. Used for every connection after the blackholed one.
const healthyGateway = (conn) => {
  conn.send(discordHello())
  conn.onFrame = ({ payload }) => {
    const packet = JSON.parse(payload)
    if (packet.op === 2) conn.send(discordReady())
    if (packet.op === 6) conn.send(JSON.stringify({ op: 0, t: 'RESUMED', s: 9, d: {} }))
    if (packet.op === 1) conn.send(JSON.stringify({ op: 11, d: null }))
  }
}

test('a blackholed gateway reclaims the dead TCP socket and reconnects (production ws path)', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello())
      if (conn.index !== 0) healthyGateway(conn)
      // Connection 0 blackholes after the hello: no identify reply, no heartbeat
      // ACKs, and the close frame is read but never answered.
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.ok(first, 'the first connection reached the gateway')
  assert.equal(await until(() => first.closeReceived, 150), true, 'the watchdog close() reached the blackholed peer')
  assert.equal(await until(() => first.closed, 150), true, 'the blackholed TCP socket is reclaimed instead of leaked')
  assert.equal(
    await until(() => server.connections.length >= 2 && statuses.filter(s => s.state === 'ready').length >= 1, 150),
    true, 'the bot reconnects on a fresh socket and reaches ready',
  )
  assert.equal(server.connections.length, 2, 'exactly one replacement socket — no reconnect storm')
  await sleep(400)
  assert.equal(server.connections.length, 2, 'the dead socket never resurrects a second reconnect')
})

test('a blackholed upgrade before hello times out, reclaims the socket and recovers', async (t) => {
  const server = await rawWsServer({
    hangUpgrade: index => index === 0,
    script(conn) { healthyGateway(conn) },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port, { socketTimeoutMs: 150 }), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.ok(first, 'the first connection reached TCP')
  assert.equal(await until(() => first.closed, 150), true, 'the stalled handshake is reclaimed instead of stranded forever')
  assert.equal(
    await until(() => server.connections.length >= 2 && statuses.some(s => s.state === 'ready'), 150),
    true, 'the retry completes the upgrade and identifies',
  )
})

test('an upgrade that completes but never delivers hello times out and recovers', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      if (conn.index !== 0) healthyGateway(conn)
      // Connection 0 finishes the upgrade and then never speaks: no op 10 at all.
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port, { socketTimeoutMs: 150 }), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  const first = await until(() => server.connections[0])
  assert.equal(await until(() => first.upgraded, 40), true, 'the upgrade itself completed')
  assert.equal(await until(() => first.closed, 150), true, 'the hello-less socket is reclaimed')
  assert.equal(
    await until(() => server.connections.length >= 2 && statuses.some(s => s.state === 'ready'), 150),
    true, 'the retry receives a hello and reaches ready',
  )
})

test('a fatal 4004 close frame with blackholed FIN still reaches error on the production ws path', async (t) => {
  const server = await rawWsServer({
    script(conn) {
      conn.send(discordHello(150))
      if (conn.index !== 0) { healthyGateway(conn); return }
      conn.onFrame = ({ payload }) => {
        const packet = JSON.parse(payload)
        if (packet.op === 2) {
          conn.send(discordReady())
          // The gateway refuses the session fatally, then the TCP peer blackholes:
          // no close handshake answer, no FIN. The close frame itself did arrive,
          // so 4004 must survive the bounded terminate() the watchdog needs to
          // reclaim the transport — ws fires 'close' with the frame's real code.
          setTimeout(() => {
            if (conn.tcp.destroyed) return
            conn.sendClose(4004)
            conn.onFrame = () => {}
          }, 30)
          conn.onFrame = () => {}
        }
      }
    },
  })
  t.after(() => server.close())
  const port = server.server.address().port
  const statuses = []
  const handle = discord.connect({ token: 'tok' }, rawDiscordEnv(port), {
    onMessage: () => {}, onAction: () => {}, onStatus: status => statuses.push(status),
  })
  t.after(() => handle.stop())

  assert.equal(await until(() => statuses.some(s => s.state === 'ready'), 100), true, 'the session is ready before the fatal close')
  const error = await until(() => statuses.find(s => s.state === 'error'), 200)
  assert.ok(error, 'the fatal close code survives even though the FIN never comes')
  assert.match(error.error, /4004/)
  const first = server.connections[0]
  assert.equal(await until(() => first.closed, 100), true, 'the fatally closed socket is still reclaimed')
  await sleep(500)
  assert.equal(server.connections.length, 1, 'a fatal close never reconnects, even through the watchdog')
  assert.equal(statuses.at(-1)?.state, 'error')
})
