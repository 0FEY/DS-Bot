// Regression tests for durable atomic writes (flush before rename / WAL unlink, #2238).
// Covers files.js helpers and every critical host writer fixed in Track S8-10:
// secrets.js, api/auth.js, memory.js (+ memory-pending.js WAL), browser/session.js,
// learning.js, and secret-refs.js.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createApiAuth } from '../src/host/api/auth.js'
import { createSession } from '../src/host/browser/session.js'
import { writeFileFlushed, writeFileFlushedSync } from '../src/host/files.js'
import { PENDING_FILE } from '../src/host/memory-pending.js'
import { createSecretRefs } from '../src/host/secret-refs.js'
import { fakeContext } from './fake-ctx.js'

const cjsFs = createRequire(import.meta.url)('node:fs')

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  return dir
}

function spyFs(t) {
  const events = []
  const origWriteFile = fsp.writeFile
  const origAppendFile = fsp.appendFile
  const origRename = fsp.rename
  const origUnlink = fsp.unlink
  const origWriteFileSync = fs.writeFileSync
  const origRenameSync = fs.renameSync
  const origFsyncSync = cjsFs.fsyncSync

  let fsyncSyncCalls = 0
  cjsFs.fsyncSync = function (...args) {
    fsyncSyncCalls += 1
    events.push({ op: 'fsyncSync' })
    return origFsyncSync.apply(this, args)
  }
  fsp.writeFile = async (path, data, options) => {
    events.push({
      op: 'writeFile',
      path: String(path),
      flush: typeof options === 'object' && options?.flush === true,
      mode: typeof options === 'object' ? options?.mode : undefined,
      flag: typeof options === 'object' ? options?.flag : undefined,
    })
    return origWriteFile(path, data, options)
  }
  fsp.appendFile = async (path, data, options) => {
    events.push({
      op: 'appendFile',
      path: String(path),
      flush: typeof options === 'object' && options?.flush === true,
    })
    return origAppendFile(path, data, options)
  }
  fsp.rename = async (src, dst) => {
    events.push({ op: 'rename', src: String(src), dst: String(dst) })
    return origRename(src, dst)
  }
  fsp.unlink = async (path) => {
    events.push({ op: 'unlink', path: String(path) })
    return origUnlink(path)
  }
  fs.writeFileSync = function (path, data, options) {
    events.push({
      op: 'writeFileSync',
      path: String(path),
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
      mode: typeof options === 'object' ? options?.mode : undefined,
      flag: typeof options === 'object' ? options?.flag : undefined,
    })
    return origWriteFileSync.call(this, path, data, options)
  }
  fs.renameSync = function (src, dst) {
    events.push({ op: 'renameSync', src: String(src), dst: String(dst) })
    return origRenameSync.call(this, src, dst)
  }
  syncBuiltinESMExports()
  t.after(() => {
    cjsFs.fsyncSync = origFsyncSync
    fsp.writeFile = origWriteFile
    fsp.appendFile = origAppendFile
    fsp.rename = origRename
    fsp.unlink = origUnlink
    fs.writeFileSync = origWriteFileSync
    fs.renameSync = origRenameSync
    syncBuiltinESMExports()
  })
  return { events, fsyncSyncCount: () => fsyncSyncCalls }
}

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writing', model: 'deepseek/v4', instructions: '', capabilities: [], createdAt: 2 },
  },
  rooms: {},
  capabilities: { items: {} },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

