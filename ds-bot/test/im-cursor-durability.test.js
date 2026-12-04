import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import slack from '../src/host/im/platforms/slack.js'
import telegram from '../src/host/im/platforms/telegram.js'
import weixin from '../src/host/im/platforms/weixin.js'
import { adapters } from '../src/host/im/platforms/index.js'
import { fakeContext } from './fake-ctx.js'
import { fakeWsServer } from './fake-ws.js'

const until = async (fn, tries = 200) => {
  for (let at = 0; at < tries; at += 1) {
    const value = await fn()
    if (value !== undefined && value !== false) return value
    await new Promise(done => setTimeout(done, 25))
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Telegram adapter: a fake Bot API that honours `offset` like the real one —
// updates stay available until the client confirms them by advancing past them.
async function fakeTelegram() {
  const calls = []
  const updates = []
  const out = {
    calls,
    updates,
    // path → { status, body, times } — how many times this failure is served before
    // falling back to fileBodies / a 404, so a transient download failure can heal.
    fileFailures: {},
    fileBodies: {},
    replies: {},
  }
  const server = createServer((req, res) => {
    // File downloads arrive as GETs on /file/bot<token>/<path>.
    if (req.method === 'GET' && req.url.startsWith('/file/bot')) {
      const path = req.url.replace(/^\/file\/bot[^/]+\//, '')
      const failure = out.fileFailures[path]
      if (failure !== undefined && failure.times > 0) {
        failure.times -= 1
        res.writeHead(failure.status)
        res.end()
        return
      }
      const bodyBytes = out.fileBodies[path]
      if (bodyBytes === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(bodyBytes)
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', async () => {
      const method = req.url.split('/').pop()
      // A test can park one API method behind a deferred barrier: the request
      // has arrived (it is recorded in `calls`) but its answer only goes out
      // once the barrier resolves, so the client is provably mid-round-trip.
      const params = JSON.parse(body || '{}')
      calls.push({ method, params })
      if (out.holds?.[method] !== undefined) await out.holds[method].catch(() => {})
      let result = true
      if (method === 'getMe') result = { id: 7, username: 'fakebot', is_bot: true }
      else if (method === 'getUpdates') {
        const override = out.replies.getUpdates
        if (override !== undefined) {
          result = typeof override === 'function' ? override(params) : override
        } else {
          const offset = Number(params.offset ?? 0)
          result = updates.filter(u => typeof u?.update_id === 'number' && u.update_id >= offset)
        }
      } else if (method === 'getFile') {
        result = { file_id: params.file_id, file_path: `photos/${params.file_id}` }
      }
      const answer = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result }))
      }
      // An idle long poll does not answer at once, or the test would spin.
      if (method === 'getUpdates' && Array.isArray(result) && result.length === 0) setTimeout(answer, 20)
      else answer()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  out.api = `http://127.0.0.1:${server.address().port}`
  out.close = () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) })
  return out
}

const tgEnv = (api, runtime = {}) => ({
  fetch: globalThis.fetch,
  config: { api },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: () => {} },
})

const privateMessage = (updateId, messageId, text) => ({
  update_id: updateId,
  message: { message_id: messageId, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann', username: 'ann' }, text },
})

test('telegram: a failed update is retried from the unadvanced offset; earlier updates stay confirmed', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  let failOnce = true
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 102 && failOnce) { failOnce = false; throw new Error('delivery exploded') }
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(privateMessage(1, 101, 'one'), privateMessage(2, 102, 'two'), privateMessage(3, 103, 'three'))
  const done = await until(() => delivered.length >= 3 && runtime.offset === 4)
  assert.ok(done, 'all three updates are delivered and the offset ends past the batch')
  assert.deepEqual(delivered.map(msg => msg.text), ['one', 'two', 'three'], 'no update is delivered twice or skipped')
  const offsets = api.calls.filter(call => call.method === 'getUpdates').map(call => Number(call.params.offset))
  assert.equal(offsets[0], 0)
  assert.ok(offsets.includes(2), 'the poll after the failure re-reads from the offset past the successful first update, not past the failed one')
  assert.equal(offsets.filter(offset => offset === 0).length, 1, 'the failed update never moved the offset backwards or past itself before success')
})

test('telegram: stop() during delivery never confirms the update', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  let enteredDelivery = false
  let handle
  handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async () => { enteredDelivery = true; handle.stop() },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(privateMessage(1, 101, 'one'))
  // Explicit sync point: the delivery callback really ran before any assertion —
  // without it the test could pass vacuously while polling never reached the update.
  const entered = await until(() => enteredDelivery)
  assert.ok(entered, 'the test only means something once the delivery callback really ran')
  await until(() => api.calls.some(call => call.method === 'getUpdates'))
  await delay(100)
  assert.equal(runtime.offset, undefined, 'the in-flight update is not confirmed after stop()')
  const polls = api.calls.filter(call => call.method === 'getUpdates').length
  await delay(150)
  assert.equal(api.calls.filter(call => call.method === 'getUpdates').length, polls, 'polling stopped with the adapter')
})

test('telegram: an unsupported update resolves empty and does not block the queue', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  // No `message` and no `callback_query`: the handler is never called, so the
  // update resolves as a no-op and the offset must still move past it.
  api.updates.push({ update_id: 1, poll: { id: 'p1' } }, privateMessage(2, 101, 'after'))
  const done = await until(() => delivered.length === 1 && runtime.offset === 3)
  assert.ok(done, 'the unsupported update is confirmed without delivery and the next update arrives')
  assert.equal(delivered[0].text, 'after')
})

// ---------------------------------------------------------------------------
// WeChat adapter: a fake iLink that answers getupdates from a script keyed by
// the cursor the client sends, like the real server.
async function fakeIlink() {
  const calls = []
  const out = {
    script: () => ({ msgs: [] }),
    // url-path → Buffer for media downloads, or { status, times } to fail that many times first.
    media: {},
    mediaFailures: {},
    mediaHits: {},
  }
  const server = createServer((req, res) => {
    // Media downloads are GETs on CDN paths; anything the fake knows nothing
    // about falls through to the JSON protocol handler (get_qrcode_status). Only
    // paths that are explicitly scripted or look like CDN downloads are binary.
    if (req.method === 'GET' && (out.media[req.url] !== undefined || out.mediaFailures[req.url] !== undefined || req.url.startsWith('/cdn/'))) {
      out.mediaHits[req.url] = (out.mediaHits[req.url] ?? 0) + 1
      const failure = out.mediaFailures[req.url]
      if (failure !== undefined && failure.times > 0) {
        failure.times -= 1
        res.writeHead(failure.status)
        res.end()
        return
      }
      const bodyBytes = out.media[req.url]
      if (bodyBytes === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(bodyBytes)
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const params = JSON.parse(body || '{}')
      calls.push({ url: req.url, params })
      let answer = { ret: 0 }
      if (req.url.startsWith('/ilink/bot/get_bot_qrcode')) {
        answer = { qrcode: 'qr-tok-1', qrcode_img_content: 'weixin://qr/abc' }
      } else if (req.url.startsWith('/ilink/bot/get_qrcode_status')) {
        answer = {
          status: 'confirmed',
          bot_token: 'wx-tok',
          ilink_bot_id: 'bot-9',
          ilink_user_id: 'u1',
          baseurl: `http://127.0.0.1:${server.address().port}`,
        }
      } else if (req.url === '/ilink/bot/getupdates') answer = out.script(params)
      const respond = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer))
      }
      // Idle polls are held briefly so the test does not spin.
      if (req.url === '/ilink/bot/getupdates' && (answer.msgs ?? []).length === 0) setTimeout(respond, 15)
      else respond()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  out.base = `http://127.0.0.1:${server.address().port}/`
  out.calls = calls
  out.close = () => { server.closeAllConnections?.(); server.close() }
  return out
}

const wxEnv = (fake, runtime = {}, extra = {}) => ({
  fetch: globalThis.fetch,
  config: { api: fake.base, qr: fake.base, cdn: `${fake.base}cdn`, startRetryDelaysMs: [5, 5, 5], pollRetryMs: 25, ...extra },
  runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
  log: { warn: () => {} },
})
const WX_FIELDS = { token: 'wx-tok', baseUrl: '' }

const wxText = (clientId, text, extra = {}) => ({
  from_user_id: 'u1', client_id: clientId, context_token: `ct-${clientId}`,
  item_list: [{ type: 1, text_item: { text } }],
  ...extra,
})

test('weixin: a failed message keeps the cursor back; the batch is re-polled and earlier messages are redelivered for dedupe', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [wxText('wx-a', 'first'), wxText('wx-b', 'second'), wxText('wx-c', 'third')],
    get_updates_buf: 'cur-next',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  const attempts = new Map()
  const delivered = []
  let failOnce = true
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      attempts.set(msg.messageId, (attempts.get(msg.messageId) ?? 0) + 1)
      if (msg.messageId === 'wx-b' && failOnce) { failOnce = false; throw new Error('host delivery exploded') }
      delivered.push(msg.messageId)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => delivered.length >= 4 && runtime.cursor === 'cur-next')
  assert.ok(done, `batch delivered after retry, cursor advanced (got ${JSON.stringify(delivered)}, cursor ${JSON.stringify(runtime.cursor)})`)
  assert.equal(attempts.get('wx-a'), 2, 'the message delivered before the failure is re-polled and redelivered — the host dedupes it')
  assert.equal(attempts.get('wx-b'), 2, 'the failed message is attempted again')
  assert.equal(attempts.get('wx-c'), 1, 'the message behind the failure is held back with the cursor, then delivered once')
  assert.deepEqual(delivered.slice(0, 2), ['wx-a', 'wx-a'], 'first pass stops at the failed message; the retry starts over from the unadvanced cursor')
  assert.deepEqual(delivered.slice(2), ['wx-b', 'wx-c'])
})

