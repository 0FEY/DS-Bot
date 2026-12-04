import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const method = req.url.split('/').pop()
      const params = JSON.parse(body || '{}')
      calls.push({ method, params })
      let result = true
      if (method === 'getMe') result = { id: 7, username: 'fakebot', is_bot: true }
      else if (method === 'getUpdates') {
        const offset = Number(params.offset ?? 0)
        result = updates.filter(u => typeof u.update_id === 'number' && u.update_id >= offset)
      }
      const answer = () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, result }))
      }
      // An idle long poll does not answer at once, or the test would spin.
      if (method === 'getUpdates' && result.length === 0) setTimeout(answer, 20)
      else answer()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    api: `http://127.0.0.1:${server.address().port}`,
    calls,
    updates,
    close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) }),
  }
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
  let handle
  handle = telegram.connect({ token: 'TOKEN' }, tgEnv(api.api, runtime), {
    onMessage: async () => { handle.stop() },
    onAction: () => {},
    onStatus: () => {},
  })
  t.after(async () => { handle.stop(); await api.close() })
  api.updates.push(privateMessage(1, 101, 'one'))
  await until(() => api.calls.some(call => call.method === 'getUpdates'))
  await delay(200)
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
  }
  const server = createServer((req, res) => {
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
  await until(() => fake.acks.includes('e-first') && fake.acks.includes('e-second'))
  await delay(100)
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
      handlers.onStatus({ state: 'ready', account: { id: 'bot1', name: '@fakebot' } })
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
  const agentOf = (id) => ({
    id,
    session: { id, requestHeader: () => undefined, snapshotEvents: () => [] },
    followup() {},
    steer() {},
    cancel() {},
    inbox: { nextStep: [], nextTurn: [], remove: () => false },
    async whenIdle() {},
  })
  Object.assign(ctx, {
    llm: { listProviders: () => [] },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: {
      prompt: async (request) => { prompts.push(request); return { ok: true } },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
    },
    sessions: { flush: async () => true },
  })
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
  return { ctx, rt, home, fake, prompts, close, stop }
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
  assert.ok(one.seenInbound.includes(`${conn.id}:dm-u1:wx-1`))
  assert.ok(one.seenInbound.includes(`${conn.id}:dm-u1:wx-2`))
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
  assert.equal(existsSync(file), false, 'the runtime file is deleted')
  await delay(700)
  assert.equal(existsSync(file), false, 'neither the debounced write nor an in-flight one may resurrect the file')
  // A second connection whose load finished long ago behaves the same.
  const conn2 = await add(s)
  await until(() => s.fake.connects >= 2)
  s.fake.env.runtime.set({ cursor: 'cur-2' })
  await delay(600)
  s.fake.env.runtime.set({ cursor: 'cur-3' })
  await s.rt.imEndpoint('im-remove', { id: conn2.id })
  const file2 = join(s.home, 'im', `${conn2.id}.json`)
  await delay(700)
  assert.equal(existsSync(file2), false, 'a write queued during removal is skipped or settled before the delete, never after it')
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
  assert.equal(existsSync(file), false, 'the runtime file is deleted')
  await delay(900)
  assert.equal(existsSync(file), false, 'the in-flight load must not write the runtime file back after the connection is gone')
})