test('files.js writeFileFlushed forces flush: true and syncs FileHandle without mutating caller options', async (t) => {
  const dir = tempDir(t, 'ds-bot-flush-helper-')
  const p1 = join(dir, 'string-opt.txt')
  const p2 = join(dir, 'obj-opt.txt')
  const p3 = join(dir, 'no-opt.txt')

  const fh = await fsp.open(join(dir, 'probe'), 'w')
  const fhProto = Object.getPrototypeOf(fh)
  await fh.close()
  let handleSyncs = 0
  const origSync = fhProto.sync
  fhProto.sync = function (...args) {
    handleSyncs += 1
    return origSync.apply(this, args)
  }
  t.after(() => { fhProto.sync = origSync })

  const spy = spyFs(t)
  const callerOpts = { encoding: 'utf8', mode: 0o600, flag: 'wx' }
  await writeFileFlushed(p1, 'hello', 'utf8')
  await writeFileFlushed(p2, 'world', callerOpts)
  await writeFileFlushed(p3, Buffer.from('bytes'))

  assert.equal('flush' in callerOpts, false, 'caller options object must not be mutated')
  const writes = spy.events.filter(e => e.op === 'writeFile')
  assert.equal(writes.length, 3)
  assert.deepEqual(writes.map(w => w.flush), [true, true, true])
  assert.equal(writes[1].mode, 0o600)
  assert.equal(writes[1].flag, 'wx')
  assert.equal(handleSyncs, 3, 'real FileHandle.sync() must run on every flushed async write')
  assert.equal(readFileSync(p1, 'utf8'), 'hello')
  assert.equal(readFileSync(p2, 'utf8'), 'world')
  assert.equal(readFileSync(p3, 'utf8'), 'bytes')
})

test('files.js writeFileFlushedSync converts strings to Buffers so Node actually executes fsyncSync', (t) => {
  const dir = tempDir(t, 'ds-bot-flush-sync-')
  const p1 = join(dir, 'str.txt')
  const p2 = join(dir, 'buf.bin')
  const spy = spyFs(t)

  const callerOpts = { encoding: 'utf8', mode: 0o600 }
  writeFileFlushedSync(p1, 'hello-utf8-✓', callerOpts)
  writeFileFlushedSync(p2, Buffer.from('raw-bytes'), { flag: 'wx', mode: 0o600 })

  assert.equal('flush' in callerOpts, false, 'caller options object must not be mutated')
  const writes = spy.events.filter(e => e.op === 'writeFileSync')
  assert.equal(writes.length, 2)
  assert.deepEqual(writes.map(w => w.flush), [true, true])
  assert.deepEqual(writes.map(w => w.isBuffer), [true, true], 'strings must be encoded to Buffers to bypass Node writeFileUtf8 fast path')
  assert.equal(spy.fsyncSyncCount(), 2, 'real fs.fsyncSync() must execute for both string and Buffer writes')
  assert.equal(readFileSync(p1, 'utf8'), 'hello-utf8-✓')
  assert.equal(readFileSync(p2, 'utf8'), 'raw-bytes')
})