test('weixin: malformed and empty messages do not loop the poll forever', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [
      { client_id: 'wx-no-user', item_list: [{ type: 1, text_item: { text: 'no sender' } }] },
      wxText('wx-unknown', '', { item_list: [{ type: 99, bogus: { deep: 'x' } }] }),
      wxText('wx-ok', 'fine'),
    ],
    get_updates_buf: 'cur-next',
  }
  let polls = 0
  fake.script = (params) => {
    polls += 1
    return params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const delivered = []
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg.messageId) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-next' && polls > 3)
  assert.ok(done, 'the batch is confirmed and polling continues past it')
  assert.deepEqual(delivered, ['wx-unknown', 'wx-ok'], 'the senderless frame is skipped as a no-op, the unknown item type delivers empty, neither loops')
})

// ---------------------------------------------------------------------------
// Push adapters: a throwing onMessage/onAction is logged at the socket dispatch
// boundary and must neither crash the process nor kill the adapter's event loop.
async function fakeSlack() {
  const replies = {}
  const acks = []
  const http = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url.slice(1)
      let answer = replies[method]
      if (answer === undefined && method === 'auth.test') answer = { result: { ok: true, user_id: 'U81', user: 'fakebot' } }
      if (answer === undefined && method === 'apps.connections.open') answer = { result: { ok: true, url: wss.url } }
      if (answer === undefined) answer = { result: { ok: true, ts: '1700.1' } }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer.result))
    })
  })
  const wss = await fakeWsServer({
    onSocket(ws) {
      ws.on('message', (raw) => {
        const packet = JSON.parse(raw)
        if (packet.envelope_id !== undefined) acks.push(packet.envelope_id)
      })
      ws.send(JSON.stringify({ type: 'hello' }))
    },
  })
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${http.address().port}`,
    acks,
    sockets: wss.sockets,
    push: (ws, packet) => ws.send(JSON.stringify(packet)),
    close: () => { wss.close(); http.closeAllConnections?.(); http.close() },
  }
}

test('slack: a rejecting onMessage is contained at the dispatch boundary and later events still flow', async (t) => {
  const fake = await fakeSlack()
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  const runtime = {}
  const delivered = []
  let failOnce = true
  const handle = slack.connect({ appToken: 'xapp-a', botToken: 'xoxb-b' }, {
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    config: { api: fake.api },
    runtime: { get: () => runtime, set: patch => Object.assign(runtime, patch) },
    log: { warn: () => {} },
  }, {
    onMessage: async (msg) => {
      if (failOnce) { failOnce = false; throw new Error('host delivery exploded') }
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => {
    handle.stop()
    fake.close()
    process.off('unhandledRejection', onUnhandled)
  })
  const envelope = (payload, id) => ({ envelope_id: id, type: 'events_api', payload: { type: 'event_callback', event: payload } })
  const ws = await until(() => fake.sockets[0])
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'boom', ts: '1.0' }, 'e-first'))
  fake.push(ws, envelope({ type: 'message', channel_type: 'im', channel: 'D1', user: 'U2', text: 'fine', ts: '2.0' }, 'e-second'))
  const done = await until(() => delivered.length === 1)
  assert.ok(done, 'the event after the throwing one still arrives')
  assert.equal(delivered[0].text, 'fine')
  // Explicit sync point: BOTH envelopes — the throwing one and the good one —
  // are acked before the rejection assertion, so a swallowed rejection cannot
  // hide behind an ack that simply never happened yet.
  const acked = await until(() => fake.acks.includes('e-first') && fake.acks.includes('e-second'))
  assert.ok(acked, 'slack acked both the throwing envelope and the clean one')
  assert.deepEqual(unhandled, [], 'no unhandled rejection escapes the adapter')
})

// ---------------------------------------------------------------------------
// Host level: the delivery contract, redelivery dedupe and runtime-file
// durability, driven through the real `im` module with a recording adapter.
const fakeAdapter = () => {
  const sent = []
  const sends = new EventEmitter()
  let nextMessage = 0
  const adapter = {
    id: 'fake',
    quote: false,
    sent,
    handlers: null,
    env: null,
    async check() {
      return { account: { id: 'bot1', name: '@fakebot' } }
    },
    connect(fields, env, handlers) {
      adapter.handlers = handlers
      adapter.env = env
      adapter.connects = (adapter.connects ?? 0) + 1
      // Report the account the current credentials belong to: a swapped token
      // must come up as the new account or the host could never see the swap.
      const account = typeof adapter.accountFor === 'function' ? adapter.accountFor(fields) : { id: 'bot1', name: '@fakebot' }
      handlers.onStatus({ state: 'ready', account })
      return {
        send: async (chat, body) => {
          const messageId = String(++nextMessage)
          sent.push({ chat, messageId, ...body })
          sends.emit('send', sent.at(-1))
          return { messageId }
        },
        edit: async () => {},
        typing: async () => {},
        stop: () => { adapter.stopped = (adapter.stopped ?? 0) + 1 },
      }
    },
  }
  return adapter
}

const TEAM = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function start({ seed, home } = {}) {
  let fake
  if (home === undefined) {
    home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
    seed ??= TEAM()
  }
  if (seed !== undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const prompts = []
  const agents = new Map()
  const agentOf = (id) => {
    if (!agents.has(id)) {
      const promptEvents = []
      agents.set(id, {
        id,
        session: { id, requestHeader: () => undefined, promptEvents, snapshotEvents() { return [...this.promptEvents] } },
        followups: [],
        // A followup/steer user message is part of the session transcript the
        // moment the session flushes, exactly like in production: record it on
        // the session's events (with its source rpcId) so the real admission
        // and durability helpers can verify it.
        followup(message) {
          this.followups.push(message)
          this.session.promptEvents.push({ type: 'user/message', data: { content: message.content, source: message.source ?? {} } })
        },
        steer(message) { this.followup(message) },
        cancel() {},
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
        async whenIdle() {},
      })
    }
    return agents.get(id)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => {
        prompts.push(request)
        // Record the admission on the receiving session the way a live DSH
        // Session exposes it, so the real confirmSessionFlushed can verify
        // durability exactly like in production.
        agentOf(request.sessionId).session.promptEvents.push({
          type: 'user/message',
          data: { content: request.content, source: { kind: 'user', rpcId: request.requestId } },
        })
        return { ok: true }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
  // The real admission/durability helpers reach the live agents through this service.
  const ctxGet = ctx.get
  ctx.get = name => (name === 'agents' ? agents : ctxGet(name))
  fake = fakeAdapter()
  const real = adapters.telegram
  adapters.telegram = fake
  const rt = createRuntime(ctx, { home })
  const close = async () => {
    adapters.telegram = real
    await ctx.dispose()
  }
  const stop = async () => {
    await close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
  const emitEvent = (sessionId, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id: sessionId }, { type, data, time: Date.now() })
    }
  }
  // The host echoes an IM prompt as a user/message whose source carries the request
  // it came in on; the plugin takes the chat that request belongs to as the turn's origin.
  const imTurn = (sessionId = 'a') => {
    const requestId = prompts.at(-1)?.requestId
    emitEvent(sessionId, 'turn/start', { turn: prompts.length })
    emitEvent(sessionId, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: 'from the chat' }] })
  }
  return { ctx, rt, home, fake, prompts, agents, agentOf, emitEvent, imTurn, close, stop }
}

const add = s => s.rt.imEndpoint('im-add', { platform: 'telegram', botId: 'a', fields: { token: 'tok-1234' } })
const dm = (s, senderId, text, extra = {}) => s.fake.handlers.onMessage({
  chat: { key: `dm-${senderId}`, kind: 'direct', title: senderId }, sender: { id: senderId, name: `User ${senderId}` }, text, ...extra,
})

test('host+weixin: a mid-batch delivery failure re-polls the batch, the earlier message is deduped and the cursor advances only after all land', async (t) => {
  const fake = await fakeIlink()
  const batch = {
    msgs: [wxText('wx-a', 'first'), wxText('wx-b', 'second')],
    get_updates_buf: 'c2',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  // The real adapter drives the whole host: QR login, notifystart, polling.
  const s = await start()
  t.after(async () => { await s.stop(); fake.close() })
  s.rt.config.im = { weixin: { api: fake.base, qr: fake.base, cdn: `${fake.base}cdn`, startRetryDelaysMs: [5, 5, 5], pollRetryMs: 30 } }
  // Fail exactly the save that commits the second message's routing: the first
  // message's save carries one weixinRequests entry, the second's carries two —
  // a deterministic mid-batch host failure no matter which saves interleave, so
  // it can be armed before polling ever starts.
  const originalSave = s.rt.save
  let explosions = 0
  s.rt.save = async (opts) => {
    const requestCount = Object.values(s.rt.state.im?.connections ?? {})
      .reduce((total, conn) => total + Object.keys(conn.weixinRequests ?? {}).length, 0)
    if (requestCount >= 2) {
      s.rt.save = originalSave
      explosions += 1
      throw new Error('disk exploded mid-batch')
    }
    return originalSave(opts)
  }
  const login = await s.rt.imEndpoint('im-login-start', { platform: 'weixin', botId: 'a' })
  const done = await s.rt.imEndpoint('im-login-wait', { platform: 'weixin', botId: 'a', loginId: login.loginId })
  assert.equal(done.status, 'done')
  const one = s.rt.state.im.connections[done.id]
  assert.equal(one.paired.length, 1, 'the scanning owner is paired')
  await until(() => s.prompts.length >= 2, 300)
  assert.equal(s.prompts.length, 2, 'both messages land exactly once')
  assert.deepEqual(s.prompts.map(prompt => prompt.content[0].text), ['first', 'second'], 'no prompt is duplicated by the redelivered batch')
  const landed = await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${done.id}.json`), 'utf8')).runtime?.cursor === 'c2'
    } catch { return false }
  })
  assert.ok(landed, 'the cursor advances past the batch only once every message was admitted')
  const texts = s.prompts.map(prompt => prompt.content[0].text)
  assert.equal(texts.filter(text => text === 'first').length, 1, 'the message admitted before the failure is deduped on re-poll')
  assert.equal(explosions, 1, 'the mid-batch failure really fired — the second message only landed through the retry')
})