test('secrets.js flushes temp file before replacing secrets.json and survives reload', async (t) => {
  const home = tempDir(t, 'ds-bot-flush-secrets-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  createRuntime(ctx, { home })
  t.after(() => ctx.dispose())

  const secretPath = join(home, 'secrets.json')
  const value = `val-${randomBytes(8).toString('hex')}`
  const spy = spyFs(t)

  const res = await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'secret-set', payload: { name: 'TEST_TOKEN', value, purpose: 'durability check' } }),
  }))
  const body = await res.json()
  assert.equal(body.ok, true)

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${secretPath}.`) && e.path.endsWith('.tmp'))
  const renameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === secretPath)
  assert.ok(writeIdx >= 0, 'expected temp write for secrets.json')
  assert.ok(renameIdx > writeIdx, 'temp write must finish before replacing secrets.json')
  assert.equal(spy.events[writeIdx].flush, true, 'secrets.json temp write must pass flush: true')
  assert.equal(spy.events[writeIdx].mode, 0o600)

  // Real reload round-trip from disk.
  await ctx.dispose()
  const ctx2 = fakeContext()
  ctx2.sessions = { flush: async () => {} }
  ctx2.workspaceRegistry = { archiveSession: async () => {} }
  const rt2 = createRuntime(ctx2, { home })
  t.after(() => ctx2.dispose())
  await rt2.loadSecrets()
  assert.equal(rt2.secretValue('TEST_TOKEN'), value)
})

test('api/auth.js flushes api-tokens.json, api-config.json, and api-token-usage.json before rename', async (t) => {
  const home = tempDir(t, 'ds-bot-flush-apiauth-')
  const auth = createApiAuth({
    home,
    readOnly: () => undefined,
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  t.after(() => auth.dispose())

  const spy = spyFs(t)
  const created = auth.createToken({ name: 'ci-token', scopes: ['read'] })
  auth.updateConfig({ enabled: true, port: 17831 })

  const tokensPath = join(home, 'api-tokens.json')
  const configPath = join(home, 'api-config.json')
  const tokenWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${tokensPath}.`) && e.path.endsWith('.tmp'))
  const tokenRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === tokensPath)
  assert.ok(tokenWriteIdx >= 0 && tokenRenameIdx > tokenWriteIdx, 'api-tokens.json must write temp before renameSync')
  assert.equal(spy.events[tokenWriteIdx].flush, true)
  assert.equal(spy.events[tokenWriteIdx].isBuffer, true)

  const configWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${configPath}.`) && e.path.endsWith('.tmp'))
  const configRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === configPath)
  assert.ok(configWriteIdx >= 0 && configRenameIdx > configWriteIdx, 'api-config.json must write temp before renameSync')
  assert.equal(spy.events[configWriteIdx].flush, true)
  assert.equal(spy.events[configWriteIdx].isBuffer, true)
  assert.ok(spy.fsyncSyncCount() >= 2, 'real fsyncSync must run for api-tokens.json and api-config.json')

  // Verify async usage sidecar write flushes before rename.
  const req = {
    headers: { authorization: `Bearer ${created.token}`, host: '127.0.0.1:17831' },
    url: '/v1/bots',
    socket: { remoteAddress: '127.0.0.1' },
  }
  const verified = await auth.authenticate(req)
  assert.equal(verified.ok, true)
  await auth.flushUsage()

  const usagePath = join(home, 'api-token-usage.json')
  const usageWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${usagePath}.`) && e.path.endsWith('.tmp'))
  const usageRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === usagePath)
  assert.ok(usageWriteIdx >= 0 && usageRenameIdx > usageWriteIdx, 'api-token-usage.json must write temp before rename')
  assert.equal(spy.events[usageWriteIdx].flush, true)

  // Real reload round-trip from disk.
  const reloaded = createApiAuth({
    home,
    readOnly: () => undefined,
    botOf: () => undefined,
    roomOf: () => undefined,
  })
  t.after(() => reloaded.dispose())
  assert.equal(reloaded.getConfig().port, 17831)
  const check = await reloaded.authenticate(req)
  assert.equal(check.ok, true)
})

test('memory.js flushes pending.json, memory files, journal appends, and .seen cursor before rename/unlink', async (t) => {
  const home = tempDir(t, 'ds-bot-flush-memory-')
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())

  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const spy = spyFs(t)

  const reply = await tool('bot_remember', { text: 'Always flush before rename', topic: 'durability' }, 'b2')
  assert.match(reply, /Saved/i)

  const pendingTarget = join(home, 'memory', PENDING_FILE)
  const topicTarget = join(home, 'memory', 'bots', 'b2', 'durability.md')
  const journalTarget = join(home, 'memory', 'journal.jsonl')

  const pendingWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.pending.json.') && e.path.endsWith('.tmp'))
  const pendingRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === pendingTarget)
  const topicWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.durability.md.') && e.path.endsWith('.tmp'))
  const topicRenameIdx = spy.events.findIndex(e => (e.op === 'rename' || e.op === 'renameSync') && e.dst === topicTarget)
  const journalAppendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === journalTarget)
  const pendingUnlinkIdx = spy.events.findIndex(e => e.op === 'unlink' && e.path === pendingTarget)

  assert.ok(pendingWriteIdx >= 0 && pendingRenameIdx > pendingWriteIdx, 'pending.json temp write must precede rename')
  assert.equal(spy.events[pendingWriteIdx].flush, true, 'pending.json temp write must pass flush: true')

  assert.ok(topicWriteIdx >= 0 && topicRenameIdx > topicWriteIdx, 'memory file temp write must precede rename')
  assert.equal(spy.events[topicWriteIdx].flush, true, 'memory file temp write must pass flush: true')

  assert.ok(journalAppendIdx > topicRenameIdx, 'journal append must follow step writes')
  assert.equal(spy.events[journalAppendIdx].flush, true, 'journal.jsonl append must pass flush: true before pending.json unlink')
  assert.ok(pendingUnlinkIdx > journalAppendIdx, 'pending.json unlink must happen after flushed journal append')
  assert.equal(existsSync(pendingTarget), false, 'pending.json must be unlinked after commit')

  // Trigger synchronous .seen write via freshMemoryView().
  const beforeSyncCount = spy.fsyncSyncCount()
  const view = rt.freshMemoryView('b2')
  assert.ok(view, 'freshMemoryView should return current memory view')
  const seenWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.includes('.seen.'))
  const seenRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst.endsWith('.seen'))
  assert.ok(seenWriteIdx >= 0 && seenRenameIdx > seenWriteIdx, '.seen cursor must write temp before renameSync')
  assert.equal(spy.events[seenWriteIdx].flush, true)
  assert.equal(spy.events[seenWriteIdx].isBuffer, true)
  assert.ok(spy.fsyncSyncCount() > beforeSyncCount, '.seen sync write must invoke fsyncSync')

  // Real reload round-trip.
  await ctx.dispose()
  const ctx2 = fakeContext()
  const rt2 = createRuntime(ctx2, { home })
  t.after(() => ctx2.dispose())
  const recalled = await rt2.teamTools.find(d => d.name === 'bot_recall').execute({ query: 'flush before rename' }, { agent: { id: 'b2' } })
  assert.match(recalled, /Always flush before rename/)
})