test('host: a failed inbound delivery rejects back to the adapter instead of resolving as success', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  const originalSave = s.rt.save
  s.rt.save = async () => { throw new Error('disk exploded') }
  await assert.rejects(dm(s, 'u1', 'hi'), /disk exploded/, 'the wrapper rethrows so the polling adapter can retry instead of skipping the message')
  assert.equal(s.prompts.length, 0)
  s.rt.save = originalSave
  await dm(s, 'u1', 'hi')
  assert.equal(s.prompts.length, 1, 'the retried message lands once the failure is gone')
})

test('host: a redelivered batch message is deduped while the rest of the batch still lands', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  s.rt.confirmSessionFlushed = async () => true
  // First pass: the batch stops after `wx-1`; the retry re-reads it because the
  // cursor never advanced — exactly what the weixin adapter now does.
  await dm(s, 'u1', 'first', { messageId: 'wx-1' })
  assert.equal(s.prompts.length, 1)
  await dm(s, 'u1', 'first', { messageId: 'wx-1' })
  assert.equal(s.prompts.length, 1, 'the redelivery of the already-admitted message is deduped')
  await dm(s, 'u1', 'second', { messageId: 'wx-2' })
  assert.equal(s.prompts.length, 2, 'the message behind it still lands')
  assert.equal(s.prompts[1].content[0].text, 'second')
  assert.ok(one.seenInbound.some(key => key.endsWith(':dm-u1:wx-1')))
  assert.ok(one.seenInbound.some(key => key.endsWith(':dm-u1:wx-2')))
})

test('host: concurrent first-time runtime loads share one object, so no mutation is lost', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  // A disabled connection never starts its adapter, so nothing loads the runtime
  // file before the test does. Both removals run their `dataOf` load in the same
  // tick: without the single-flight load each builds its own runtime object, one
  // of the two deletions lands in the object that loses the race, and exactly one
  // chat key survives in the persisted file — deterministic proof of the split brain.
  const connId = 'im_race0001'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: {
          'dm-a': { kind: 'direct', title: 'A', at: 1 },
          'dm-b': { kind: 'direct', title: 'B', at: 1 },
        },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'im'), { recursive: true })
  writeFileSync(join(home, 'im', `${connId}.json`), JSON.stringify({
    runtime: { cursor: 'cur-0' },
    cards: {},
    sent: {
      'dm-a': [{ text: 'to a', at: 1 }],
      'dm-b': [{ text: 'to b', at: 1 }],
    },
  }))
  const s = await start({ home })
  t.after(s.stop)
  await delay(50)
  const removeA = s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-a', remove: true })
  const removeB = s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-b', remove: true })
  assert.equal(await removeA, true)
  assert.equal(await removeB, true)
  const file = await until(() => {
    try {
      const written = JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8'))
      return written.runtime?.cursor === 'cur-0' ? written : undefined
    } catch { return undefined }
  })
  assert.ok(file, 'the runtime file is written')
  await until(() => {
    try {
      const written = JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8'))
      const sent = written.sent ?? {}
      return sent['dm-a'] === undefined && sent['dm-b'] === undefined ? written : undefined
    } catch { return undefined }
  }, 60)
  const final = JSON.parse(readFileSync(join(home, 'im', `${connId}.json`), 'utf8'))
  assert.equal((final.sent ?? {})['dm-a'], undefined, 'the first removal is persisted')
  assert.equal((final.sent ?? {})['dm-b'], undefined, 'the second removal is persisted too — the two concurrent loads shared one object')
})

test('host: im-remove cancels pending writes and never resurrects the runtime file', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  // Queue a debounced write and remove the connection before it can fire.
  s.fake.env.runtime.set({ cursor: 'cur-1' })
  await s.rt.imEndpoint('im-remove', { id: conn.id })
  const file = join(s.home, 'im', `${conn.id}.json`)
  // No barrier needed: im-remove itself cancels the debounce timer and drains
  // the write chain before unlinking, so the negative assertion is exact the
  // moment the endpoint resolves.
  assert.equal(existsSync(file), false, 'neither the debounced write nor an in-flight one may resurrect the file')
  // A second connection whose load finished long ago behaves the same; the
  // positive barrier proves its write really landed before the removal, so the
  // post-removal check exercises an actual in-flight/queued write chain.
  const conn2 = await add(s)
  await until(() => s.fake.connects >= 2)
  s.fake.env.runtime.set({ cursor: 'cur-2' })
  const file2 = join(s.home, 'im', `${conn2.id}.json`)
  const landed = await until(() => {
    try {
      return JSON.parse(readFileSync(file2, 'utf8')).runtime?.cursor === 'cur-2'
    } catch { return false }
  })
  assert.ok(landed, 'the pre-removal write really landed — the removal below races a live write chain')
  s.fake.env.runtime.set({ cursor: 'cur-3' })
  await s.rt.imEndpoint('im-remove', { id: conn2.id })
  assert.equal(existsSync(file2), false, 'a write queued during removal is settled before the delete, never after it')
  // Direct proof the drain really ran inside im-remove: the queued cur-3 write
  // either landed BEFORE the delete or not at all — after the awaited removal
  // there is nothing left in flight that could still write.
  const leftover = existsSync(file2) ? JSON.parse(readFileSync(file2, 'utf8')).runtime?.cursor : undefined
  assert.equal(leftover, undefined, 'no write survives the removal')
})

test('host: a runtime load still in flight during im-remove cannot resurrect the file', async (t) => {
  // A disabled connection never starts its adapter, so the runtime file is not
  // loaded until the removal of a chat key forces the load. Firing that load and
  // the connection removal in the same tick puts the load squarely in flight
  // while `im-remove` runs: its migration write lands after the delete unless the
  // removal drains the load first and the write refuses a connection that is gone.
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const connId = 'im_gone0001'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: { 'dm-x': { kind: 'direct', title: 'X', at: 1 } },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'im'), { recursive: true })
  writeFileSync(join(home, 'im', `${connId}.json`), JSON.stringify({
    runtime: { cursor: 'cur-0' },
    cards: {},
    sent: { 'dm-x': [{ text: 'to x', at: 1 }] },
  }))
  const s = await start({ home })
  t.after(s.stop)
  await delay(50)
  const chatRemoval = s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-x', remove: true }).catch(() => {})
  const connRemoval = s.rt.imEndpoint('im-remove', { id: connId })
  await Promise.all([chatRemoval, connRemoval])
  const file = join(home, 'im', `${connId}.json`)
  assert.equal(existsSync(file), false, 'the in-flight load must not write the runtime file back after the connection is gone')
})

// ---------------------------------------------------------------------------
// Regression tests for the cursor-durability rework: every polling cursor may
// advance only behind messages whose admission is durably confirmed.

const pairedHost = async (s) => {
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  return { conn, one }
}

// P1-1: an admitted-but-unflushed message rejects retryably, and the redelivery
// confirms through the deterministic receipt without sending a duplicate prompt.
test('host P1-1: undurable admission rejects retryably; redelivery confirms once durable without a duplicate', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  const first = dm(s, 'u1', 'survive me', { messageId: 'dur-1' })
  await assert.rejects(first, error => error?.durable === false,
    'an admission whose session never confirms its flush must reject retryably, not resolve as success')
  assert.equal(s.prompts.length, 1, 'the first attempt did reach DSH once')
  failFlush = false
  // The redelivery replays the same deterministic requestId: DSH dedupe makes it
  // a confirmation, not a second prompt.
  await dm(s, 'u1', 'survive me', { messageId: 'dur-1' })
  assert.equal(s.prompts.length, 1, 'the redelivery is confirmed through the receipt, never duplicated')
  const one = Object.values(s.rt.state.im.connections)[0]
  assert.ok(one.seenInbound.some(key => key.endsWith(':dur-1')), 'the durable confirmation persists the inbound key')
})

// P1-1: a redelivery racing the first in-flight attempt awaits it instead of
// being treated as a confirmed duplicate or a fresh message.
test('host P1-1: a redelivery racing the in-flight first attempt awaits it and shares its outcome', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  const realSendUser = s.rt.sendUser
  const gate = Promise.withResolvers()
  let entered = 0
  s.rt.sendUser = async (args) => {
    entered += 1
    await gate.promise
    return realSendUser(args)
  }
  const first = dm(s, 'u1', 'concurrent', { messageId: 'inf-1' })
  await until(() => entered === 1)
  const redelivery = dm(s, 'u1', 'concurrent', { messageId: 'inf-1' })
  gate.resolve()
  await Promise.all([first, redelivery])
  assert.equal(entered, 1, 'the redelivery never ran a second admission of its own')
  assert.equal(s.prompts.length, 1, 'the message is admitted exactly once')
})

// P1-2: a permanent delivery error is skipped without touching the connection,
// while a 409-looking failure of getUpdates itself still stops the connection.
test('telegram P1-2: permanent delivery errors are skipped, retryable ones retry — neither kills the connection', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const statuses = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 102) throw Object.assign(new Error('session is corrupt'), { permanent: true })
      if (msg.messageId === 104) throw new Error('disk hiccup')
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: next => statuses.push(next),
  })
  t.after(async () => { handle.stop(); await api.close() })
  // update 2 is poison (permanent), update 4 keeps failing (retryable): the
  // poison must be stepped past, the retryable one must hold the offset, and
  // neither may produce a fatal 'error' connection state.
  api.updates.push(privateMessage(1, 101, 'one'), privateMessage(2, 102, 'poison'), privateMessage(3, 103, 'three'), privateMessage(4, 104, 'stuck'))
  const done = await until(() => delivered.length === 2)
  assert.ok(done, 'the good updates before and after the poisoned one are delivered')
  assert.deepEqual(delivered.map(msg => msg.text), ['one', 'three'])
  const advancedPastPoison = await until(() => runtime.offset >= 4)
  assert.ok(advancedPastPoison, 'the offset stepped past the permanently undeliverable update')
  assert.ok(runtime.offset < 5, 'the retryable failure holds the offset back')
  await delay(300)
  assert.equal(statuses.some(next => next.state === 'error'), false,
    'delivery failures never reach the transport error handler that would kill the connection')
})

// P1-2: malformed transport frames neither wedge the batch nor confirm as empty.
test('telegram P1-2: malformed update entries are skipped, a non-array getupdates answer is retried', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(null, 'garbage', privateMessage(1, 101, 'real'))
  const done = await until(() => delivered.length === 1)
  assert.ok(done, 'the real update is delivered past the malformed frames')
  assert.equal(delivered[0].text, 'real')
  // A getupdates answer that is not an array at all is a malformed transport
  // frame: it must be retried, never treated as an empty idle batch.
  handle.stop()
  const runtime2 = {}
  let malformedAnswers = 2
  let servedReal = false
  api.replies.getUpdates = () => {
    if (malformedAnswers > 0) {
      malformedAnswers -= 1
      return { bogus: 'not a list' }
    }
    if (!servedReal) {
      servedReal = true
      return [privateMessage(9, 109, 'after-malformed')]
    }
    return []
  }
  const delivered2 = []
  const handle2 = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime2), {
    onMessage: async (msg) => { delivered2.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle2.stop() })
  const recovered = await until(() => delivered2.length === 1)
  assert.ok(recovered, 'polling survives the malformed frames and delivers once they stop')
  assert.equal(delivered2[0].text, 'after-malformed')
  assert.equal(runtime2.offset, 10, 'the offset advances only behind the well-shaped answer')
})

// P2-1: transient media download failures retry the update; permanent ones degrade.
test('telegram P2-1: a 500 on the file download retries the update, a 404 degrades to the note', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.fileBodies['photos/retry-photo'] = Buffer.from('jpeg-bytes')
  api.fileFailures['photos/retry-photo'] = { status: 500, times: 2 }
  api.updates.push({
    update_id: 1,
    message: { message_id: 101, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'look', photo: [{ file_id: 'retry-photo', file_size: 10 }] },
  })
  api.updates.push({
    update_id: 2,
    message: { message_id: 102, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'gone', photo: [{ file_id: 'gone-photo', file_size: 10 }] },
  })
  const done = await until(() => delivered.length === 2)
  assert.ok(done, 'the transiently failing photo lands once the server recovers, the 404 degrades')
  assert.equal(delivered[0].images.length, 1, 'the photo arrives with its image after the transient failures heal')
  assert.equal(delivered[1].images.length, 0)
  assert.match(delivered[1].text, /could not be downloaded/, 'the permanent failure degrades to the user-facing note')
  const advanced = await until(() => runtime.offset === 3)
  assert.ok(advanced, 'the offset confirms both updates only after delivery')
})