test('browser/session.js flushes cookies.json temp file before rename on close', async (t) => {
  const dir = tempDir(t, 'ds-bot-flush-cookies-')
  const cookieFile = join(dir, 'cookies.json')
  const page = new EventEmitter()
  let closed = false
  Object.assign(page, {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    isClosed: () => closed,
    url: () => 'https://example.test/',
    title: async () => 'Example',
    close: async () => { closed = true; page.emit('close') },
  })
  const context = new EventEmitter()
  context.pages = () => [page]
  context.cookies = async () => [{ name: 'sid', value: 'cookie-val', domain: 'example.test', path: '/', expires: 2_000_000_000 }]
  context.close = async () => {}

  const session = createSession({
    context, page, botId: 'b1', userDataDir: dir,
    cookieFile, downloadDir: async () => dir,
  })
  const spy = spyFs(t)
  await session.close()

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${cookieFile}.`) && e.path.endsWith('.partial'))
  const renameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === cookieFile)
  assert.ok(writeIdx >= 0 && renameIdx > writeIdx, 'cookies.json temp write must precede rename')
  assert.equal(spy.events[writeIdx].flush, true)
  assert.equal(spy.events[writeIdx].flag, 'wx')
  assert.equal(spy.events[writeIdx].mode, 0o600)

  const parsed = JSON.parse(readFileSync(cookieFile, 'utf8'))
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].name, 'sid')
  assert.equal(parsed[0].value, 'cookie-val')
})

test('learning.js flushes both learning/state.json and AGENTS.md temp files before rename', async (t) => {
  const home = tempDir(t, 'ds-bot-flush-learning-home-')
  const projectRaw = tempDir(t, 'ds-bot-flush-learning-proj-')
  mkdirSync(join(projectRaw, '.git'))
  const folder = realpathSync(projectRaw)

  const seed = JSON.parse(JSON.stringify(TEAM))
  seed.bots.b2.workDir = folder
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))

  const ownChat = [
    { event: { seq: 10, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember this rule.' }] } } },
    { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Done.' }] } } } },
  ]
  const replies = [
    JSON.stringify({ action: 'none', reason: 'no skill' }),
    JSON.stringify({ action: 'edit', edits: [{ op: 'add', after: '', text: '# Project\n- Flush before rename.', why: 'Repeated guidance.' }] }),
  ]

  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
      async* stream() {
        const text = replies.shift() ?? ''
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    sessionController: {
      resolveAgent: async sessionId => ({
        agent: {
          id: sessionId,
          session: {
            id: sessionId,
            seq: 12,
            requestHeader: () => ({ config: { provider: 'deepseek', model: 'v4' } }),
          },
        },
      }),
      selectModel: async () => {},
      page: async () => ({ records: ownChat, hasMore: false }),
    },
    sessions: { messageProjections: [] },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return origRegister(options) }

  const rt = createRuntime(ctx, {
    home,
    memoryReviewDelayMs: 60_000,
    learningTimes: { minTurnMs: 0, idleMs: 0, intervalMs: 0, tickMs: 100_000 },
  })
  t.after(() => ctx.dispose())
  await rt.load()

  const call = async (endpoint, payload = {}) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  const spy = spyFs(t)
  ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'running' })
  ctx.emit('agent/status', { agent: { id: 'b2' }, status: 'idle' })
  await rt.learningRun()

  const learningPath = join(home, 'learning', 'state.json')
  const stateWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${learningPath}.`) && e.path.endsWith('.tmp'))
  const stateRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === learningPath)
  assert.ok(stateWriteIdx >= 0 && stateRenameIdx > stateWriteIdx, 'learning/state.json temp write must precede rename')
  assert.equal(spy.events[stateWriteIdx].flush, true)

  const stateRes = await call('state')
  const proposal = stateRes.value.learning.b2[0]
  assert.ok(proposal, 'expected AGENTS.md proposal')

  const answer = await call('learning-answer', { id: proposal.id, approve: true })
  assert.equal(answer.value.applied, true)

  const agentsPath = join(folder, 'AGENTS.md')
  const agentsWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${agentsPath}.`) && e.path.endsWith('.tmp'))
  const agentsRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === agentsPath)
  assert.ok(agentsWriteIdx >= 0 && agentsRenameIdx > agentsWriteIdx, 'AGENTS.md temp write must precede rename')
  assert.equal(spy.events[agentsWriteIdx].flush, true)
  assert.equal(readFileSync(agentsPath, 'utf8'), '# Project\n- Flush before rename.\n')
})

test('secret-refs.js flushes .salt, ref handles, and sync shell secret files before rename', async (t) => {
  const home = tempDir(t, 'ds-bot-flush-secretrefs-')
  const refs = createSecretRefs({ home, warn: () => {} })
  t.after(() => refs.dispose())

  const spy = spyFs(t)
  const secretVal = `ref-val-${randomBytes(8).toString('hex')}`
  const handle = await refs.issueRef({ botId: 'b2', sessionId: 's1', requestId: 'req-1', value: secretVal })

  const saltPath = join(home, 'secret-refs', '.salt')
  const saltWrite = spy.events.find(e => e.op === 'writeFile' && e.path === saltPath)
  assert.ok(saltWrite, 'initial .salt creation must write saltPath')
  assert.equal(saltWrite.flush, true)
  assert.equal(saltWrite.flag, 'wx')
  assert.equal(saltWrite.mode, 0o600)

  const refWriteIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.includes('.json.') && e.path.endsWith('.partial'))
  const refRenameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst.startsWith(join(home, 'secret-refs')) && e.dst.endsWith('.json'))
  assert.ok(refWriteIdx >= 0 && refRenameIdx > refWriteIdx, 'secret-ref temp write must precede rename')
  assert.equal(spy.events[refWriteIdx].flush, true)

  // Real consume round-trip.
  const consumed = await refs.consumeRef(handle, { botId: 'b2' })
  assert.equal(consumed, secretVal)

  // Synchronous shell secret file write path.
  const beforeSyncCount = spy.fsyncSyncCount()
  const shellVal = `sh-val-${randomBytes(8).toString('hex')}`
  const shellPath = refs.ensureShellFileSync('b2', 'API_TOKEN', shellVal)
  const shellWriteIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${shellPath}.`) && e.path.endsWith('.partial'))
  const shellRenameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === shellPath)
  assert.ok(shellWriteIdx >= 0 && shellRenameIdx > shellWriteIdx, 'sync shell secret file must write temp before renameSync')
  assert.equal(spy.events[shellWriteIdx].flush, true)
  assert.equal(spy.events[shellWriteIdx].isBuffer, true)
  assert.equal(spy.events[shellWriteIdx].flag, 'wx')
  assert.equal(spy.events[shellWriteIdx].mode, 0o600)
  assert.ok(spy.fsyncSyncCount() > beforeSyncCount, 'sync shell secret file write must invoke fsyncSync')
  assert.equal(readFileSync(shellPath, 'utf8'), shellVal)
})