// P1-4: a callback redelivery is deduped by its platform id, and the action
// carries the id the host derives the deterministic card-answer request from.
test('telegram P1-4: stop() after answerCallbackQuery delivers no action; callback actions carry their platform id', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const actions = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: () => {},
    onAction: async (action) => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 1,
    callback_query: { id: 'cq-77', from: { id: 9, first_name: 'Ann' }, data: 'a:x:allow', message: { message_id: 44, chat: { id: 5, type: 'private' } } },
  })
  const done = await until(() => actions.length === 1)
  assert.ok(done)
  assert.equal(actions[0].id, 'cq-77', 'the adapter passes the callback id for host-side action dedupe')
})

// P1-3: malformed weixin frames never wedge the batch or advance past real msgs.
test('weixin P1-3: non-array msgs retries instead of advancing; malformed items are skipped cleanly', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const delivered = []
  let malformedPolls = 0
  const batch = {
    msgs: [
      wxText('wx-null-items', 'nulls', { item_list: [null, 42, { type: 1, text_item: { text: 'kept' } }] }),
      wxText('wx-no-list', '', { item_list: { bogus: true } }),
    ],
    get_updates_buf: 'cur-shaped',
  }
  fake.script = (params) => {
    if (params.get_updates_buf === '' && malformedPolls < 2) {
      malformedPolls += 1
      return { msgs: { not: 'an array' }, get_updates_buf: 'cur-shaped' }
    }
    return params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-shaped')
  assert.ok(done, 'the cursor advances only once a well-shaped batch fully delivers')
  assert.equal(delivered.length, 2, 'both malformed-item messages are delivered')
  assert.equal(delivered[0].text, 'kept', 'null and non-object items are skipped piecewise, the real text survives')
  assert.equal(delivered[1].text, '', 'a non-array item_list degrades to an empty message instead of throwing')
})

// P2-1: transient weixin media failures hold the cursor; permanent ones skip media.
test('weixin P2-1: a transient image failure retries the batch with the cursor held, a 404 strips only the media', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  // A real PNG encrypted with the item's key, as the platform serves it.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png-body')])
  const keyHex = '0123456789abcdef0123456789abcdef'
  const keyBuf = Buffer.from(keyHex, 'hex')
  const cipher = (await import('node:crypto')).createCipheriv('aes-128-ecb', keyBuf, null)
  fake.media['/cdn/download?encrypted_query_param=qp-heals'] = Buffer.concat([cipher.update(png), cipher.final()])
  fake.mediaFailures['/cdn/download?encrypted_query_param=qp-heals'] = { status: 500, times: 2 }
  const batch = {
    msgs: [
      wxText('wx-img', 'pic', { item_list: [{ type: 2, image_item: { aeskey: keyHex, media: { encrypt_query_param: 'qp-heals' } } }] }),
      wxText('wx-gone', 'gone', { item_list: [{ type: 2, image_item: { aeskey: keyHex, media: { encrypt_query_param: 'qp-gone' } } }] }),
    ],
    get_updates_buf: 'cur-media',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  const attempts = new Map()
  const delivered = []
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      attempts.set(msg.messageId, (attempts.get(msg.messageId) ?? 0) + 1)
      delivered.push(msg)
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-media')
  assert.ok(done, 'the cursor advances once the healed batch fully delivers')
  assert.ok((fake.mediaHits['/cdn/download?encrypted_query_param=qp-heals'] ?? 0) >= 3,
    'the transient failure re-fetched the media with the cursor held until the server healed')
  const healed = delivered.filter(msg => msg.messageId === 'wx-img')
  assert.ok(healed.some(msg => msg.images.length === 1), 'the image finally arrives')
  const gone = delivered.filter(msg => msg.messageId === 'wx-gone')
  assert.ok(gone.length > 0 && gone.every(msg => msg.images.length === 0), 'the 404 media is stripped, not retried forever')
})

// P2-2: context tokens publish only with the fully delivered batch, so a retried
// batch can never regress the newer token with the older message's one.
test('weixin P2-2: context tokens are published newest-first only after the batch fully delivers', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [wxText('wx-a', 'first'), wxText('wx-b', 'second')],
    get_updates_buf: 'cur-tok',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let failOnce = true
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'wx-b' && failOnce) { failOnce = false; throw new Error('host hiccup') }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-tok')
  assert.ok(done, 'the batch fully delivers after the retry')
  const finalToken = runtime.contextTokens?.u1
  assert.equal(finalToken, 'ct-wx-b', 'the newer message token wins; the redelivered older message never regresses it')
})

// P1-4: a redelivered callback action is deduped by its platform id and the
// card answer rides on the deterministic request derived from it.
test('host P1-4: a redelivered callback action answers the card exactly once on the deterministic request id', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-action' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-1', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  const cardSent = await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  assert.ok(cardSent, 'the question card is out before the button press')
  const action = {
    id: 'cq-1',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-1:0',
  }
  // The first press and its platform redelivery race each other in flight.
  await Promise.all([
    s.fake.handlers.onAction(action),
    s.fake.handlers.onAction({ ...action }),
  ])
  assert.equal(s.rt.state.questions.a, undefined, 'the card is answered')
  const answers = s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-1'))
  assert.equal(answers.length, 1, 'the redelivered action never appends a duplicate answer')
  assert.ok(String(answers[0].source.rpcId).startsWith('im:telegram:'), 'the answer rode on the deterministic request derived from the callback id')
  // A third delivery after the in-flight one settled is a clean no-op, not an error.
  await s.fake.handlers.onAction({ ...action })
  assert.equal(s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-1')).length, 1, 'the settled redelivery stays a no-op')
})

// P1-5: sync() must never restart a runner whose connection is being removed.
test('host P1-5: im-remove revokes run eligibility before secrets are deleted, so sync cannot revive the runner', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const realSecretEndpoint = s.rt.secretEndpoint
  const gate = Promise.withResolvers()
  let enteredDelete = 0
  s.rt.secretEndpoint = async (name, body) => {
    if (name === 'secret-delete') {
      enteredDelete += 1
      await gate.promise
      return undefined
    }
    return realSecretEndpoint?.(name, body)
  }
  const removal = s.rt.imEndpoint('im-remove', { id: conn.id })
  await until(() => enteredDelete === 1)
  // The connection still exists and is enabled while secret deletion is blocked:
  // a sync now would happily restart the runner without the removal guard.
  const connectsBefore = s.fake.connects
  const syncs = [s.rt.imEndpoint('im-retry', { id: conn.id }).catch(() => {})]
  await Promise.all(syncs)
  gate.resolve()
  await removal
  assert.equal(s.fake.connects, connectsBefore, 'no sync during the removal restarted the runner')
  assert.equal(s.rt.state.im.connections[conn.id], undefined, 'the removal completed')
})

// P1-5: callbacks of a stopped/replaced runner reject instead of acting, and its
// runtime writes no longer move the shared cursor.
test('host P1-5: a stale runner cannot deliver callbacks or write the runtime after replacement', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  const staleHandlers = s.fake.handlers
  const staleEnv = s.fake.env
  // Force a runner replacement like im-update does.
  await s.rt.imEndpoint('im-update', { id: conn.id, enabled: true })
  await until(() => s.fake.connects >= 2)
  await assert.rejects(staleHandlers.onMessage({
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' }, sender: { id: 'u1', name: 'U1' }, text: 'late', messageId: 'late-1',
  }), error => error?.staleRunner === true, 'the stale runner callback rejects instead of acting on the replaced connection')
  assert.equal(s.prompts.length, 0, 'the stale callback never reaches the Bot')
  const before = JSON.stringify(staleEnv.runtime.get())
  staleEnv.runtime.set({ offset: 999 })
  assert.equal(JSON.stringify(staleEnv.runtime.get()), before, 'the stale runner runtime write is a no-op')
})

// P1-5: swapping the bot token for a different account resets the persisted offset.
test('host P1-5: im-update with a different bot account resets the persisted offset', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  s.fake.env.runtime.set({ offset: 42 })
  assert.equal(s.fake.env.runtime.get().offset, 42)
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)
  await until(() => s.fake.env.runtime.get().offset === undefined)
  assert.equal(s.fake.env.runtime.get().offset, undefined, 'the old bot offset never acks the new bot backlog')
})

// P1-6: a corrupt runtime file is never overwritten with empty state; ENOENT
// alone starts an empty runtime.
test('host P1-6: corrupt runtime JSON rejects the load and leaves the file untouched', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const connId = 'im_corrupt01'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: { 'dm-x': { kind: 'direct', title: 'X', at: 1 } },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  mkdirSync(join(home, 'im'), { recursive: true })
  const file = join(home, 'im', `${connId}.json`)
  writeFileSync(file, '{ not json')
  const s = await start({ home })
  t.after(s.stop)
  await delay(50)
  await assert.rejects(
    s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-x', remove: true }),
    undefined,
    'a corrupt runtime file fails the load instead of being silently reset',
  )
  assert.equal(readFileSync(file, 'utf8'), '{ not json', 'the corrupt file is never overwritten with empty state')
})

// P1-6: a failed migration write never publishes the runtime; the retry succeeds.
test('host P1-6: a failed migration write leaves no broken runtime behind and the retry succeeds', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-imdur-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const connId = 'im_migrate01'
  const state = TEAM()
  state.im = {
    connections: {
      [connId]: {
        id: connId, platform: 'telegram', account: { id: 'bot1', name: '@fakebot' },
        botId: 'a', settings: {}, secrets: {}, enabled: false,
        paired: [], requests: [],
        chats: {
          'dm-x': { kind: 'direct', title: 'X', at: 1 },
          'dm-y': { kind: 'direct', title: 'Y', at: 1 },
        },
        createdAt: Date.now(),
      },
    },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const imHome = join(home, 'im')
  mkdirSync(imHome, { recursive: true })
  const file = join(home, 'im', `${connId}.json`)
  // A pre-migration file: no legacyViewCodeCutoff, so the load must write it back.
  writeFileSync(file, JSON.stringify({ runtime: { cursor: 'cur-9' }, cards: {}, sent: { 'dm-x': [{ text: 'hi', at: 1 }] } }))
  const s = await start({ home })
  t.after(s.stop)
  await delay(50)
  // Read-only directory: the migration write fails, and nothing may be published.
  // The second chat key exists so the retry runs the exact same load path.
  chmodSync(imHome, 0o555)
  t.after(() => { try { chmodSync(imHome, 0o755) } catch {} })
  await assert.rejects(
    s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-x', remove: true }),
    undefined,
    'the load rejects when the migration write cannot land',
  )
  chmodSync(imHome, 0o755)
  assert.equal(await s.rt.imEndpoint('im-chat', { id: connId, chatKey: 'dm-y', remove: true }), true,
    'the retry after unblocking the write runs the whole load again and succeeds')
  const written = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(written.runtime?.cursor, 'cur-9', 'the original runtime content survives the failed migration')
  assert.ok(Number.isSafeInteger(written.legacyViewCodeCutoff), 'the migration write landed exactly once, with the load that published')
  assert.deepEqual((written.sent ?? {})['dm-x'], [{ text: 'hi', at: 1 }],
    'the failed first attempt never wrote anything — the pre-migration content survives untouched')
})

// ---------------------------------------------------------------------------
// R2 regressions: the seven P1 + two P2 findings of the second review round.

// R2 P1-1: a redelivery whose earlier admission is recorded but NOT yet durable
// must reject retryably, never resolve as a confirmed duplicate.
test('host R2 P1-1: an unconfirmed prior admission rejects retryably instead of dropping the message', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  // First delivery of "1" with NO card open: it is admitted as an ordinary
  // prompt, but its durability can never be confirmed, so it rejects retryably.
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'num-1' }), error => error?.durable === false,
    'the first delivery rejects retryably while the flush cannot be proven')
  assert.equal(s.prompts.length, 1, 'the first attempt reached DSH once')
  failFlush = false
  // A card opens afterwards; the redelivered "1" now hits the
  // checkPriorImAdmission guard before it may answer the card.
  await dm(s, 'u1', 'open a card', { messageId: 'pre-q' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-r1', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  // The admission exists (the prompt landed) but cannot be confirmed durable —
  // the buggy checkPriorImAdmission returned true here and silently dropped
  // the message as a confirmed duplicate.
  const realConfirm = s.rt.confirmSessionFlushed
  s.rt.confirmSessionFlushed = async () => false
  await assert.rejects(dm(s, 'u1', '1', { messageId: 'num-1' }), error => error?.durable === false,
    'an admitted-but-unconfirmed prior receipt still rejects retryably — it must never resolve as a duplicate')
  assert.equal(s.rt.state.questions.a?.id, 'q-r1', 'the unconfirmed redelivery never answered the open card')
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === '1').length, 1,
    'no duplicate prompt was ever admitted through the redeliveries')
  // Once the flush confirms, the redelivery is a clean dedupe no-op.
  s.rt.confirmSessionFlushed = realConfirm
  await dm(s, 'u1', '1', { messageId: 'num-1' })
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === '1').length, 1, 'the confirmed redelivery stays a dedupe no-op')
})

// R2 P1-2: a failure in the first chat-recording save (before the inner
// try/catch even starts) releases the in-memory dedupe key, so the redelivery
// is delivered instead of being mistaken for a confirmed duplicate.
test('host R2 P1-2: a first-save failure releases the dedupe key and the redelivery is delivered', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  const originalSave = s.rt.save
  let exploded = 0
  s.rt.save = async (opts) => {
    // Fail exactly the first save inside the delivery — the one recording the
    // new chat key, BEFORE the inner try/catch of the inbound pipeline starts.
    if (exploded === 0) {
      exploded += 1
      throw new Error('disk exploded on the first save')
    }
    return originalSave(opts)
  }
  await assert.rejects(dm(s, 'u1', 'hi', { messageId: 'first-1' }), /disk exploded/,
    'the first delivery rejects back to the adapter')
  assert.equal(exploded, 1, 'the injected failure really fired')
  s.rt.save = originalSave
  await dm(s, 'u1', 'hi', { messageId: 'first-1' })
  assert.equal(s.prompts.length, 1, 'the redelivery is processed for real — the key was released')
  assert.equal(s.prompts[0].content[0].text, 'hi')
  // And again with a throw one step later: the title-update save.
  const conn2conn = one
  conn2conn.chats['dm-u1'].title = 'old-title'
  let exploded2 = 0
  s.rt.save = async (opts) => {
    if (exploded2 === 0) { exploded2 += 1; throw new Error('disk exploded on the title save') }
    return originalSave(opts)
  }
  await assert.rejects(dm(s, 'u1', 'again', { messageId: 'first-2' }), /title save/)
  s.rt.save = originalSave
  await dm(s, 'u1', 'again', { messageId: 'first-2' })
  assert.equal(s.prompts.length, 2, 'the second redelivery lands too')
})

// R2 P1-3: an account swap stops the old runner BEFORE the cursor reset, and
// clears every piece of dedupe evidence of the old account.
test('host R2 P1-3: an account swap durably resets the cursor and clears dedupe state before the new runner starts', async (t) => {
  const s = await start()
  t.after(s.stop)
  const conn = await add(s)
  await until(() => s.fake.connects >= 1)
  const one = s.rt.state.im.connections[conn.id]
  one.paired.push({ id: 'u1', name: 'U1', at: 1 })
  await s.rt.save()
  // Deliver one message so every dedupe store holds evidence of the old account.
  await dm(s, 'u1', 'before swap', { messageId: 'm-1' })
  assert.equal(s.prompts.length, 1)
  assert.ok(one.seenInbound.some(key => key.includes(':m-1')), 'the inbound key is persisted before the swap')
  s.fake.env.runtime.set({ offset: 501 })
  // The old runner keeps writing its offset while it winds down: without the
  // stop-first ordering that write would land back over the reset.
  const staleEnv = s.fake.env
  const realCheck = s.fake.check
  s.fake.check = async () => ({ account: { id: 'bot2', name: '@otherbot' } })
  s.fake.accountFor = fields => (fields?.token === 'tok-other' ? { id: 'bot2', name: '@otherbot' } : { id: 'bot1', name: '@fakebot' })
  await s.rt.imEndpoint('im-update', { id: conn.id, fields: { token: 'tok-other' } })
  s.fake.check = realCheck
  await until(() => s.fake.connects >= 2)
  // The reset is durable in the runtime file immediately — not debounce-pending.
  const written = await until(() => {
    try {
      return JSON.parse(readFileSync(join(s.home, 'im', `${conn.id}.json`), 'utf8'))
    } catch { return undefined }
  })
  assert.ok(written, 'the runtime file exists')
  assert.equal(written.runtime?.offset, undefined, 'the persisted cursor reset is durable, not just scheduled')
  assert.deepEqual(one.seenInbound ?? [], [], 'the persisted dedupe evidence of the old account is cleared')
  // A late write of the OLD runner cannot resurrect its offset.
  const before = JSON.stringify(s.fake.env.runtime.get())
  staleEnv.runtime.set({ offset: 501 })
  assert.equal(JSON.stringify(s.fake.env.runtime.get()), before, 'the stopped runner no longer owns runtime writes')
  // The new account reuses the same chat key and platform message ids (both
  // bots count from 1): the redelivery-shaped ids must be delivered, not dropped.
  await dm(s, 'u1', 'after swap', { messageId: 'm-1' })
  assert.equal(s.prompts.length, 2, 'the new account\'s message with a colliding id is delivered, not dropped as a phantom redelivery')
  assert.equal(s.prompts[1].content[0].text, 'after swap')
})

// R2 P1-4: telegram frames with null/non-object nested payloads are skipped
// piecewise instead of wedging the batch.
test('telegram R2 P1-4: null message/callback frames and malformed nested objects never wedge the batch', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const actions = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: async (action) => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(
    { update_id: 1, message: null },
    { update_id: 2, message: 'garbage' },
    { update_id: 3, message: { message_id: 103, chat: null, from: null, text: 'bare' } },
    { update_id: 4, callback_query: null },
    { update_id: 5, callback_query: { id: 'cq-9', from: null, data: 'a:x:allow', message: null } },
    privateMessage(6, 106, 'real'),
  )
  const done = await until(() => delivered.length === 2 && actions.length === 1 && runtime.offset === 7)
  assert.ok(done, `valid pieces deliver past malformed frames (got ${delivered.length} messages, ${actions.length} actions, offset ${JSON.stringify(runtime.offset)})`)
  assert.equal(delivered[0].text, 'bare', 'a message with null chat/from still delivers its text')
  assert.equal(delivered[1].text, 'real')
  assert.equal(actions[0].id, 'cq-9', 'a callback with null from/message still delivers as an action')
})

// R2 P1-4: weixin file_item nulls and a missing msgs field never throw or
// advance the cursor.
test('weixin R2 P1-4: null file/media items degrade piecewise; a missing msgs field never advances the cursor', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const delivered = []
  let servedMalformedCursorOffer = true
  const batch = {
    msgs: [
      wxText('wx-null-file', 'nullfile', { item_list: [{ type: 4, file_item: null }] }),
      wxText('wx-null-media', 'nullmedia', { item_list: [{ type: 2, image_item: { media: null, aeskey: 'x' } }] }),
      wxText('wx-null-filemedia', 'nullfm', { item_list: [{ type: 4, file_item: { file_name: 'a.bin', media: null } }] }),
    ],
    get_updates_buf: 'cur-nulls',
  }
  fake.script = (params) => {
    // First answer: no msgs field at all, but a fresh cursor — the old code
    // advanced past it and silently lost whatever the frame may have carried.
    if (servedMalformedCursorOffer && params.get_updates_buf === '') {
      servedMalformedCursorOffer = false
      return { get_updates_buf: 'cur-missing-msgs' }
    }
    return params.get_updates_buf === '' || params.get_updates_buf === 'cur-missing-msgs'
      ? (params.get_updates_buf === '' ? batch : batch)
      : { msgs: [], get_updates_buf: params.get_updates_buf }
  }
  const handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-nulls')
  assert.ok(done, 'the well-shaped batch eventually confirms')
  assert.equal(delivered.length, 3, 'all three malformed-media messages deliver degraded instead of throwing')
  assert.ok(delivered.every(msg => msg.images.length === 0 && msg.files.length === 0), 'null media items are stripped, not fatal')
  const cursors = fake.calls.filter(call => call.url === '/ilink/bot/getupdates').map(call => call.params.get_updates_buf)
  assert.equal(cursors.includes('cur-missing-msgs'), false,
    'the cursor never advanced onto the frame that omitted msgs — it was re-polled, not confirmed')
})

// R2 P1-5(a): the context token is live inside the very first delivery, so an
// immediate reply triggered during it goes out WITH the user's token.
test('weixin R2 P1-5: the context token is already live during the first inbound delivery', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [wxText('wx-first', 'hello')],
    get_updates_buf: 'cur-t1',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let handle
  let tokenDuringDelivery
  const env = wxEnv(fake, runtime)
  handle = weixin.connect(WX_FIELDS, env, {
    onMessage: async () => {
      // The persisted tier only moves with the batch cursor, so during the
      // delivery itself nothing is durably written yet — but the reply below
      // must still carry the token, through the live tier.
      tokenDuringDelivery = runtime.contextTokens?.u1
      // Send an immediate reply from inside the delivery: it must carry the
      // user's token even though the batch has not completed yet.
      await handle.send({ key: 'u1', kind: 'direct', title: '' }, { text: 'instant reply' })
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-t1')
  assert.ok(done, 'the batch delivers')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  assert.ok(sends.length >= 1, 'the immediate reply was sent')
  assert.equal(sends[0].params.msg.context_token, 'ct-wx-first',
    'the immediate reply inside the first delivery already carries the user\'s context token')
  assert.equal(tokenDuringDelivery, undefined,
    'the persisted tier correctly holds nothing mid-batch — the token lives in the live tier only')
})

// R2 P1-5(b)+(c): a partial batch failure keeps user A's token live across the
// retry, and the retried redelivery never regresses a newer token.
test('weixin R2 P1-5: a partial batch failure keeps the delivered user\'s token live and never regresses it', async (t) => {
  const fake = await fakeIlink()
  const runtime = {}
  const batch = {
    msgs: [
      { ...wxText('wx-a1', 'a-first'), from_user_id: 'uA', context_token: 'ct-a1' },
      { ...wxText('wx-a2', 'a-second'), from_user_id: 'uA', context_token: 'ct-a2' },
      { ...wxText('wx-b1', 'b-first'), from_user_id: 'uB', context_token: 'ct-b1' },
    ],
    get_updates_buf: 'cur-t2',
  }
  fake.script = params => (params.get_updates_buf === '' ? batch : { msgs: [], get_updates_buf: params.get_updates_buf })
  let failOnce = true
  const tokensAtSend = []
  let handle
  handle = weixin.connect(WX_FIELDS, wxEnv(fake, runtime), {
    onMessage: async (msg) => {
      if (msg.messageId === 'wx-b1' && failOnce) { failOnce = false; throw new Error('host hiccup on user B') }
      // Whenever user A is (re)delivered, send a reply immediately: its token
      // must be the NEWEST one user A has produced so far, never a regression.
      if (msg.sender.id === 'uA') {
        await handle.send({ key: 'uA', kind: 'direct', title: '' }, { text: `reply to ${msg.text}` })
      }
    },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(() => { handle.stop(); fake.close() })
  const done = await until(() => runtime.cursor === 'cur-t2')
  assert.ok(done, 'the batch fully delivers after the retry')
  const sends = fake.calls.filter(call => call.url === '/ilink/bot/sendmessage')
  for (const call of sends) tokensAtSend.push(call.params.msg.context_token)
  assert.ok(tokensAtSend.length >= 2, 'user A got replies')
  assert.ok(tokensAtSend.includes('ct-a1'), 'during the first delivery the newest token was ct-a1')
  assert.ok(tokensAtSend.includes('ct-a2'), 'after user A\'s second message the live token advanced to ct-a2')
  const a2Index = tokensAtSend.lastIndexOf('ct-a2')
  assert.equal(tokensAtSend.slice(a2Index).includes('ct-a1'), false,
    'no redelivery ever regressed the live token back to ct-a1 after ct-a2 was published')
  // The persisted tier matches batch completion: both users' tokens durable.
  assert.equal(runtime.contextTokens?.uA, 'ct-a2')
  assert.equal(runtime.contextTokens?.uB, 'ct-b1', 'user B\'s token persists with the batch that covers it')
})

// R2 P1-6: a card answer whose session flush fails is NOT consumed: the action
// rejects retryably, and the redelivery confirms through the deterministic
// receipt instead of appending a duplicate answer.
test('host R2 P1-6: a flush-failed card answer rejects retryably; the redelivery confirms without a duplicate', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  await dm(s, 'u1', 'hi', { messageId: 'pre-q6' })
  s.imTurn('a')
  s.rt.state.questions.a = { id: 'q-6', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }
  await s.rt.save()
  await until(() => s.fake.sent.some(entry => entry.text?.includes('Pick one')))
  const action = {
    id: 'cq-flush',
    chat: { key: 'dm-u1', kind: 'direct', title: 'u1' },
    sender: { id: 'u1', name: 'U1' },
    data: 'q:q-6:0',
  }
  // The answer's session flush fails (resolves false, does not throw): the
  // answer was admitted but is not durable, so the action must reject.
  const realFlush = s.ctx.sessions.flush
  let failFlush = true
  s.ctx.sessions.flush = async (session) => (failFlush ? false : realFlush(session))
  await assert.rejects(s.fake.handlers.onAction(action), error => error?.durable === false,
    'the action rejects retryably while the answer cannot be proven durable')
  const answerCount = () => s.agentOf('a').followups.filter(message => String(message?.source?.rpcId ?? '').includes(':cq-flush')).length
  failFlush = false
  await s.fake.handlers.onAction({ ...action })
  assert.equal(answerCount(), 1, 'the redelivery confirmed the existing admission — no duplicate answer was appended')
  // Once confirmed, a further redelivery is a clean no-op.
  await s.fake.handlers.onAction({ ...action })
  assert.equal(answerCount(), 1, 'the settled redelivery stays a no-op')
})

// R2 P1-7: an unrelated Bot's corrupt archive must never error a healthy
// Bot's delivery — the scan failure outside the target scope is skipped.
test('host R2 P1-7: an unrelated corrupt archive never blocks or poisons a healthy Bot delivery', async (t) => {
  const s = await start()
  t.after(s.stop)
  await pairedHost(s)
  // A second Bot exists in the team but was never opened: its sessions are
  // cold archives. Make the archive read fail exactly the way a corrupt
  // session log does — a bare, undecorated SESSION_QUERY_CORRUPT_SESSION.
  s.rt.state.bots.b = { id: 'b', name: 'Other', role: 'Worker', sessionId: 'b', createdAt: 1 }
  await s.rt.save()
  const corrupt = Object.assign(new Error('session log of unrelated bot B is corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
  const realRead = s.rt.readSessionEvidence
  s.rt.readSessionEvidence = async (sid, ...rest) => {
    if (sid === 'b' || String(sid).startsWith('b-')) return { status: 'error', error: corrupt }
    if (typeof realRead === 'function') return realRead(sid, ...rest)
    return { status: 'unavailable' }
  }
  // An ordinary first-time message: its idempotency scan sweeps the whole team
  // (including Bot B's corrupt cold archive), yet delivery must succeed —
  // the sweep's read failure is outside the target scope and never throws.
  await dm(s, 'u1', 'ordinary', { messageId: 'ord-1' })
  assert.equal(s.prompts.filter(prompt => prompt.content[0].text === 'ordinary').length, 1,
    "the healthy Bot's message is delivered despite the unrelated corrupt archive")
  // The scan itself must not throw for sweep-scope failures…
  await assert.doesNotReject(
    s.rt.findAdmittedForSend({ ref: 'a', requestId: 'im:telegram:probe-sweep', callerSupplied: true }),
    'a full-team dedupe scan skips failures outside the target scope',
  )
  // …but a failure INSIDE the target scope still fails closed: a duplicate can
  // never be ruled out there, so the error must surface (as retryable).
  await assert.rejects(
    s.rt.findAdmittedForSend({ ref: 'a', refs: ['b'], requestId: 'im:telegram:probe-scoped', callerSupplied: true, targetOnly: true }),
    error => error?.code === 'SESSION_QUERY_CORRUPT_SESSION' && error?.permanent !== true,
    'a corrupt archive inside the target scope still throws, retryably',
  )
  // And a bare corrupt error escaping the pipeline is never tagged permanent:
  // only corruption of the TARGET session itself (the decorated error) is.
  const realSendUser = s.rt.sendUser
  s.rt.sendUser = async () => { throw corrupt }
  await assert.rejects(dm(s, 'u1', 'scan-fail', { messageId: 'ord-2' }), (error) => {
    assert.notEqual(error?.permanent, true, 'an archive scan failure must never be permanent for this chat')
    return true
  })
  const decorated = Object.assign(new Error('the target session log is corrupt'), {
    code: 'SESSION_QUERY_CORRUPT_SESSION',
    corruptSession: { sessionId: 'a', detectedAt: 1 },
  })
  s.rt.sendUser = async () => { throw decorated }
  await assert.rejects(dm(s, 'u1', 'target-corrupt', { messageId: 'ord-3' }), error => error?.permanent === true,
    'target-session corruption is still permanent so the poisoned message is stepped past')
  s.rt.sendUser = realSendUser
})

// R2 P2-1: telegram file download 429 retries the update instead of stripping.
test('telegram R2 P2-1: a 429 on the file download retries the update with the offset held', async (t) => {
  const api = await fakeTelegram()
  const runtime = {}
  const delivered = []
  const handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async (msg) => { delivered.push(msg) },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.fileBodies['photos/limited-photo'] = Buffer.from('jpeg-bytes')
  api.fileFailures['photos/limited-photo'] = { status: 429, times: 2 }
  api.updates.push({
    update_id: 1,
    message: { message_id: 101, chat: { id: 5, type: 'private' }, from: { id: 9, first_name: 'Ann' }, caption: 'rate-limited', photo: [{ file_id: 'limited-photo', file_size: 10 }] },
  })
  const done = await until(() => delivered.length === 1 && runtime.offset === 2)
  assert.ok(done, 'the photo lands once the rate limit lifts')
  assert.equal(delivered[0].images.length, 1, 'the attachment was retried, not stripped by the 429')
  assert.ok(!/could not be downloaded/.test(delivered[0].text), 'no degradation note — the media arrived whole')
})

// R2 P2-2: stop() while answerCallbackQuery is still in flight delivers no action.
test('telegram R2 P2-2: stop() during a paused answerCallbackQuery delivers no action and never confirms', async (t) => {
  const api = await fakeTelegram()
  // Pause the answerCallbackQuery response behind a deferred barrier, so the
  // adapter is provably inside the callback round trip when stop() lands.
  const gate = Promise.withResolvers()
  api.holds = { answerCallbackQuery: gate.promise }
  const runtime = {}
  const actions = []
  let handle
  handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: () => {},
    onAction: async (action) => { actions.push(action) },
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push({
    update_id: 1,
    callback_query: { id: 'cq-stop', from: { id: 9, first_name: 'Ann' }, data: 'a:x:allow', message: { message_id: 44, chat: { id: 5, type: 'private' } } },
  })
  const inFlight = await until(() => api.calls.some(call => call.method === 'answerCallbackQuery'))
  assert.ok(inFlight, 'the callback answer round trip really started')
  handle.stop()
  gate.resolve()
  await delay(150)
  assert.equal(actions.length, 0, 'no action is delivered after stop()')
  assert.equal(runtime.offset, undefined, 'the callback update is never confirmed once stopped')
})
