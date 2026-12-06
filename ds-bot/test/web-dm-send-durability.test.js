import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionController from '@deepseek-ai/dsh-api-session-controller'
import { SessionReferenceResolver, formatSessionReferenceMention } from '@deepseek-ai/dsh-session-reference'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { createRuntime } from '../index.js'
import {
  clearFailedSends,
  finishInFlightSend,
  isSendConfirmed,
  pendingFailedByChat,
  reconcileFailedSends,
  trackInFlightSend,
} from '../src/client/team-core/drafts.js'
import { DELIVERY_PHASE } from '../src/client/rpc-error.js'

const SessionPersistence = typeof Jsonl.apply === 'function' ? Jsonl : Jsonl.default

const tempDirs = []
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) } catch {}
  }
})

const textOf = message => (message?.content ?? []).map(block => block.text ?? '').join('\n')

const settle = async (check, ms = 5000, label = 'condition not reached') => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) await delay(15)
  assert.ok(check(), typeof label === 'function' ? label() : label)
}

// Atomic writers stage every durable file under a throwaway name and then rename or
// hardlink it into place. Nothing durable ever lives at a staging name, so a crash
// snapshot may freely drop one that vanishes mid-copy: it was either never committed
// or its committed replacement is copied at the target name instead.
//   ds-bot store/ledger/home-lock/phone: `<target>.<pid>.<random>.tmp`
//   ds-bot home-lock staging:            `<target>.tmp.<pid>.<uuid>`
//   ds-bot kill-list cache staging:      `<cachePath>.tmp-<pid>`
//   dsh session-persistence-jsonl:       `<finalPath>.<hex>.tmp`, `session.migration.<token>.jsonl.tmp`
//   dsh storage-json:                    `.<uuid>.tmp`, batch delete `<key>.json.deleting`
//   dsh mkdir staging (win32):           `.dsh-mkdir-XXXXXX` directories
const isTransientStagingName = name =>
  name.endsWith('.tmp') ||
  name.includes('.tmp.') ||
  name.includes('.tmp-') ||
  name.endsWith('.deleting') ||
  name.startsWith('.dsh-mkdir-')

// How long a copy retries a NON-staging entry that vanishes or locks mid-operation.
// ENOENT: POSIX renames atomically replace their target, so a durable file never
// disappears through replacement; a short window still bridges delete-plus-recreate
// or unlink-then-rename sequences before concluding the file was truly deleted.
// EPERM/EBUSY: Windows transiently locks entries mid-rename, so allow real disk time.
const SNAPSHOT_ENOENT_RETRY_MS = 150
const SNAPSHOT_BUSY_RETRY_MS = 2000
// Brief blocking backoff between retries. `Atomics.wait` parks ONLY this thread: it
// never runs this host's microtasks, libuv callbacks, or timers (notably the jsonl
// persistence LIVE_WRITE_BATCH_MAX_DELAY_MS flush), so no in-memory event can commit
// mid-copy, while libuv C++ worker threads and child processes still finish their
// in-flight syscalls — exactly what a real SIGKILL interrupts. Same pattern as
// ds-bot/src/host/files.js's synchronous rename retry.
const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4))
// Windows lock errors a rename-in-progress or indexer can raise transiently. EACCES
// only counts as a lock error on Windows: on POSIX it is a real permission failure
// that must surface loudly instead of being retried.
const isSnapshotBusyError = code =>
  code === 'EPERM' || code === 'EBUSY' || (process.platform === 'win32' && code === 'EACCES')

// Recursive crash-snapshot copy of a LIVE tree whose background writers keep staging,
// renaming, and deleting entries while the copy runs. Unlike `fs.cpSync` — which fails
// the whole copy when any entry disappears between its readdir and stat/copy steps —
// entries that vanish or sit mid-rename are retried or skipped exactly as a real
// SIGKILL snapshot would capture them:
// - staging files (`*.tmp*`/`.dsh-mkdir-*`/`*.deleting`) carry no committed state and
//   are skipped the instant they vanish or lock, since their content either never
//   committed or already landed at the rename target, which is copied on its own;
// - durable files deleted outright are skipped only after a short retry window, so an
//   entry caught inside a delete-plus-recreate or unlink-then-rename gap is still
//   captured instead of silently dropped;
// - durable files that stay locked past the busy window make the copy fail loudly
//   rather than silently corrupt the snapshot.
// No graceful shutdown or write quiescing ever happens: the copy races live writers
// exactly like an immediate SIGKILL, and per-file timing smears are crash-consistent
// states the host must survive anyway. EVERY step is synchronous on purpose —
// yielding to the event loop even once would let un-awaited flush timers commit
// in-memory events mid-copy and invalidate the instantaneous-crash guarantee.
// Returns `{ copied, skipped }` entry counts. `fsOps` can inject alternate fs
// primitives so tests script exact fault sequences.
const copyCrashSnapshotTree = (srcRoot, destRoot, {
  fsOps = {},
  now = Date.now,
  wait = ms => Atomics.wait(SYNC_WAIT, 0, 0, ms),
} = {}) => {
  const ops = {
    lstatSync: fsOps.lstatSync ?? lstatSync,
    readdirSync: fsOps.readdirSync ?? readdirSync,
    mkdirSync: fsOps.mkdirSync ?? mkdirSync,
    readlinkSync: fsOps.readlinkSync ?? readlinkSync,
    symlinkSync: fsOps.symlinkSync ?? symlinkSync,
    copyFileSync: fsOps.copyFileSync ?? copyFileSync,
  }
  const stats = { copied: 0, skipped: 0 }
  const copyEntry = (src, dest, name, inTransient) => {
    // Entries inside a transient staging tree are themselves transient: when their
    // `.dsh-mkdir-*` parent vanishes they all vanish together, and none of them may
    // burn the durable-entry retry window on their way out.
    const transient = inTransient || isTransientStagingName(name)
    const enoentDeadline = now() + SNAPSHOT_ENOENT_RETRY_MS
    const busyDeadline = now() + SNAPSHOT_BUSY_RETRY_MS
    for (;;) {
      let children
      try {
        const st = ops.lstatSync(src)
        if (st.isDirectory()) {
          // Read before creating: when the whole transient directory vanishes between
          // the parent's readdir and this step, copying it must skip WITHOUT leaving
          // an empty ghost directory behind in the snapshot.
          const entries = ops.readdirSync(src)
          ops.mkdirSync(dest, { recursive: true })
          children = entries.map(entry => [join(src, entry), join(dest, entry), entry])
        } else if (st.isSymbolicLink()) {
          // Verbatim, matching fs.cpSync's default handling of symlinks.
          ops.symlinkSync(ops.readlinkSync(src), dest)
        } else if (st.isFile()) {
          ops.copyFileSync(src, dest)
        } else {
          // Sockets/FIFOs/devices carry no durable state a crash snapshot could use.
          stats.skipped += 1
          return
        }
      } catch (error) {
        const code = error?.code
        if (code === 'ENOENT') {
          if (transient || now() >= enoentDeadline) {
            stats.skipped += 1
            return
          }
        } else if (isSnapshotBusyError(code)) {
          if (transient) {
            stats.skipped += 1
            return
          }
          if (now() >= busyDeadline) throw error
        } else {
          throw error
        }
        wait(5)
        continue
      }
      stats.copied += 1
      // Recurse outside this directory's retry try/catch: a child entry's failure is
      // never misread as a reason to retry the parent directory itself.
      if (children) {
        for (const [childSrc, childDest, entry] of children) copyEntry(childSrc, childDest, entry, transient)
      }
      return
    }
  }
  for (const entry of ops.readdirSync(srcRoot)) {
    copyEntry(join(srcRoot, entry), join(destRoot, entry), entry, false)
  }
  return stats
}

async function createRealDshWebHost(t, {
  baseDir: existingBaseDir,
  holdStreamFor,
  onStream,
  withSessionReferences = false,
  withJobs = false,
} = {}) {
  const baseDir = existingBaseDir ?? mkdtempSync(join(tmpdir(), 'ds-bot-3035-'))
  if (!existingBaseDir) tempDirs.push(baseDir)
  const home = join(baseDir, 'bot-home')
  const dshDir = join(baseDir, 'dsh')
  const teamDir = join(baseDir, 'team')
  mkdirSync(home, { recursive: true })
  mkdirSync(teamDir, { recursive: true })

  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(Storage)
  await root.plugin(StorageJson, { root: join(dshDir, 'storage') })
  await root.plugin(StorageDomain, { backend: 'json' })
  await root.plugin(SessionPersistence, { root: join(dshDir, 'sessions') })
  await root.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'never' })
  await root.plugin(SessionTitleService, { fallbackMaxWords: 8, fallbackMaxBytes: 120, maxTitleBytes: 120 })
  await root.plugin(WorkspaceRegistry)
  if (withSessionReferences) await root.plugin(SessionReferenceResolver)

  const holdGate = Promise.withResolvers()
  const holdStarted = Promise.withResolvers()
  let heldOnce = false

  class DurabilityTestAdapter extends LlmAdapter {
    async listModels(provider) {
      return [{ provider, id: 'm1', name: 'm1', inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } }]
    }
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } }
    }
    async *stream(options) {
      await onStream?.(options)
      const userTexts = options.messages.filter(m => m.role === 'user').map(textOf)
      const lastText = userTexts.at(-1) ?? ''
      if (holdStreamFor && !heldOnce && userTexts.some(t => t.includes(holdStreamFor))) {
        heldOnce = true
        holdStarted.resolve(options.sessionId)
        await new Promise((resolve) => {
          if (options.signal?.aborted) { resolve(); return }
          const onAbort = () => resolve()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          holdGate.promise.then(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
      }
      const reply = `Ack: ${lastText.slice(0, 64)}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['durability-test'], new DurabilityTestAdapter())
  await mountAgentLoopTestHarness(root)
  if (withJobs) {
    await root.plugin(LocalJobRegistry)
    await root.plugin(toolJobs)
  }

  const defaultSelection = { provider: 'durability-test', model: 'm1' }
  root.provide('agentDefaultModel', {
    currentSelection: () => ({ ...defaultSelection }),
    saveSelection: async (next) => { Object.assign(defaultSelection, next) },
  })

  const routes = new Map()
  root.provide('connection', {
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => { if (routes.get(route.path) === route) routes.delete(route.path) }
      },
    },
    listen: () => () => {},
  })

  await root.plugin(TypertRegistry)
  root.provide('typertGateway', {})
  root.provide('remoteAccess', { allows: () => true })
  root.provide('attachments', {
    imageLimits: {
      maxImageBytes: 5_000_000,
      maxImagesPerMessage: 4,
      maxMessageImageBytes: 20_000_000,
      maxImagePixels: 16_000_000,
      maxImageDimension: 4096,
      mediaTypes: ['image/png', 'image/jpeg'],
    },
    admitPromptContent: async content => content,
  })

  const uploadedFiles = new Map()
  const boundReceipts = new Set()
  root.provide('fileUploads', {
    registerAgentResolver: () => () => {},
    uploadStream: async ({ sessionId, name, data }) => {
      const chunks = []
      for await (const chunk of data) chunks.push(Buffer.from(chunk))
      const receiptId = `rcpt-${randomUUID()}`
      uploadedFiles.set(receiptId, { sessionId, name, bytes: Buffer.concat(chunks) })
      return { receiptId }
    },
    resolve: (agent, receiptId) => {
      const entry = uploadedFiles.get(receiptId)
      if (!entry || entry.sessionId !== agent.id || boundReceipts.has(receiptId)) return undefined
      return { type: 'file', attachment: { attachmentId: `att-${receiptId}`, name: entry.name, bytes: entry.bytes.length } }
    },
    bindPrompt: (_agent, receiptIds) => {
      let committed = false
      return {
        commit() {
          committed = true
          for (const id of receiptIds) boundReceipts.add(id)
        },
        [Symbol.dispose]() {
          if (!committed) return
        },
      }
    },
  })
  root.provide('skills', { register: () => () => {} })
  root.provide('fs', {
    processPathFromHostPath: p => p,
    processPath: p => p,
    resolve: async p => p,
  })
  await root.plugin(SessionController, { nativeOpen: false })

  await (root.workspaceRegistry.resolveByPath(teamDir) ?? root.workspaceRegistry.create(teamDir, 'DS Bot'))

  let rt
  const plugin = {
    name: 'ds-bot-durability-test',
    inject: ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection', ...(withJobs ? ['jobs'] : [])],
    apply(ctx) {
      rt = createRuntime(ctx, { home, memory: false })
    },
  }
  const fiber = root.plugin(plugin)
  await settle(() => rt !== undefined && routes.has('/api/bot'), 5000, 'ds-bot /api/bot route did not mount')

  const postBot = async (endpoint, payload) => {
    const route = routes.get('/api/bot')
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    }))
    return { status: response.status, body: await response.json() }
  }

  const uploadBinary = async ({ sessionId, name, bytes }) => {
    const route = routes.get('/api/bot/upload')
    const response = await route.fetch(new Request('http://127.0.0.1/api/bot/upload', {
      method: 'POST',
      headers: {
        'x-upload-kind': 'file',
        'x-file-name': encodeURIComponent(name),
        'x-session-id': sessionId,
        'content-type': 'application/octet-stream',
      },
      body: bytes,
    }))
    return { status: response.status, body: await response.json() }
  }

  // Copies on-disk state immediately without running graceful host shutdown/flush,
  // faithfully simulating an immediate SIGKILL right after HTTP 200.
  const snapshotCrashDisk = () => {
    const crashDir = mkdtempSync(join(tmpdir(), 'ds-bot-3035-crash-'))
    tempDirs.push(crashDir)
    copyCrashSnapshotTree(baseDir, crashDir)
    rmSync(join(crashDir, 'bot-home', 'state.lock'), { force: true })
    return crashDir
  }

  t.after(async () => {
    holdGate.resolve()
    try { await fiber?.dispose?.() } catch {}
    try { await root.stop() } catch {}
  })

  return {
    root,
    rt,
    routes,
    baseDir,
    home,
    dshDir,
    postBot,
    uploadBinary,
    snapshotCrashDisk,
    holdGate,
    holdStarted,
    uploadedFiles,
  }
}

async function readAllHistoryEvents(host, sessionId) {
  const events = []
  let beforeSeq
  for (;;) {
    const page = await host.root.sessionController.page({
      address: { kind: 'session', sessionId },
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      maxMessages: 50,
    }, AbortSignal.timeout(5000))
    const batch = (page.records ?? []).map(r => r.event)
    events.unshift(...batch)
    if (!page.hasMore || batch.length === 0) break
    beforeSeq = batch[0].seq
  }
  return events
}

// Scripts exact fs fault sequences for the deterministic #3202 tests: every listed
// operation throws the injected error on the first `times` calls (default: forever)
// whose source path matches, then falls through to the real fs. Call counts per
// op+path expose retry behavior directly, so nothing here depends on timing.
const realSnapshotFsOps = { lstatSync, readdirSync, mkdirSync, readlinkSync, symlinkSync, copyFileSync }

const makeFaultySnapshotFs = faults => {
  const counts = new Map()
  const scripted = faults.map(fault => ({ ...fault, remaining: fault.times ?? Infinity }))
  const wrap = (op, real) => (...args) => {
    const key = `${op}:${String(args[0])}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    for (const fault of scripted) {
      if (fault.op === op && fault.remaining > 0 && args[0] === fault.path) {
        fault.remaining -= 1
        throw Object.assign(new Error(`${fault.code} (injected)`), { code: fault.code })
      }
    }
    return real(...args)
  }
  const fsOps = {}
  for (const [op, real] of Object.entries(realSnapshotFsOps)) {
    if (faults.some(fault => fault.op === op)) fsOps[op] = wrap(op, real)
  }
  return { fsOps, counts }
}

test('Issue #3202: crash snapshot copy retries and skips deterministic injected fs faults exactly as scripted', async (t) => {
  const makeTree = files => {
    const src = mkdtempSync(join(tmpdir(), 'ds-bot-3202-unit-'))
    tempDirs.push(src)
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(src, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content)
    }
    return src
  }
  const makeDest = () => {
    const dest = mkdtempSync(join(tmpdir(), 'ds-bot-3202-unit-crash-'))
    tempDirs.push(dest)
    return dest
  }
  const copyWith = (src, dest, faults) => {
    const { fsOps, counts } = makeFaultySnapshotFs(faults)
    let fakeNow = 0
    const stats = copyCrashSnapshotTree(src, dest, {
      fsOps,
      now: () => fakeNow,
      wait: ms => { fakeNow += ms },
    })
    return { stats, counts }
  }
  const countOf = (counts, op, path) => counts.get(`${op}:${String(path)}`) ?? 0

  await t.test('staging entries that vanish mid-copy are skipped instantly without retries', () => {
    const src = makeTree({
      'bot-home/durable.json': '{"durable":true}\n',
      'bot-home/state.json.123.w1.tmp': 'aborted write',
      'bot-home/state.json.456.w2.tmp': 'aborted write',
    })
    const dest = makeDest()
    const lstatVictim = join(src, 'bot-home', 'state.json.123.w1.tmp')
    const copyVictim = join(src, 'bot-home', 'state.json.456.w2.tmp')
    // Vanishing between the parent's readdir and the copy's lstat or copyFile step.
    const { stats, counts } = copyWith(src, dest, [
      { op: 'lstatSync', path: lstatVictim, code: 'ENOENT', times: 1 },
      { op: 'copyFileSync', path: copyVictim, code: 'ENOENT', times: 1 },
    ])
    assert.equal(stats.skipped, 2)
    // Transient entries never burn retry budget: exactly one attempt each.
    assert.equal(countOf(counts, 'lstatSync', lstatVictim), 1)
    assert.equal(countOf(counts, 'copyFileSync', copyVictim), 1)
    assert.equal(existsSync(join(dest, 'bot-home', 'state.json.123.w1.tmp')), false)
    assert.equal(existsSync(join(dest, 'bot-home', 'state.json.456.w2.tmp')), false)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })

  await t.test('non-staging entries inside a vanishing staging directory inherit its transience', () => {
    const src = makeTree({
      'bot-home/durable.json': '{"durable":true}\n',
      '.dsh-mkdir-x1y2/payload.txt': 'mid-flight payload',
    })
    const dest = makeDest()
    const payload = join(src, '.dsh-mkdir-x1y2', 'payload.txt')
    const { stats, counts } = copyWith(src, dest, [
      { op: 'lstatSync', path: payload, code: 'ENOENT', times: Infinity },
    ])
    assert.equal(stats.skipped, 1)
    // payload.txt is not itself a staging name; only the propagated transience of its
    // `.dsh-mkdir-*` parent keeps it from burning the 150ms ENOENT retry window, so a
    // single lstat must settle it. Without propagation it would retry ~30 times.
    assert.equal(countOf(counts, 'lstatSync', payload), 1)
    assert.equal(existsSync(join(dest, '.dsh-mkdir-x1y2', 'payload.txt')), false)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })

  await t.test('a durable file vanishing transiently is retried and still copied intact', () => {
    const src = makeTree({ 'bot-home/durable.json': '{"durable":true}\n' })
    const dest = makeDest()
    const durable = join(src, 'bot-home', 'durable.json')
    // A delete-plus-recreate or unlink-then-rename gap: ENOENT on two stat attempts,
    // then the file is back, and its copy step hits one last ENOENT before succeeding.
    const { stats, counts } = copyWith(src, dest, [
      { op: 'lstatSync', path: durable, code: 'ENOENT', times: 2 },
      { op: 'copyFileSync', path: durable, code: 'ENOENT', times: 1 },
    ])
    assert.equal(stats.skipped, 0)
    // copyFile failing once restarts the whole entry chain with a fresh lstat — the
    // recreated file may differ from what the first stat saw — so lstat runs 4 times.
    assert.equal(countOf(counts, 'lstatSync', durable), 4)
    assert.equal(countOf(counts, 'copyFileSync', durable), 2)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })

  await t.test('a durable file deleted for good is skipped after the retry window instead of throwing', () => {
    const src = makeTree({ 'bot-home/gone.json': '{"gone":true}\n' })
    const dest = makeDest()
    const gone = join(src, 'bot-home', 'gone.json')
    const { stats } = copyWith(src, dest, [
      { op: 'lstatSync', path: gone, code: 'ENOENT', times: Infinity },
    ])
    assert.equal(stats.skipped, 1)
    assert.equal(existsSync(join(dest, 'bot-home', 'gone.json')), false)
  })

  await t.test('transient EPERM/EBUSY locks on durable files recover on retry', () => {
    const src = makeTree({
      'bot-home/eperm.json': '{"lock":"eperm"}\n',
      'bot-home/ebusy.json': '{"lock":"ebusy"}\n',
    })
    const dest = makeDest()
    const eperm = join(src, 'bot-home', 'eperm.json')
    const ebusy = join(src, 'bot-home', 'ebusy.json')
    const { stats, counts } = copyWith(src, dest, [
      { op: 'copyFileSync', path: eperm, code: 'EPERM', times: 2 },
      { op: 'copyFileSync', path: ebusy, code: 'EBUSY', times: 1 },
    ])
    assert.equal(stats.skipped, 0)
    assert.equal(countOf(counts, 'copyFileSync', eperm), 3)
    assert.equal(countOf(counts, 'copyFileSync', ebusy), 2)
    assert.equal(readFileSync(join(dest, 'bot-home', 'eperm.json'), 'utf8'), '{"lock":"eperm"}\n')
    assert.equal(readFileSync(join(dest, 'bot-home', 'ebusy.json'), 'utf8'), '{"lock":"ebusy"}\n')
  })

  await t.test('EACCES is a transient lock error only on Windows; on POSIX it fails loudly', () => {
    const src = makeTree({ 'bot-home/eacces.json': '{"lock":"eacces"}\n' })
    const dest = makeDest()
    const target = join(src, 'bot-home', 'eacces.json')
    if (process.platform === 'win32') {
      const { stats, counts } = copyWith(src, dest, [
        { op: 'copyFileSync', path: target, code: 'EACCES', times: 2 },
      ])
      assert.equal(stats.skipped, 0)
      assert.equal(countOf(counts, 'copyFileSync', target), 3)
      assert.equal(readFileSync(join(dest, 'bot-home', 'eacces.json'), 'utf8'), '{"lock":"eacces"}\n')
    } else {
      assert.throws(
        () => copyWith(src, dest, [{ op: 'copyFileSync', path: target, code: 'EACCES', times: Infinity }]),
        error => error?.code === 'EACCES',
      )
    }
  })

  await t.test('a durable file locked past the busy deadline fails loudly instead of corrupting the snapshot', () => {
    const src = makeTree({ 'bot-home/stuck.json': '{"stuck":true}\n' })
    const dest = makeDest()
    const stuck = join(src, 'bot-home', 'stuck.json')
    assert.throws(
      () => copyWith(src, dest, [{ op: 'copyFileSync', path: stuck, code: 'EBUSY', times: Infinity }]),
      error => error?.code === 'EBUSY',
    )
  })

  await t.test('a transient staging directory vanishing before readdir leaves no empty ghost directory', () => {
    const src = makeTree({
      'bot-home/durable.json': '{"durable":true}\n',
      '.dsh-mkdir-zz99/payload.txt': 'mid-flight payload',
    })
    const dest = makeDest()
    const stagingDir = join(src, '.dsh-mkdir-zz99')
    // The whole `.dsh-mkdir-*` tree is removed between the parent's readdir and the
    // copy's own readdir: it must skip WITHOUT leaving an empty ghost directory behind.
    const { stats, counts } = copyWith(src, dest, [
      { op: 'readdirSync', path: stagingDir, code: 'ENOENT', times: Infinity },
    ])
    assert.equal(stats.skipped, 1)
    // The transient directory never burns retry budget either: exactly one readdir.
    assert.equal(countOf(counts, 'readdirSync', stagingDir), 1)
    assert.equal(existsSync(join(dest, '.dsh-mkdir-zz99')), false)
    assert.equal(readFileSync(join(dest, 'bot-home', 'durable.json'), 'utf8'), '{"durable":true}\n')
  })
})

// Churn-worker source for the live #3202 stress test. Runs inside a real worker
// thread with synchronous file operations hammering the tree WHILE the main thread's
// synchronous copy passes run — the same parallelism a SIGKILL snapshot faces in
// production, where libuv worker threads and child processes finish in-flight
// syscalls with no regard for the copying thread. Plain string concatenation so no
// nested template literals are needed. Errors that are inherent to racing a live
// tree (ENOENT everywhere, plus Windows file locks) are tolerated and retried on the
// next iteration; anything else ends the worker with a nonzero exit code after
// reporting it.
const churnWorkerSource = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const path = require('node:path')

const stop = new Int32Array(workerData.stopBuffer)
const tolerated = (code) =>
  code === 'ENOENT' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'ENOTEMPTY'))
const forceUnlink = (p) => {
  try { fs.unlinkSync(p) } catch (error) { if (!tolerated(error?.code)) throw error }
}
const forceRm = (p) => {
  try { fs.rmSync(p, { recursive: true, force: true }) } catch (error) { if (!tolerated(error?.code)) throw error }
}
const { role, src, index } = workerData
const tag = 'w' + index + '-'
let counter = 0

try {
  parentPort.postMessage({ type: 'ready' })
  while (Atomics.load(stop, 0) === 0) {
    counter += 1
    const n = String(counter)
    try {
      if (role === 'abort-stage') {
        // Aborted write: stage a temp file, then delete it without ever committing.
        const tmp = path.join(src, 'bot-home', 'state.json.' + process.pid + '.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, 'never committed')
        forceUnlink(tmp)
      } else if (role === 'atomic-churn') {
        // store.js/ledger.js pattern: a generation whose beginning matches its end is
        // staged under a unique temp name and atomically renamed into place.
        const generation = '{"version":' + n + ',"pad":"' + 'x'.repeat(40) + '","end":' + n + '}'
        const tmp = path.join(src, 'bot-home', 'churned-state.json.' + process.pid + '.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, generation)
        try { fs.renameSync(tmp, path.join(src, 'bot-home', 'churned-state.json')) } catch (error) {
          if (!tolerated(error?.code)) throw error
          forceUnlink(tmp)
        }
      } else if (role === 'gap-churn') {
        // unlink-then-rename replacement gap on a durable file.
        const tmp = path.join(src, 'bot-home', 'gap-state.json.' + process.pid + '.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, workerData.gapContent)
        forceUnlink(path.join(src, 'bot-home', 'gap-state.json'))
        try { fs.renameSync(tmp, path.join(src, 'bot-home', 'gap-state.json')) } catch (error) {
          if (!tolerated(error?.code)) throw error
          forceUnlink(tmp)
        }
      } else if (role === 'jsonl-stage') {
        // dsh-session-persistence-jsonl materialization staging inside a session dir.
        const dir = path.join(src, 'dsh', 'sessions', 'proj')
        const tmp = path.join(dir, 'sess-0.jsonl.' + tag + n + '.tmp')
        fs.writeFileSync(tmp, '{"type":"header"}' + '\n')
        forceUnlink(tmp)
      } else if (role === 'staging-dir') {
        // Staging-directory churn, then SQLite sidecar deletion as a checkpoint ends.
        const dir = path.join(src, 'dsh', 'coordination')
        const staging = path.join(dir, '.dsh-mkdir-' + tag + n)
        try { fs.mkdirSync(staging) } catch (error) { if (!tolerated(error?.code)) throw error }
        try { fs.writeFileSync(path.join(staging, 'payload.bin'), 'partial') } catch (error) { if (!tolerated(error?.code)) throw error }
        forceRm(staging)
        const wal = path.join(dir, 'team-' + tag + '.db-wal')
        try { fs.writeFileSync(wal, Buffer.alloc(128, 7)) } catch (error) { if (!tolerated(error?.code)) throw error }
        forceUnlink(wal)
      } else if (role === 'kill-list-cache') {
        // kill-list.js pattern: the cache is staged as a .tmp-<pid> file and atomically replaced.
        const tmp = path.join(src, 'bot-home', 'kill-cache.json.tmp-' + process.pid + '-' + tag + n)
        fs.writeFileSync(tmp, workerData.killCacheContent)
        try { fs.renameSync(tmp, path.join(src, 'bot-home', 'kill-cache.json')) } catch (error) {
          if (!tolerated(error?.code)) throw error
          forceUnlink(tmp)
        }
      } else if (role === 'batch-delete') {
        // dsh-storage-json batch delete: the victim is renamed to a .deleting file and unlinked.
        const victim = path.join(src, 'dsh', 'coordination', 'victim-' + tag + n + '.json')
        fs.writeFileSync(victim, '{"victim":' + n + '}')
        const deleting = victim + '.deleting'
        try { fs.renameSync(victim, deleting) } catch (error) { if (!tolerated(error?.code)) throw error }
        forceUnlink(deleting)
        forceUnlink(victim)
      } else {
        throw new Error('unknown churn role: ' + role)
      }
    } catch (error) {
      if (!tolerated(error?.code)) throw error
    }
  }
} catch (error) {
  process.exitCode = 1
  parentPort.postMessage({ type: 'error', message: role + ': ' + String(error?.stack ?? error) })
}
`

test('Issue #3202: crash snapshot copy survives real worker-thread file churn and preserves committed files', async () => {
  // Seeds a bot-home-shaped tree, then copies it in several fully synchronous passes
  // while REAL worker threads hammer it with the exact atomic-write patterns
  // store.js/ledger.js/kill-list.js/dsh use: temp files staged, renamed into place,
  // or unlinked mid-flight, `.deleting` batch deletes, staging directories churned,
  // and one durable file constantly replaced through an unlink-then-rename gap.
  // Every copy pass must finish without throwing, every committed file must survive
  // byte-for-byte, and atomically replaced files must always decode as one complete
  // generation. Nothing here asserts a single-pass skip count: whether any given pass
  // catches an entry mid-flight is inherently nondeterministic, while correctness is not.
  const src = mkdtempSync(join(tmpdir(), 'ds-bot-3202-live-'))
  tempDirs.push(src)
  const committed = new Map()
  const seed = (rel, content) => {
    const abs = join(src, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
    committed.set(rel, content)
  }
  seed('bot-home/state.json', JSON.stringify({ version: 1, bots: [{ id: 'main' }] }) + '\n')
  for (let i = 0; i < 40; i += 1) seed(`bot-home/notes/seg-${i}.md`, `note ${i} ${'n'.repeat(200)}\n`)
  for (let i = 0; i < 3; i += 1) {
    const lines = Array.from({ length: 30 }, (_, k) => JSON.stringify({ seq: k, type: 'user/message', text: `s${i}-${k} ` + 'x'.repeat(60) })).join('\n') + '\n'
    seed(`dsh/sessions/proj/sess-${i}.jsonl`, lines)
  }
  seed('team/readme.md', 'team workspace\n')
  mkdirSync(join(src, 'dsh', 'coordination'), { recursive: true })

  // Atomically replaced every iteration: any captured version must be complete and
  // self-consistent (never missing, never truncated, never half of two versions).
  const churnedRel = 'bot-home/churned-state.json'
  const churnedContent = version => `{"version":${version},"pad":"${'x'.repeat(40)}","end":${version}}`
  writeFileSync(join(src, churnedRel), '{"version":0,"pad":"' + 'x'.repeat(40) + '","end":0}')

  // Replaced through a non-atomic unlink-then-rename gap: a snapshot either captures
  // one complete generation or legitimately misses the file mid-gap (crash-consistent),
  // but it must never throw and never capture a partial file.
  const gapRel = 'bot-home/gap-state.json'
  const gapContent = JSON.stringify({ durable: true, payload: 'g'.repeat(200) })
  writeFileSync(join(src, gapRel), gapContent)

  // Atomically replaced kill-list cache with constant content: every capture of it
  // must be exact, proving copies never return partial or interleaved bytes.
  const killCacheRel = 'bot-home/kill-cache.json'
  const killCacheContent = JSON.stringify({ source: 'test', rules: ['a', 'b'], pad: 'k'.repeat(120) })
  writeFileSync(join(src, killCacheRel), killCacheContent)

  const roles = ['abort-stage', 'atomic-churn', 'gap-churn', 'jsonl-stage', 'staging-dir', 'kill-list-cache', 'batch-delete', 'abort-stage', 'staging-dir']
  const stopBuffer = new SharedArrayBuffer(4)
  const stopFlag = new Int32Array(stopBuffer)
  const workers = []
  const exits = []
  const workerErrors = []
  const stopWorkers = async () => {
    Atomics.store(stopFlag, 0, 1)
    let timer
    const allExited = Promise.all(exits)
    const timedOut = await Promise.race([
      allExited.then(() => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(true), 5000) }),
    ])
    clearTimeout(timer)
    if (timedOut) {
      await Promise.allSettled(workers.map(w => w.terminate()))
    }
    return { codes: await allExited, timedOut }
  }

  let stopResult
  try {
    const readiness = []
    roles.forEach((role, index) => {
      const worker = new Worker(churnWorkerSource, {
        eval: true,
        workerData: { role, src, index, stopBuffer, gapContent, killCacheContent },
      })
      workers.push(worker)
      exits.push(new Promise(resolve => worker.once('exit', resolve)))
      worker.on('error', error => workerErrors.push(`${role}: ${error?.message ?? error}`))
      worker.on('message', message => { if (message?.type === 'error') workerErrors.push(message.message) })
      readiness.push(new Promise((resolve, reject) => {
        const cleanup = () => {
          worker.off('message', onMessage)
          worker.off('error', onError)
          worker.off('exit', onExit)
        }
        const onMessage = message => {
          if (message?.type === 'ready') {
            cleanup()
            resolve()
          }
        }
        const onError = error => {
          cleanup()
          reject(new Error(`churn worker ${role} errored before ready: ${error?.message ?? error}`))
        }
        const onExit = code => {
          cleanup()
          reject(new Error(`churn worker ${role} exited before ready (code ${code})`))
        }
        worker.on('message', onMessage)
        worker.on('error', onError)
        worker.on('exit', onExit)
      }))
    })
    // Copy passes only count once the churn is actually running in every thread.
    await Promise.all(readiness)

    for (let pass = 0; pass < 5; pass += 1) {
      const crashDir = mkdtempSync(join(tmpdir(), 'ds-bot-3202-crash-'))
      tempDirs.push(crashDir)
      copyCrashSnapshotTree(src, crashDir)

      // Every committed file survives this pass byte-for-byte.
      for (const [rel, content] of committed) {
        assert.equal(
          readFileSync(join(crashDir, rel), 'utf8'),
          content,
          `pass ${pass}: committed file ${rel} must survive the churned crash snapshot byte-for-byte`,
        )
      }
      // The atomically replaced file is present and decodes as one complete generation.
      const churnedRaw = readFileSync(join(crashDir, churnedRel), 'utf8')
      const churnedSnap = JSON.parse(churnedRaw)
      assert.equal(typeof churnedSnap.version, 'number')
      assert.equal(churnedSnap.end, churnedSnap.version, `pass ${pass}: atomically replaced file must decode as one complete generation`)
      assert.equal(churnedRaw, churnedContent(churnedSnap.version), `pass ${pass}: atomically replaced file must be one exact generation, byte-for-byte`)
      // The kill-list cache replacement is atomic over constant content: exact bytes.
      assert.equal(readFileSync(join(crashDir, killCacheRel), 'utf8'), killCacheContent, `pass ${pass}: atomically replaced constant file must match exactly`)
      // The gap-replaced file is either absent (captured inside its unlink-rename gap,
      // exactly what a real SIGKILL could persist) or holds one complete generation.
      try {
        assert.equal(readFileSync(join(crashDir, gapRel), 'utf8'), gapContent)
      } catch (error) {
        assert.equal(error?.code, 'ENOENT', `pass ${pass}: gap-replaced file may only be absent, never partial or corrupt`)
      }
    }
    stopResult = await stopWorkers()
  } finally {
    if (!stopResult) await stopWorkers()
  }
  assert.deepEqual(workerErrors, [], `churn workers must not fail: ${workerErrors.join('; ')}`)
  assert.equal(stopResult.timedOut, false, `churn workers timed out on shutdown: ${stopResult.codes.join(',')}`)
  assert.deepEqual(stopResult.codes, stopResult.codes.map(() => 0), `churn workers must exit cleanly: ${stopResult.codes.join(',')}`)
})

test('Issue #3035: confirmed normal Web DM send survives immediate crash right after HTTP 200 and deduplicates retry', async (t) => {
  const uniqueBody = `NORMAL-DM-${randomUUID()}-` + 'x'.repeat(1830)
  assert.ok(Buffer.byteLength(uniqueBody, 'utf8') >= 1875)

  const host1 = await createRealDshWebHost(t, { holdStreamFor: uniqueBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  assert.equal(state1.status, 200)
  assert.equal(state1.body.ok, true)
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  const requestId = `web-dm-normal-${randomUUID()}`
  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    requestId,
    text: uniqueBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  // Capture disk IMMEDIATELY after HTTP 200 while host1 is still mid-turn (before dispose/shutdown).
  const crashDir = host1.snapshotCrashDisk()

  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  assert.equal(state2.body.ok, true)
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, chief.sessionId)

  const eventsAfterRestart = await readAllHistoryEvents(host2, chief2.sessionId)
  const matches = eventsAfterRestart.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === uniqueBody)
  assert.equal(matches.length, 1, 'confirmed Web DM message must already be persisted on disk when HTTP 200 returns')
  assert.equal(matches[0].data?.source?.rpcId, requestId)

  // Re-sending with the same requestId after restart must succeed idempotently with zero duplication.
  const retry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId,
    text: uniqueBody,
  })
  assert.equal(retry.status, 200)
  assert.deepEqual(retry.body, { ok: true, value: true })
  const eventsAfterRetry = await readAllHistoryEvents(host2, chief2.sessionId)
  const matchesAfterRetry = eventsAfterRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === uniqueBody)
  assert.equal(matchesAfterRetry.length, 1, 'retrying with the same requestId must not duplicate the message')
})

test('Issue #3035: confirmed queued Web DM send while Bot is busy survives immediate crash right after HTTP 200', async (t) => {
  const firstPrompt = `HOLD-BUSY-${randomUUID()}`
  const queuedPrompt = `QUEUED-DM-${randomUUID()}-` + 'q'.repeat(1830)

  const host1 = await createRealDshWebHost(t, { holdStreamFor: firstPrompt })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  // Start Turn 1 and wait until the model stream is actively held open (Bot is busy).
  const firstRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: `req-busy-1-${randomUUID()}`,
    text: firstPrompt,
  })
  assert.deepEqual(firstRes.body, { ok: true, value: true })
  await host1.holdStarted.promise

  // Send a queued message while Turn 1 is still running.
  const queuedRequestId = `req-busy-queued-${randomUUID()}`
  const queuedRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: queuedRequestId,
    mode: 'queue',
    text: queuedPrompt,
  })
  assert.equal(queuedRes.status, 200)
  assert.deepEqual(queuedRes.body, { ok: true, value: true })

  // Capture disk IMMEDIATELY while Turn 1 is still blocked in flight (no graceful drain).
  const crashDir = host1.snapshotCrashDisk()

  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, chief.sessionId)

  // Verify the queued message landed durably on disk in the session event log (inbox splice)
  // and is restored into the live Agent inbox / session history when the restarted Host opens it.
  const evidence = await host2.rt.readSessionEvidence(chief2.sessionId)
  assert.equal(evidence.status, 'ok')
  const queuedInInbox = evidence.events.filter(
    ev => ev?.type === 'agent/inbox/spliced'
      && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
  )
  assert.equal(queuedInInbox.length, 1, 'queued Web DM message must be durably flushed into session inbox before HTTP 200')
  const coldInbox = await host2.rt.readSessionInbox(chief2.sessionId)
  assert.ok(
    (coldInbox?.nextTurn ?? []).some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
    `restarted Host cold inbox must contain the durably queued message, got ${JSON.stringify(coldInbox)}`,
  )
  const { agent: recoveredAgent } = await host2.root.sessionController.resolveAgent(chief2.sessionId)
  await settle(() => (recoveredAgent.inbox?.nextTurn ?? []).some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt)
    || (recoveredAgent.session?.snapshotEvents?.() ?? []).some(
      ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === queuedRequestId && textOf(ev.data) === queuedPrompt,
    ), 5000, 'restarted Host must keep or deliver the durably queued message')

  // Retrying with the same requestId after restart must deduplicate cleanly without inserting a second copy.
  const retry = await host2.postBot('send', {
    sessionId: chief2.id,
    requestId: queuedRequestId,
    mode: 'queue',
    text: queuedPrompt,
  })
  assert.deepEqual(retry.body, { ok: true, value: true })
  const evidenceAfterRetry = await host2.rt.readSessionEvidence(chief2.sessionId)
  const inboxInsertsAfterRetry = evidenceAfterRetry.events.filter(
    ev => ev?.type === 'agent/inbox/spliced'
      && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === queuedRequestId && textOf(msg) === queuedPrompt),
  )
  const userMessagesAfterRetry = evidenceAfterRetry.events.filter(
    ev => ev?.type === 'user/message' && ev.data?.source?.rpcId === queuedRequestId && textOf(ev.data) === queuedPrompt,
  )
  assert.equal(inboxInsertsAfterRetry.length, 1, 'retrying a durably queued requestId must not insert a second inbox entry')
  assert.equal(userMessagesAfterRetry.length, 1, 'restarted Host must deliver the recovered queued message exactly once')
})

test('Issue #3035: unconfirmed persistence returns bot/unavailable with client or server-generated requestId and retries idempotently', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }

  // Case 1: client-supplied requestId, first flush fails -> returns bot/unavailable carrying requestId.
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return origFlush(session)
  }

  const clientReqId = `client-req-${randomUUID()}`
  const msg1 = `RETRY-CLIENT-${randomUUID()}`
  const attempt1 = await host.postBot('send', { sessionId: chief.id, requestId: clientReqId, text: msg1 })
  assert.equal(attempt1.status, 200)
  assert.equal(attempt1.body.ok, false)
  assert.equal(attempt1.body.error.code, 'bot/unavailable')
  assert.equal(attempt1.body.error.details.requestId, clientReqId)
  assert.equal(promptCalls, 1)

  // Flush recovers -> retry with same requestId confirms persistence without re-prompting DSH.
  failFlush = false
  const attempt2 = await host.postBot('send', { sessionId: chief.id, requestId: clientReqId, text: msg1 })
  assert.deepEqual(attempt2.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'idempotent retry must not submit a duplicate prompt to DSH')

  // Case 2: server-generated requestId (caller omits requestId) -> failure returns generated requestId for safe retry.
  failFlush = true
  const msg2 = `RETRY-SERVER-${randomUUID()}`
  const genAttempt1 = await host.postBot('send', { sessionId: chief.id, text: msg2 })
  assert.equal(genAttempt1.status, 200)
  assert.equal(genAttempt1.body.ok, false)
  assert.equal(genAttempt1.body.error.code, 'bot/unavailable')
  const serverRequestId = genAttempt1.body.error.details.requestId
  assert.equal(typeof serverRequestId, 'string')
  assert.ok(serverRequestId.length > 0, 'unconfirmed send must return server-generated requestId')
  assert.equal(promptCalls, 2)

  failFlush = false
  const genAttempt2 = await host.postBot('send', { sessionId: chief.id, requestId: serverRequestId, text: msg2 })
  assert.deepEqual(genAttempt2.body, { ok: true, value: true })
  assert.equal(promptCalls, 2, 'retry using returned server-generated requestId must not duplicate prompt')

  const crashDir = host.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const events = await readAllHistoryEvents(host2, chief.sessionId)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === msg1).length, 1)
  assert.equal(events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === msg2).length, 1)
})

test('Issue #3035: durability confirmation checks exact receiving session even if Bot foreground rolls over mid-send', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  const receivingSessionId = chief.sessionId

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  const flushedIds = []

  // Create a second live session S2 to represent a rolled-over foreground.
  const { sessionId: movedSessionId } = await host.root.sessionController.create({ workspaceId: state.body.value.workspaceId })
  await host.root.sessionController.resolveAgent(movedSessionId)

  host.root.sessionController.prompt = async (req, sig) => {
    const res = await origPrompt(req, sig)
    if (req.sessionId === receivingSessionId) {
      host.rt.botOf(chief.id).sessionId = movedSessionId
      host.rt.chatOwners.set(movedSessionId, chief.id)
    }
    return res
  }
  host.root.sessions.flush = async (session) => {
    flushedIds.push(session.id)
    if (session.id === receivingSessionId) return false
    return origFlush(session)
  }

  const reqId = `rollover-req-${randomUUID()}`
  const res = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: 'message on S1 before rollover' })
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error.code, 'bot/unavailable')
  assert.equal(res.body.error.details.requestId, reqId)
  assert.ok(flushedIds.length > 0 && flushedIds.every(id => id === receivingSessionId),
    `expected flush only on receiving session ${receivingSessionId}, got ${JSON.stringify(flushedIds)}`)
})

test('Issue #3035: attachment ownership stays safe across pre-prompt failure, post-prompt unconfirmed flush, and retry', async (t) => {
  const host = await createRealDshWebHost(t)
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)

  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')
  const fileBase64 = Buffer.from('attachment payload\n', 'utf8').toString('base64')

  // 1) Pre-prompt failure restores staged image + file so retry can still send them.
  const imgPre = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'a.png' })).body.value.id
  const filePre = (await host.postBot('stage-file', { name: 'a.txt', data: fileBase64 })).body.value.id
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let failPromptOnce = true
  host.root.sessionController.prompt = async (req, sig) => {
    if (failPromptOnce) {
      failPromptOnce = false
      throw new Error('pre-prompt transient failure')
    }
    return origPrompt(req, sig)
  }
  const preFailed = await host.postBot('send', { sessionId: chief.id, text: 'try 1', images: [imgPre], files: [filePre] })
  assert.equal(preFailed.body.ok, false)

  const preRetried = await host.postBot('send', { sessionId: chief.id, text: 'try 2', images: [imgPre], files: [filePre] })
  assert.deepEqual(preRetried.body, { ok: true, value: true })
  // Once confirmed, staged ids are consumed and cannot be replayed.
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: '', images: [imgPre] })).body.error.code, 'bot/stale')
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: '', files: [filePre] })).body.error.code, 'bot/stale')

  // 2) Post-prompt unconfirmed flush keeps accepted attachments owned by the admitted requestId:
  //    unrelated sends cannot steal them, while retrying with the returned requestId succeeds once flush recovers.
  const imgPost = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'b.png' })).body.value.id
  const binUpload = await host.uploadBinary({ sessionId: chief.id, name: 'b.txt', bytes: Buffer.from('binary upload body') })
  assert.equal(binUpload.body.ok, true)
  const filePost = binUpload.body.value.id

  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  let failFlush = true
  let promptCalls = 0
  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return origFlush(session)
  }

  // Send photo + binary-uploaded file with NO text and NO caller requestId.
  const unconfirmed = await host.postBot('send', { sessionId: chief.id, text: '', images: [imgPost], files: [filePost] })
  assert.equal(unconfirmed.body.ok, false)
  assert.equal(unconfirmed.body.error.code, 'bot/unavailable')
  const serverRequestId = unconfirmed.body.error.details.requestId
  assert.ok(typeof serverRequestId === 'string' && serverRequestId.length > 0)
  assert.equal(promptCalls, 1)

  // Unrelated sends (no requestId or different requestId) must NOT steal the accepted attachments.
  const stealImgNoReq = await host.postBot('send', { sessionId: chief.id, text: 'steal img', images: [imgPost] })
  assert.equal(stealImgNoReq.body.ok, false)
  assert.equal(stealImgNoReq.body.error.code, 'bot/stale')
  const stealFileDiffReq = await host.postBot('send', { sessionId: chief.id, requestId: `other-${randomUUID()}`, text: 'steal file', files: [filePost] })
  assert.equal(stealFileDiffReq.body.ok, false)
  assert.equal(stealFileDiffReq.body.error.code, 'bot/stale')
  assert.equal(promptCalls, 1)

  // Flush recovers -> retrying with the SAME returned requestId and the same attachment refs succeeds idempotently.
  failFlush = false
  const confirmedRetry = await host.postBot('send', {
    sessionId: chief.id,
    requestId: serverRequestId,
    text: '',
    images: [imgPost],
    files: [filePost],
  })
  assert.deepEqual(confirmedRetry.body, { ok: true, value: true })
  assert.equal(promptCalls, 1, 'retrying accepted attachment send with returned requestId must not re-prompt DSH')

  // 3) Retrying an already-admitted requestId with a freshly staged attachment does not consume the unused attachment.
  const unusedImg = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'unused.png' })).body.value.id
  const duplicateWithFreshImg = await host.postBot('send', {
    sessionId: chief.id,
    requestId: serverRequestId,
    text: 'dup',
    images: [unusedImg],
  })
  assert.deepEqual(duplicateWithFreshImg.body, { ok: true, value: true })
  assert.equal(promptCalls, 1)
  const freshSendWithUnused = await host.postBot('send', {
    sessionId: chief.id,
    text: 'uses restored attachment',
    images: [unusedImg],
  })
  assert.deepEqual(freshSendWithUnused.body, { ok: true, value: true })
  assert.equal(promptCalls, 2)

  // 4) If confirmSessionFlushed throws unexpectedly, send still returns bot/unavailable with requestId
  //    and keeps accepted attachments consumed.
  const imgThrow = (await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'throw.png' })).body.value.id
  const origConfirm = host.rt.confirmSessionFlushed
  host.rt.confirmSessionFlushed = async () => { throw new Error('disk io exploded') }
  const threwRes = await host.postBot('send', { sessionId: chief.id, text: 'throw flush', images: [imgThrow] })
  host.rt.confirmSessionFlushed = origConfirm
  assert.equal(threwRes.body.ok, false)
  assert.equal(threwRes.body.error.code, 'bot/unavailable')
  const threwReqId = threwRes.body.error.details.requestId
  assert.ok(typeof threwReqId === 'string' && threwReqId.length > 0)
  assert.equal((await host.postBot('send', { sessionId: chief.id, text: 'steal after throw', images: [imgThrow] })).body.error.code, 'bot/stale')
  assert.deepEqual(
    (await host.postBot('send', { sessionId: chief.id, requestId: threwReqId, text: 'throw flush', images: [imgThrow] })).body,
    { ok: true, value: true },
  )
  assert.equal(promptCalls, 3)
})

const FAKE_ACP_FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

test('Issue #3035: Web DM send racing a real foreground part switch confirms durability on the forwarded replacement part and fails closed if replacement flush fails', async (t) => {
  const forwardedBody = `PART-SWITCH-FORWARD-${randomUUID()}-` + 'f'.repeat(256)
  const host1 = await createRealDshWebHost(t, { holdStreamFor: forwardedBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const originalSid = chief.sessionId

  // Trigger a real foreground part switch right after `sendUser` resolves `originalSid`
  // so `prompt()` lands on the now-past `originalSid` and `parts.js` pre-step intercepts it,
  // calls `forward()` onto the replacement part, and ends the old step via `takeOverStep`
  // without writing `user/message` to `originalSid`.
  let replacementSid
  const origEnsure = host1.rt.ensureCapabilities.bind(host1.rt)
  let switchedOnce = false
  host1.rt.ensureCapabilities = async (sid, ...rest) => {
    await origEnsure(sid, ...rest)
    if (!switchedOnce && sid === originalSid) {
      switchedOnce = true
      const moved = await host1.rt.recoverNewPart(chief.id, originalSid, { manual: true, clean: true })
      replacementSid = moved.sessionId
      assert.ok(replacementSid && replacementSid !== originalSid)
      assert.ok(host1.rt.pastOwners.has(originalSid), 'original part must be recorded in pastOwners')
    }
  }

  // Omit `requestId` just like the first-party Web composer.
  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    text: forwardedBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })
  assert.ok(replacementSid && replacementSid !== originalSid)

  // Confirm `parts.js` really intercepted and took over the old part (no `user/message` on S1).
  const oldSession = host1.root.sessions.get(originalSid)
  const oldUserMatches = (oldSession?.snapshotEvents?.() ?? []).filter(
    ev => ev?.type === 'user/message' && textOf(ev.data) === forwardedBody,
  )
  assert.equal(oldUserMatches.length, 0, 'stale pre-switch part must not have user/message after takeOverStep')

  // Capture disk immediately after HTTP 200 and verify durability on the replacement part after restart.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, replacementSid)
  const evidence = await host2.rt.readSessionEvidence(replacementSid)
  assert.equal(evidence.status, 'ok')
  const hasOnReplacement = evidence.events.some(
    ev => (ev?.type === 'user/message' && textOf(ev.data) === forwardedBody)
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => textOf(msg) === forwardedBody)),
  )
  assert.equal(hasOnReplacement, true, 'forwarded Web DM must survive immediate crash-restart on replacement part')

  // Fail-closed check: if the replacement part's flush fails, send must still return bot/unavailable
  // with requestId, and retrying with that requestId once flush recovers succeeds without duplicating.
  host1.holdGate.resolve()
  const { agent: currentAgent } = await host1.root.sessionController.resolveAgent(replacementSid)
  await settle(() => currentAgent.status === 'idle', 5000, 'replacement part did not settle')

  const secondOldSid = replacementSid
  let thirdSid
  const origEnsure2 = origEnsure
  let switchedSecond = false
  host1.rt.ensureCapabilities = async (sid, ...rest) => {
    await origEnsure2(sid, ...rest)
    if (!switchedSecond && sid === secondOldSid) {
      switchedSecond = true
      const moved = await host1.rt.recoverNewPart(chief.id, secondOldSid, { manual: true, clean: true })
      thirdSid = moved.sessionId
    }
  }
  const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)
  let failReplacementFlush = true
  host1.root.sessions.flush = async (session) => {
    if (failReplacementFlush && session.id === thirdSid) return false
    return origFlush(session)
  }

  const failClosedBody = `PART-SWITCH-FAILCLOSED-${randomUUID()}`
  const failRes = await host1.postBot('send', { sessionId: chief.id, text: failClosedBody })
  assert.equal(failRes.body.ok, false)
  assert.equal(failRes.body.error.code, 'bot/unavailable')
  const retryReqId = failRes.body.error.details.requestId
  assert.ok(typeof retryReqId === 'string' && retryReqId.length > 0)
  assert.ok(thirdSid && thirdSid !== secondOldSid)

  failReplacementFlush = false
  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: retryReqId,
    text: failClosedBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  const thirdEvents = await readAllHistoryEvents(host1, thirdSid)
  assert.equal(
    thirdEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failClosedBody).length,
    1,
    'retrying after replacement flush recovery must deliver the forwarded message exactly once',
  )
})

test('Issue #3035: Web DM send that itself triggers a real folder part-switch confirms durability and survives crash-restart on the new part', async (t) => {
  const switchBody = `TRIGGER-FOLDER-SWITCH-${randomUUID()}-` + 's'.repeat(256)
  const host1 = await createRealDshWebHost(t, { holdStreamFor: switchBody.slice(0, 24) })
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const originalSid = chief.sessionId

  // Resolve the initial session so its header.cwd is anchored in teamDir, then update
  // the Bot's workDir to a fresh directory so the incoming Web DM send itself triggers
  // `folderMove` -> `switchBeforeStep` -> `moveOn` -> `forward()` onto a new part.
  await host1.root.sessionController.resolveAgent(originalSid)
  const nextWorkDir = join(host1.baseDir, 'switched-workdir')
  mkdirSync(nextWorkDir, { recursive: true })
  host1.rt.botOf(chief.id).workDir = nextWorkDir
  await host1.rt.save()

  // Defer confirmSessionFlushed on the first call until the switch has moved the Bot onto
  // its replacement part and removed the carried message from the old part's inbox,
  // exercising the exact post-forward confirmation race end-to-end.
  const origConfirm = host1.rt.confirmSessionFlushed
  let waitedForMove = false
  host1.rt.confirmSessionFlushed = async (sid, reqId) => {
    if (!waitedForMove && sid === originalSid) {
      waitedForMove = true
      await settle(
        () => host1.rt.chatOf(chief.id) !== originalSid && !host1.rt.isSwitchingPart(originalSid),
        5000,
        'send did not trigger real folder part-switch onto a new part',
      )
    }
    return origConfirm(sid, reqId)
  }

  const sent = await host1.postBot('send', {
    sessionId: chief.id,
    text: switchBody,
  })
  host1.rt.confirmSessionFlushed = origConfirm
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  const replacementSid = host1.rt.chatOf(chief.id)
  assert.notEqual(replacementSid, originalSid, 'send must have switched the Bot to a brand-new replacement part')

  // Verify the original part never logged user/message for switchBody.
  const oldEvidence = await host1.rt.readSessionEvidence(originalSid)
  assert.equal(oldEvidence.status, 'ok')
  assert.equal(
    oldEvidence.events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === switchBody).length,
    0,
    'pre-switch part must not contain user/message after switchBeforeStep takeover',
  )

  // Immediate crash-restart must recover the prompt on the new replacement part.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const chief2 = state2.body.value.bots.find(b => b.id === chief.id)
  assert.equal(chief2.sessionId, replacementSid)
  const newEvents = await readAllHistoryEvents(host2, replacementSid)
  const newMatches = newEvents.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === switchBody)
  if (newMatches.length === 0) {
    const newEvidence = await host2.rt.readSessionEvidence(replacementSid)
    assert.equal(newEvidence.status, 'ok')
    assert.ok(
      newEvidence.events.some(
        ev => ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === switchBody),
      ),
      'switched Web DM must be durably persisted on the new replacement part on disk',
    )
  } else {
    assert.equal(newMatches.length, 1)
  }
})

test('Issue #3035: local-agent route Bot confirms Web DM durability cleanly without hanging or false-failing', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const added = await host1.postBot('local-agent-add', {
    name: 'Fake ACP Durability',
    command: process.execPath,
    args: [FAKE_ACP_FIXTURE],
  })
  assert.equal(added.status, 200)
  assert.equal(added.body.ok, true)
  const route = added.body.value.route
  assert.ok(typeof route === 'string' && route.startsWith('local-acp-'))

  const created = await host1.postBot('create-bot', {
    name: 'LocalCliBot',
    role: 'CLI Worker',
    model: `${route}/default`,
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.ok, true)
  const cliBot = created.body.value
  const initialSid = cliBot?.sessionId ?? cliBot?.id
  assert.ok(cliBot?.id && initialSid)

  // Ensure the Bot's active session is already bound to the local-agent route so the
  // durability test exercises the direct local-agent prompt -> flush path (no engine switch).
  await host1.root.sessionController.selectModel({ sessionId: initialSid, provider: route, model: 'default' })

  const promptBody = `LOCAL-AGENT-DM-${randomUUID()}`
  const requestId = `local-agent-req-${randomUUID()}`
  const sent = await host1.postBot('send', {
    sessionId: cliBot.id,
    requestId,
    text: promptBody,
  })
  assert.equal(sent.status, 200)
  assert.deepEqual(sent.body, { ok: true, value: true })

  // Capture disk immediately after HTTP 200 and verify the prompt survives restart.
  const activeSid = host1.rt.chatOf(cliBot.id)
  assert.equal(activeSid, initialSid, 'local-agent route Bot should stay on its local-agent session')
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  const cliBot2 = state2.body.value.bots.find(b => b.id === cliBot.id)
  assert.equal(cliBot2.sessionId, activeSid)
  const evidence = await host2.rt.readSessionEvidence(cliBot2.sessionId)
  assert.equal(evidence.status, 'ok')
  const persisted = evidence.events.some(
    ev => (ev?.type === 'user/message' && ev.data?.source?.rpcId === requestId && textOf(ev.data) === promptBody)
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => msg?.source?.rpcId === requestId && textOf(msg) === promptBody)),
  )
  assert.equal(persisted, true, 'local-agent route Bot Web DM must be durably persisted on disk before HTTP 200')

  // Wait for the local ACP turn to answer and settle cleanly before teardown.
  const { agent: cliAgent } = await host1.root.sessionController.resolveAgent(activeSid)
  await settle(
    () => (cliAgent.session?.snapshotEvents?.() ?? []).some(ev => ev?.type === 'assistant/message'),
    5000,
    'local-agent turn did not produce an assistant message',
  )
  await settle(() => cliAgent.status === 'idle', 5000, 'local-agent turn did not finish cleanly')
  // Confirm the real fake-acp local agent actually answered (not a fallback model).
  const cliHistory = await readAllHistoryEvents(host1, activeSid)
  assert.ok(
    cliHistory.some(ev => ev?.type === 'assistant/message' && textOf(ev.data?.message ?? ev.data).includes('ok: ')),
    `local-agent route Bot must have executed the turn through the real ACP local agent, got ${JSON.stringify(cliHistory.map(ev => ({ type: ev?.type, data: ev?.data })))}`,
  )

  // Retrying the same requestId after restart deduplicates cleanly without hanging.
  const retry = await host2.postBot('send', {
    sessionId: cliBot2.id,
    requestId,
    text: promptBody,
  })
  assert.deepEqual(retry.body, { ok: true, value: true })
})

test('Issue #3035: mid-read live switch in observeSession never confirms Web DM durable before replacement flush completes (and fails closed if flush fails)', async (t) => {
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  // Helper that triggers a real foreground part switch to a genuinely COLD replacement
  // session (`live: false`), intercepts DSH `sessionPersistence.stat(replacementSid)` so
  // `parts.js forward()` attaches the replacement and writes the forwarded message into
  // live memory (unflushed!) mid-`readSessionEvidence()`, and holds/fails replacement flush.
  const runMidReadLiveInterleaving = async ({ bodyText, failFlush }) => {
    const oldSid = host1.rt.chatOf(chief.id)
    let replacementSid
    let switched = false

    const origEnsure = host1.rt.ensureCapabilities.bind(host1.rt)
    const origStat = host1.root.sessionPersistence.stat.bind(host1.root.sessionPersistence)
    const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)
    const origReadEvidence = host1.rt.readSessionEvidence

    const statEntered = Promise.withResolvers()
    const releaseStat = Promise.withResolvers()
    const forwardFlushHit = Promise.withResolvers()
    const releaseFlush = Promise.withResolvers()
    let statIntercepted = false
    let inReadSessionEvidence = false
    let replacementReady = false
    let flushCallCount = 0
    const observedEvidenceMeta = []

    host1.rt.readSessionEvidence = async (sid, sig, opts) => {
      const tracking = replacementReady && sid === replacementSid
      if (tracking) inReadSessionEvidence = true
      try {
        const res = await origReadEvidence(sid, sig, opts)
        if (tracking) observedEvidenceMeta.push({ status: res?.status, persisted: res?.persisted, source: res?.source })
        return res
      } finally {
        if (tracking) inReadSessionEvidence = false
      }
    }

    // Hold `ensureCapabilities(replacementSid)` inside `parts.js forward()` until
    // `tryConfirmReplacements` has entered `sessionPersistence.stat(replacementSid)`
    // while `replacementSid` is strictly cold (`live: false`).
    host1.rt.ensureCapabilities = async (sid, ...rest) => {
      if (replacementReady && sid === replacementSid) {
        await statEntered.promise
      }
      await origEnsure(sid, ...rest)
      if (!switched && sid === oldSid) {
        switched = true
        const moved = await host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
        replacementSid = moved.sessionId
        assert.ok(replacementSid && replacementSid !== oldSid)
        // Ensure the replacement session is persisted on disk yet strictly COLD (`live: false`)
        // before `tryConfirmReplacements` reads it.
        const replAgent = await host1.rt.resolveAgent(replacementSid)
        await origFlush(replAgent.session)
        await host1.rt.evictIdleSessions({ forceIds: [replacementSid], allowFollowed: true, idleUnloadMs: 0 })
        assert.equal(host1.root.sessions.get(replacementSid), undefined, 'replacement must start cold (live: false)')
        replacementReady = true
      }
    }

    host1.root.sessionPersistence.stat = async (sid, opts) => {
      if (replacementReady && sid === replacementSid && inReadSessionEvidence && !statIntercepted) {
        statIntercepted = true
        assert.equal(host1.root.sessions.get(replacementSid), undefined, 'replacement must still be cold when stat begins')
        statEntered.resolve()
        await releaseStat.promise
      }
      return origStat(sid, opts)
    }

    host1.root.sessions.flush = async (session) => {
      if (replacementReady && session.id === replacementSid) {
        flushCallCount += 1
        if (flushCallCount === 1) {
          // `parts.js forward()` has now attached `replacementSid` and enqueued the
          // forwarded message into live RAM, BEFORE disk flush completes!
          assert.ok(host1.root.sessions.get(replacementSid) !== undefined, 'replacement must now be live in memory')
          forwardFlushHit.resolve()
          releaseStat.resolve()
        }
        await releaseFlush.promise
        if (failFlush) return false
        return origFlush(session)
      }
      return origFlush(session)
    }

    let sendSettled = false
    const sendPromise = host1.postBot('send', {
      sessionId: chief.id,
      text: bodyText,
    }).finally(() => { sendSettled = true })

    try {
      await forwardFlushHit.promise
      // Wait for `observeSession` (which switched to live!) and `tryConfirmReplacements` to
      // process the unflushed live events. `channel.js` MUST NOT return HTTP 200 yet!
      await settle(
        () => observedEvidenceMeta.some(m => m.status === 'ok' && m.persisted === false && m.source === 'live'),
        5000,
        () => `expected readSessionEvidence to observe live-switched source, got ${JSON.stringify(observedEvidenceMeta)}`,
      )
      await delay(50)
      assert.equal(sendSettled, false, 'Web DM send must NOT ack HTTP 200 while replacement flush is still pending')

      releaseFlush.resolve()
      const res = await sendPromise
      return { res, replacementSid, flushCallCount }
    } finally {
      statEntered.resolve()
      releaseStat.resolve()
      releaseFlush.resolve()
      host1.rt.ensureCapabilities = origEnsure
      host1.root.sessionPersistence.stat = origStat
      host1.root.sessions.flush = origFlush
      host1.rt.readSessionEvidence = origReadEvidence
    }
  }

  // Case 1: flush is delayed mid-read, then succeeds -> HTTP 200 returns ONLY after flush completes,
  // and crash-restart immediately recovers the message on disk.
  const okBody = `MID-READ-LIVE-OK-${randomUUID()}`
  const okRun = await runMidReadLiveInterleaving({ bodyText: okBody, failFlush: false })
  assert.equal(okRun.res.status, 200)
  assert.deepEqual(okRun.res.body, { ok: true, value: true })
  assert.ok(okRun.flushCallCount >= 2, 'confirmSessionFlushed must explicitly verify flush on the live-switched replacement')

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const persisted = await host2.rt.readSessionEvidence(okRun.replacementSid, undefined, { preferPersisted: true })
  assert.equal(persisted.status, 'ok')
  assert.equal(persisted.persisted, true)
  assert.ok(
    persisted.events.some(
      ev => (ev?.type === 'user/message' && textOf(ev.data) === okBody)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === okBody)),
    ),
    'confirmed replacement message must be durably on disk after crash-restart',
  )

  // Wait for the replacement turn to finish cleanly before Case 2.
  const { agent: repl1 } = await host1.root.sessionController.resolveAgent(okRun.replacementSid)
  await settle(() => repl1.status === 'idle', 5000, 'replacement turn 1 did not settle')

  // Case 2: same mid-read live switch, but replacement flush FAILS -> must fail closed with
  // bot/unavailable (never HTTP 200!), and retrying once flush recovers succeeds without duplicating.
  const failBody = `MID-READ-LIVE-FAIL-${randomUUID()}`
  const failRun = await runMidReadLiveInterleaving({ bodyText: failBody, failFlush: true })
  assert.equal(failRun.res.status, 200)
  assert.equal(failRun.res.body.ok, false, 'failed replacement flush after mid-read live switch must fail closed')
  assert.equal(failRun.res.body.error.code, 'bot/unavailable')
  const retryReqId = failRun.res.body.error.details.requestId
  assert.ok(typeof retryReqId === 'string' && retryReqId.length > 0)

  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: retryReqId,
    text: failBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  const eventsAfterRetry = await readAllHistoryEvents(host1, failRun.replacementSid)
  assert.equal(
    eventsAfterRetry.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failBody).length,
    1,
    'retry after flush recovery must deliver the message exactly once',
  )
})

test('Issue #3035: findAdmittedForSend cold path never marks a mid-read live-switched unflushed event as durable', async (t) => {
  const host = await createRealDshWebHost(t, { holdStreamFor: 'HOLD-FIND-ADMITTED-' })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const coldSid = chief.sessionId

  // Materialize `coldSid` on disk, then unload it via the real session pool so it starts strictly cold (`live: false`).
  const initAgent = await host.rt.resolveAgent(coldSid)
  await host.root.sessions.flush(initAgent.session)
  await host.rt.evictIdleSessions({ forceIds: [coldSid], allowFollowed: true, idleUnloadMs: 0 })
  assert.equal(host.root.sessions.get(coldSid), undefined)

  const reqId = `cold-mid-read-req-${randomUUID()}`
  const msgBody = `HOLD-FIND-ADMITTED-${randomUUID()}`

  const origStat = host.root.sessionPersistence.stat.bind(host.root.sessionPersistence)
  const origFlush = host.root.sessions.flush.bind(host.root.sessions)
  const origPrompt = host.root.sessionController.prompt.bind(host.root.sessionController)
  let promptCalls = 0
  let failFlush = true
  let injectedDuringStat = false

  host.root.sessionController.prompt = async (req, sig) => {
    promptCalls += 1
    return origPrompt(req, sig)
  }
  host.root.sessions.flush = async (session) => {
    if (failFlush && session.id === coldSid) return false
    return origFlush(session)
  }
  host.root.sessionPersistence.stat = async (sid, opts) => {
    const res = await origStat(sid, opts)
    if (sid === coldSid && !injectedDuringStat) {
      injectedDuringStat = true
      // Mid-`readSessionEvidence()`, attach `coldSid` and write `reqId` into live RAM
      // WITHOUT flushing to disk (flush is failing!). DSH `observeSession` will see
      // `attachedDuringStat` and return `{ source: 'live', events: [..., msg] }`.
      const { agent } = await host.root.sessionController.resolveAgent(coldSid)
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: msgBody }],
        source: { kind: 'user', rpcId: reqId },
      }))
    }
    return res
  }

  try {
    // 1) Direct `findAdmittedForSend` must report admitted=true (preventing duplicate prompt)
    //    AND durable=false (refusing to treat the live-switched snapshot as persisted disk).
    const admitted = await host.rt.findAdmittedForSend({
      ref: chief.id,
      sessionId: coldSid,
      requestId: reqId,
      callerSupplied: true,
    })
    assert.equal(injectedDuringStat, true)
    assert.equal(admitted.admitted, true)
    assert.equal(admitted.sessionId, coldSid)
    assert.equal(admitted.durable, false, 'mid-read live-switched evidence must NEVER be marked durable=true')

    // 2) Sending via Web DM with that requestId while flush fails must NOT re-prompt DSH
    //    and MUST fail closed with bot/unavailable (never HTTP 200).
    const failRes = await host.postBot('send', {
      sessionId: chief.id,
      requestId: reqId,
      text: msgBody,
    })
    assert.equal(promptCalls, 0, 'already-admitted requestId must not trigger a duplicate DSH prompt')
    assert.equal(failRes.body.ok, false)
    assert.equal(failRes.body.error.code, 'bot/unavailable')
    assert.equal(failRes.body.error.details.requestId, reqId)

    // 3) Once flush recovers, retrying confirms durability and survives immediate crash-restart.
    failFlush = false
    const okRes = await host.postBot('send', {
      sessionId: chief.id,
      requestId: reqId,
      text: msgBody,
    })
    assert.equal(promptCalls, 0)
    assert.deepEqual(okRes.body, { ok: true, value: true })
  } finally {
    host.root.sessionPersistence.stat = origStat
    host.root.sessions.flush = origFlush
    host.root.sessionController.prompt = origPrompt
  }

  const crashDir = host.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const disk = await host2.rt.readSessionEvidence(coldSid, undefined, { preferPersisted: true })
  assert.equal(disk.status, 'ok')
  assert.equal(disk.persisted, true)
  assert.ok(
    disk.events.some(
      ev => (ev?.type === 'user/message' && ev.data?.source?.rpcId === reqId)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => msg?.source?.rpcId === reqId)),
    ),
    'confirmed message must survive immediate crash-restart on disk',
  )
})

test('Issue #3078: Web DM send must not ack on a retired part whose flush raced the part-switch commit (post-flush supersession re-check)', async (t) => {
  // Reproduces GPT-6.2 Sol's Path A: the old part's confirm-flush STARTS while the
  // message sits unconsumed in its inbox, a real part switch COMMITS mid-flush, and
  // the flush then completes while the forward onto the replacement part is still
  // pending (its own flush blocked). The send must NOT return HTTP 200 until the
  // replacement part durably holds the message, and must fail closed when the
  // replacement flush keeps failing.
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)

  const evidenceIn = (session, requestId) => (session?.snapshotEvents?.() ?? []).some(
    ev => (ev?.type === 'user/message' && (ev.data?.source?.rpcId === requestId || ev.data?.message?.source?.rpcId === requestId))
      || (ev?.type === 'agent/inbox/spliced'
        && Array.isArray(ev.data?.inserted)
        && ev.data.inserted.some(msg => msg?.source?.rpcId === requestId)),
  )

  const runPostFlushSwitchRace = async ({ bodyText, failFlush }) => {
    const oldSid = host1.rt.chatOf(chief.id)
    const requestId = `post-flush-switch-${randomUUID()}`

    // Warm the part up with a fully settled ordinary turn so every one-time
    // initialization flush on the old part already happened before the gates arm.
    const warm = await host1.postBot('send', {
      sessionId: chief.id,
      requestId: `warm-${randomUUID()}`,
      text: `warmup ${randomUUID()}`,
    })
    assert.deepEqual(warm.body, { ok: true, value: true })
    {
      const { agent } = await host1.root.sessionController.resolveAgent(oldSid)
      await settle(() => agent.status === 'idle', 5000, 'warmup turn did not settle')
    }

    const createEntered = Promise.withResolvers()
    const releaseCreate = Promise.withResolvers()
    const releaseOldFlush = Promise.withResolvers()
    const releaseNewFlush = Promise.withResolvers()
    let oldFlushInFlight = false
    let oldGateReleased = false
    let newFlushInFlight = false
    let failActive = failFlush
    let replacementSid

    const origCreateSession = host1.rt.createSession.bind(host1.rt)
    const origFlush = host1.root.sessions.flush.bind(host1.root.sessions)

    host1.rt.createSession = async (...args) => {
      const created = await origCreateSession(...args)
      if (replacementSid === undefined) {
        replacementSid = typeof created === 'string' ? created : created?.sessionId ?? created?.id
        createEntered.resolve()
        await releaseCreate.promise
      }
      return created
    }
    host1.root.sessions.flush = async (session) => {
      // The evidence-shaped gates intercept ONLY flushes that already carry the raced
      // prompt in their snapshot, so initialization flushes of either part pass through.
      if (session?.id === oldSid && !oldGateReleased && evidenceIn(session, requestId)) {
        oldFlushInFlight = true
        await releaseOldFlush.promise
        return origFlush(session)
      }
      if (replacementSid !== undefined && session?.id === replacementSid && evidenceIn(session, requestId)) {
        if (failActive) return false
        if (failFlush) return origFlush(session)
        newFlushInFlight = true
        await releaseNewFlush.promise
      }
      return origFlush(session)
    }

    let sendSettled = false
    let sendPromise
    try {
      // Start a real clean part switch; `moveOn` parks inside its createSession call.
      const switchPromise = host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
        .then(result => ({ result }), error => ({ error }))
      await createEntered.promise

      // The Web DM send now races the in-flight switch: its prompt lands in the old
      // part's inbox (the turn start is latched behind the switch maintenance) and
      // its confirm-flush is gated so the part switch commits mid-flush.
      sendPromise = host1.postBot('send', {
        sessionId: chief.id,
        requestId,
        text: bodyText,
      }).finally(() => { sendSettled = true })

      await settle(
        () => evidenceIn(host1.root.sessions.get(oldSid), requestId),
        5000,
        'raced prompt never reached the old part inbox',
      )

      // Let the switch commit: the old part is retired (pastOwners records it) while
      // the confirm-flush is still awaiting the slow disk.
      releaseCreate.resolve()
      await settle(
        () => host1.rt.pastOwners.has(oldSid) && oldFlushInFlight,
        5000,
        () => `part switch did not commit while the old-part confirm-flush was in flight (past=${host1.rt.pastOwners.has(oldSid)} flush=${oldFlushInFlight})`,
      )

      // The confirm-flush now resolves with the part already retired and the message
      // still stranded unconsumed in the old part's inbox (the forward's own flush is
      // still blocked, so the splice-out that hands it on cannot have happened).
      oldGateReleased = true
      releaseOldFlush.resolve()
      if (failFlush) {
        // The replacement flush keeps failing: the confirmation must fail closed,
        // which settles fast with bot/unavailable — the response itself is asserted
        // by the caller; here we only make sure the forward actually ran so the
        // failure is exercised end to end.
        await settle(() => host1.root.sessions.get(replacementSid) !== undefined, 5000, 'forward never attached the replacement part')
      } else {
        await settle(() => newFlushInFlight, 5000, 'forward onto the replacement part never reached its flush')
        await delay(150)
        assert.equal(
          sendSettled,
          false,
          'Web DM send must NOT ack HTTP 200 while the replacement part has not durably flushed the forwarded message',
        )
      }

      // Only now may the replacement part's flush complete; the confirmation has to
      // ack through it, never through the retired part's stranded inbox evidence.
      releaseNewFlush.resolve()
      const res = await sendPromise
      const settledSwitch = await switchPromise
      assert.equal(settledSwitch.error, undefined, `part switch failed: ${settledSwitch.error ?? ''}`)
      return {
        res,
        replacementSid,
        requestId,
        oldSid,
        unfail: () => { failActive = false },
      }
    } finally {
      releaseCreate.resolve()
      releaseOldFlush.resolve()
      releaseNewFlush.resolve()
      failActive = false
      host1.rt.createSession = origCreateSession
      host1.root.sessions.flush = origFlush
      if (sendPromise !== undefined) await sendPromise.catch(() => {})
    }
  }

  // Case 1: replacement flush is delayed, then succeeds — HTTP 200 only after that flush,
  // and the message survives an immediate crash-restart on the replacement part.
  const okBody = `POST-FLUSH-SWITCH-OK-${randomUUID()}`
  const okRun = await runPostFlushSwitchRace({ bodyText: okBody, failFlush: false })
  assert.equal(okRun.res.status, 200)
  assert.deepEqual(okRun.res.body, { ok: true, value: true })
  assert.ok(okRun.replacementSid && okRun.replacementSid !== okRun.oldSid)

  const oldEvidence = await host1.rt.readSessionEvidence(okRun.oldSid, undefined, { preferPersisted: true })
  if (oldEvidence.status === 'ok') {
    assert.equal(
      oldEvidence.events.filter(ev => ev?.type === 'user/message' && textOf(ev.data) === okBody).length,
      0,
      'raced prompt must never log user/message on the retired part',
    )
  }

  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const persisted = await host2.rt.readSessionEvidence(okRun.replacementSid, undefined, { preferPersisted: true })
  assert.equal(persisted.status, 'ok')
  assert.equal(persisted.persisted, true)
  assert.ok(
    persisted.events.some(
      ev => (ev?.type === 'user/message' && textOf(ev.data) === okBody)
        || (ev?.type === 'agent/inbox/spliced'
          && Array.isArray(ev.data?.inserted)
          && ev.data.inserted.some(msg => textOf(msg) === okBody)),
    ),
    'confirmed replacement-part message must be durable on disk after crash-restart',
  )

  {
    const { agent } = await host1.root.sessionController.resolveAgent(host1.rt.chatOf(chief.id))
    await settle(() => agent.status === 'idle', 5000, 'replacement turn did not settle before case 2')
  }

  // Case 2: the replacement part's flush keeps failing — the send MUST fail closed
  // with bot/unavailable (never HTTP 200), and once flush recovers the retry confirms
  // without duplicating the prompt.
  const failBody = `POST-FLUSH-SWITCH-FAIL-${randomUUID()}`
  const failRun = await runPostFlushSwitchRace({ bodyText: failBody, failFlush: true })
  assert.equal(failRun.res.status, 200)
  assert.equal(failRun.res.body.ok, false, 'failed replacement flush after a mid-flush part-switch commit must fail closed')
  assert.equal(failRun.res.body.error.code, 'bot/unavailable')
  assert.equal(failRun.res.body.error.details.requestId, failRun.requestId)

  failRun.unfail()
  const retryRes = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: failRun.requestId,
    text: failBody,
  })
  assert.deepEqual(retryRes.body, { ok: true, value: true })
  await settle(() => {
    const fresh = host1.root.sessions.get(failRun.replacementSid)
    if (typeof fresh?.snapshotEvents !== 'function') return false
    return fresh.snapshotEvents().filter(ev => ev?.type === 'user/message' && textOf(ev.data) === failBody).length === 1
  }, 5000, 'retry after replacement flush recovery must deliver the forwarded message exactly once')
})

test('Issue #3078: findAdmittedForSend cold retry never marks a retired part with only unconsumed inbox evidence as durable', async (t) => {
  // Reproduces GPT-6.2 Sol's Path B: after a crash restart, the only persisted copy of
  // the message is a pending inbox entry on a RETIRED part (never forwarded, never
  // started as user/message there). Retrying with the same requestId must NOT report
  // durable: true — while a real user/message recorded on a retired part's transcript
  // stays durable evidence by design.
  const host1 = await createRealDshWebHost(t)
  const state1 = await host1.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId

  // A settled ordinary turn: its append-only user/message belongs to this part's
  // transcript forever, switch or not.
  const startedRequestId = `started-req-${randomUUID()}`
  const startedBody = `STARTED-TURN-${randomUUID()}`
  const started = await host1.postBot('send', {
    sessionId: chief.id,
    requestId: startedRequestId,
    text: startedBody,
  })
  assert.deepEqual(started.body, { ok: true, value: true })
  {
    const { agent } = await host1.root.sessionController.resolveAgent(oldSid)
    await settle(() => agent.status === 'idle', 5000, 'started turn did not settle')
  }

  // A real clean part switch retires the part with nothing pending in its inbox.
  const moved = await host1.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
  const replacementSid = moved.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  assert.ok(host1.rt.pastOwners.has(oldSid), 'switched-away part must be recorded in pastOwners')

  // Simulate the stranded-inbox state a failed handoff leaves behind (GPT-6.2 Sol's
  // Path B premise): a message whose only durable copy is a pending inbox entry on
  // the retired part, unknown to the replacement part.
  const strandedRequestId = `stranded-req-${randomUUID()}`
  const strandedBody = `STRANDED-INBOX-${randomUUID()}`
  const { agent: oldAgent } = await host1.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: strandedBody }],
    source: { kind: 'user', rpcId: strandedRequestId },
  }))
  assert.equal(await host1.root.sessions.flush(oldAgent.session), true, 'stranded inbox entry must reach the retired part disk log')

  // Fixture truth: the replacement part has no trace of the stranded message, and
  // the retired part carries it only as a pending inbox entry (never user/message).
  const replEvidence = await host1.rt.readSessionEvidence(replacementSid, undefined, { preferPersisted: true })
  assert.equal(replEvidence.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), false, 'fixture broken: replacement part unexpectedly carries the stranded message')
  const oldCheck = await host1.rt.readSessionEvidence(oldSid)
  assert.equal(oldCheck.status, 'ok')
  assert.equal(oldCheck.events.some(ev => ev?.type === 'user/message' && (ev.data?.source?.rpcId === strandedRequestId || ev.data?.message?.source?.rpcId === strandedRequestId)), false,
    'fixture broken: stranded message must never be a user/message on the retired part')
  assert.equal(oldCheck.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), true, 'fixture broken: retired part must carry the stranded inbox entry')

  // Immediate crash right after the fixture is durable, then a cold host restart.
  const crashDir = host1.snapshotCrashDisk()
  const host2 = await createRealDshWebHost(t, { baseDir: crashDir })
  const state2 = await host2.postBot('state', {})
  assert.equal(state2.body.ok, true)
  const coldReplacement = state2.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.equal(coldReplacement, replacementSid)

  const coldOldEvidence = await host2.rt.readSessionEvidence(oldSid, undefined, { preferPersisted: true })
  assert.equal(coldOldEvidence.status, 'ok')
  assert.equal(coldOldEvidence.persisted, true)
  assert.equal(coldOldEvidence.events.some(
    ev => ev?.type === 'agent/inbox/spliced' && Array.isArray(ev.data?.inserted)
      && ev.data.inserted.some(msg => msg?.source?.rpcId === strandedRequestId),
  ), true, 'stranded inbox entry must survive the crash on the retired part disk log')

  // Path B core regression: cold retry evidence scan must classify the stranded
  // inbox entry as admitted (so no duplicate prompt is ever sent) but NOT durable.
  const strandedHit = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: strandedRequestId,
    callerSupplied: true,
  })
  assert.equal(strandedHit.admitted, true, 'stranded retired-part inbox evidence must still dedupe the retry')
  assert.equal(strandedHit.sessionId, oldSid)
  assert.equal(
    strandedHit.durable,
    false,
    'an unconsumed inbox entry stranded on a retired part must NEVER be reported durable',
  )

  // Contrast: the started turn's user/message on the same retired part IS durable
  // history — the supersession guard must not regress it.
  const startedHit = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: startedRequestId,
    callerSupplied: true,
  })
  assert.equal(startedHit.admitted, true)
  assert.equal(startedHit.sessionId, oldSid)
  assert.equal(startedHit.durable, true, 'a user/message transcript entry on a retired part stays durable evidence')

  // Logical-cache parity: a repeat lookup on this cold host takes the noted
  // admission path and must agree (never flip durable back to true).
  const strandedHitAgain = await host2.rt.findAdmittedForSend({
    ref: chief.id,
    sessionId: replacementSid,
    requestId: strandedRequestId,
    callerSupplied: true,
  })
  assert.equal(strandedHitAgain.admitted, true)
  assert.equal(strandedHitAgain.durable, false, 'cached retired-part inbox evidence must never turn durable either')

  // End-to-end on the cold host: retrying the stranded send must fail closed with
  // bot/unavailable instead of acking HTTP 200 on evidence nobody will ever consume.
  const retry = await host2.postBot('send', {
    sessionId: chief.id,
    requestId: strandedRequestId,
    text: strandedBody,
  })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.ok, false, 'cold retry of a stranded retired-part send must fail closed')
  assert.equal(retry.body.error.code, 'bot/unavailable')
  assert.equal(retry.body.error.details.requestId, strandedRequestId)
})

test('Issue #3078: same-host retry with same requestId never acks ok:true from an inbox-only durable cache after part switch retires oldSid', async (t) => {
  // Reproduces Codex R1 P1: confirmSessionFlushed() caches inbox-only evidence as
  // durable while oldSid is still active, then a part switch retires oldSid without
  // delivering the message to replacementSid. A same-host retry with the same requestId
  // must re-check supersession on the cached inbox-only entry and fail closed until
  // replacementSid actually receives & flushes it.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `cached-inbox-retire-${randomUUID()}`
  const body = `CACHED-INBOX-RETIRE-${randomUUID()}`

  // Append an inbox-only message on active oldSid and prove flush BEFORE switch.
  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(
    await host.rt.confirmSessionFlushed(oldSid, reqId),
    true,
    'inbox-only flush while oldSid is still active caches durable proof on oldSid',
  )
  // Sanity: while oldSid is still active, cache reports durable: true.
  const preSwitch = await host.rt.findAdmittedForSend({ ref: chief.id, sessionId: oldSid, requestId: reqId, callerSupplied: true })
  assert.equal(preSwitch.admitted, true)
  assert.equal(preSwitch.durable, true)

  // Now switch parts while simulating a failed forward() onto the replacement part:
  // once oldSid is committed to pastOwners, reject resolveAgent for the successor so
  // forward() throws and replacementSid never receives reqId.
  const origResolveAgent = host.rt.resolveAgent
  let forwardFailed = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      forwardFailed = true
      throw new Error('simulated forward failure')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  try {
    await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
  } catch {}
  assert.equal(forwardFailed, true, 'fixture check: forward onto replacementSid must have been intercepted')
  assert.equal(host.rt.pastOwners.has(oldSid), true, 'fixture check: oldSid must be retired in pastOwners')
  const stateAfter = await host.postBot('state', {})
  const replacementSid = stateAfter.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  const replEvents = host.root.sessions.get(replacementSid)?.snapshotEvents?.() ?? []
  assert.equal(
    replEvents.some(ev => JSON.stringify(ev).includes(reqId)),
    false,
    'fixture check: replacementSid must not have reqId after simulated forward failure',
  )

  // Same-host retry MUST NOT treat the cached inbox-only oldSid proof as durable!
  // Keep forward() failing while testing the retry so parts.js's background retry
  // timer cannot deliver to replacementSid before the retry fails closed.
  const postSwitch = await host.rt.findAdmittedForSend({ ref: chief.id, sessionId: replacementSid, requestId: reqId, callerSupplied: true })
  assert.equal(postSwitch.admitted, true)
  assert.equal(postSwitch.durable, false, 'cached inbox-only proof on a now-retired part must be downgraded to durable:false')

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.resolveAgent = origResolveAgent
  }
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'retry with same requestId must fail closed when replacementSid lacks the message')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  // Once replacementSid actually receives & flushes reqId, retry succeeds cleanly.
  const { agent: newAgent } = await host.root.sessionController.resolveAgent(replacementSid)
  newAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(replacementSid, reqId), true)
  const retryOk = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  assert.deepEqual(retryOk.body, { ok: true, value: true })
})

test('Issue #3078: same-host retry fails closed when part switch commits during the await gap after cached inbox-only lookup', async (t) => {
  // Reproduces Codex R2 P1: findAdmittedForSend() reads an active inbox-only durable
  // proof ({ durable: true, userMessage: false }), then a real part switch commits
  // with failed forward() BEFORE confirmSendDurable() runs. confirmSendDurable() must
  // re-check supersession on inbox-only durability flags instead of short-circuiting.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `await-gap-retire-${randomUUID()}`
  const body = `AWAIT-GAP-RETIRE-${randomUUID()}`

  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(oldSid, reqId), true)

  const origResolveAgent = host.rt.resolveAgent
  const origFindAdmitted = host.rt.findAdmittedForSend
  let forwardFailed = false
  let switchedDuringAwait = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      forwardFailed = true
      throw new Error('simulated forward failure during await gap')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  host.rt.findAdmittedForSend = async (args) => {
    // Cache lookup runs while oldSid is still active and returns durable: true (inbox-only).
    const res = await origFindAdmitted(args)
    if (!switchedDuringAwait && args?.requestId === reqId) {
      switchedDuringAwait = true
      assert.equal(res.admitted, true)
      assert.equal(res.durable, true, 'fixture check: lookup must observe active inbox-only durable:true before switch')
      assert.equal(res.userMessage, false, 'fixture check: inbox-only proof must carry userMessage:false')
      try {
        await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
      } catch {}
    }
    return res
  }

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.findAdmittedForSend = origFindAdmitted
    host.rt.resolveAgent = origResolveAgent
  }

  assert.equal(switchedDuringAwait, true)
  assert.equal(forwardFailed, true)
  assert.equal(host.rt.pastOwners.has(oldSid), true)
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'HTTP retry must fail closed when part switch retired oldSid across the await gap')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  const stateAfter = await host.postBot('state', {})
  const replacementSid = stateAfter.body.value.bots.find(b => b.id === chief.id)?.sessionId
  assert.ok(replacementSid && replacementSid !== oldSid)
  const { agent: newAgent } = await host.root.sessionController.resolveAgent(replacementSid)
  newAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(await host.rt.confirmSessionFlushed(replacementSid, reqId), true)
  const retryOk = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  assert.deepEqual(retryOk.body, { ok: true, value: true })
})

test('Issue #3078: HTTP and IM durability guards reject inbox-only proof if part switch commits across the confirmSessionFlushed await boundary', async (t) => {
  // Reproduces Codex R3 P1s:
  // 1) HTTP handler must synchronously re-check supersession right before returning ok(true)
  //    even if a real part switch committed on the microtask hop after confirmSessionFlushed.
  // 2) IM durability check (`isDurableProofStillValid`) rejects retired inbox-only proofs
  //    while accepting append-only user/message proofs.
  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const oldSid = chief.sessionId
  const reqId = `post-confirm-retire-${randomUUID()}`
  const body = `POST-CONFIRM-RETIRE-${randomUUID()}`

  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)
  oldAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: body }],
    source: { kind: 'user', rpcId: reqId },
  }))
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, false), true)

  const origResolveAgent = host.rt.resolveAgent
  const origConfirmFlushed = host.rt.confirmSessionFlushed
  let switchedAfterFlush = false
  host.rt.resolveAgent = async (sid, ...rest) => {
    if (sid !== oldSid && host.rt.pastOwners.has(oldSid)) {
      throw new Error('simulated forward failure after flush')
    }
    return origResolveAgent.call(host.rt, sid, ...rest)
  }
  host.rt.confirmSessionFlushed = async (sid, rId) => {
    const ok = await origConfirmFlushed(sid, rId)
    if (!switchedAfterFlush && ok === true && sid === oldSid && rId === reqId) {
      switchedAfterFlush = true
      try {
        await host.rt.recoverNewPart(chief.id, oldSid, { manual: true, clean: true })
      } catch {}
    }
    return ok
  }

  let retryFail
  try {
    retryFail = await host.postBot('send', { sessionId: chief.id, requestId: reqId, text: body })
  } finally {
    host.rt.confirmSessionFlushed = origConfirmFlushed
    host.rt.resolveAgent = origResolveAgent
  }

  assert.equal(switchedAfterFlush, true)
  assert.equal(host.rt.pastOwners.has(oldSid), true)
  assert.equal(retryFail.status, 200)
  assert.equal(retryFail.body.ok, false, 'HTTP retry must fail closed when switch commits after confirmSessionFlushed')
  assert.equal(retryFail.body.error.code, 'bot/unavailable')
  assert.equal(retryFail.body.error.details.requestId, reqId)

  // Synchronous IM proof validator agrees: retired inbox-only proof is false, userMessage proof is true.
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, false), false)
  assert.equal(host.rt.isDurableProofStillValid(oldSid, reqId, true), true)
})

async function openSseReader(route, url, signal) {
  const response = await route.fetch(new Request(url, { method: 'GET', signal }))
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const dec = new TextDecoder()
  const events = []
  let buf = ''
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        for (;;) {
          const idx = buf.indexOf('\n\n')
          if (idx < 0) break
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          let evName = ''
          let dataStr = ''
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim()
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim()
          }
          if (evName && dataStr) {
            try { events.push({ event: evName, data: JSON.parse(dataStr) }) } catch {}
          }
        }
      }
    } catch { /* aborted */ }
  })()
  return { events, close: async () => { try { await reader.cancel() } catch {}; await pump } }
}

test('PR #3128 R3 P1-1: live /api/bot/session SSE user/message before disk flush never suppresses or clears FailedSendBar on flush failure, while post-flush send-confirmed and persisted snapshot do', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const state1 = await host.postBot('state', {})
  const chief = state1.body.value.bots.find(b => b.id === state1.body.value.mainBotId)
  assert.ok(chief)
  const sid = chief.sessionId

  const sessionRoute = host.routes.get('/api/bot/session')
  const feedRoute = host.routes.get('/api/bot/feed')
  assert.ok(sessionRoute && feedRoute)

  const sseAbort = new AbortController()
  const feedAbort = new AbortController()
  const sessionSse = await openSseReader(sessionRoute, `http://127.0.0.1/api/bot/session?id=${encodeURIComponent(sid)}`, sseAbort.signal)
  const feedSse = await openSseReader(feedRoute, 'http://127.0.0.1/api/bot/feed', feedAbort.signal)
  t.after(async () => {
    sseAbort.abort()
    feedAbort.abort()
    await sessionSse.close()
    await feedSse.close()
  })
  await settle(() => sessionSse.events.some(e => e.event === 'frame' && e.data?.type === 'snapshot'), 5000, 'opening snapshot')
  await settle(() => feedSse.events.some(e => e.event === 'hello'), 5000, 'feed hello')

  // Inject flush failure on real DSH host so memory emits live SSE user/message while disk has old snapshot.
  const origFlush = host.root.sessions.flush
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush) return false
    return await origFlush.call(host.root.sessions, session)
  }
  t.after(() => { host.root.sessions.flush = origFlush })

  const reqFail = `r3-flush-fail-${randomUUID()}`
  const bodyFail = `UNFLUSHED-${randomUUID()}`
  trackInFlightSend(chief.id, { requestId: reqFail, text: bodyFail, items: [], time: Date.now() })

  const sendPromise = host.postBot('send', { sessionId: chief.id, requestId: reqFail, text: bodyFail })
  await settle(
    () => sessionSse.events.some(e => e.event === 'frame' && e.data?.type === 'event' && e.data.event?.data?.source?.rpcId === reqFail),
    5000,
    'live SSE user/message did not arrive',
  )
  const liveFrame = sessionSse.events.find(e => e.event === 'frame' && e.data?.type === 'event' && e.data.event?.data?.source?.rpcId === reqFail)
  assert.notEqual(liveFrame.data.event.durable, true, 'live SSE user/message must not claim durable:true before flush')

  // Timing 1: HTTP response lost while live SSE frame already arrived -> MUST NOT confirm or skip FailedSendBar.
  assert.equal(reconcileFailedSends(chief.id, [{
    requestId: liveFrame.data.event.data.source.rpcId,
    durable: liveFrame.data.event.durable === true,
    text: bodyFail,
    time: liveFrame.data.event.time,
  }]), false)
  assert.equal(isSendConfirmed(chief.id, reqFail), false)
  assert.deepEqual(finishInFlightSend(chief.id, reqFail, { succeeded: false }), { confirmed: false })

  const resFail = await sendPromise
  assert.equal(resFail.body.ok, false)
  assert.equal(resFail.body.error.code, 'bot/unavailable')
  assert.equal(feedSse.events.some(e => e.event === 'send-confirmed' && e.data?.requestId === reqFail), false, 'failed flush must never emit send-confirmed')

  // Timing 2: bot/unavailable processed first, placing entry into FailedSendBar, then late live SSE arrives -> MUST NOT clear.
  pendingFailedByChat.set(chief.id, [{
    id: 'fail-unflushed',
    requestId: reqFail,
    text: bodyFail,
    items: [],
    phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
    time: Date.now(),
  }])
  assert.equal(reconcileFailedSends(chief.id, [{
    requestId: liveFrame.data.event.data.source.rpcId,
    durable: liveFrame.data.event.durable === true,
    text: bodyFail,
    time: liveFrame.data.event.time,
  }]), false)
  assert.equal(pendingFailedByChat.get(chief.id)?.length, 1)

  // Even reopening /api/bot/session while session is still live in memory must NOT stamp durable:true on the unflushed event!
  const reopenAbort = new AbortController()
  const reopened = await openSseReader(sessionRoute, `http://127.0.0.1/api/bot/session?id=${encodeURIComponent(sid)}`, reopenAbort.signal)
  try {
    await settle(() => reopened.events.some(e => e.event === 'frame' && e.data?.type === 'snapshot'), 5000, 'reopened snapshot')
    const snap = reopened.events.find(e => e.event === 'frame' && e.data?.type === 'snapshot').data
    const unflushedRec = (snap.records ?? []).find(r => r.event?.data?.source?.rpcId === reqFail)
    if (unflushedRec) {
      assert.notEqual(unflushedRec.event.durable, true, 'live-memory snapshot must not stamp durable:true on unflushed rpcId')
    }
  } finally {
    reopenAbort.abort()
    await reopened.close()
  }

  // Simulated restart from crash disk snapshot right now confirms the message is NOT on disk.
  const crashDir = host.snapshotCrashDisk()
  const restarted = await createRealDshWebHost(t, { baseDir: crashDir })
  const diskEvents = await readAllHistoryEvents(restarted, sid)
  assert.equal(diskEvents.some(ev => ev?.data?.source?.rpcId === reqFail), false, 'unflushed message must be absent on disk after crash')
  assert.equal(pendingFailedByChat.get(chief.id)?.length, 1, 'FailedSendBar must still hold the unflushed send after restart')

  // Timing 3: Now flush succeeds -> host emits send-confirmed AND reopened snapshot stamps durable:true -> FailedSendBar clears!
  failFlush = false
  const reqOk = `r3-flush-ok-${randomUUID()}`
  const bodyOk = `FLUSHED-${randomUUID()}`
  trackInFlightSend(chief.id, { requestId: reqOk, text: bodyOk, items: [], time: Date.now() })
  const resOk = await host.postBot('send', { sessionId: chief.id, requestId: reqOk, text: bodyOk })
  assert.deepEqual(resOk.body, { ok: true, value: true })
  await settle(
    () => feedSse.events.some(e => e.event === 'send-confirmed' && e.data?.requestId === reqOk),
    5000,
    'durable send must emit send-confirmed on feed',
  )
  const confirmedEv = feedSse.events.find(e => e.event === 'send-confirmed' && e.data?.requestId === reqOk)
  assert.equal(confirmedEv.data.chatId, chief.id)
  assert.equal(confirmedEv.data.sessionId, sid)
  reconcileFailedSends(chief.id, [{ requestId: confirmedEv.data.requestId, durable: true }])
  assert.deepEqual(finishInFlightSend(chief.id, reqOk, { succeeded: false }), { confirmed: true })

  // Reopening session after flush succeeded stamps durable:true on reqOk AND on restarted disk snapshot!
  const postFlushAbort = new AbortController()
  const postFlush = await openSseReader(sessionRoute, `http://127.0.0.1/api/bot/session?id=${encodeURIComponent(sid)}`, postFlushAbort.signal)
  try {
    await settle(() => postFlush.events.some(e => e.event === 'frame' && e.data?.type === 'snapshot'), 5000, 'post-flush snapshot')
    const snap = postFlush.events.find(e => e.event === 'frame' && e.data?.type === 'snapshot').data
    const durableRec = (snap.records ?? []).find(r => r.event?.data?.source?.rpcId === reqOk)
    assert.ok(durableRec)
    assert.equal(durableRec.event.durable, true, 'post-flush snapshot must stamp durable:true')
  } finally {
    postFlushAbort.abort()
    await postFlush.close()
  }
})

// Helper that pauses a real ledger disk write for one target `rpcId` while keeping the
// in-memory row visible to `range()` / `records()`, mirroring a slow disk append mid-drain.
function interceptRoomLedgerWrite(rt, roomId, targetRpcId) {
  const book = `group-${roomId}`
  const origAppend = rt.ledger.append
  const origWritten = rt.ledger.written
  const origIsPersisted = rt.ledger.isPersisted
  const origRange = rt.ledger.range
  const origRecords = rt.ledger.records
  const origHasBook = rt.ledger.hasBook

  const pausedEntered = Promise.withResolvers()
  const releaseGate = Promise.withResolvers()
  let pausedRecord
  let pausedWritePromise
  let failWriteError

  rt.ledger.append = (b, record) => {
    if (b === book && record?.rpcId === targetRpcId && record?.session !== true && pausedRecord === undefined) {
      pausedRecord = record
      pausedWritePromise = releaseGate.promise.then(async () => {
        if (failWriteError !== undefined) {
          pausedRecord = undefined
          throw failWriteError
        }
        const rec = pausedRecord
        pausedRecord = undefined
        origAppend(b, rec)
        await origWritten(b)
      })
      pausedEntered.resolve(record)
      return record
    }
    return origAppend(b, record)
  }
  rt.ledger.written = (b) => {
    if (b === book && pausedRecord !== undefined && pausedWritePromise !== undefined) return pausedWritePromise
    return origWritten(b)
  }
  rt.ledger.isPersisted = (b, record) => {
    if (b === book && pausedRecord !== undefined && record === pausedRecord) return false
    return origIsPersisted(b, record)
  }
  rt.ledger.hasBook = (b) => {
    if (b === book && pausedRecord !== undefined) return true
    return origHasBook(b)
  }
  rt.ledger.records = (b) => {
    const base = origRecords(b)
    if (b === book && pausedRecord !== undefined && !base.includes(pausedRecord)) {
      return [...base, pausedRecord]
    }
    return base
  }
  rt.ledger.range = (b, from, to) => {
    const base = origRange(b, from, to)
    if (
      b === book
      && pausedRecord !== undefined
      && !base.includes(pausedRecord)
      && Number.isInteger(pausedRecord.seq)
      && (from === undefined || pausedRecord.seq >= from)
      && (to === undefined || pausedRecord.seq <= to)
    ) {
      return [...base, pausedRecord].sort((a, b2) => a.seq - b2.seq)
    }
    return base
  }

  const restore = () => {
    rt.ledger.append = origAppend
    rt.ledger.written = origWritten
    rt.ledger.isPersisted = origIsPersisted
    rt.ledger.range = origRange
    rt.ledger.records = origRecords
    rt.ledger.hasBook = origHasBook
  }

  return {
    pausedEntered: pausedEntered.promise,
    release: () => releaseGate.resolve(),
    failWith: (err) => { failWriteError = err; releaseGate.resolve() },
    restore,
  }
}

test('PR #3128 R4 P1: group drainRoomInbox persists ledger before removing inbox and never marks unpersisted ledger rows durable from prior inbox ack', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const openerText = `OPEN-GROUP-P1-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: openerText })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const writerRes = await host.postBot('create-bot', { name: 'WriterP1', role: 'Writer' })
  assert.equal(writerRes.body.ok, true)
  const writer = writerRes.body.value

  const roomRes = await host.postBot('create-room', { name: 'DurabilityP1', members: [chief.id, writer.id] })
  assert.equal(roomRes.body.ok, true)
  const room = roomRes.body.value
  const roomSid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  assert.ok(roomSid)

  // Start a real group round whose member turn is held open while `group_relay` already returned its tool/result.
  const openSent = await host.postBot('send', { sessionId: room.id, requestId: `open-${randomUUID()}`, text: openerText })
  assert.deepEqual(openSent.body, { ok: true, value: true })
  await host.holdStarted.promise
  await settle(
    () => [...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'running group round did not start',
  )
  const runningRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(roomSid)
  await settle(
    () => (roomAgent.session.snapshotEvents?.() ?? []).some(ev => ev?.type === 'tool/result'),
    5000,
    'group_relay tool/result did not land in room session',
  )

  // Pause the ledger write for our follow-up rpcId before inserting it into the room's DSH inbox.
  const reqId = `r4-p1-room-${randomUUID()}`
  const followText = `FOLLOWUP-P1-${randomUUID()}`
  const ledgerGate = interceptRoomLedgerWrite(host.rt, room.id, reqId)
  t.after(() => {
    ledgerGate.release()
    ledgerGate.restore()
    host.holdGate.resolve()
  })

  // Queue the follow-up message in the real DSH room inbox and confirm it via `/api/bot/send`
  // so DSH flushes the inbox entry to disk and records prior inbox durability.
  roomAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: followText }],
    source: { kind: 'user', rpcId: reqId },
  }))
  const ackSend = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.deepEqual(ackSend.body, { ok: true, value: true })

  // Trigger the running round's drainRoomInbox and wait until the ledger append is paused mid-write.
  runningRound.nudge?.()
  await ledgerGate.pausedEntered
  await delay(40)

  // 1) While ledger write is pending: DSH inbox MUST STILL hold the message (write-ahead).
  const stillInInbox = [...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
    .some(msg => msg?.source?.rpcId === reqId)
  assert.equal(stillInInbox, true, 'drainRoomInbox must not remove inbox entry before ledger write lands')

  // 2) While ledger write is pending: room-chat may project the in-memory ledger row, but MUST NOT stamp durable:true.
  const pendingChat = await host.postBot('room-chat', { roomId: room.id })
  assert.equal(pendingChat.body.ok, true)
  const pendingRow = pendingChat.body.value.items.find(it => it.kind === 'user' && it.requestId === reqId)
  assert.ok(pendingRow, 'in-memory ledger row should be projected during pending write')
  assert.ok(pendingRow.id.includes(':'), 'projected row must come from group_relay ledger range, not user/message')
  assert.notEqual(pendingRow.durable, true, 'unpersisted ledger row must never inherit durable:true from prior inbox ack')

  // Client failed-send bar with matching requestId must NOT be cleared while ledger write is unpersisted.
  pendingFailedByChat.set(room.id, [{
    id: 'fail-p1',
    requestId: reqId,
    text: followText,
    items: [],
    phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
    time: Date.now(),
  }])
  assert.equal(reconcileFailedSends(room.id, pendingChat.body.value.items), false)
  assert.equal(pendingFailedByChat.get(room.id)?.length, 1)

  // 3) Snapshot disk RIGHT NOW (ledger write still pending!) and restart an isolated host:
  //    the message MUST still survive on disk in the room session inbox (zero double-loss!).
  await host.root.sessions.flush(roomAgent.session)
  const midCrashDir = host.snapshotCrashDisk()
  const midHost = await createRealDshWebHost(t, { baseDir: midCrashDir })
  const midEvidence = await midHost.rt.readSessionEvidence(roomSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(midEvidence.status, 'ok')
  const pendingIds = new Set()
  const inboxLists = { 'next-turn': [], 'next-step': [] }
  for (const ev of midEvidence.events) {
    if (ev?.type === 'agent/inbox/spliced' && ev.data) {
      const box = inboxLists[ev.data.target]
      if (box) box.splice(ev.data.start, ev.data.removedCount ?? 0, ...(ev.data.inserted ?? []))
    }
  }
  for (const box of Object.values(inboxLists)) {
    for (const msg of box) if (msg?.source?.rpcId) pendingIds.add(msg.source.rpcId)
  }
  assert.equal(pendingIds.has(reqId), true, 'crash snapshot during pending ledger write must still retain message in persisted DSH inbox')

  // 4) Release the ledger write -> ledger lands on disk, inbox entry is removed, and incremental room-chat flips to durable:true!
  ledgerGate.release()
  await settle(
    () => ![...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
      .some(msg => msg?.source?.rpcId === reqId),
    5000,
    'inbox entry should be removed once ledger write lands',
  )
  ledgerGate.restore()

  const incrementalChat = await host.postBot('room-chat', { roomId: room.id, after: pendingChat.body.value.tip })
  assert.equal(incrementalChat.body.ok, true)
  const durableRow = incrementalChat.body.value.items.find(it => it.kind === 'user' && it.requestId === reqId)
  assert.ok(durableRow, 'room-chat with prior tip must refresh when ledger persistence completes')
  assert.equal(durableRow.durable, true, 'persisted ledger row must now carry durable:true')
  assert.equal(reconcileFailedSends(room.id, incrementalChat.body.value.items), true)
  assert.equal(pendingFailedByChat.has(room.id), false)

  // 5) Ledger write failure leaves inbox untouched and never deadlocks the round.
  const failReqId = `r4-p1-write-fail-${randomUUID()}`
  const failText = `FAIL-LEDGER-${randomUUID()}`
  const failGate = interceptRoomLedgerWrite(host.rt, room.id, failReqId)
  roomAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: failText }],
    source: { kind: 'user', rpcId: failReqId },
  }))
  runningRound.nudge?.()
  await failGate.pausedEntered
  failGate.failWith(new Error('simulated disk full'))
  await delay(50)
  failGate.restore()
  const failedStillInInbox = [...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
    .some(msg => msg?.source?.rpcId === failReqId)
  assert.equal(failedStillInInbox, true, 'failed ledger write must keep message in DSH inbox')

  host.holdGate.resolve()
  await settle(
    () => ![...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'group round should finish cleanly even when one inbox line failed ledger write',
  )
})

test('PR #3128 R4 P2: group ledger persistence shares durable evidence between room-chat projection and same-requestId retry before and after restart', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const openerText = `OPEN-GROUP-P2-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: openerText })
  const state = await host.postBot('state', {})
  const chief = state.body.value.bots.find(b => b.id === state.body.value.mainBotId)
  assert.ok(chief)
  const writerRes = await host.postBot('create-bot', { name: 'WriterP2', role: 'Writer' })
  assert.equal(writerRes.body.ok, true)
  const writer = writerRes.body.value

  const roomRes = await host.postBot('create-room', { name: 'DurabilityP2', members: [chief.id, writer.id] })
  assert.equal(roomRes.body.ok, true)
  const room = roomRes.body.value
  const roomSid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  assert.ok(roomSid)

  // Open an active group round and ensure `group_relay` tool/result is flushed on disk.
  const openSent = await host.postBot('send', { sessionId: room.id, requestId: `open-p2-${randomUUID()}`, text: openerText })
  assert.deepEqual(openSent.body, { ok: true, value: true })
  await host.holdStarted.promise
  await settle(
    () => [...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'running group round did not start',
  )
  const runningRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(roomSid)
  await settle(
    () => (roomAgent.session.snapshotEvents?.() ?? []).some(ev => ev?.type === 'tool/result'),
    5000,
    'group_relay tool/result did not land in room session',
  )
  await host.root.sessions.flush(roomAgent.session)

  // Inject DSH flush failure for the follow-up message.
  const origFlush = host.root.sessions.flush
  let failFlush = true
  host.root.sessions.flush = async (session) => {
    if (failFlush && session?.id === roomSid) return false
    return await origFlush.call(host.root.sessions, session)
  }
  t.after(() => {
    host.root.sessions.flush = origFlush
    host.holdGate.resolve()
  })

  const reqId = `r4-p2-room-${randomUUID()}`
  const followText = `FOLLOWUP-P2-${randomUUID()}`
  const ledgerGate = interceptRoomLedgerWrite(host.rt, room.id, reqId)
  t.after(() => {
    ledgerGate.release()
    ledgerGate.restore()
  })

  // Queue into real DSH inbox and send -> fails with bot/unavailable because DSH flush fails.
  roomAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: followText }],
    source: { kind: 'user', rpcId: reqId },
  }))
  const firstAttempt = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.equal(firstAttempt.body.ok, false)
  assert.equal(firstAttempt.body.error.code, 'bot/unavailable')
  assert.equal(firstAttempt.body.error.details.requestId, reqId)

  // Trigger drainRoomInbox while ledger write is paused.
  runningRound.nudge?.()
  await ledgerGate.pausedEntered
  await delay(30)

  // Before ledger write lands: projection has NO durable:true and retry still returns bot/unavailable (never hangs).
  const preWriteChat = await host.postBot('room-chat', { roomId: room.id })
  const preRow = preWriteChat.body.value.items.find(it => it.kind === 'user' && it.requestId === reqId)
  assert.ok(preRow)
  assert.notEqual(preRow.durable, true, 'pre-write ledger row must not carry durable:true')
  const preRetry = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.equal(preRetry.body.ok, false)
  assert.equal(preRetry.body.error.code, 'bot/unavailable')

  // Release ledger write -> message is now durably persisted in the room ledger!
  ledgerGate.release()
  await settle(
    () => ![...(roomAgent.inbox?.nextStep ?? []), ...(roomAgent.inbox?.nextTurn ?? [])]
      .some(msg => msg?.source?.rpcId === reqId),
    5000,
    'inbox entry should be dequeued after ledger write lands',
  )
  ledgerGate.restore()

  // Same host (even while DSH flush STILL fails!):
  // 1) room-chat projects durable:true;
  // 2) retrying with the same requestId succeeds idempotently with only 1 ledger row!
  const postWriteChat = await host.postBot('room-chat', { roomId: room.id })
  const postRows = postWriteChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId)
  assert.equal(postRows.length, 1)
  assert.ok(postRows[0].id.includes(':'), 'post-write row must be projected from group_relay ledger range')
  assert.equal(postRows[0].durable, true, 'persisted ledger row must project durable:true after earlier DSH flush failure')

  const postWriteRetry = await host.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.deepEqual(postWriteRetry.body, { ok: true, value: true })

  // Let the round finish cleanly and verify settled projection still carries durable:true.
  host.holdGate.resolve()
  await settle(
    () => ![...host.rt.roomProgress.values()].some(r => r.roomId === room.id),
    5000,
    'group round did not settle',
  )
  await host.rt.ledger.flush()
  failFlush = false
  await host.root.sessions.flush(roomAgent.session)
  await host.rt.save()

  const settledChat = await host.postBot('room-chat', { roomId: room.id })
  const settledRows = settledChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId)
  assert.equal(settledRows.length, 1)
  assert.equal(settledRows[0].durable, true, 'settled room-chat projection must carry durable:true')

  // Snapshot persisted disk and restart an isolated host (even with DSH flush failing on the restarted host):
  const crashDir = host.snapshotCrashDisk()
  const restarted = await createRealDshWebHost(t, { baseDir: crashDir })
  const restartedOrigFlush = restarted.root.sessions.flush
  restarted.root.sessions.flush = async (session) => {
    if (session?.id === roomSid) return false
    return await restartedOrigFlush.call(restarted.root.sessions, session)
  }
  t.after(() => { restarted.root.sessions.flush = restartedOrigFlush })

  const restartedChat = await restarted.postBot('room-chat', { roomId: room.id })
  assert.equal(restartedChat.body.ok, true)
  const restartedRows = restartedChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId)
  assert.equal(restartedRows.length, 1)
  assert.ok(restartedRows[0].id.includes(':'), 'restarted row must come from persisted group_relay ledger')
  assert.equal(restartedRows[0].durable, true, 'restarted room-chat projection must carry durable:true from disk ledger')

  const restartedRetry = await restarted.postBot('send', { sessionId: room.id, requestId: reqId, text: followText })
  assert.deepEqual(restartedRetry.body, { ok: true, value: true }, 'same-requestId retry after restart must succeed idempotently from persisted ledger')

  const afterRetryChat = await restarted.postBot('room-chat', { roomId: room.id })
  assert.equal(
    afterRetryChat.body.value.items.filter(it => it.kind === 'user' && it.requestId === reqId).length,
    1,
    'idempotent retry after restart must not write a second copy to group history',
  )
})

test('PR #3128 R5 P1: same-host handover yields to DSH turn when DSH claims inbox during pending ledger append (1 row, single execution, survives restart)', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const opener = `OPEN-OVERLAP-${randomUUID()}`
  const streamPrompts = []
  const host = await createRealDshWebHost(t, {
    holdStreamFor: opener,
    onStream: (options) => {
      const userText = (options.messages ?? []).filter(m => m.role === 'user').map(textOf).join('\n')
      streamPrompts.push({ sessionId: options.sessionId, text: userText })
    },
  })
  const chief = (await host.postBot('state', {})).body.value.bots[0]
  const member = (await host.postBot('create-bot', { name: 'WriterOverlap', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'OverlapR5', members: [chief.id, member.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: opener })).body,
    { ok: true, value: true },
  )
  await host.holdStarted.promise
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => agent.session.snapshotEvents().some(ev => ev.type === 'tool/result'), 5000, 'initial relay result')
  await agent.whenIdle()
  await host.root.sessions.flush(agent.session)

  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round)

  const rid = randomUUID()
  const text = `OVERLAP-R5-${randomUUID()}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const maintained = agent.runMaintenance(async () => {
    enteredMaintenance.resolve()
    await maintenance.promise
  })
  t.after(() => {
    maintenance.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })
  await enteredMaintenance.promise

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('ledger not reached'))])

  // Release external maintenance while ledger append is still paused: DSH claims the inbox item
  // and runs its native turn (`user/message` -> `group_relay`).
  maintenance.resolve()
  await maintained
  await agent.whenIdle()
  assert.equal(
    agent.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length,
    1,
    'DSH should claim the uncommitted inbox entry once maintenance ends',
  )

  // Even before the losing ledger write finishes, room-chat must show only 1 row for `rid`.
  const before = (await host.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(before.length, 1, 'in-flight losing ledger row must not duplicate DSH user/message in room-chat')

  // Release the losing ledger write: drainRoomInbox must supersede it and MUST NOT drawLine or callIn again.
  ledger.release()
  await settle(() => !host.rt.findRoomLedgerRpc(room.id, rid).found, 5000, 'losing ledger record should be superseded')
  await host.rt.ledger.flush()
  ledger.restore()

  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'round did not finish')
  await host.root.sessions.flush(agent.session)
  await host.rt.ledger.flush()
  await host.rt.save()

  const after = (await host.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(after.length, 1, 'one send must produce exactly 1 visible user row after overlap settles')
  assert.equal(after[0].durable, true, 'settled native user/message row must carry durable:true')
  assert.equal(
    streamPrompts.filter(call => call.text.includes(text)).length,
    1,
    'overlap between drainRoomInbox and DSH turn must not schedule duplicate member execution',
  )

  // Restart from persisted disk snapshot: superseded ledger record must stay suppressed after restart too.
  const crashDir = host.snapshotCrashDisk()
  const restarted = await createRealDshWebHost(t, { baseDir: crashDir })
  const restartedRows = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(restartedRows.length, 1, 'restarted room-chat must still contain exactly 1 row for rid')
  assert.equal(restartedRows[0].durable, true)
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
    'same-requestId retry after overlap restart must stay idempotent',
  )
  assert.equal(
    (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
      .filter(it => it.kind === 'user' && it.requestId === rid).length,
    1,
  )
})

test('PR #3128 R5 P1: disk snapshot with both persisted ledger and unremoved inbox prunes stale inbox on restart without duplicate row or replay', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const opener = `OPEN-RESTART-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: opener })
  const chief = (await host.postBot('state', {})).body.value.bots[0]
  const member = (await host.postBot('create-bot', { name: 'WriterRestart', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'RestartR5', members: [chief.id, member.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: opener })).body,
    { ok: true, value: true },
  )
  await host.holdStarted.promise
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => agent.session.snapshotEvents().some(ev => ev.type === 'tool/result'), 5000, 'initial relay result')
  await agent.whenIdle()
  await host.root.sessions.flush(agent.session)
  await host.rt.save()

  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round)

  const rid = randomUUID()
  const text = `RESTART-R5-${randomUUID()}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const beforeRemove = Promise.withResolvers()
  const origRemove = agent.inbox.remove
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } })
  agent.inbox.remove = function (id) {
    if (id === message.id) beforeRemove.resolve(host.snapshotCrashDisk())
    return origRemove.call(this, id)
  }
  t.after(() => {
    agent.inbox.remove = origRemove
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  agent.inbox.append('next-turn', message)
  round.nudge()
  await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('ledger not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)
  ledger.release()
  const crashDir = await Promise.race([beforeRemove.promise, delay(5000).then(() => assert.fail('before removal not reached'))])

  // Fork the disk snapshot BEFORE starting any recovery host so both paths start from identical disk state.
  const crashDirCopy = mkdtempSync(join(tmpdir(), 'ds-bot-3035-crash-copy-'))
  tempDirs.push(crashDirCopy)
  cpSync(crashDir, crashDirCopy, { recursive: true })

  // Restart #1: same-ID retry followed by a brand-new message via /api/bot/send.
  const restartedStreams = []
  const restarted = await createRealDshWebHost(t, {
    baseDir: crashDir,
    onStream: (options) => {
      const userText = (options.messages ?? []).filter(m => m.role === 'user').map(textOf).join('\n')
      restartedStreams.push({ sessionId: options.sessionId, text: userText })
    },
  })
  const restartedDisk = await restarted.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(restartedDisk.status, 'ok')
  assert.equal(reconstructedDiskInbox(restartedDisk.events).some(m => m.id === message.id), true, 'crash snapshot must still contain unconsumed inbox item')
  assert.equal(restarted.rt.findRoomLedgerRpc(room.id, rid).persisted, true, 'persisted ledger must be present on restart')
  const beforeRows = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(beforeRows.length, 1)
  assert.equal(beforeRows[0].durable, true)

  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const { agent: restoredAgent } = await restarted.root.sessionController.resolveAgent(sid)
  await restoredAgent.whenIdle()
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'recovered dispatch round did not finish')

  const newRid = randomUUID()
  const newText = `NEW-PROMPT-R5-${randomUUID()}`
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: newRid, text: newText })).body,
    { ok: true, value: true },
  )
  await restoredAgent.whenIdle()
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'restarted round did not finish')
  await restarted.root.sessions.flush(restoredAgent.session)

  // Stale inbox item must NOT have been replayed as a native DSH user/message.
  const replayedNative = restoredAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid)
  assert.equal(replayedNative.length, 0, 'stale inbox copy of persisted ledger line must never become a DSH user/message')
  const leftoverInbox = [...(restoredAgent.inbox?.nextStep ?? []), ...(restoredAgent.inbox?.nextTurn ?? [])]
    .filter(msg => msg?.id === message.id || msg?.source?.rpcId === rid)
  assert.equal(leftoverInbox.length, 0, 'stale inbox copy must be pruned from restored room agent inbox')

  const afterItems = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
  const afterRid = afterItems.filter(it => it.kind === 'user' && it.requestId === rid)
  const afterNew = afterItems.filter(it => it.kind === 'user' && it.requestId === newRid)
  assert.equal(afterRid.length, 1, 'persisted ledger + stale inbox after crash must produce exactly 1 row')
  assert.equal(afterRid[0].durable, true)
  assert.equal(afterNew.length, 1, 'new message after restart must be delivered normally')
  assert.equal(afterNew[0].durable, true)
  assert.equal(
    restartedStreams.filter(call => call.text.includes(newText)).length,
    1,
    'new prompt after restart must execute exactly once',
  )

  // Restart #2 (from the pre-forked identical crash snapshot): direct DSH wake bypassing /api/bot/send
  // must ALSO prune/strip the stale inbox copy via agent/created + agent/pre-step.
  const directHost = await createRealDshWebHost(t, { baseDir: crashDirCopy })
  const directDisk = await directHost.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(directDisk.status, 'ok')
  assert.equal(reconstructedDiskInbox(directDisk.events).some(m => m.id === message.id), true, 'direct wake snapshot must still contain unconsumed inbox item')
  const { agent: directAgent } = await directHost.root.sessionController.resolveAgent(sid)
  await settle(() => !directHost.rt.roomActive(room.id), 5000, 'recovered direct wake dispatch round did not finish')
  const directNewRid = randomUUID()
  directAgent.followup(createUserMessage({
    content: [{ type: 'text', text: `DIRECT-WAKE-${randomUUID()}` }],
    source: { kind: 'user', rpcId: directNewRid },
  }))
  await directAgent.whenIdle()
  await settle(() => !directHost.rt.roomActive(room.id), 5000, 'direct wake round did not finish')
  assert.equal(
    directAgent.session.snapshotEvents().filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length,
    0,
    'direct DSH wake after crash must never replay committed ledger inbox entry',
  )
  const directRows = (await directHost.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(directRows.length, 1)
  assert.equal(directRows[0].durable, true)
})

function reconstructedDiskInbox(events) {
  const boxes = { 'next-turn': [], 'next-step': [] }
  for (const ev of events) {
    const d = ev?.data
    if (ev?.type === 'agent/inbox/spliced' && boxes[d?.target]) {
      boxes[d.target].splice(d.start, d.removedCount ?? 0, ...(d.inserted ?? []))
    }
  }
  return Object.values(boxes).flat()
}

async function setupActiveGroupForR6(t, onStream, hostOpts = {}) {
  const opener = `OPEN-R6-${randomUUID()}`
  const host = await createRealDshWebHost(t, { holdStreamFor: opener, onStream, ...hostOpts })
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR6', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R6Durability', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  t.after(() => host.holdGate.resolve())
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: opener })).body,
    { ok: true, value: true },
  )
  await host.holdStarted.promise
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => agent.session.snapshotEvents().some(ev => ev.type === 'tool/result'), 5000, 'initial relay result')
  await agent.whenIdle()
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.save()
  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round)
  return { host, room, sid, agent, round, chief, writer }
}

test('PR #3128 R6 P1-1: slow DSH native step (>2s) never flips ownership to ledger and late native user/message supersedes ledger row on disk', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const streamPrompts = []
  const { host, room, sid, agent, round } = await setupActiveGroupForR6(t, (options) => {
    const userText = (options.messages ?? []).filter(m => m.role === 'user').map(textOf).join('\n')
    streamPrompts.push({ sid: options.sessionId, text: userText })
  })
  const countNativeUser = (targetAgent, targetRid) => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === targetRid).length

  const rid = randomUUID()
  const text = `SLOW-DSH-R6-${randomUUID()}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNativeAppend = Promise.withResolvers()
  const off = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNativeAppend.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(async () => {
    enteredMaintenance.resolve()
    await maintenance.promise
  })
  t.after(() => {
    maintenance.resolve()
    allowNativeAppend.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
    off()
  })
  await enteredMaintenance.promise

  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('ledger not reached'))])

  // End maintenance so DSH enters pre-step and claims provisional ownership, then pause at agent/request
  // before DSH appends native user/message.
  maintenance.resolve()
  await maintained
  await Promise.race([nativeRequest.promise, delay(5000).then(() => assert.fail('native request not reached'))])
  assert.equal(countNativeUser(agent, rid), 0, 'native user/message append must still be gated')
  assert.equal(host.rt.findRoomLedgerRpc(room.id, rid).found, false, 'pre-step already took provisional ownership')

  // Release the ledger write and wait >2s while DSH is still paused at agent/request:
  // ownership MUST NOT flip back to ledger on a fixed timeout.
  ledger.release()
  await delay(2300)
  assert.equal(countNativeUser(agent, rid), 0, 'native user/message is still gated after >2s')
  assert.equal(host.rt.findRoomLedgerRpc(room.id, rid).found, false, 'fixed timeout must not flip DSH-claimed ownership back to ledger')

  // Now allow DSH to proceed and commit its native user/message.
  allowNativeAppend.resolve()
  await agent.whenIdle()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original room round should settle')
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.ledger.flush()
  await host.rt.save()

  // Restart from a fresh persisted disk snapshot and assert raw store state BEFORE projection.
  const resumed = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const evidence = await resumed.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(evidence.status, 'ok')
  const nativeCount = evidence.events.filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length
  const ledgerLookup = resumed.rt.findRoomLedgerRpc(room.id, rid)
  const rawBook = resumed.rt.ledger.records(`group-${room.id}`)
  const originalLedgerRow = rawBook.find(rec => rec.rpcId === rid && rec.event === undefined)
  assert.ok(originalLedgerRow, 'write-ahead ledger row should exist in raw book before supersede')
  const supersedeCount = rawBook.filter(rec => rec.event === 'supersede' && rec.targetSeq === originalLedgerRow.seq).length
  const published = (await resumed.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)

  assert.equal(nativeCount, 1, 'DSH native session must have exactly 1 user/message on disk')
  assert.equal(ledgerLookup.found, false, 'ledger row must not remain active after DSH committed')
  assert.equal(ledgerLookup.persisted, false, 'ledger row must not remain persisted-active after DSH committed')
  assert.equal(supersedeCount, 1, 'late native user/message must persist a supersede control record on disk')
  assert.equal(nativeCount + Number(ledgerLookup.persisted), 1, 'disk must retain strictly one active commit')
  assert.equal(published.length, 1, 'room-chat must project exactly 1 user row')
  assert.equal(published[0].durable, true)
  assert.equal(streamPrompts.filter(entry => entry.text.includes(text)).length, 1, 'member execution must run strictly once')
})

test('PR #3128 R6 P1-2: crash after ledger write before callIn preserves targeted @Writer dispatch across HTTP retry and direct DSH wake', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const promptText = options => (options.messages ?? []).filter(m => m.role === 'user').map(textOf).join('\n')
  const countNativeUser = (targetAgent, targetRid) => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === targetRid).length

  const originalStreams = []
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, (options) => {
    originalStreams.push({ sid: options.sessionId, text: promptText(options) })
  })
  const rid = randomUUID()
  const marker = `TARGET-R6-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const beforeRemove = Promise.withResolvers()
  const origRemove = agent.inbox.remove
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } })
  agent.inbox.remove = function (id) {
    if (id === message.id) {
      assert.equal(host.rt.findRoomLedgerRpc(room.id, rid).persisted, true)
      assert.equal(round.slots.some(s => s.id === writer.id), false, 'crash must precede scheduling Writer')
      beforeRemove.resolve(host.snapshotCrashDisk())
    }
    return origRemove.call(this, id)
  }
  t.after(() => {
    ledger.release()
    ledger.restore()
    agent.inbox.remove = origRemove
  })
  agent.inbox.append('next-turn', message)
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('ledger not reached'))])
  ledger.release()
  const crashDir = await Promise.race([beforeRemove.promise, delay(5000).then(() => assert.fail('before removal not reached'))])

  // Fork BEFORE starting either recovery host so both paths start from the exact same disk cut.
  const directDir = mkdtempSync(join(tmpdir(), 'ds-bot-r6-p1-2-direct-'))
  tempDirs.push(directDir)
  cpSync(crashDir, directDir, { recursive: true })

  // Recovery Path A: HTTP same-ID retry followed by an unrelated non-@ message.
  const resumedStreams = []
  const restarted = await createRealDshWebHost(t, {
    baseDir: crashDir,
    onStream: options => resumedStreams.push({ sid: options.sessionId, text: promptText(options) }),
  })
  const state = await restarted.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(state.status, 'ok')
  assert.equal(reconstructedDiskInbox(state.events).some(m => m.id === message.id), true, 'snapshot A must contain the unconsumed inbox item')
  assert.equal(state.events.filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === rid).length, 0)

  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const { agent: recovered } = await restarted.root.sessionController.resolveAgent(sid)
  await recovered.whenIdle()
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'retry should dispatch and settle recovered round')

  const newRid = randomUUID()
  const newText = `UNRELATED-R6-${randomUUID()}`
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: newRid, text: newText })).body,
    { ok: true, value: true },
  )
  await recovered.whenIdle()
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'new round should settle')

  const countSessionPromptsWith = async (targetHost, targetSid, needle) => {
    const { agent: memberAgent } = await targetHost.root.sessionController.resolveAgent(targetSid)
    await memberAgent.whenIdle()
    return memberAgent.session.snapshotEvents()
      .filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(needle)).length
  }

  const writerSid = restarted.rt.roomOf(room.id).sessions?.[writer.id]
  const recoveredRows = (await restarted.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(item => item.kind === 'user' && item.requestId === rid)
  assert.equal(recoveredRows.length, 1)
  assert.equal(recoveredRows[0].durable, true)
  assert.equal(countNativeUser(recovered, rid), 0, 'no DSH replay when ledger owns the message')
  assert.equal([...recovered.inbox.nextStep, ...recovered.inbox.nextTurn].some(m => m.id === message.id), false)
  assert.ok(writerSid, 'HTTP retry recovery must create and dispatch Writer room session')
  assert.equal(
    await countSessionPromptsWith(restarted, writerSid, marker),
    1,
    'HTTP retry recovery must dispatch targeted @Writer exactly once',
  )

  // Uninterrupted control on the original host.
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original uninterrupted round should settle')
  assert.equal(round.slots.filter(s => s.id === writer.id && s.status === 'posted' && s.note === 'the user mentioned you').length, 1)
  const originalWriterSid = host.rt.roomOf(room.id).sessions?.[writer.id]
  assert.ok(originalWriterSid)
  assert.equal(await countSessionPromptsWith(host, originalWriterSid, marker), 1)

  // Recovery Path B: Direct DSH wake without HTTP send retry.
  const directStreams = []
  const direct = await createRealDshWebHost(t, {
    baseDir: directDir,
    onStream: options => directStreams.push({ sid: options.sessionId, text: promptText(options) }),
  })
  const directState = await direct.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(directState.status, 'ok')
  assert.equal(reconstructedDiskInbox(directState.events).some(m => m.id === message.id), true, 'snapshot B must contain the unconsumed inbox item')
  const { agent: directAgent } = await direct.root.sessionController.resolveAgent(sid)
  assert.equal([...directAgent.inbox.nextStep, ...directAgent.inbox.nextTurn].some(m => m.id === message.id), false, 'agent/created prunes the original snapshot item')
  await settle(() => !direct.rt.roomActive(room.id), 5000, 'recovered direct wake dispatch should settle')

  const directRid = randomUUID()
  directAgent.followup(createUserMessage({ content: [{ type: 'text', text: `DIRECT-R6-${randomUUID()}` }], source: { kind: 'user', rpcId: directRid } }))
  await directAgent.whenIdle()
  await settle(() => !direct.rt.roomActive(room.id), 5000, 'direct wake round should settle')

  assert.equal(countNativeUser(directAgent, rid), 0)
  assert.equal(countNativeUser(directAgent, directRid), 1)
  const directItems = (await direct.postBot('room-chat', { roomId: room.id })).body.value.items
    .filter(it => it.kind === 'user' && it.requestId === rid)
  assert.equal(directItems.length, 1)
  assert.equal(directItems[0].durable, true)
  const directWriterSid = direct.rt.roomOf(room.id).sessions?.[writer.id]
  assert.deepEqual([!!originalWriterSid, !!writerSid, !!directWriterSid], [true, true, true], 'all three paths must dispatch targeted @Writer')
  assert.equal(
    await countSessionPromptsWith(direct, directWriterSid, marker),
    1,
    'direct DSH wake recovery must dispatch targeted @Writer exactly once',
  )
})

test('PR #3128 R6 P2: pre-step stripping stale committed nextTurn head re-wakes fresh queued nextTurn input without stranding', async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const countNativeUser = (targetAgent, targetRid) => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && ev.data.source?.rpcId === targetRid).length

  const { host, room, sid, agent, round } = await setupActiveGroupForR6(t)
  const staleRid = randomUUID()
  const stale = createUserMessage({ content: [{ type: 'text', text: `COMMITTED-R6-${randomUUID()}` }], source: { kind: 'user', rpcId: staleRid } })
  agent.inbox.append('next-turn', stale)
  round.nudge()
  await settle(
    () => host.rt.findRoomLedgerRpc(room.id, staleRid).persisted && !agent.inbox.nextTurn.some(m => m.id === stale.id),
    5000,
    'first committed ledger handoff',
  )
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original round should settle')
  await agent.whenIdle()

  const observed = []
  const off = host.root.on('agent/pre-step', (payload, next) => {
    if (payload.agent.id === sid) observed.push(payload.messages.map(m => m.source?.rpcId))
    return next()
  }, true)
  t.after(off)

  // Replay residual stale committed item to nextTurn head, then wake with a fresh nextTurn message.
  agent.inbox.append('next-turn', stale)
  const freshRid = randomUUID()
  agent.followup(createUserMessage({ content: [{ type: 'text', text: `FRESH-R6-${randomUUID()}` }], source: { kind: 'user', rpcId: freshRid } }))
  await agent.whenIdle()
  assert.equal(observed[0]?.includes(staleRid), true, 'pre-step must have seen the stale head first')
  assert.equal(countNativeUser(agent, staleRid), 0, 'stale committed item must never land as native user/message')
  assert.equal(countNativeUser(agent, freshRid), 1, 'fresh queued input must execute immediately on the first wake before agent goes idle')
  assert.equal(agent.inbox.nextTurn.some(m => m.source?.rpcId === freshRid), false, 'fresh input must not remain stranded in nextTurn')
  await settle(() => !host.rt.roomActive(room.id), 5000, 'room round for fresh input should settle')
})

test('PR #3128 R7 P1-1: crash after member admission was flushed but before onDelivered persisted dispatched must not execute the same invite twice', { timeout: 15000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `ADMITTED-R7-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const admitted = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let latched = false
  host.rt.deliver = async function (args) {
    const result = await origDeliver.call(this, args)
    if (!latched && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      latched = true
      try {
        const writerSid = args.sessionId
        const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
        await settle(
          () => member.session.snapshotEvents().some(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker)),
          5000,
          'target native member receipt',
        )
        await member.whenIdle()
        assert.equal(await host.root.sessions.flush(member.session), true)
        await host.rt.save()
        const raw = host.rt.ledger.records(`group-${room.id}`)
        const target = raw.find(rec => rec.rpcId === rid && rec.event === undefined)
        assert.equal(target?.dispatch, 'pending')
        assert.equal(raw.some(rec => rec.event === 'dispatched' && rec.targetSeq === target.seq && rec.botId === writer.id), false)
        const expectedKey = `room-ledger:${room.id}:${target.seq}:${writer.id}`
        assert.equal(args.exchangeId, expectedKey, 'ledger user invite must derive deterministic exchangeId')
        assert.equal(args.idempotencyKey, expectedKey, 'ledger user invite must derive deterministic idempotencyKey')
        admitted.resolve({ writerSid, targetSeq: target.seq, expectedKey, snapshot: host.snapshotCrashDisk() })
      } catch (error) {
        admitted.reject(error)
      }
      await release.promise
    }
    return result
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  const { writerSid, targetSeq, expectedKey, snapshot } = await Promise.race([
    admitted.promise,
    delay(5000).then(() => assert.fail('writer delivery boundary not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')

  // Fork the exact pre-onDelivered crash snapshot to verify both HTTP same-ID retry and direct DSH wake.
  const directDir = mkdtempSync(join(tmpdir(), 'ds-bot-r7-p1-1-direct-'))
  tempDirs.push(directDir)
  cpSync(snapshot, directDir, { recursive: true })

  const receiptsOf = events => events.filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker))

  // Path A: HTTP same-ID retry on restarted host.
  const restored = await createRealDshWebHost(t, { baseDir: snapshot })
  const beforeEvidence = await restored.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(beforeEvidence.status, 'ok')
  const beforeReceipts = receiptsOf(beforeEvidence.events)
  assert.equal(beforeReceipts.length, 1, 'crash snapshot must already have 1 durable member execution')
  assert.equal(beforeReceipts[0].data?.source?.exchangeId, expectedKey)
  assert.equal(beforeReceipts[0].data?.source?.idempotencyKey, expectedKey)
  assert.deepEqual(beforeReceipts[0].data?.source?.ledgerDispatchSeqs, [targetSeq])
  assert.ok(beforeEvidence.events.some(ev => ev.seq > beforeReceipts[0].seq && ev.type === 'assistant/message'))

  const persistedRow = restored.rt.findRoomLedgerRpc(room.id, rid)
  assert.equal(persistedRow.persisted, true)
  assert.equal(persistedRow.record.dispatch, 'pending')
  assert.equal(
    restored.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq),
    false,
  )

  assert.deepEqual(
    (await restored.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'recovery round should stay idle or finish')
  const { agent: targetAfterRetry } = await restored.root.sessionController.resolveAgent(writerSid)
  await targetAfterRetry.whenIdle()
  assert.equal(await restored.root.sessions.flush(targetAfterRetry.session), true)
  await restored.rt.ledger.flush()

  const afterRetry = await restored.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(afterRetry.status, 'ok')
  const seenAfterRetry = receiptsOf(afterRetry.events)
  const repliesAfterRetry = afterRetry.events.filter(ev => ev.seq > beforeReceipts[0].seq && ev.type === 'assistant/message')
  assert.equal(seenAfterRetry.length, 1, 'HTTP retry must not repeat a member execution already on disk')
  assert.equal(repliesAfterRetry.length, 1, 'Writer must still have strictly 1 assistant reply')
  assert.equal(
    restored.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq && rec.botId === writer.id),
    true,
    'recovery must backfill the missing dispatched marker on disk',
  )

  // Path B: Direct DSH room hydration (`agent/created`) without HTTP retry.
  const direct = await createRealDshWebHost(t, { baseDir: directDir })
  const { agent: directRoomAgent } = await direct.root.sessionController.resolveAgent(sid)
  await directRoomAgent.whenIdle()
  await settle(() => !direct.rt.roomActive(room.id), 5000, 'direct wake recovery should settle')
  const { agent: directWriter } = await direct.root.sessionController.resolveAgent(writerSid)
  await directWriter.whenIdle()
  assert.equal(await direct.root.sessions.flush(directWriter.session), true)
  const afterDirect = await direct.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(afterDirect.status, 'ok')
  assert.equal(receiptsOf(afterDirect.events).length, 1, 'direct DSH wake must not repeat a member execution already on disk')
  assert.equal(
    direct.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq && rec.botId === writer.id),
    true,
    'direct wake recovery must backfill the missing dispatched marker on disk',
  )
})

test('PR #3128 R7 P1-2: stop-room-work durably cancels waiting ledger-owned invite and same-ID retry or cold restart must not revive it', { timeout: 15000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, chief } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `CANCELLED-R7-${randomUUID()}`
  const text = `@${chief.name} ${marker}`

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  await settle(() => {
    const hit = host.rt.findRoomLedgerRpc(room.id, rid)
    return hit.persisted && round.slots.some(s => s.id === chief.id && s.status === 'waiting' && s.ledgerDispatchSeqs?.has(hit.record.seq))
  }, 5000, 'a ledger-owned invite waits behind the running admin')

  const targetSeq = host.rt.findRoomLedgerRpc(room.id, rid).record.seq
  const adminSid = host.rt.roomOf(room.id).sessions[chief.id]
  const { agent: member } = await host.root.sessionController.resolveAgent(adminSid)
  const countMemberReceipts = targetAgent => targetAgent.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker)).length
  assert.equal(countMemberReceipts(member), 0)

  const stopped = await host.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id), 5000, 'stop must close active round')
  assert.equal(
    host.rt.ledger.records(`group-${room.id}`).some(rec => rec.event === 'dispatched' && rec.targetSeq === targetSeq && rec.all === true && rec.cancelled === true),
    true,
    'stop-room-work must durably persist cancelled control record before returning',
  )
  assert.equal(countMemberReceipts(member), 0)

  // Same-ID retry on the same host must ack receipt without reviving stopped work.
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !host.rt.roomActive(room.id), 5000, 'retry should not revive stopped work')
  await member.whenIdle()
  assert.equal(countMemberReceipts(member), 0, 'same-ID retry must not restart work the user stopped')

  // Cold restart from disk: neither direct wake nor same-ID retry may revive the stopped invite.
  assert.equal(await host.root.sessions.flush(member.session), true)
  await host.rt.save()
  const restarted = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const { agent: coldRoom } = await restarted.root.sessionController.resolveAgent(sid)
  await coldRoom.whenIdle()
  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'cold restart retry must not revive stopped work')
  const { agent: coldMember } = await restarted.root.sessionController.resolveAgent(adminSid)
  await coldMember.whenIdle()
  assert.equal(countMemberReceipts(coldMember), 0, 'cold restart must respect persisted cancelled marker')
})

function replayDiskInboxMessages(events) {
  const lanes = { 'next-turn': [], 'next-step': [] }
  for (const ev of events ?? []) {
    if (ev?.type === 'agent/inbox/spliced' && lanes[ev.data?.target]) {
      lanes[ev.data.target].splice(ev.data.start, ev.data.removedCount ?? 0, ...(ev.data.inserted ?? []))
    }
  }
  return [...lanes['next-step'], ...lanes['next-turn']]
}

test('PR #3128 R8 P1-1a: stop-room-work blocks an in-flight ledger invite paused in async deliver admission before enqueue and skips onDelivered', { timeout: 15000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `STOPPED-AT-ADMISSION-R8-${randomUUID()}`
  const text = `@${writer.name} ${marker}`

  const atAdmission = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  const origEnsure = host.rt.ensureCapabilities
  let writerSid
  host.rt.deliver = async function (args) {
    if (args.role === 'room' && args.roomId === room.id && args.toId === writer.id && args.text.includes(marker) && writerSid === undefined) {
      writerSid = args.sessionId
      host.rt.ensureCapabilities = async function (sid, ...rest) {
        if (sid === writerSid) {
          host.rt.ensureCapabilities = origEnsure
          atAdmission.resolve()
          await proceed.promise
        }
        return origEnsure.call(this, sid, ...rest)
      }
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    proceed.resolve()
    host.rt.deliver = origDeliver
    host.rt.ensureCapabilities = origEnsure
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  await Promise.race([
    atAdmission.promise,
    delay(5000).then(() => assert.fail('delivery must reach async capability admission before stop')),
  ])

  const { agent: target } = await host.root.sessionController.resolveAgent(writerSid)
  const countTargetReceipts = () => target.session.snapshotEvents()
    .filter(ev => ev.type === 'user/message' && textOf(ev.data).includes(marker)).length
  assert.equal(countTargetReceipts(), 0)
  assert.equal(target.status, 'idle')

  const seq = host.rt.findRoomLedgerRpc(room.id, rid).record.seq
  const stopped = await host.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })

  const book = `group-${room.id}`
  const tombstone = host.rt.ledger.records(book).find(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.all === true && rec.cancelled === true)
  assert.ok(tombstone && host.rt.ledger.isPersisted(book, tombstone), 'stop-room-work must persist cancelled control record before returning')
  assert.equal(countTargetReceipts(), 0, 'target must not execute before stop returns')

  // Release the paused delivery without retrying or sending any new message.
  proceed.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'stopped round must settle')
  await target.whenIdle()
  assert.equal(await host.root.sessions.flush(target.session), true)

  assert.equal(countTargetReceipts(), 0, 'blocked delivery must never enqueue a member user/message after stop')
  assert.equal(
    host.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
    false,
    'blocked delivery must never run onDelivered side effects',
  )
})

test('PR #3128 R8 P1-1b: stop-room-work cancels a parked member inbox recovery wake before waking and prunes the cancelled inbox entry', { timeout: 15000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `PARKED-STOP-R8-${randomUUID()}`
  const text = `@${writer.name} ${marker}`

  const diskCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const maintained = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
      assert.equal(member.status, 'idle')
      const gate = member.runMaintenance(() => maintained.promise)
      await origDeliver.call(this, args)
      assert.equal(member.session.snapshotEvents().filter(e => e.type === 'user/message' && textOf(e.data).includes(marker)).length, 0)
      assert.equal(member.inbox.nextTurn.filter(e => textOf(e).includes(marker)).length, 1)
      assert.equal(await host.root.sessions.flush(member.session), true)
      await host.rt.save()
      diskCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key: args.idempotencyKey })
      await release.promise
      maintained.resolve()
      await gate
      return args.exchangeId
    } catch (error) {
      diskCut.reject(error)
      throw error
    }
  }
  t.after(() => {
    release.resolve()
    maintained.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()
  const { snapshot, writerSid, key } = await Promise.race([
    diskCut.promise,
    delay(5000).then(() => assert.fail('parked inbox snapshot not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')

  // Restart from the parked inbox-only snapshot, pause queued-recovery wake inside ensureCapabilities,
  // invoke stop-room-work, then release recovery wake: member must NOT wake and inbox entry must be pruned.
  const restored = await createRealDshWebHost(t, { baseDir: snapshot })
  const beforeDisk = await restored.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(beforeDisk.status, 'ok')
  assert.equal(replayDiskInboxMessages(beforeDisk.events).filter(m => m.source?.idempotencyKey === key).length, 1)
  assert.equal(beforeDisk.events.filter(e => e.type === 'user/message' && e.data.source?.idempotencyKey === key).length, 0)

  const book = `group-${room.id}`
  const seq = restored.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const wakePaused = Promise.withResolvers()
  const releaseWake = Promise.withResolvers()
  const restoredEnsure = restored.rt.ensureCapabilities
  restored.rt.ensureCapabilities = async function (sid, ...rest) {
    if (sid === writerSid) {
      restored.rt.ensureCapabilities = restoredEnsure
      wakePaused.resolve()
      await releaseWake.promise
    }
    return restoredEnsure.call(this, sid, ...rest)
  }
  t.after(() => {
    releaseWake.resolve()
    restored.rt.ensureCapabilities = restoredEnsure
  })

  const retryPromise = restored.postBot('send', { sessionId: room.id, requestId: rid, text })
  await Promise.race([
    wakePaused.promise,
    delay(5000).then(() => assert.fail('queued recovery wake must pause in ensureCapabilities')),
  ])

  const stopped = await restored.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })
  const tombstone = restored.rt.ledger.records(book).find(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.all === true && rec.cancelled === true)
  assert.ok(tombstone && restored.rt.ledger.isPersisted(book, tombstone), 'stop-room-work must persist cancelled tombstone')

  releaseWake.resolve()
  assert.deepEqual((await retryPromise).body, { ok: true, value: true })
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'stopped recovery must remain idle')

  const { agent: target } = await restored.root.sessionController.resolveAgent(writerSid)
  await target.whenIdle()
  assert.equal(await restored.root.sessions.flush(target.session), true)
  const receipts = target.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source?.idempotencyKey === key)
  const remainingInbox = [...target.inbox.nextTurn, ...target.inbox.nextStep].filter(m => m.source?.idempotencyKey === key)
  assert.equal(receipts.length, 0, 'cancelled parked inbox entry must never wake or execute')
  assert.equal(remainingInbox.length, 0, 'cancelled parked inbox entry must be pruned from member inbox')
  assert.equal(
    restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
    false,
    'cancelled queued recovery must not write non-cancelled dispatched marker',
  )
})

test('PR #3128 R8 P1-2: transient EIO on member receipt evidence fails closed as unknown, backfills after recovery, enforces live shouldEnqueue dedup, and executes once when truly unreceived', { timeout: 20000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `EIO-CONSUMED-R8-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const receiptsOf = events => events.filter(e => e.type === 'user/message' && textOf(e.data).includes(marker))

  // Capture BOTH:
  // 1) `unreceivedSnapshot`: ledger persisted `dispatch: 'pending'` BEFORE writer ever received the invite
  // 2) `consumedSnapshot`: writer executed & flushed on disk BEFORE `onDelivered` wrote `dispatched`
  const unreceivedCut = Promise.withResolvers()
  const consumedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (!intercepted && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      intercepted = true
      const writerSid = args.sessionId
      await host.rt.save()
      unreceivedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key: args.idempotencyKey })
      const result = await origDeliver.call(this, args)
      try {
        const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
        await settle(() => receiptsOf(member.session.snapshotEvents()).length === 1, 5000, 'writer receipt')
        await member.whenIdle()
        assert.equal(await host.root.sessions.flush(member.session), true)
        await host.rt.save()
        consumedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key: args.idempotencyKey })
      } catch (error) {
        consumedCut.reject(error)
      }
      await release.promise
      return result
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await Promise.race([
    unreceivedCut.promise,
    delay(5000).then(() => assert.fail('unreceived snapshot not reached')),
  ])
  const consumed = await Promise.race([
    consumedCut.promise,
    delay(5000).then(() => assert.fail('consumed snapshot not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')

  // Fork `consumed.snapshot` so we can also test defense-in-depth `shouldEnqueue(agent)` live dedup.
  const defenseDir = mkdtempSync(join(tmpdir(), 'ds-bot-r8-p1-2-defense-'))
  tempDirs.push(defenseDir)
  cpSync(consumed.snapshot, defenseDir, { recursive: true })

  // Part A: Consumed on disk + transient EIO -> fail closed (`unknown`, ledger stays pending, count stays 1)
  //         -> clear EIO -> re-check backfills `dispatched` and count stays strictly 1.
  const restored = await createRealDshWebHost(t, { baseDir: consumed.snapshot })
  const book = `group-${room.id}`
  const seq = restored.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  assert.equal(restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq), false)
  assert.equal(restored.root.get('agents')?.get(consumed.writerSid), undefined)

  const origRead = restored.rt.readSessionEvidence
  const origQuery = restored.rt.queryDeliveryStatus
  const ioErr = Object.assign(new Error('transient member evidence EIO'), { code: 'EIO' })
  let readErrors = 0
  let queryErrors = 0
  restored.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === consumed.writerSid ? (++readErrors, { status: 'error', error: ioErr }) : origRead(sid, ...rest)
  )
  restored.rt.queryDeliveryStatus = async (sid, ...rest) => {
    if (sid === consumed.writerSid) { ++queryErrors; throw ioErr }
    return origQuery(sid, ...rest)
  }
  t.after(() => {
    restored.rt.readSessionEvidence = origRead
    restored.rt.queryDeliveryStatus = origQuery
  })

  assert.deepEqual(
    (await restored.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'EIO retry should not start duplicate work')
  assert.ok(readErrors > 0 && queryErrors > 0, 'both member evidence readers must have been attempted')
  assert.equal(
    restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq),
    false,
    'unknown evidence must keep ledger dispatch pending without writing dispatched',
  )
  assert.equal(restored.root.get('agents')?.get(consumed.writerSid), undefined, 'EIO retry must not hydrate or enqueue onto member')

  // Clear EIO -> next reconciliation must backfill `dispatched` without executing a second time.
  restored.rt.readSessionEvidence = origRead
  restored.rt.queryDeliveryStatus = origQuery
  assert.deepEqual(
    (await restored.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !restored.rt.roomActive(room.id), 5000, 'post-EIO reconciliation should settle')
  assert.equal(
    restored.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id),
    true,
    'after EIO clears, recovery must backfill dispatched on disk',
  )
  const { agent: targetAfterBackfill } = await restored.root.sessionController.resolveAgent(consumed.writerSid)
  await targetAfterBackfill.whenIdle()
  assert.equal(await restored.root.sessions.flush(targetAfterBackfill.session), true)
  const finalConsumed = receiptsOf(targetAfterBackfill.session.snapshotEvents())
  assert.equal(finalConsumed.length, 1, 'member user/message must stay strictly 1 after EIO and recovery backfill')
  assert.deepEqual(finalConsumed.map(e => e.data.source.idempotencyKey), [consumed.key])

  // Part B: Control case — genuinely UNRECEIVED on disk: EIO defers (0 receipts, pending),
  //         clearing EIO dispatches and executes strictly ONCE (1 receipt, dispatched).
  const unreceivedHost = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
  const unreceivedSeq = unreceivedHost.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const origUnrecvRead = unreceivedHost.rt.readSessionEvidence
  const origUnrecvQuery = unreceivedHost.rt.queryDeliveryStatus
  unreceivedHost.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === unreceived.writerSid ? { status: 'error', error: ioErr } : origUnrecvRead(sid, ...rest)
  )
  unreceivedHost.rt.queryDeliveryStatus = async (sid, ...rest) => {
    if (sid === unreceived.writerSid) throw ioErr
    return origUnrecvQuery(sid, ...rest)
  }
  t.after(() => {
    unreceivedHost.rt.readSessionEvidence = origUnrecvRead
    unreceivedHost.rt.queryDeliveryStatus = origUnrecvQuery
  })

  assert.deepEqual(
    (await unreceivedHost.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !unreceivedHost.rt.roomActive(room.id), 5000, 'EIO on unreceived should defer')
  assert.equal(
    unreceivedHost.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === unreceivedSeq),
    false,
    'unreceived invite must stay pending while EIO blocks verification',
  )

  unreceivedHost.rt.readSessionEvidence = origUnrecvRead
  unreceivedHost.rt.queryDeliveryStatus = origUnrecvQuery
  assert.deepEqual(
    (await unreceivedHost.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !unreceivedHost.rt.roomActive(room.id), 5000, 'recovery after EIO clears should run once and settle')
  const { agent: unrecvTarget } = await unreceivedHost.root.sessionController.resolveAgent(unreceived.writerSid)
  await unrecvTarget.whenIdle()
  assert.equal(await unreceivedHost.root.sessions.flush(unrecvTarget.session), true)
  const unrecvReceipts = receiptsOf(unrecvTarget.session.snapshotEvents())
  assert.equal(unrecvReceipts.length, 1, 'genuinely unreceived invite must execute strictly once after EIO clears')
  assert.equal(
    unreceivedHost.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === unreceivedSeq && rec.botId === writer.id),
    true,
    'genuinely unreceived invite must mark dispatched after executing once',
  )

  // Part C: Defense-in-depth `shouldEnqueue(agent)` boundary — even if pre-checks falsely report `not_found`,
  //         resolving the live target agent inside `deliver` catches the existing stable key and blocks duplicate enqueue.
  const defenseHost = await createRealDshWebHost(t, { baseDir: defenseDir })
  const defenseSeq = defenseHost.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const origDefenseRead = defenseHost.rt.readSessionEvidence
  const origDefenseQuery = defenseHost.rt.queryDeliveryStatus
  defenseHost.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === consumed.writerSid ? { status: 'not_found', events: [], persisted: true, source: 'persisted' } : origDefenseRead(sid, ...rest)
  )
  defenseHost.rt.queryDeliveryStatus = async (sid, ...rest) => (
    sid === consumed.writerSid ? { status: 'not_found', consumed: false } : origDefenseQuery(sid, ...rest)
  )
  t.after(() => {
    defenseHost.rt.readSessionEvidence = origDefenseRead
    defenseHost.rt.queryDeliveryStatus = origDefenseQuery
  })

  assert.deepEqual(
    (await defenseHost.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !defenseHost.rt.roomActive(room.id), 5000, 'defense-in-depth round should settle without re-executing')
  const { agent: defenseTarget } = await defenseHost.root.sessionController.resolveAgent(consumed.writerSid)
  await defenseTarget.whenIdle()
  assert.equal(await defenseHost.root.sessions.flush(defenseTarget.session), true)
  assert.equal(
    receiptsOf(defenseTarget.session.snapshotEvents()).length,
    1,
    'shouldEnqueue live-agent boundary must block duplicate enqueue even if cold pre-check missed the receipt',
  )
  await settle(
    () => defenseHost.rt.ledger.records(book).some(rec => (
      rec.event === 'dispatched'
      && rec.targetSeq === defenseSeq
      && rec.botId === writer.id
      && defenseHost.rt.ledger.isPersisted(book, rec) === true
    )),
    5000,
    'shouldEnqueue live-agent dedup must backfill dispatched on disk',
  )
})

test('PR #3128 R9 P1-1: late already-queued recovery rechecks live inbox/events synchronously and never re-enqueues a parked item already consumed before deliver returns', { timeout: 20000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `LATE-ALREADY-QUEUED-R9-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const receiptsByKey = (events, key) => (events ?? []).filter(e => e?.type === 'user/message' && e.data?.source?.idempotencyKey === key)
  const inboxItemsOf = target => [...(target.inbox?.nextStep ?? []), ...(target.inbox?.nextTurn ?? [])]

  const diskCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const maintained = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
      assert.equal(member.status, 'idle')
      const gate = member.runMaintenance(() => maintained.promise)
      const result = await origDeliver.call(this, args)
      assert.equal(await host.root.sessions.flush(member.session), true)
      assert.equal(receiptsByKey(member.session.snapshotEvents(), key).length, 0)
      assert.equal(inboxItemsOf(member).filter(m => m.source?.idempotencyKey === key).length, 1)
      await host.rt.save()
      diskCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      await release.promise
      maintained.resolve()
      await gate
      return result
    } catch (error) {
      diskCut.reject(error)
      throw error
    }
  }
  t.after(() => {
    release.resolve()
    maintained.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const { snapshot, writerSid, key } = await Promise.race([
    diskCut.promise,
    delay(5000).then(() => assert.fail('parked inbox snapshot not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')
  await host.rt.ledger.flush()

  const restarted = await createRealDshWebHost(t, { baseDir: snapshot })
  const book = `group-${room.id}`
  const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  assert.equal(restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq), false)
  assert.equal(restarted.root.get('agents')?.get(writerSid), undefined)

  const beforeDisk = await restarted.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(beforeDisk.status, 'ok')
  assert.equal(beforeDisk.persisted, true)
  assert.equal(receiptsByKey(beforeDisk.events, key).length, 0)
  assert.equal(replayDiskInboxMessages(beforeDisk.events).filter(m => m.source?.idempotencyKey === key).length, 1)

  // Force cold pre-check to return a stale `not_found` so `deliver`'s `shouldEnqueue(agent)`
  // has to catch the live parked inbox entry and enter the late `already-queued` wake path.
  const origRead = restarted.rt.readSessionEvidence
  restarted.rt.readSessionEvidence = async (sid, ...rest) => (
    sid === writerSid && restarted.root.get('agents')?.get(sid) === undefined
      ? { status: 'not_found', events: [], persisted: true, source: 'persisted' }
      : origRead(sid, ...rest)
  )
  const restartedDeliver = restarted.rt.deliver
  const skipped = Promise.withResolvers()
  const resume = Promise.withResolvers()
  restarted.rt.deliver = async function (args) {
    if (args.roomId !== room.id || args.toId !== writer.id || args.idempotencyKey !== key) {
      return restartedDeliver.call(this, args)
    }
    let decision
    let target
    try {
      const result = await restartedDeliver.call(this, {
        ...args,
        shouldEnqueue: (liveAgent) => {
          target = liveAgent
          decision = args.shouldEnqueue(liveAgent)
          return decision
        },
      })
      assert.equal(decision, false, 'shouldEnqueue must block duplicate enqueue when parked item exists in live inbox')
      const parked = inboxItemsOf(target).filter(m => m.source?.idempotencyKey === key)
      assert.equal(parked.length, 1)
      assert.equal(target.status, 'idle')
      assert.equal(restarted.rt.dshCapabilities(target).idempotency, false)
      skipped.resolve({ target, parked: parked[0] })
      await resume.promise
      return result
    } catch (error) {
      skipped.reject(error)
      throw error
    }
  }
  t.after(() => {
    resume.resolve()
    restarted.rt.readSessionEvidence = origRead
    restarted.rt.deliver = restartedDeliver
  })

  assert.deepEqual(
    (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const { target, parked } = await Promise.race([
    skipped.promise,
    delay(5000).then(() => assert.fail('deliver did not reach shouldEnqueue with parked item')),
  ])

  // While the recovery caller is suspended before `deliver` returns, an independent normal
  // DSH input wakes `target` and natively consumes the original parked inbox item.
  target.followup(createUserMessage({ content: [{ type: 'text', text: 'independent ordinary input' }], source: { kind: 'user' } }))
  await settle(() => receiptsByKey(target.session.snapshotEvents(), key).length === 1, 5000, 'native wake must consume parked item')
  await target.whenIdle()
  assert.equal(await restarted.root.sessions.flush(target.session), true)
  assert.equal(target.status, 'idle')
  assert.equal(inboxItemsOf(target).some(m => m.id === parked.id), false)
  const firstReceipt = receiptsByKey(target.session.snapshotEvents(), key)
  assert.equal(firstReceipt.length, 1)
  const originalSeq = firstReceipt[0].seq

  // Release the original recovery call (no retry, no new message): stale parked item must NOT re-enqueue.
  resume.resolve()
  await settle(() => !restarted.rt.roomActive(room.id), 5000, 'recovery round should finish')
  await target.whenIdle()
  assert.equal(await restarted.root.sessions.flush(target.session), true)
  await restarted.rt.ledger.flush()

  const liveReceipts = receiptsByKey(target.session.snapshotEvents(), key)
  assert.equal(liveReceipts.length, 1, 'live member receipts for stable key must remain strictly 1')
  assert.equal(liveReceipts[0].seq, originalSeq)
  assert.equal(
    restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
    true,
    'already-consumed late recovery must still backfill dispatched in ledger',
  )

  // Flush and cold-read twice from a fresh host: persisted events for the same stable key stay strictly 1.
  const coldHost1 = await createRealDshWebHost(t, { baseDir: restarted.snapshotCrashDisk() })
  assert.equal(coldHost1.root.get('agents')?.get(writerSid), undefined)
  const coldRead1 = await coldHost1.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(coldRead1.status, 'ok')
  assert.equal(coldRead1.persisted, true)
  assert.equal(receiptsByKey(coldRead1.events, key).length, 1)
  assert.equal(receiptsByKey(coldRead1.events, key)[0].seq, originalSeq)

  const coldHost2 = await createRealDshWebHost(t, { baseDir: restarted.snapshotCrashDisk() })
  assert.equal(coldHost2.root.get('agents')?.get(writerSid), undefined)
  const coldRead2 = await coldHost2.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(coldRead2.status, 'ok')
  assert.equal(coldRead2.persisted, true)
  assert.equal(receiptsByKey(coldRead2.events, key).length, 1)
  assert.equal(receiptsByKey(coldRead2.events, key)[0].seq, originalSeq)
})

test('PR #3128 R9 P1-2: transient EIO schedules single-flight per-room backoff self-recovery that dispatches unreceived once, backfills consumed once, and respects stop-room-work', { timeout: 25000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `AUTO-RETRY-EIO-R9-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const receiptsByKey = (events, key) => (events ?? []).filter(e => e?.type === 'user/message' && e.data?.source?.idempotencyKey === key)

  const unreceivedCut = Promise.withResolvers()
  const consumedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (!intercepted && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      intercepted = true
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.save()
      unreceivedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      const result = await origDeliver.call(this, args)
      try {
        const { agent: member } = await host.root.sessionController.resolveAgent(writerSid)
        await settle(() => receiptsByKey(member.session.snapshotEvents(), key).length === 1, 5000, 'writer receipt')
        await member.whenIdle()
        assert.equal(await host.root.sessions.flush(member.session), true)
        await host.rt.save()
        consumedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      } catch (error) {
        consumedCut.reject(error)
      }
      await release.promise
      return result
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await Promise.race([
    unreceivedCut.promise,
    delay(5000).then(() => assert.fail('unreceived snapshot not reached')),
  ])
  const consumed = await Promise.race([
    consumedCut.promise,
    delay(5000).then(() => assert.fail('consumed snapshot not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')

  const stopSnapshotDir = mkdtempSync(join(tmpdir(), 'ds-bot-r9-p1-2-stop-'))
  tempDirs.push(stopSnapshotDir)
  cpSync(unreceived.snapshot, stopSnapshotDir, { recursive: true })

  const book = `group-${room.id}`
  const ioErr = Object.assign(new Error('transient disk EIO'), { code: 'EIO' })

  // Case A: Unreceived snapshot + transient EIO -> same-ID send returns ok:true & clears failed UI bar
  //         -> clear EIO WITHOUT any further send or session open -> backoff timer self-recovers
  //         and executes target strictly ONCE with persisted `dispatched`.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined)

    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    let readErrors = 0
    let queryErrors = 0
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid ? (++readErrors, { status: 'error', error: ioErr }) : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid) { ++queryErrors; throw ioErr }
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    assert.ok(readErrors > 0 && queryErrors > 0)
    const isMarked = () => restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true)
    assert.equal(isMarked(), false, 'EIO must fail closed without marking dispatched')
    assert.equal(Boolean(restarted.rt.roomActive(room.id)), false)

    // Verify real UI reconciliation clears failed-send bar on the durable accepted row.
    const display = (await restarted.postBot('room-chat', { roomId: room.id })).body
    const row = display.value.items.find(item => item.requestId === rid)
    assert.equal(row?.durable, true)
    pendingFailedByChat.set(room.id, [{ id: 'r9-p1-2-failure', requestId: rid, text, phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, items: [] }])
    assert.equal(reconcileFailedSends(room.id, display.value.items), true)
    assert.equal(pendingFailedByChat.has(room.id), false)

    // Clear EIO without calling any additional `send` or opening any session.
    restarted.rt.readSessionEvidence = origRead
    restarted.rt.queryDeliveryStatus = origQuery

    await settle(() => isMarked() && !restarted.rt.roomActive(room.id), 3500, 'backoff retry must auto-dispatch once after EIO clears')
    const target = restarted.root.get('agents')?.get(unreceived.writerSid)
    assert.ok(target, 'backoff self-recovery must hydrate and execute the unreceived member')
    await target.whenIdle()
    assert.equal(await restarted.root.sessions.flush(target.session), true)
    await restarted.rt.ledger.flush()

    assert.equal(receiptsByKey(target.session.snapshotEvents(), unreceived.key).length, 1, 'auto-recovery must execute strictly once')
    const persistedMark = restarted.rt.ledger.records(book).find(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true)
    assert.ok(persistedMark && restarted.rt.ledger.isPersisted(book, persistedMark), 'auto-recovery must persist dispatched on disk')

    // A subsequent same-ID send must remain a no-op (still strictly 1 execution).
    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    await settle(() => !restarted.rt.roomActive(room.id), 3000)
    await target.whenIdle()
    assert.equal(receiptsByKey(target.session.snapshotEvents(), unreceived.key).length, 1)
  }

  // Case B: Consumed snapshot + transient EIO -> clear EIO WITHOUT any further send ->
  //         backoff retry automatically backfills `dispatched` and keeps member receipts strictly 1.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: consumed.snapshot })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    assert.equal(restarted.root.get('agents')?.get(consumed.writerSid), undefined)

    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === consumed.writerSid ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === consumed.writerSid) throw ioErr
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    const isMarked = () => restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true)
    assert.equal(isMarked(), false, 'EIO on consumed snapshot must fail closed without marking dispatched')

    // Clear EIO with no extra `send`: backoff retry must backfill `dispatched` without re-executing.
    restarted.rt.readSessionEvidence = origRead
    restarted.rt.queryDeliveryStatus = origQuery

    await settle(() => isMarked(), 3500, 'backoff retry must automatically backfill dispatched after EIO clears')
    await restarted.rt.ledger.flush()
    const persisted = await restarted.rt.readSessionEvidence(consumed.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(persisted.status, 'ok')
    assert.equal(receiptsByKey(persisted.events, consumed.key).length, 1, 'already-consumed branch must stay strictly 1 after automatic backfill')
    assert.equal(restarted.root.get('agents')?.get(consumed.writerSid), undefined, 'cold backfill must not needlessly hydrate or re-run member')
  }

  // Case C: `stop-room-work` while backoff retry is armed clears the timer and cancels pending dispatch,
  //         so clearing EIO afterwards never revives stopped work.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: stopSnapshotDir })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid) throw ioErr
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    const stopped = await restarted.postBot('stop-room-work', { roomId: room.id })
    assert.deepEqual(stopped.body, { ok: true, value: true })

    restarted.rt.readSessionEvidence = origRead
    restarted.rt.queryDeliveryStatus = origQuery
    await delay(600)

    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined, 'stopped room must not auto-retry after EIO clears')
    const disk = await restarted.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(receiptsByKey(disk.events, unreceived.key).length, 0)
    assert.equal(
      restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
      false,
    )
  }
})

test('PR #3128 R10 P1: failed opening rt.save() in auto-recovery releases recovery claim and retries to deliver strictly once (and respects stop-room-work)', { timeout: 25000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `OPEN-SAVE-FAIL-R10-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const unreceivedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.ledger.flush()
      await host.rt.save()
      const snapshot = host.snapshotCrashDisk()
      unreceivedCut.resolve({ snapshot, writerSid, key })
      await release.promise
      return origDeliver.call(this, args)
    } finally {
      host.rt.deliver = origDeliver
    }
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await Promise.race([
    unreceivedCut.promise,
    delay(5000).then(() => assert.fail('unreceived snapshot not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')

  const stopSnapshotDir = mkdtempSync(join(tmpdir(), 'ds-bot-r10-open-save-stop-'))
  tempDirs.push(stopSnapshotDir)
  cpSync(unreceived.snapshot, stopSnapshotDir, { recursive: true })

  const receiptsByKey = (events, key) => (events ?? []).filter(
    ev => ev.type === 'user/message' && ev.data?.source?.idempotencyKey === key,
  )
  const ioErr = Object.assign(new Error('transient disk EIO'), { code: 'EIO' })

  // Case A: Two-path EIO clears -> automatic recovery opens round -> first opening rt.save() fails once
  //         -> write access recovers -> WITHOUT any extra send, session open, or restart, member receives
  //         strictly 1 durable message + persisted `dispatched`; subsequent same-ID send stays strictly 1.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined)

    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    const origSave = restarted.rt.save
    let homeMode
    const restoreHomeMode = () => {
      if (homeMode === undefined) return
      try { chmodSync(restarted.home, homeMode) } catch {}
      homeMode = undefined
    }
    let failEvidence = true
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid && failEvidence ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid && failEvidence) throw ioErr
      return origQuery(sid, ...rest)
    }
    t.after(() => {
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
      restarted.rt.save = origSave
      restoreHomeMode()
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    assert.equal(Boolean(restarted.rt.roomActive(room.id)), false)

    const firstOpenSaveFailed = Promise.withResolvers()
    let openingSaveFailures = 0
    const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0
    restarted.rt.save = function (...args) {
      const starting = [...restarted.rt.roomProgress.values()].find(entry => entry.roomId === room.id && entry.starting)
      if (starting && openingSaveFailures === 0) {
        openingSaveFailures += 1
        restarted.rt.save = origSave
        if (!useRealEacces) {
          firstOpenSaveFailed.resolve('EIO')
          return Promise.reject(ioErr)
        }
        homeMode = lstatSync(restarted.home).mode & 0o777
        chmodSync(restarted.home, homeMode & ~0o222)
        return origSave.apply(this, args).then(
          () => { restoreHomeMode(); firstOpenSaveFailed.reject(new Error('expected real state write failure')) },
          (err) => {
            restoreHomeMode()
            firstOpenSaveFailed.resolve(err?.code ?? 'ERR')
            throw err
          },
        )
      }
      return origSave.apply(this, args)
    }

    failEvidence = false
    const saveErrCode = await Promise.race([
      firstOpenSaveFailed.promise,
      delay(5000).then(() => assert.fail('automatic recovery never attempted opening rt.save()')),
    ])
    assert.equal(openingSaveFailures, 1)
    if (useRealEacces) assert.equal(saveErrCode, 'EACCES')

    const isMarked = () => restarted.rt.ledger.records(book).some(
      rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true,
    )
    await settle(() => isMarked() && !restarted.rt.roomActive(room.id), 5000, 'auto-recovery must release failed opening claim and complete dispatch without user retry')
    const target = restarted.root.get('agents')?.get(unreceived.writerSid)
    assert.ok(target, 'recovered dispatch must execute the target member')
    await target.whenIdle()
    assert.equal(await restarted.root.sessions.flush(target.session), true)
    await restarted.rt.ledger.flush()

    const cold = await createRealDshWebHost(t, { baseDir: restarted.snapshotCrashDisk() })
    const coldEvidence = await cold.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(coldEvidence.status, 'ok')
    assert.equal(receiptsByKey(coldEvidence.events, unreceived.key).length, 1, 'member must have strictly 1 durable receipt on disk')
    const persistedMark = cold.rt.ledger.records(book).find(
      rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true,
    )
    assert.ok(persistedMark && cold.rt.ledger.isPersisted(book, persistedMark), 'dispatched marker must be persisted on disk')

    // Subsequent same-ID send must stay strictly 1.
    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    await settle(() => !restarted.rt.roomActive(room.id), 3000)
    await target.whenIdle()
    assert.equal(receiptsByKey(target.session.snapshotEvents(), unreceived.key).length, 1)
  }

  // Case B: stop-room-work while the opening save is failing cancels pending dispatch and prevents resurrection.
  {
    const restarted = await createRealDshWebHost(t, { baseDir: stopSnapshotDir })
    const seq = restarted.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
    const origRead = restarted.rt.readSessionEvidence
    const origQuery = restarted.rt.queryDeliveryStatus
    const origSave = restarted.rt.save
    let failEvidence = true
    restarted.rt.readSessionEvidence = async (sid, ...rest) => (
      sid === unreceived.writerSid && failEvidence ? { status: 'error', error: ioErr } : origRead(sid, ...rest)
    )
    restarted.rt.queryDeliveryStatus = async (sid, ...rest) => {
      if (sid === unreceived.writerSid && failEvidence) throw ioErr
      return origQuery(sid, ...rest)
    }
    const saveEntered = Promise.withResolvers()
    const releaseSave = Promise.withResolvers()
    let heldSave = false
    restarted.rt.save = function (...args) {
      const starting = [...restarted.rt.roomProgress.values()].find(entry => entry.roomId === room.id && entry.starting)
      if (starting && !heldSave) {
        heldSave = true
        restarted.rt.save = origSave
        saveEntered.resolve()
        return releaseSave.promise.then(() => Promise.reject(ioErr))
      }
      return origSave.apply(this, args)
    }
    t.after(() => {
      releaseSave.resolve()
      restarted.rt.readSessionEvidence = origRead
      restarted.rt.queryDeliveryStatus = origQuery
      restarted.rt.save = origSave
    })

    assert.deepEqual(
      (await restarted.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
      { ok: true, value: true },
    )
    failEvidence = false
    await Promise.race([
      saveEntered.promise,
      delay(5000).then(() => assert.fail('opening save never started')),
    ])
    const stopPromise = restarted.postBot('stop-room-work', { roomId: room.id })
    releaseSave.resolve()
    assert.deepEqual((await stopPromise).body, { ok: true, value: true })
    await settle(() => !restarted.rt.roomActive(room.id), 5000)
    await delay(700)

    assert.equal(restarted.root.get('agents')?.get(unreceived.writerSid), undefined, 'stopped room must not revive after failed opening save')
    const disk = await restarted.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(receiptsByKey(disk.events, unreceived.key).length, 0)
    assert.equal(
      restarted.rt.ledger.records(book).some(rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true),
      false,
    )
  }
})

test('PR #3128 R11 P1: unpersisted live member receipt blocks duplicate enqueue without marking dispatched, flushes on write recovery, and stays recoverable after crash restart', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `MEMBER-WRITE-FAIL-R11-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const unreceivedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.ledger.flush()
      await host.rt.save()
      const snapshot = host.snapshotCrashDisk()
      unreceivedCut.resolve({ snapshot, writerSid, key })
      await release.promise
      return origDeliver.call(this, args)
    } finally {
      host.rt.deliver = origDeliver
    }
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual(
    (await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  round.nudge()

  const unreceived = await Promise.race([
    unreceivedCut.promise,
    delay(5000).then(() => assert.fail('unreceived snapshot not reached')),
  ])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original host round should settle')

  const receiptsByKey = (events, key) => (events ?? []).filter(
    ev => ev.type === 'user/message' && ev.data?.source?.idempotencyKey === key,
  )
  const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

  // Boot from the unreceived snapshot, deny writes ONLY to the member's session file, and let delivery fail flush.
  const h1 = await createRealDshWebHost(t, { baseDir: unreceived.snapshot, holdStreamFor: marker })
  const seq = h1.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const blocked = new Map()
  const unblock = () => {
    for (const [p, mode] of blocked) {
      try { chmodSync(p, mode) } catch {}
    }
    blocked.clear()
  }
  let denyFlush = false
  const flushFailed = Promise.withResolvers()
  const origFlush = h1.root.sessions.flush
  const origDeliver1 = h1.rt.deliver
  let hooked = false
  h1.root.sessions.flush = async function (session, ...rest) {
    if (session?.id === unreceived.writerSid && denyFlush && !useRealEacces) {
      const err = Object.assign(new Error('simulated member session EACCES'), { code: 'EACCES' })
      flushFailed.resolve(err.code)
      throw err
    }
    try {
      return await origFlush.call(this, session, ...rest)
    } catch (err) {
      if (session?.id === unreceived.writerSid && (blocked.size > 0 || denyFlush)) flushFailed.resolve(err?.code ?? 'ERR')
      throw err
    }
  }
  h1.rt.deliver = async function (args) {
    if (args.roomId !== room.id || args.toId !== writer.id || args.idempotencyKey !== unreceived.key || hooked) {
      return origDeliver1.call(this, args)
    }
    hooked = true
    const { agent: target } = await h1.root.sessionController.resolveAgent(unreceived.writerSid)
    assert.equal(target.status, 'idle')
    assert.equal(await origFlush.call(h1.root.sessions, target.session), true)
    if (useRealEacces) {
      const relPaths = readdirSync(join(h1.dshDir, 'sessions'), { recursive: true })
      const matching = relPaths.filter(p => String(p).split(sep).some(part => part.includes(unreceived.writerSid)))
      assert.ok(matching.length > 0, 'member session path must exist on disk before chmod')
      for (const rel of matching) {
        const full = join(h1.dshDir, 'sessions', rel)
        const st = lstatSync(full)
        if (!st.isFile() && !st.isDirectory()) continue
        const mode = st.mode & 0o777
        blocked.set(full, mode)
        chmodSync(full, mode & ~0o222)
      }
    } else {
      denyFlush = true
    }
    return origDeliver1.call(this, args)
  }
  t.after(() => {
    unblock()
    denyFlush = false
    h1.holdGate.resolve()
    h1.root.sessions.flush = origFlush
    h1.rt.deliver = origDeliver1
  })

  const markedOf = hostInst => hostInst.rt.ledger.records(book).find(
    rec => rec.event === 'dispatched' && rec.targetSeq === seq && rec.botId === writer.id && rec.cancelled !== true,
  )

  assert.deepEqual(
    (await h1.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  const errCode = await Promise.race([
    flushFailed.promise,
    delay(5000).then(() => assert.fail('member flush failure never occurred')),
  ])
  assert.equal(errCode, 'EACCES')

  const liveMember = h1.root.get('agents')?.get(unreceived.writerSid)
  assert.ok(liveMember)
  await settle(() => receiptsByKey(liveMember.session.snapshotEvents(), unreceived.key).length === 1, 4000, 'live member has 1 in-memory receipt')

  // Let backoff retries run while member persistence is still denied:
  // must NOT write `dispatched` and must NOT enqueue a duplicate copy onto the live member.
  await delay(900)
  assert.equal(markedOf(h1), undefined, 'unpersisted live receipt must NEVER write dispatched')
  assert.equal(receiptsByKey(liveMember.session.snapshotEvents(), unreceived.key).length, 1, 'live member must stay deduplicated at 1 in memory')

  // Take crash snapshot WHILE member write is still denied (for Path 2 cold restart verification).
  await h1.rt.ledger.flush()
  const crashCut = h1.snapshotCrashDisk()
  for (const [p, mode] of blocked) {
    try { chmodSync(join(crashCut, p.slice(h1.baseDir.length + 1)), mode) } catch {}
  }

  // Path 1 (no restart): restore write permission and release model stream without any extra send.
  // Backoff retry must flush retained member receipt to disk and persist strictly 1 dispatched mark.
  unblock()
  denyFlush = false
  h1.holdGate.resolve()
  await settle(() => markedOf(h1) !== undefined && !h1.rt.roomActive(room.id), 6000, 'after write recovery, backoff must flush and mark dispatched')
  await liveMember.whenIdle()
  await h1.rt.ledger.flush()

  // Cold-read verification of Path 1 (never rely on live memory alone).
  const coldPath1 = await createRealDshWebHost(t, { baseDir: h1.snapshotCrashDisk() })
  assert.equal(coldPath1.root.get('agents')?.get(unreceived.writerSid), undefined)
  const evPath1 = await coldPath1.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(evPath1.status, 'ok')
  assert.equal(evPath1.persisted, true)
  assert.equal(receiptsByKey(evPath1.events, unreceived.key).length, 1, 'Path 1 cold disk must contain strictly 1 durable receipt')
  assert.ok(markedOf(coldPath1) && coldPath1.rt.ledger.isPersisted(book, markedOf(coldPath1)), 'Path 1 cold disk must contain persisted dispatched mark')

  // Subsequent same-ID send on h1 must stay strictly 1.
  assert.deepEqual(
    (await h1.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => !h1.rt.roomActive(room.id), 3000)
  assert.equal(receiptsByKey(liveMember.session.snapshotEvents(), unreceived.key).length, 1)

  // Path 2 (cold restart from the EACCES crash snapshot):
  // member disk starts with 0 receipts & no dispatched mark -> same-ID retry recovers and delivers strictly once.
  const coldPath2 = await createRealDshWebHost(t, { baseDir: crashCut })
  assert.equal(coldPath2.root.get('agents')?.get(unreceived.writerSid), undefined)
  assert.equal(markedOf(coldPath2), undefined, 'crash snapshot must NOT contain a premature dispatched mark')
  const beforePath2 = await coldPath2.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(beforePath2.status, 'ok')
  assert.equal(beforePath2.persisted, true)
  assert.equal(receiptsByKey(beforePath2.events, unreceived.key).length, 0, 'crash snapshot member disk starts at 0 receipts')

  assert.deepEqual(
    (await coldPath2.postBot('send', { sessionId: room.id, requestId: rid, text })).body,
    { ok: true, value: true },
  )
  await settle(() => markedOf(coldPath2) !== undefined && !coldPath2.rt.roomActive(room.id), 5000, 'cold restart must recover and dispatch the unpersisted invite')
  const recoveredMember = coldPath2.root.get('agents')?.get(unreceived.writerSid)
  assert.ok(recoveredMember)
  await recoveredMember.whenIdle()
  assert.equal(await coldPath2.root.sessions.flush(recoveredMember.session), true)
  await coldPath2.rt.ledger.flush()

  // Cold-read verification of Path 2.
  const coldPath2Verify = await createRealDshWebHost(t, { baseDir: coldPath2.snapshotCrashDisk() })
  assert.equal(coldPath2Verify.root.get('agents')?.get(unreceived.writerSid), undefined)
  const afterPath2 = await coldPath2Verify.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(afterPath2.status, 'ok')
  assert.equal(afterPath2.persisted, true)
  assert.equal(receiptsByKey(afterPath2.events, unreceived.key).length, 1, 'Path 2 cold disk must contain strictly 1 durable receipt')
  assert.ok(markedOf(coldPath2Verify) && coldPath2Verify.rt.ledger.isPersisted(book, markedOf(coldPath2Verify)), 'Path 2 cold disk must contain persisted dispatched mark')
})

test('PR #3128 R12 P1-1: room-side native handover never writes durable supersede before room user/message is persisted on disk', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `ROOM-SUPERSEDE-R12-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`
  const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  const blocked = new Map()
  const unblock = () => {
    for (const [p, mode] of blocked) {
      try { chmodSync(p, mode) } catch {}
    }
    blocked.clear()
  }
  let denyRoomFlush = false
  const origFlush = host.root.sessions.flush
  host.root.sessions.flush = async function (session, ...rest) {
    if (session?.id === sid && denyRoomFlush && !useRealEacces) {
      throw Object.assign(new Error('simulated room session EACCES'), { code: 'EACCES' })
    }
    return origFlush.call(this, session, ...rest)
  }
  t.after(() => {
    unblock()
    denyRoomFlush = false
    host.root.sessions.flush = origFlush
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const record = await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('pending ledger append not reached'))])
  assert.equal(record.dispatch, 'pending')

  // Let DSH claim from inbox and flush inbox removal while pausing native user/message append.
  maintenance.resolve()
  await maintained
  await Promise.race([nativeRequest.promise, delay(5000).then(() => assert.fail('native request never entered'))])
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()

  // Persist the room ledger row (now the sole durable copy on disk).
  ledger.release()
  await host.rt.ledger.written(book)
  assert.equal(host.rt.ledger.isPersisted(book, record), true)

  // Block writes ONLY on the room session file before releasing native user/message.
  if (useRealEacces) {
    for (const rel of readdirSync(join(host.dshDir, 'sessions'), { recursive: true })) {
      if (!String(rel).split(sep).some(part => part.includes(sid))) continue
      const full = join(host.dshDir, 'sessions', rel)
      const st = lstatSync(full)
      if (!st.isFile() && !st.isDirectory()) continue
      const mode = st.mode & 0o777
      blocked.set(full, mode)
      chmodSync(full, mode & ~0o222)
    }
    assert.ok(blocked.size > 0, 'room session file must exist before chmod')
  } else {
    denyRoomFlush = true
  }

  allowNative.resolve()
  const countRoomUser = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length
  await settle(() => countRoomUser(agent.session.snapshotEvents()) === 1, 5000, 'native room user/message in memory')
  await assert.rejects(host.root.sessions.flush(agent.session), { code: 'EACCES' })

  const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === record.seq)
  await delay(800)
  assert.equal(supersedesOf(host).length, 0, 'unpersisted native room receipt must NEVER write durable supersede')
  await host.rt.ledger.flush()

  // Capture crash snapshot while room session was EACCES (for Branch A cold restart).
  const crashCut = host.snapshotCrashDisk()
  for (const [p, mode] of blocked) {
    try { chmodSync(join(crashCut, p.slice(host.baseDir.length + 1)), mode) } catch {}
  }

  // Branch B (no restart; restore room session write permission right away):
  // Backoff flushes native room user/message and persists supersede -> cold disk has 1 native + 1 supersede, 1 displayed row, 0 duplicate dispatches.
  unblock()
  denyRoomFlush = false
  host.holdGate.resolve()
  await settle(() => supersedesOf(host).length === 1 && host.rt.ledger.isPersisted(book, supersedesOf(host)[0]), 6000, 'Branch B must persist supersede once room session becomes writable')
  await host.rt.ledger.flush()

  const coldB = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const roomEvB = await coldB.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(roomEvB.persisted, true)
  assert.equal(countRoomUser(roomEvB.events), 1, 'Branch B cold room session must have strictly 1 persisted native user/message')
  assert.equal(supersedesOf(coldB).length, 1, 'Branch B cold ledger must have persisted supersede')
  const displayB = (await coldB.postBot('room-chat', { roomId: room.id })).body
  assert.equal(displayB.value.items.filter(it => it.requestId === rid).length, 1, 'Branch B room-chat must display strictly 1 row (no duplicate)')
  assert.equal(await coldB.rt.recoverPendingRoomLedgerDispatches(coldB.rt.roomOf(room.id)), 0, 'Branch B must not re-dispatch superseded ledger row')

  // Branch A (crash snapshot taken while room session was EACCES):
  // Cold restart must keep the ledger row visible (strictly 1 displayed) and recover target dispatch strictly once.
  const coldA = await createRealDshWebHost(t, { baseDir: crashCut })
  const roomEvA = await coldA.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(roomEvA.status, 'ok')
  assert.equal(roomEvA.persisted, true)
  assert.equal(countRoomUser(roomEvA.events), 0)
  assert.equal(replayDiskInboxMessages(roomEvA.events).filter(e => e?.source?.rpcId === rid).length, 0)
  assert.equal(supersedesOf(coldA).length, 0)
  assert.equal(coldA.rt.findRoomLedgerRpc(room.id, rid).persisted, true)
  const displayA = (await coldA.postBot('room-chat', { roomId: room.id })).body
  assert.equal(displayA.value.items.filter(it => it.requestId === rid).length, 1, 'Branch A room-chat must show strictly 1 row')
  assert.equal(displayA.value.items.find(it => it.requestId === rid)?.durable, true)

  const writerSidA = coldA.rt.roomOf(room.id).sessions[writer.id]
  assert.deepEqual((await coldA.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => {
    const m = coldA.rt.ledger.records(book).find(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.botId === writer.id && e.proof === 'native')
    return m !== undefined && !coldA.rt.roomActive(room.id)
  }, 5000, 'Branch A must recover and dispatch to target member once')
  const coldAVerify = await createRealDshWebHost(t, { baseDir: coldA.snapshotCrashDisk() })
  const memberEvA = await coldAVerify.rt.readSessionEvidence(writerSidA, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(memberEvA.persisted, true)
  assert.equal(memberEvA.events.filter(e => e.type === 'user/message' && e.data?.source?.ledgerDispatchSeqs?.includes(record.seq)).length, 1)
})

test('PR #3128 R12 P1-2: member dispatched requires persisted native user/message (three-point crash cut, legacy marker guard, and stop guard)', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `MEMBER-CLAIM-CUT-R12-${randomUUID()}`
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const unreceivedCut = Promise.withResolvers()
  const release = Promise.withResolvers()
  const origDeliver = host.rt.deliver
  let intercepted = false
  host.rt.deliver = async function (args) {
    if (intercepted || args.roomId !== room.id || args.toId !== writer.id || args.role !== 'room' || !args.text.includes(marker)) {
      return origDeliver.call(this, args)
    }
    intercepted = true
    try {
      const writerSid = args.sessionId
      const key = args.idempotencyKey
      await host.rt.ledger.flush()
      await host.rt.save()
      unreceivedCut.resolve({ snapshot: host.snapshotCrashDisk(), writerSid, key })
      await release.promise
      return origDeliver.call(this, args)
    } finally {
      host.rt.deliver = origDeliver
    }
  }
  t.after(() => {
    release.resolve()
    host.rt.deliver = origDeliver
  })

  agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }))
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const unreceived = await Promise.race([unreceivedCut.promise, delay(5000).then(() => assert.fail('unreceived snapshot not reached'))])
  release.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000)

  const readColdState = async (h, seq) => {
    assert.equal(h.root.get('agents')?.get(unreceived.writerSid), undefined)
    const ev = await h.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(ev.status, 'ok')
    assert.equal(ev.persisted, true)
    return {
      inbox: replayDiskInboxMessages(ev.events).filter(e => e?.source?.idempotencyKey === unreceived.key).length,
      native: ev.events.filter(e => e.type === 'user/message' && e.data?.source?.idempotencyKey === unreceived.key).length,
      nativeMarks: h.rt.ledger.records(book).filter(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.cancelled !== true && e.proof === 'native' && h.rt.ledger.isPersisted(book, e)).length,
    }
  }

  // Run live host through: (1) queued in inbox on disk -> (2) claimed/removed before user/message -> (3) native user/message persisted.
  const live = await createRealDshWebHost(t, { baseDir: unreceived.snapshot })
  const seq = live.rt.ledger.records(book).find(rec => rec.rpcId === rid && rec.event === undefined).seq
  const maintain = Promise.withResolvers()
  const reqEntered = Promise.withResolvers()
  const reqProceed = Promise.withResolvers()
  let inMaint = false
  const baseDeliver = live.rt.deliver
  live.rt.deliver = async function (args) {
    if (!inMaint && args.roomId === room.id && args.toId === writer.id && args.idempotencyKey === unreceived.key) {
      const { agent: m } = await live.root.sessionController.resolveAgent(unreceived.writerSid)
      void m.runMaintenance(() => { inMaint = true; return maintain.promise })
      assert.equal(inMaint, true)
    }
    return baseDeliver.call(this, args)
  }
  const offReq = live.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === unreceived.writerSid) {
      reqEntered.resolve()
      await reqProceed.promise
    }
    return next()
  })
  t.after(() => {
    offReq()
    maintain.resolve()
    reqProceed.resolve()
    live.rt.deliver = baseDeliver
  })

  assert.deepEqual((await live.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => inMaint, 5000, 'member entered maintenance')
  await delay(600)
  await live.rt.ledger.flush()

  // Snapshot 1: queued on disk (inbox=1, native=0) -> MUST NOT have dispatched mark yet!
  const cutQueued = live.snapshotCrashDisk()
  const cutQueuedForStop = mkdtempSync(join(tmpdir(), 'ds-bot-r12-queued-stop-'))
  tempDirs.push(cutQueuedForStop)
  cpSync(cutQueued, cutQueuedForStop, { recursive: true })
  const checkQueued = await createRealDshWebHost(t, { baseDir: cutQueued })
  assert.deepEqual(await readColdState(checkQueued, seq), { inbox: 1, native: 0, nativeMarks: 0 }, 'queued inbox alone must NOT seal dispatched')

  // Snapshot 2: release maintenance, pause before user/message, wait 500ms for real JSONL background flush (no forced flush).
  maintain.resolve()
  await Promise.race([reqEntered.promise, delay(5000).then(() => assert.fail('DSH never entered agent/request'))])
  await delay(500)
  await live.rt.ledger.flush()
  const cutClaimed = live.snapshotCrashDisk()
  const cutClaimedLegacy = mkdtempSync(join(tmpdir(), 'ds-bot-r12-claimed-legacy-'))
  tempDirs.push(cutClaimedLegacy)
  cpSync(cutClaimed, cutClaimedLegacy, { recursive: true })
  const checkClaimed = await createRealDshWebHost(t, { baseDir: cutClaimed })
  assert.deepEqual(await readColdState(checkClaimed, seq), { inbox: 0, native: 0, nativeMarks: 0 }, 'claimed-before-user/message must stay unsealed on disk')

  // Snapshot 3: release request -> member writes native user/message -> dispatched(proof=native) seals automatically.
  reqProceed.resolve()
  await settle(() => {
    const m = live.rt.ledger.records(book).find(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native')
    return m !== undefined && !live.rt.roomActive(room.id)
  }, 5000, 'native user/message must seal proof=native dispatched automatically')
  await live.rt.ledger.flush()
  const cutNative = live.snapshotCrashDisk()

  // Verify Point 1 recovery (queued on disk -> wakes once -> native=1, nativeMarks=1).
  assert.deepEqual((await checkQueued.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => checkQueued.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native') && !checkQueued.rt.roomActive(room.id), 5000)
  await checkQueued.rt.ledger.flush()
  const verifyPoint1 = await createRealDshWebHost(t, { baseDir: checkQueued.snapshotCrashDisk() })
  assert.deepEqual(await readColdState(verifyPoint1, seq), { inbox: 0, native: 1, nativeMarks: 1 }, 'Point 1 (queued) must recover to strictly 1 native receipt')

  // Verify Point 2 recovery (claimed & removed from inbox, no user/message -> re-dispatches once -> native=1, nativeMarks=1).
  assert.deepEqual((await checkClaimed.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => checkClaimed.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native') && !checkClaimed.rt.roomActive(room.id), 5000)
  await checkClaimed.rt.ledger.flush()
  const verifyPoint2 = await createRealDshWebHost(t, { baseDir: checkClaimed.snapshotCrashDisk() })
  assert.deepEqual(await readColdState(verifyPoint2, seq), { inbox: 0, native: 1, nativeMarks: 1 }, 'Point 2 (claimed-before-user/message) must recover to strictly 1 native receipt')

  // Verify Point 3 (native already on disk -> same-ID retry does not re-enqueue or re-execute).
  const checkNative = await createRealDshWebHost(t, { baseDir: cutNative })
  assert.deepEqual(await readColdState(checkNative, seq), { inbox: 0, native: 1, nativeMarks: 1 })
  assert.deepEqual((await checkNative.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(500)
  assert.equal(checkNative.root.get('agents')?.get(unreceived.writerSid), undefined, 'Point 3 must not hydrate or re-run member')

  // Verify legacy inbox-only dispatched mark (missing `proof: 'native'`) does NOT suppress recovery on Point 2.
  const checkLegacy = await createRealDshWebHost(t, { baseDir: cutClaimedLegacy })
  checkLegacy.rt.ledger.append(book, { event: 'dispatched', targetSeq: seq, botId: writer.id, time: Date.now() })
  await checkLegacy.rt.ledger.written(book)
  assert.deepEqual((await checkLegacy.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => checkLegacy.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === seq && e.botId === writer.id && e.proof === 'native') && !checkLegacy.rt.roomActive(room.id), 5000, 'legacy inbox-only mark must not block native recovery')
  await checkLegacy.rt.ledger.flush()
  const verifyLegacy = await createRealDshWebHost(t, { baseDir: checkLegacy.snapshotCrashDisk() })
  assert.deepEqual(await readColdState(verifyLegacy, seq), { inbox: 0, native: 1, nativeMarks: 1 })

  // Verify stop-room-work on queued snapshot cancels and never revives on retry or restart.
  const checkStop = await createRealDshWebHost(t, { baseDir: cutQueuedForStop })
  assert.deepEqual((await checkStop.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  assert.deepEqual((await checkStop.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(500)
  const verifyStop = await createRealDshWebHost(t, { baseDir: checkStop.snapshotCrashDisk() })
  const stopEv = await verifyStop.rt.readSessionEvidence(unreceived.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(stopEv.events.filter(e => e.type === 'user/message' && e.data?.source?.idempotencyKey === unreceived.key).length, 0, 'stopped queued invite must never execute')
})

test('PR #3128 R13 P1-1: unpersisted room-native handover shares ledgerDispatchSeq identity across unreceived, received-unreplied, and replied cuts', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const marker = `NATIVE-SHARED-ID-R13-${randomUUID()}`
  const memberStreamHold = Promise.withResolvers()
  const memberStreamEntered = Promise.withResolvers()
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, async (options) => {
    if ((options?.messages ?? []).some(m => m.role === 'user' && textOf(m).includes(marker))) {
      memberStreamEntered.resolve()
      await memberStreamHold.promise
    }
  })
  const rid = randomUUID()
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`
  const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const beforeMemberDeliver = Promise.withResolvers()
  const allowMemberDeliver = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const origDeliver = host.rt.deliver
  let seenNativeDeliver = false
  host.rt.deliver = async function (args) {
    if (!seenNativeDeliver && args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      seenNativeDeliver = true
      beforeMemberDeliver.resolve({ sessionId: args.sessionId, ledgerDispatchSeqs: args.ledgerDispatchSeqs, idempotencyKey: args.idempotencyKey })
      await allowMemberDeliver.promise
    }
    return origDeliver.call(this, args)
  }

  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  const blocked = new Map()
  const unblock = () => {
    for (const [p, mode] of blocked) {
      try { chmodSync(p, mode) } catch {}
    }
    blocked.clear()
  }
  let denyRoomFlush = false
  const origFlush = host.root.sessions.flush
  host.root.sessions.flush = async function (session, ...rest) {
    if (session?.id === sid && denyRoomFlush && !useRealEacces) {
      throw Object.assign(new Error('simulated room session EACCES'), { code: 'EACCES' })
    }
    return origFlush.call(this, session, ...rest)
  }
  t.after(() => {
    unblock()
    denyRoomFlush = false
    host.root.sessions.flush = origFlush
    host.rt.deliver = origDeliver
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    allowMemberDeliver.resolve()
    memberStreamHold.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const record = await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('pending ledger append not reached'))])

  maintenance.resolve()
  await maintained
  await Promise.race([nativeRequest.promise, delay(5000).then(() => assert.fail('native request never entered'))])
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()
  ledger.release()
  await host.rt.ledger.written(book)

  if (useRealEacces) {
    for (const rel of readdirSync(join(host.dshDir, 'sessions'), { recursive: true })) {
      if (!String(rel).split(sep).some(part => part.includes(sid))) continue
      const full = join(host.dshDir, 'sessions', rel)
      const st = lstatSync(full)
      if (!st.isFile() && !st.isDirectory()) continue
      const mode = st.mode & 0o777
      blocked.set(full, mode)
      chmodSync(full, mode & ~0o222)
    }
    assert.ok(blocked.size > 0)
  } else {
    denyRoomFlush = true
  }

  allowNative.resolve()
  const deliverInfo = await Promise.race([
    beforeMemberDeliver.promise,
    delay(5000).then(() => assert.fail('native branch did not reach writer deliver')),
  ])
  assert.deepEqual(deliverInfo.ledgerDispatchSeqs, [record.seq], 'native branch during unpersisted room write must share ledgerDispatchSeq')
  const writerSid = deliverInfo.sessionId

  const takeCut = () => {
    const copy = host.snapshotCrashDisk()
    for (const [p, mode] of blocked) {
      try { chmodSync(join(copy, p.slice(host.baseDir.length + 1)), mode) } catch {}
    }
    return copy
  }
  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  // Cut 1: member has NOT received yet (still paused before deliver) while room session is EACCES.
  await host.rt.ledger.flush()
  const cut1 = takeCut()

  // Allow member deliver -> wait until member's user/message is flushed on disk while reply stream is held.
  allowMemberDeliver.resolve()
  await Promise.race([memberStreamEntered.promise, delay(5000).then(() => assert.fail('writer never reached llm stream'))])
  const writerAgent = host.root.get('agents')?.get(writerSid)
  assert.ok(writerAgent)
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cut2 = takeCut()

  // Cut 3: release writer reply stream & original host gate -> writer finishes and flushes reply while room session is STILL EACCES!
  memberStreamHold.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'original round should finish while room session stays EACCES')
  await writerAgent.whenIdle()
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cut3 = takeCut()

  // Verify Cut 1: unreceived -> cold same-ID retry recovers to strictly 1 input, 1 reply, 1 group row.
  {
    const cold1 = await createRealDshWebHost(t, { baseDir: cut1 })
    const before1 = await cold1.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(before1.events).length, 0)
    assert.deepEqual((await cold1.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await settle(() => !cold1.rt.roomActive(room.id) && cold1.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.botId === writer.id && e.proof === 'native'), 5000)
    const w1 = cold1.root.get('agents')?.get(writerSid)
    if (w1) { await w1.whenIdle(); await cold1.root.sessions.flush(w1.session) }
    await cold1.rt.ledger.flush()
    const verify1 = await createRealDshWebHost(t, { baseDir: cold1.snapshotCrashDisk() })
    const after1 = await verify1.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(after1.events).length, 1, 'Cut 1 cold disk must have strictly 1 member input')
    assert.equal(repliesOf(after1.events).length, 1, 'Cut 1 cold disk must have strictly 1 member reply')
    assert.equal((await verify1.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
  }

  // Verify Cut 2: received user/message on disk, unreplied -> cold same-ID retry must NOT re-deliver!
  {
    const cold2 = await createRealDshWebHost(t, { baseDir: cut2 })
    const before2 = await cold2.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(before2.events).length, 1)
    assert.equal(repliesOf(before2.events).length, 0)
    let cold2Deliveries = 0
    const base2 = cold2.rt.deliver
    cold2.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') cold2Deliveries += 1
      return base2.call(this, args)
    }
    assert.deepEqual((await cold2.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(500)
    await settle(() => !cold2.rt.roomActive(room.id), 5000)
    await cold2.rt.ledger.flush()
    assert.equal(cold2Deliveries, 0, 'Cut 2 must NOT re-deliver when member already persisted user/message')
    const verify2 = await createRealDshWebHost(t, { baseDir: cold2.snapshotCrashDisk() })
    const after2 = await verify2.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(after2.events).length, 1, 'Cut 2 cold disk must remain strictly 1 member input')
    assert.equal((await verify2.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
  }

  // Verify Cut 3: completed & replied while room session still EACCES -> cold same-ID retry must stay 1 input & 1 reply!
  {
    const cold3 = await createRealDshWebHost(t, { baseDir: cut3 })
    const roomEv3 = await cold3.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomEv3.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)
    const before3 = await cold3.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(before3.events).length, 1)
    assert.equal(repliesOf(before3.events).length, 1)
    let cold3Deliveries = 0
    const base3 = cold3.rt.deliver
    cold3.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') cold3Deliveries += 1
      return base3.call(this, args)
    }
    assert.deepEqual((await cold3.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(500)
    await settle(() => !cold3.rt.roomActive(room.id), 5000)
    await cold3.rt.ledger.flush()
    assert.equal(cold3Deliveries, 0, 'Cut 3 must NOT re-deliver an already completed member turn')
    const verify3 = await createRealDshWebHost(t, { baseDir: cold3.snapshotCrashDisk() })
    const after3 = await verify3.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(after3.events).length, 1, 'Cut 3 cold disk must remain strictly 1 member input')
    assert.equal(repliesOf(after3.events).length, 1, 'Cut 3 cold disk must remain strictly 1 member reply')
    assert.equal((await verify3.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
  }
})

test('PR #3128 R13 P1-2: stop-room-work during unpersisted room-native handover persists cancellation and blocks release, write-restore, and cold restart', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { host, room, sid, agent, round, chief } = await setupActiveGroupForR6(t)
  const rid = randomUUID()
  const marker = `STOP-NATIVE-EACCES-R13-${randomUUID()}`
  const text = `@${chief.name} ${marker}`
  const book = `group-${room.id}`
  const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

  const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  const blocked = new Map()
  const unblock = () => {
    for (const [p, mode] of blocked) {
      try { chmodSync(p, mode) } catch {}
    }
    blocked.clear()
  }
  let denyRoomFlush = false
  const origFlush = host.root.sessions.flush
  host.root.sessions.flush = async function (session, ...rest) {
    if (session?.id === sid && denyRoomFlush && !useRealEacces) {
      throw Object.assign(new Error('simulated room session EACCES'), { code: 'EACCES' })
    }
    return origFlush.call(this, session, ...rest)
  }
  let liveTargetDeliveries = 0
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.text.includes(marker)) liveTargetDeliveries += 1
    return origDeliver.call(this, args)
  }
  t.after(() => {
    unblock()
    denyRoomFlush = false
    host.root.sessions.flush = origFlush
    host.rt.deliver = origDeliver
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    ledger.release()
    ledger.restore()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  const record = await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('pending ledger append not reached'))])

  maintenance.resolve()
  await maintained
  await Promise.race([nativeRequest.promise, delay(5000).then(() => assert.fail('native request never entered'))])
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()
  ledger.release()
  await host.rt.ledger.written(book)

  if (useRealEacces) {
    for (const rel of readdirSync(join(host.dshDir, 'sessions'), { recursive: true })) {
      if (!String(rel).split(sep).some(part => part.includes(sid))) continue
      const full = join(host.dshDir, 'sessions', rel)
      const st = lstatSync(full)
      if (!st.isFile() && !st.isDirectory()) continue
      const mode = st.mode & 0o777
      blocked.set(full, mode)
      chmodSync(full, mode & ~0o222)
    }
    assert.ok(blocked.size > 0)
  } else {
    denyRoomFlush = true
  }

  allowNative.resolve()
  await settle(() => agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === rid), 5000, 'native room user/message in memory')
  await assert.rejects(host.root.sessions.flush(agent.session), { code: 'EACCES' })

  // Stop while native handover is provisional (unpersisted) and target member has NOT received yet.
  const stopped = await host.postBot('stop-room-work', { roomId: room.id })
  assert.deepEqual(stopped.body, { ok: true, value: true })
  const cancelledRec = host.rt.ledger.records(book).find(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.cancelled === true)
  assert.ok(cancelledRec && host.rt.ledger.isPersisted(book, cancelledRec), 'stop-room-work must durably persist cancellation even while native handover is provisional')
  assert.equal(liveTargetDeliveries, 0)

  // Snapshot immediately BEFORE releasing holdGate or restoring room write permissions.
  const cutStopped = host.snapshotCrashDisk()
  for (const [p, mode] of blocked) {
    try { chmodSync(join(cutStopped, p.slice(host.baseDir.length + 1)), mode) } catch {}
  }

  // Path 1 & 2: release pause AND restore room write permissions on original host -> still 0 deliveries, user row stays visible.
  host.holdGate.resolve()
  unblock()
  denyRoomFlush = false
  await settle(() => !host.rt.roomActive(room.id), 5000)
  await delay(600)
  assert.equal(liveTargetDeliveries, 0, 'releasing pause and restoring permissions must never deliver cancelled invite')
  assert.equal((await host.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1, 'user original message stays visible on original host')

  // Path 3: cold restart from stopped crash snapshot + same-ID send -> 0 deliveries, user row stays visible.
  const cold = await createRealDshWebHost(t, { baseDir: cutStopped })
  const chiefSid = cold.rt.roomOf(room.id).sessions[chief.id]
  let coldDeliveries = 0
  const baseColdDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.ledgerDispatchSeqs?.includes(record.seq)) coldDeliveries += 1
    return baseColdDeliver.call(this, args)
  }
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(600)
  assert.equal(cold.rt.roomActive(room.id), false)
  assert.equal(coldDeliveries, 0, 'cold retry must never revive stopped provisional native handover')
  const coldEv = await cold.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(coldEv.events.filter(e => e.type === 'user/message' && textOf(e.data).includes(marker)).length, 0)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1, 'user original message stays visible after cold restart')
})

test('PR #3128 R14 P1-1: native joinRound arms before delayed real appendFile commits; three cold cuts never duplicate completed member work', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const rid = randomUUID()
  const marker = `LATE-LEDGER-R14-${randomUUID()}`
  const memberStreamEntered = Promise.withResolvers()
  const memberStreamHold = Promise.withResolvers()
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, async (options) => {
    const hasMarker = (options.messages ?? []).some(m => m.role === 'user' && textOf(m).includes(marker))
    if (hasMarker) {
      memberStreamEntered.resolve(options.sessionId)
      await memberStreamHold.promise
    }
  })
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`
  const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0

  // Delay only the real fsPromises.appendFile call for this pending ledger row (no ledger API mocking).
  const realAppendFile = fsPromises.appendFile
  const appendEntered = Promise.withResolvers()
  const releaseAppend = Promise.withResolvers()
  let intercepted = false
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (
      !intercepted
      && typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      intercepted = true
      appendEntered.resolve()
      await releaseAppend.promise
    }
    return realAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const nativeRequest = Promise.withResolvers()
  const allowNative = Promise.withResolvers()
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      nativeRequest.resolve()
      await allowNative.promise
    }
    return next()
  })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })
  const blocked = new Map()
  const unblock = () => {
    for (const [p, mode] of blocked) {
      try { chmodSync(p, mode) } catch {}
    }
    blocked.clear()
  }
  let denyRoomFlush = false
  const origFlush = host.root.sessions.flush
  host.root.sessions.flush = async function (session, ...rest) {
    if (session?.id === sid && denyRoomFlush && !useRealEacces) {
      throw Object.assign(new Error('simulated room session EACCES'), { code: 'EACCES' })
    }
    return origFlush.call(this, session, ...rest)
  }
  const memberDeliverEntered = Promise.withResolvers()
  const allowMemberDeliver = Promise.withResolvers()
  const liveDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
      liveDeliveries.push({
        sid: args.sessionId,
        seqs: args.ledgerDispatchSeqs,
        key: args.idempotencyKey,
        exchange: args.exchangeId,
      })
      memberDeliverEntered.resolve(liveDeliveries.at(-1))
      await allowMemberDeliver.promise
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    releaseAppend.resolve()
    fsPromises.appendFile = realAppendFile
    syncBuiltinESMExports()
    unblock()
    denyRoomFlush = false
    host.root.sessions.flush = origFlush
    host.rt.deliver = origDeliver
    offReq()
    maintenance.resolve()
    allowNative.resolve()
    allowMemberDeliver.resolve()
    memberStreamHold.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('real ledger appendFile not entered'))])
  const record = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
  assert.ok(record)
  assert.equal(host.rt.ledger.isPersisted(book, record), false)

  maintenance.resolve()
  await maintained
  await Promise.race([nativeRequest.promise, delay(5000).then(() => assert.fail('native request not reached'))])
  assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
  await host.rt.save()

  if (useRealEacces) {
    for (const rel of readdirSync(join(host.dshDir, 'sessions'), { recursive: true })) {
      if (!String(rel).split(sep).some(part => part.includes(sid))) continue
      const full = join(host.dshDir, 'sessions', rel)
      const st = lstatSync(full)
      if (!st.isFile() && !st.isDirectory()) continue
      const mode = st.mode & 0o777
      blocked.set(full, mode)
      chmodSync(full, mode & ~0o222)
    }
    assert.ok(blocked.size > 0)
  } else {
    denyRoomFlush = true
  }

  allowNative.resolve()
  await settle(() => agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === rid), 5000)
  await assert.rejects(host.root.sessions.flush(agent.session), { code: 'EACCES' })

  // Confirm native joinRound armed writer's waiting slot BEFORE the delayed appendFile committed,
  // and ALREADY bound the in-memory ledger seq.
  let armedSlot
  await settle(() => {
    armedSlot = round.slots.find(s => s.id === writer.id && (s.status === 'waiting' || s.status === 'speaking'))
    return armedSlot !== undefined
  }, 5000, 'native joinRound did not arm writer while ledger appendFile was paused')
  assert.equal(host.rt.ledger.isPersisted(book, record), false)
  assert.equal(armedSlot.ledgerDispatchSeqs?.has(record.seq), true, 'waiting slot must bind stable ledger seq before appendFile finishes')

  // Now commit the delayed ledger appendFile -> member deliver must carry record.seq & stable exchangeId.
  releaseAppend.resolve()
  await host.rt.ledger.written(book)
  assert.equal(host.rt.ledger.isPersisted(book, record), true)

  const admitted = await Promise.race([memberDeliverEntered.promise, delay(5000).then(() => assert.fail('writer deliver not entered'))])
  assert.deepEqual(admitted.seqs, [record.seq])
  assert.equal(admitted.key, admitted.exchange)
  const writerSid = admitted.sid

  const takeCut = () => {
    const dir = host.snapshotCrashDisk()
    for (const [p, mode] of blocked) {
      try { chmodSync(join(dir, p.slice(host.baseDir.length + 1)), mode) } catch {}
    }
    return dir
  }
  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  await host.rt.ledger.flush()
  const cutUnreceived = takeCut()

  allowMemberDeliver.resolve()
  await Promise.race([memberStreamEntered.promise, delay(5000).then(() => assert.fail('writer stream not reached'))])
  const writerAgent = host.root.get('agents')?.get(writerSid)
  assert.ok(writerAgent)
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cutUnreplied = takeCut()

  memberStreamHold.resolve()
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000)
  await writerAgent.whenIdle()
  assert.equal(await origFlush.call(host.root.sessions, writerAgent.session), true)
  await host.rt.ledger.flush()
  const cutReplied = takeCut()
  assert.equal(liveDeliveries.length, 1)

  const verifyColdCut = async (snap, label, expected) => {
    const cold = await createRealDshWebHost(t, { baseDir: snap })
    const before = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.deepEqual([roomReceivesOf(before.events).length, repliesOf(before.events).length], expected.before, label)
    let calls = 0
    const base = cold.rt.deliver
    cold.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') calls += 1
      return base.call(this, args)
    }
    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    if (expected.calls === 1) {
      await settle(() => calls === 1 && !cold.rt.roomActive(room.id), 6000, `${label}: recovery did not finish`)
    } else {
      await delay(600)
      await settle(() => !cold.rt.roomActive(room.id), 5000)
    }
    const coldWriter = cold.root.get('agents')?.get(writerSid)
    if (coldWriter) { await coldWriter.whenIdle(); await cold.root.sessions.flush(coldWriter.session) }
    await cold.rt.ledger.flush()
    assert.equal(calls, expected.calls, `${label}: unexpected delivery count`)
    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const after = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.deepEqual([roomReceivesOf(after.events).length, repliesOf(after.events).length], expected.after, label)
    assert.equal(witness.rt.ledger.records(book).filter(e => e.event === 'dispatched' && e.targetSeq === record.seq && e.botId === writer.id && e.proof === 'native').length, 1, label)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1, label)
  }

  await verifyColdCut(cutUnreceived, 'late-ledger unreceived', { before: [0, 0], calls: 1, after: [1, 1] })
  await verifyColdCut(cutUnreplied, 'late-ledger unreplied', { before: [1, 0], calls: 0, after: [1, 0] })
  await verifyColdCut(cutReplied, 'late-ledger replied', { before: [1, 1], calls: 0, after: [1, 1] })
})

test('PR #3128 R14 P1-2: durable supersede before member receipt preserves member recovery across three cold cuts, live completion, and post-supersede stop', { timeout: 40000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const setupPostSupersedeHost = async () => {
    const rid = randomUUID()
    const marker = `POST-SUPERSEDE-R14-${randomUUID()}`
    const memberStreamEntered = Promise.withResolvers()
    const memberStreamHold = Promise.withResolvers()
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t, async (options) => {
      if ((options.messages ?? []).some(m => m.role === 'user' && textOf(m).includes(marker))) {
        memberStreamEntered.resolve(options.sessionId)
        await memberStreamHold.promise
      }
    })
    const text = `@${writer.name} ${marker}`
    const book = `group-${room.id}`
    const useRealEacces = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0
    const ledger = interceptRoomLedgerWrite(host.rt, room.id, rid)
    const maintenance = Promise.withResolvers()
    const enteredMaintenance = Promise.withResolvers()
    const nativeRequest = Promise.withResolvers()
    const allowNative = Promise.withResolvers()
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid) {
        nativeRequest.resolve()
        await allowNative.promise
      }
      return next()
    })
    const maintained = agent.runMaintenance(() => {
      enteredMaintenance.resolve()
      return maintenance.promise
    })
    const blocked = new Map()
    const unblock = () => {
      for (const [p, mode] of blocked) {
        try { chmodSync(p, mode) } catch {}
      }
      blocked.clear()
    }
    let denyRoomFlush = false
    const origFlush = host.root.sessions.flush
    host.root.sessions.flush = async function (session, ...rest) {
      if (session?.id === sid && denyRoomFlush && !useRealEacces) {
        throw Object.assign(new Error('simulated room session EACCES'), { code: 'EACCES' })
      }
      return origFlush.call(this, session, ...rest)
    }
    const deliverEntered = Promise.withResolvers()
    const allowDeliver = Promise.withResolvers()
    const origDeliver = host.rt.deliver
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
        deliverEntered.resolve({ sid: args.sessionId, seqs: args.ledgerDispatchSeqs })
        await allowDeliver.promise
      }
      return origDeliver.call(this, args)
    }
    t.after(() => {
      unblock()
      denyRoomFlush = false
      host.root.sessions.flush = origFlush
      host.rt.deliver = origDeliver
      offReq()
      maintenance.resolve()
      allowNative.resolve()
      allowDeliver.resolve()
      memberStreamHold.resolve()
      ledger.release()
      ledger.restore()
      host.holdGate.resolve()
    })

    await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    const record = await Promise.race([ledger.pausedEntered, delay(5000).then(() => assert.fail('ledger append not reached'))])
    maintenance.resolve()
    await maintained
    await Promise.race([nativeRequest.promise, delay(5000).then(() => assert.fail('native request not reached'))])
    assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
    await host.rt.save()
    ledger.release()
    await host.rt.ledger.written(book)

    if (useRealEacces) {
      for (const rel of readdirSync(join(host.dshDir, 'sessions'), { recursive: true })) {
        if (!String(rel).split(sep).some(part => part.includes(sid))) continue
        const full = join(host.dshDir, 'sessions', rel)
        const st = lstatSync(full)
        if (!st.isFile() && !st.isDirectory()) continue
        const mode = st.mode & 0o777
        blocked.set(full, mode)
        chmodSync(full, mode & ~0o222)
      }
      assert.ok(blocked.size > 0)
    } else {
      denyRoomFlush = true
    }

    allowNative.resolve()
    const admitted = await Promise.race([deliverEntered.promise, delay(5000).then(() => assert.fail('writer deliver not reached'))])
    assert.deepEqual(admitted.seqs, [record.seq])

    // Restore room write permissions and wait for durable supersede WHILE writer is still held before delivery!
    unblock()
    denyRoomFlush = false
    assert.equal(await origFlush.call(host.root.sessions, agent.session), true)
    const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === record.seq && h.rt.ledger.isPersisted(book, e))
    await settle(() => supersedesOf(host).length === 1, 6000, 'durable supersede did not persist')
    await host.rt.ledger.flush()

    return {
      host, room, sid, writer, writerSid: admitted.sid, rid, text, book, record,
      allowDeliver, memberStreamEntered, memberStreamHold, origFlush, supersedesOf,
    }
  }

  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  // Part 1: post-supersede three cold cuts + live host completion control.
  {
    const s = await setupPostSupersedeHost()
    const cut1Unreceived = s.host.snapshotCrashDisk()

    s.allowDeliver.resolve()
    await Promise.race([s.memberStreamEntered.promise, delay(5000).then(() => assert.fail('writer stream not entered'))])
    const writerAgent = s.host.root.get('agents')?.get(s.writerSid)
    assert.ok(writerAgent)
    assert.equal(await s.origFlush.call(s.host.root.sessions, writerAgent.session), true)
    await s.host.rt.ledger.flush()
    const cut2Unreplied = s.host.snapshotCrashDisk()

    s.memberStreamHold.resolve()
    s.host.holdGate.resolve()
    await settle(() => !s.host.rt.roomActive(s.room.id), 5000)
    await writerAgent.whenIdle()
    assert.equal(await s.origFlush.call(s.host.root.sessions, writerAgent.session), true)
    await s.host.rt.ledger.flush()
    const cut3Replied = s.host.snapshotCrashDisk()

    // Live uninterrupted control on cut3 must have strictly 1 input & 1 reply + durable native proof.
    const verifyCut = async (snap, label, expected) => {
      const cold = await createRealDshWebHost(t, { baseDir: snap })
      assert.equal(s.supersedesOf(cold).length, 1, `${label}: supersede must be durable on disk`)
      assert.equal((await cold.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1, label)
      const before = await cold.rt.readSessionEvidence(s.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.deepEqual([roomReceivesOf(before.events).length, repliesOf(before.events).length], expected.before, label)
      let calls = 0
      const base = cold.rt.deliver
      cold.rt.deliver = async function (args) {
        if (args.roomId === s.room.id && args.toId === s.writer.id && args.role === 'room') calls += 1
        return base.call(this, args)
      }
      assert.deepEqual((await cold.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
      if (expected.calls === 1) {
        await settle(() => calls === 1 && !cold.rt.roomActive(s.room.id), 6000, `${label}: cold recovery did not deliver`)
      } else {
        await delay(600)
        await settle(() => !cold.rt.roomActive(s.room.id), 5000)
      }
      const coldWriter = cold.root.get('agents')?.get(s.writerSid)
      if (coldWriter) { await coldWriter.whenIdle(); await cold.root.sessions.flush(coldWriter.session) }
      await cold.rt.ledger.flush()
      assert.equal(calls, expected.calls, `${label}: unexpected delivery count`)
      const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
      const after = await witness.rt.readSessionEvidence(s.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.deepEqual([roomReceivesOf(after.events).length, repliesOf(after.events).length], expected.after, label)
      assert.equal(witness.rt.ledger.records(s.book).filter(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.botId === s.writer.id && e.proof === 'native').length, 1, label)
      assert.equal((await witness.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1, label)
    }

    await verifyCut(cut1Unreceived, 'post-supersede unreceived', { before: [0, 0], calls: 1, after: [1, 1] })
    await verifyCut(cut2Unreplied, 'post-supersede unreplied', { before: [1, 0], calls: 0, after: [1, 0] })
    await verifyCut(cut3Replied, 'post-supersede replied', { before: [1, 1], calls: 0, after: [1, 1] })
  }

  // Part 2: stop-room-work AFTER durable supersede (before member receipt) persists cancellation and never revives.
  {
    const s = await setupPostSupersedeHost()
    assert.deepEqual((await s.host.postBot('stop-room-work', { roomId: s.room.id })).body, { ok: true, value: true })
    const cancelRec = s.host.rt.ledger.records(s.book).find(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.cancelled === true)
    assert.ok(cancelRec && s.host.rt.ledger.isPersisted(s.book, cancelRec), 'stop after durable supersede must persist cancellation')
    const stoppedCut = s.host.snapshotCrashDisk()

    s.allowDeliver.resolve()
    s.memberStreamHold.resolve()
    s.host.holdGate.resolve()
    await settle(() => !s.host.rt.roomActive(s.room.id), 5000)
    await delay(500)
    const origWriter = s.host.root.get('agents')?.get(s.writerSid)
    if (origWriter) await s.origFlush.call(s.host.root.sessions, origWriter.session)
    const liveEv = await s.host.rt.readSessionEvidence(s.writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomReceivesOf(liveEv.events).length, 0, 'releasing held deliver after post-supersede stop must not enqueue')

    const cold = await createRealDshWebHost(t, { baseDir: stoppedCut })
    assert.equal(s.supersedesOf(cold).length, 1)
    let coldCalls = 0
    const base = cold.rt.deliver
    cold.rt.deliver = async function (args) {
      if (args.roomId === s.room.id && args.toId === s.writer.id && args.role === 'room') coldCalls += 1
      return base.call(this, args)
    }
    assert.deepEqual((await cold.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(600)
    assert.equal(cold.rt.roomActive(s.room.id), false)
    assert.equal(coldCalls, 0, 'cold retry must never revive post-supersede stopped invite')
    assert.equal((await cold.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1)
  }
})

test('PR #3128 R15 P1: native room turn failing before group_relay hands orphaned roomInbox post to same-host ledger recovery (auto, concurrent retry, and stop guard)', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomReceivesOf = events => (events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const repliesOf = events => (events ?? []).filter(e => e.type === 'assistant/message')

  const setupFailedNativeRelay = async () => {
    const rid = randomUUID()
    const marker = `FAIL-RELAY-R15-${randomUUID()}`
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const text = `@${writer.name} ${marker}`
    const book = `group-${room.id}`

    const realAppendFile = fsPromises.appendFile
    const appendEntered = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let intercepted = false
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (
        !intercepted
        && typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(rid)
        && data.includes('"dispatch":"pending"')
      ) {
        intercepted = true
        appendEntered.resolve()
        await releaseAppend.promise
      }
      return realAppendFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const maintenance = Promise.withResolvers()
    const enteredMaintenance = Promise.withResolvers()
    const relayStreamReached = Promise.withResolvers()
    const releaseRelayError = Promise.withResolvers()
    const offStream = host.root.on('llm/stream', (options, next) => (
      options.sessionId === sid && (options.messages ?? []).some(m => m.source?.rpcId === rid || textOf(m).includes(marker))
        ? (async function* () {
            relayStreamReached.resolve()
            await releaseRelayError.promise
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'simulated room relay failure before group_relay' } } }
          })()
        : next()
    ), { prepend: true })
    const maintained = agent.runMaintenance(() => {
      enteredMaintenance.resolve()
      return maintenance.promise
    })

    const deliveries = []
    const origDeliver = host.rt.deliver
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.role === 'room' && args.text.includes(marker)) {
        deliveries.push({ sid: args.sessionId, seqs: args.ledgerDispatchSeqs })
      }
      return origDeliver.call(this, args)
    }
    t.after(() => {
      releaseAppend.resolve()
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
      offStream()
      host.rt.deliver = origDeliver
      maintenance.resolve()
      releaseRelayError.resolve()
      host.holdGate.resolve()
    })

    await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('real appendFile not entered'))])
    maintenance.resolve()
    await maintained
    await Promise.race([relayStreamReached.promise, delay(5000).then(() => assert.fail('relay stream not entered'))])
    const record = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
    assert.ok(record)
    assert.equal(host.rt.ledger.isPersisted(book, record), false)
    assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length, 1)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    const toolCallsBefore = agent.session.snapshotEvents().filter(e => e.type === 'tool/call').length
    releaseRelayError.resolve()
    await agent.whenIdle()
    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'tool/call').length, toolCallsBefore, 'group_relay must not have been called')
    assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length ?? 0, 1, 'uncommitted ledger row must keep orphaned roomInbox post until appendFile commits')

    return { host, room, sid, agent, writer, rid, marker, text, book, record, releaseAppend, deliveries }
  }

  // Branch A: automatic same-host recovery without retry + concurrent same-ID retry does not duplicate.
  {
    const s = await setupFailedNativeRelay()
    s.releaseAppend.resolve()
    await s.host.rt.ledger.written(s.book)
    const supersedesOf = h => h.rt.ledger.records(s.book).filter(e => e.event === 'supersede' && e.targetSeq === s.record.seq && h.rt.ledger.isPersisted(s.book, e))
    await settle(() => supersedesOf(s.host).length === 1, 5000, 'supersede must persist')
    assert.equal(s.host.rt.roomInbox.get(s.room.id)?.filter(p => p.rpcId === s.rid).length ?? 0, 0, 'persisted ledger commit must release orphaned roomInbox entry')
    s.host.holdGate.resolve()

    // Overlap with same-ID retry while automatic recovery is settling: must execute strictly once.
    const retryPromise = s.host.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })
    await settle(() => s.deliveries.length >= 1 && !s.host.rt.roomActive(s.room.id), 6000, 'same-host recovery did not complete after failed native relay')
    assert.deepEqual((await retryPromise).body, { ok: true, value: true })
    assert.deepEqual((await s.host.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(400)

    const writerSid = s.host.rt.roomOf(s.room.id).sessions[s.writer.id]
    const liveWriter = s.host.root.get('agents')?.get(writerSid)
    if (liveWriter) { await liveWriter.whenIdle(); await s.host.root.sessions.flush(liveWriter.session) }
    await s.host.rt.ledger.flush()

    assert.equal(s.deliveries.length, 1, 'same-host recovery + overlapping same-ID retries must deliver strictly once')
    assert.deepEqual(s.deliveries[0].seqs, [s.record.seq])
    const witness = await createRealDshWebHost(t, { baseDir: s.host.snapshotCrashDisk() })
    const disk = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.deepEqual([roomReceivesOf(disk.events).length, repliesOf(disk.events).length], [1, 1])
    assert.equal(witness.rt.ledger.records(s.book).filter(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.botId === s.writer.id && e.proof === 'native').length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1)
    assert.equal((await s.host.postBot('group-search', { roomId: s.room.id, query: s.marker })).body.value.results.length, 1, 'live group-search must find lone recovered message once')
    assert.equal((await witness.postBot('group-search', { roomId: s.room.id, query: s.marker })).body.value.results.length, 1, 'cold group-search must find lone recovered message once')
  }

  // Branch B: stop-room-work after failed native relay persists cancellation and blocks live + cold revival.
  {
    const s = await setupFailedNativeRelay()
    const stopPromise = s.host.postBot('stop-room-work', { roomId: s.room.id })
    s.releaseAppend.resolve()
    await s.host.rt.ledger.written(s.book)
    assert.deepEqual((await stopPromise).body, { ok: true, value: true })
    const cancelRec = s.host.rt.ledger.records(s.book).find(e => e.event === 'dispatched' && e.targetSeq === s.record.seq && e.cancelled === true)
    assert.ok(cancelRec && s.host.rt.ledger.isPersisted(s.book, cancelRec), 'stop after failed relay must persist cancellation')
    s.host.holdGate.resolve()
    await settle(() => !s.host.rt.roomActive(s.room.id), 5000)
    await delay(600)
    assert.deepEqual((await s.host.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(400)
    assert.equal(s.deliveries.length, 0, 'same-host auto-recovery and retry must not revive stopped invite')

    const cold = await createRealDshWebHost(t, { baseDir: s.host.snapshotCrashDisk() })
    let coldCalls = 0
    const base = cold.rt.deliver
    cold.rt.deliver = async function (args) {
      if (args.roomId === s.room.id && args.toId === s.writer.id && args.role === 'room') coldCalls += 1
      return base.call(this, args)
    }
    assert.deepEqual((await cold.postBot('send', { sessionId: s.room.id, requestId: s.rid, text: s.text })).body, { ok: true, value: true })
    await delay(500)
    assert.equal(coldCalls, 0, 'cold retry must not revive stopped failed-relay invite')
    assert.equal((await cold.postBot('room-chat', { roomId: s.room.id })).body.value.items.filter(it => it.requestId === s.rid).length, 1)
  }
})

test('PR #3128 R15 P2: native startRound opening save failure recovers once without duplicating user message in member prompt context', { timeout: 25000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const rid = randomUUID()
  const marker = `START-ROUND-DEDUP-R15-${randomUUID()}`
  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const text = `@${writer.name} ${marker}`
  const book = `group-${room.id}`

  const realAppendFile = fsPromises.appendFile
  const appendEntered = Promise.withResolvers()
  const releaseAppend = Promise.withResolvers()
  let intercepted = false
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (
      !intercepted
      && typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      intercepted = true
      appendEntered.resolve()
      await releaseAppend.promise
    }
    return realAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const maintenance = Promise.withResolvers()
  const enteredMaintenance = Promise.withResolvers()
  const relayPaused = Promise.withResolvers()
  const allowRelay = Promise.withResolvers()
  const offStream = host.root.on('llm/stream', (options, next) => (
    options.sessionId === sid && (options.messages ?? []).some(m => m.source?.rpcId === rid || textOf(m).includes(marker))
      ? (async function* () {
          relayPaused.resolve()
          await allowRelay.promise
          yield* next()
        })()
      : next()
  ), { prepend: true })
  const maintained = agent.runMaintenance(() => {
    enteredMaintenance.resolve()
    return maintenance.promise
  })

  const deliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.role === 'room') {
      deliveries.push({ sid: args.sessionId, seqs: args.ledgerDispatchSeqs })
    }
    return origDeliver.call(this, args)
  }
  const origSave = host.rt.save
  let saveFailed = 0
  t.after(() => {
    releaseAppend.resolve()
    fsPromises.appendFile = realAppendFile
    syncBuiltinESMExports()
    offStream()
    host.rt.deliver = origDeliver
    host.rt.save = origSave
    maintenance.resolve()
    allowRelay.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaintenance.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('real appendFile not entered'))])
  maintenance.resolve()
  await maintained
  await Promise.race([relayPaused.promise, delay(5000).then(() => assert.fail('relay stream not entered'))])
  const record = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
  assert.ok(record)
  assert.equal(await host.root.sessions.flush(agent.session), true)

  releaseAppend.resolve()
  await host.rt.ledger.written(book)
  const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === record.seq && h.rt.ledger.isPersisted(book, e))
  await settle(() => supersedesOf(host).length === 1, 5000, 'supersede must persist')

  // Let opener round end so group_relay enters startRound -> runRoundFrom (not joinRound).
  host.holdGate.resolve()
  await settle(() => !host.rt.roomActive(room.id), 5000, 'opener round did not settle')
  await host.rt.save()

  // Inject one-shot EIO on the opening rt.save() of startRound before member slots are armed.
  host.rt.save = async function (...args) {
    const startingRound = [...host.rt.roomProgress.values()].find(p => p.roomId === room.id)
    if (saveFailed === 0 && startingRound?.starting && !host.rt.roomInbox.get(room.id)?.some(p => p.rpcId === rid)) {
      saveFailed += 1
      throw Object.assign(new Error('R15 P2 test: opening save EIO once'), { code: 'EIO' })
    }
    return origSave.apply(this, args)
  }

  allowRelay.resolve()
  await agent.whenIdle()
  assert.equal(saveFailed, 1)

  await settle(() => deliveries.length === 1 && !host.rt.roomActive(room.id), 6000, 'failed native startRound did not auto recover')
  const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
  const liveWriter = host.root.get('agents')?.get(writerSid)
  assert.ok(liveWriter)
  await liveWriter.whenIdle()
  assert.equal(await host.root.sessions.flush(liveWriter.session), true)
  await host.rt.ledger.flush()

  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const disk = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const memberInputs = disk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const memberReplies = disk.events.filter(e => e.type === 'assistant/message')
  assert.deepEqual([memberInputs.length, memberReplies.length], [1, 1])
  assert.deepEqual(deliveries[0].seqs, [record.seq])
  const promptMarkerCount = String(textOf(memberInputs[0].data)).split(marker).length - 1
  assert.equal(promptMarkerCount, 1, 'recovered member prompt must contain the user message strictly once, never duplicated')
  const logCopies = host.rt.roomOf(room.id).log.filter(line => line.text?.includes(marker) && line.botId === undefined && line.event === undefined)
  assert.equal(logCopies.length, 1, 'room.log must contain strictly one copy of the user message')
  assert.equal(logCopies[0].session === true && (logCopies[0].rpcId === rid || typeof logCopies[0].messageId === 'string'), true)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(it => it.requestId === rid).length, 1)
  assert.equal((await host.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'live group-search must hit once after opening save recovery')
  assert.equal((await cold.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'cold group-search must hit once after opening save recovery')
})

test('PR #3128 R16 P1-1 & P2: two consecutive native turns (with/without idle and out-of-order room.seen cursor) deliver both texts once and keep group-search exact', { timeout: 40000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  for (const mode of ['with-idle', 'continuous', 'committed-before-end-seen-past']) {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const ridA = randomUUID()
    const markerA = `r16first${randomUUID().replaceAll('-', '')}`
    const textA = `@${writer.name} ${markerA}`
    const ridB = randomUUID()
    const markerB = `r16second${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`

    const realAppendFile = fsPromises.appendFile
    const appendAEntered = Promise.withResolvers()
    const releaseAppendA = Promise.withResolvers()
    let interceptedA = false
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (
        !interceptedA
        && typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(ridA)
        && data.includes('"dispatch":"pending"')
      ) {
        interceptedA = true
        appendAEntered.resolve()
        await releaseAppendA.promise
      }
      return realAppendFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const reachedA = Promise.withResolvers()
    const endA = Promise.withResolvers()
    const reachedB = Promise.withResolvers()
    const goB = Promise.withResolvers()
    let endedA = false
    const offStream = host.root.on('llm/stream', (options, next) => {
      if (options.sessionId !== sid) return next()
      const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
      if (lastUser?.source?.rpcId === ridA && !endedA) {
        return (async function* () {
          reachedA.resolve()
          await endA.promise
          endedA = true
          if (mode === 'continuous') yield { type: 'finish', reason: { kind: 'stop' } }
          else yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R16 P1-1 test pre-relay stop' } } }
        })()
      }
      if (lastUser?.source?.rpcId === ridB) {
        return (async function* () {
          reachedB.resolve()
          await goB.promise
          yield* next()
        })()
      }
      return next()
    }, { prepend: true })
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
      offStream()
      releaseMaint.resolve()
      endA.resolve()
      goB.resolve()
      releaseAppendA.resolve()
      host.holdGate.resolve()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendAEntered.promise, delay(5000).then(() => assert.fail('appendA not reached'))])
    releaseMaint.resolve()
    await maint
    await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
    const rowA = host.rt.ledger.records(book).find(r => r.rpcId === ridA && r.dispatch === 'pending')
    assert.ok(rowA)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    if (mode === 'committed-before-end-seen-past') {
      // Commit A's ledger row BEFORE turn A fails so turn A's exit hands A to ledger recovery,
      // then let B run FIRST and advance room.seen[writer] past rowA.seq before A recovers!
      releaseAppendA.resolve()
      await host.rt.ledger.written(book)
    }
    if (mode === 'continuous') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    }
    endA.resolve()
    if (mode === 'continuous') {
      await Promise.race([reachedB.promise, delay(5000).then(() => assert.fail('turn B did not follow A continuously'))])
    } else {
      await agent.whenIdle()
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await Promise.race([reachedB.promise, delay(5000).then(() => assert.fail('turn B not reached'))])
    }

    host.holdGate.resolve()
    releaseAppendA.resolve()
    const supersedesOf = h => h.rt.ledger.records(book).filter(e => e.event === 'supersede' && e.targetSeq === rowA.seq && h.rt.ledger.isPersisted(book, e))
    await settle(() => supersedesOf(host).length === 1 && !host.rt.roomActive(room.id), 6000, `${mode}: opener & supersede did not settle`)
    goB.resolve()
    await agent.whenIdle()

    const proofOf = h => h.rt.ledger.records(book).filter(e => e.event === 'dispatched' && e.targetSeq === rowA.seq && e.botId === writer.id && e.proof === 'native' && h.rt.ledger.isPersisted(book, e))
    await settle(() => proofOf(host).length === 1 && !host.rt.roomActive(room.id), 6000, `${mode}: A proof did not settle`)
    const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
    const liveWriter = host.root.get('agents')?.get(writerSid)
    if (liveWriter) { await liveWriter.whenIdle(); await host.root.sessions.flush(liveWriter.session) }
    await host.root.sessions.flush(agent.session)
    await host.rt.ledger.flush()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const memberDisk = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    const received = memberDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
    assert.deepEqual([allCopies(received, markerA), allCopies(received, markerB)], [1, 1], `${mode}: member must actually receive both A and B text strictly once`)
    assert.equal(proofOf(cold).length, 1, `${mode}: durable native proof for A must be 1`)
    assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridA).length, 1, mode)
    assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1, mode)
    assert.equal((await cold.postBot('group-search', { roomId: room.id, query: markerA })).body.value.results.length, 1, `${mode}: cold group-search A`)
    assert.equal((await cold.postBot('group-search', { roomId: room.id, query: markerB })).body.value.results.length, 1, `${mode}: cold group-search B`)
  }
})

test('PR #3128 R16 P1-2: failed pre-relay turn followed by pending ledger appendFile EIO preserves native handoff and delivers both without losing A', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const ridA = randomUUID()
  const markerA = `r16eiofirst${randomUUID().replaceAll('-', '')}`
  const textA = `@${writer.name} ${markerA}`
  const ridB = randomUUID()
  const markerB = `r16eiosecond${randomUUID().replaceAll('-', '')}`
  const textB = `@${writer.name} ${markerB}`

  const realAppendFile = fsPromises.appendFile
  const appendAEntered = Promise.withResolvers()
  const releaseAppendA = Promise.withResolvers()
  let eioCount = 0
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (
      typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(ridA)
      && data.includes('"dispatch":"pending"')
    ) {
      appendAEntered.resolve()
      await releaseAppendA.promise
      if (eioCount === 0) {
        eioCount += 1
        throw Object.assign(new Error('R16 P1-2 one-shot ledger appendFile EIO'), { code: 'EIO' })
      }
    }
    return realAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === ridA && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R16 P1-2 pre-relay failure' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    fsPromises.appendFile = realAppendFile
    syncBuiltinESMExports()
    offStream()
    releaseMaint.resolve()
    failA.resolve()
    releaseAppendA.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([appendAEntered.promise, delay(5000).then(() => assert.fail('appendA not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  failA.resolve()
  await agent.whenIdle()
  assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === ridA).length ?? 0, 1, 'A must remain in roomInbox while appendFile is uncommitted')

  releaseAppendA.resolve()
  host.holdGate.resolve()
  await settle(() => eioCount === 1 && !host.rt.roomActive(room.id), 6000, 'appendFile EIO and orphan recovery did not settle')
  assert.equal(host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === ridA), false, 'rolled-back ledger row must not exist')

  // Send B normally + retry A twice with same requestId: member must receive both A and B strictly once.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id), 6000)
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
  await delay(400)

  const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
  const liveWriter = host.root.get('agents')?.get(writerSid)
  if (liveWriter) { await liveWriter.whenIdle(); await host.root.sessions.flush(liveWriter.session) }
  await host.root.sessions.flush(agent.session)
  await host.rt.ledger.flush()

  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const memberDisk = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const received = memberDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  assert.deepEqual([allCopies(received, markerA), allCopies(received, markerB)], [1, 1], 'EIO rollback must never drop A or duplicate A/B')
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridA).length, 1)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1)
})

test('PR #3128 R17 P1-1: solitary pre-relay failure with ledger EIO before or after turn exit reconstructs durable dispatch for live, cold, and group-search', { timeout: 40000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const runSolitaryEio = async ({ failWriteFirst, takeColdCut = false }) => {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r17eio${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const appendEntered = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let eioCount = 0
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(rid)
        && data.includes('"dispatch":"pending"')
      ) {
        appendEntered.resolve()
        await releaseAppend.promise
        if (eioCount === 0) {
          eioCount += 1
          throw Object.assign(new Error('R17 P1-1 one-shot ledger appendFile EIO'), { code: 'EIO' })
        }
      }
      return realAppendFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const reachedA = Promise.withResolvers()
    const failA = Promise.withResolvers()
    let failedA = false
    const offStream = host.root.on('llm/stream', (options, next) => {
      if (options.sessionId !== sid) return next()
      const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
      if (lastUser?.source?.rpcId === rid && !failedA) {
        return (async function* () {
          reachedA.resolve()
          await failA.promise
          failedA = true
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R17 P1-1 pre-relay error' } } }
        })()
      }
      return next()
    }, { prepend: true })
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
      offStream()
      releaseMaint.resolve()
      failA.resolve()
      releaseAppend.resolve()
      host.holdGate.resolve()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('appendFile not reached'))])
    releaseMaint.resolve()
    await maint
    await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)

    if (!failWriteFirst) {
      failA.resolve()
      await agent.whenIdle()
    }
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => eioCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000, 'EIO rollback and opener did not settle')

    if (failWriteFirst) {
      assert.equal(agent.status, 'running')
      failA.resolve()
      await agent.whenIdle()
    }

    if (takeColdCut) {
      assert.equal(await host.root.sessions.flush(agent.session), true)
      await host.rt.ledger.flush()
      const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
      assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
      await cold.root.sessionController.resolveAgent(sid)
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
      const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
      const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
      if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
      await cold.rt.ledger.flush()
      const coldWitness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
      const coldDisk = await coldWitness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
      const coldReceived = coldDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
      assert.equal(allCopies(coldReceived, marker), 1, 'cold EIO cut must recover strictly 1 member input')
      assert.equal((await coldWitness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'cold EIO cut must remain searchable')
      return
    }

    // Live host: NO retry and NO follow-up message -> must auto-reconstruct, deliver once, and stay searchable live & cold.
    await settle(() => {
      const rec = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
      return rec !== undefined
        && host.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === rec.seq && e.botId === writer.id && e.proof === 'native' && host.rt.ledger.isPersisted(book, e))
        && !host.rt.roomActive(room.id)
    }, 6000, `failWriteFirst=${failWriteFirst}: solitary orphan did not auto-recover without retry`)

    const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
    const liveWriter = host.root.get('agents')?.get(writerSid)
    if (liveWriter) { await liveWriter.whenIdle(); assert.equal(await host.root.sessions.flush(liveWriter.session), true) }
    await host.root.sessions.flush(agent.session)
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const memberDisk = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    const received = memberDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
    assert.equal(allCopies(received, marker), 1, `failWriteFirst=${failWriteFirst}: member must receive strictly 1 copy`)
    assert.equal((await host.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
    assert.equal((await host.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
  }

  await runSolitaryEio({ failWriteFirst: false })
  await runSolitaryEio({ failWriteFirst: true })
  await runSolitaryEio({ failWriteFirst: true, takeColdCut: true })
})

test('PR #3128 R17 P1-2: stop-room-work after EIO rollback while native owner runs blocks same-ID and cold revival while allowing subsequent new requests', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const rid = randomUUID()
  const marker = `r17stop${randomUUID().replaceAll('-', '')}`
  const text = `@${writer.name} ${marker}`

  const realAppendFile = fsPromises.appendFile
  const appendEntered = Promise.withResolvers()
  const releaseAppend = Promise.withResolvers()
  let eioCount = 0
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (
      typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      appendEntered.resolve()
      await releaseAppend.promise
      if (eioCount === 0) {
        eioCount += 1
        throw Object.assign(new Error('R17 P1-2 one-shot ledger appendFile EIO'), { code: 'EIO' })
      }
    }
    return realAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === rid && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R17 P1-2 pre-relay error' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    fsPromises.appendFile = realAppendFile
    syncBuiltinESMExports()
    offStream()
    releaseMaint.resolve()
    failA.resolve()
    releaseAppend.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('appendFile not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  // Roll back candidate ledger row while native owner is STILL running and opener work is active.
  releaseAppend.resolve()
  await settle(() => eioCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid), 5000)
  assert.equal(agent.status, 'running')

  // Stop while native owner is still running and no ledger seq exists for rid.
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await settle(() => [...host.rt.roomProgress.values()].some(r => r.roomId === room.id && r.abort.signal.aborted) || !host.rt.roomActive(room.id), 5000)
  host.holdGate.resolve()
  assert.deepEqual((await stopPromise).body, { ok: true, value: true })
  assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length ?? 0, 0, 'stop must remove rolled-back native post even while owner runs')

  // Fail native turn, retry same ID on live host and on cold restart -> 0 member inputs for rid.
  failA.resolve()
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id), 5000)
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(600)
  await host.rt.ledger.flush()

  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await cold.root.sessionController.resolveAgent(sid)
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await delay(500)
  const writerSidBefore = cold.rt.roomOf(room.id).sessions[writer.id]
  if (writerSidBefore) {
    const beforeEv = await cold.rt.readSessionEvidence(writerSidBefore, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(beforeEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room'), marker), 0)
  }
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  // A brand-new message after stop must still be received and delivered normally.
  const freshRid = randomUUID()
  const freshMarker = `r17fresh${randomUUID().replaceAll('-', '')}`
  const freshText = `@${writer.name} ${freshMarker}`
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshRid, text: freshText })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
  const liveWriterSid = host.rt.roomOf(room.id).sessions[writer.id]
  const liveWriter = host.root.get('agents')?.get(liveWriterSid)
  if (liveWriter) { await liveWriter.whenIdle(); assert.equal(await host.root.sessions.flush(liveWriter.session), true) }
  await host.rt.ledger.flush()
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const freshDisk = await witness.rt.readSessionEvidence(liveWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const freshInputs = freshDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  assert.equal(allCopies(freshInputs, marker), 0, 'cancelled message must stay 0 even after a fresh message runs')
  assert.equal(allCopies(freshInputs, freshMarker), 1, 'fresh message after stop must deliver normally')
  assert.equal((await witness.postBot('group-search', { roomId: room.id, query: freshMarker })).body.value.results.length, 1)
})

test('PR #3128 R18 P1-1: cold restart after EIO rollback and native turn exit BEFORE reconstructed ledger commits still recovers member delivery and group-search', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const rid = randomUUID()
  const marker = `r18coldreconstruct${randomUUID().replaceAll('-', '')}`
  const text = `@${writer.name} ${marker}`

  const realAppendFile = fsPromises.appendFile
  const firstAppendEntered = Promise.withResolvers()
  const releaseFirstAppend = Promise.withResolvers()
  const reconstructAppendEntered = Promise.withResolvers()
  const releaseReconstructAppend = Promise.withResolvers()
  let pendingAppendCount = 0
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (
      typeof path === 'string'
      && path.startsWith(host.baseDir + sep)
      && typeof data === 'string'
      && data.includes(rid)
      && data.includes('"dispatch":"pending"')
    ) {
      pendingAppendCount += 1
      if (pendingAppendCount === 1) {
        firstAppendEntered.resolve()
        await releaseFirstAppend.promise
        throw Object.assign(new Error('R18 P1-1 original ledger appendFile EIO'), { code: 'EIO' })
      }
      if (pendingAppendCount === 2) {
        reconstructAppendEntered.resolve()
        await releaseReconstructAppend.promise
      }
    }
    return realAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === rid && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R18 P1-1 pre-relay error' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    releaseFirstAppend.resolve()
    releaseReconstructAppend.resolve()
    fsPromises.appendFile = realAppendFile
    syncBuiltinESMExports()
    offStream()
    releaseMaint.resolve()
    failA.resolve()
    host.holdGate.resolve()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([firstAppendEntered.promise, delay(5000).then(() => assert.fail('first appendFile not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  // Roll back the original ledger row while native turn is still active, then end opener round.
  releaseFirstAppend.resolve()
  host.holdGate.resolve()
  await settle(() => pendingAppendCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)

  // Fail native turn and pause reconstructed ledger appendFile BEFORE it commits to disk.
  failA.resolve()
  await Promise.race([reconstructAppendEntered.promise, delay(5000).then(() => assert.fail('reconstruct appendFile not entered'))])
  await agent.whenIdle()
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.save()

  // Deliberately snapshot crash disk WITHOUT flushing the paused reconstructed ledger append!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  assert.equal(cold.rt.ledger.records(book).filter(r => r.rpcId === rid && r.dispatch === 'pending').length, 0)
  assert.equal((await cold.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  await cold.root.sessionController.resolveAgent(sid)
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
  const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
  const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
  if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
  await cold.rt.ledger.flush()

  const coldWitness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
  const coldDisk = await coldWitness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const coldInputs = coldDisk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  assert.equal(allCopies(coldInputs, marker), 1, 'cold crash before reconstructed append commits must still recover strictly 1 member input')
  assert.equal((await coldWitness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1, 'cold recovered message must be searchable')
  assert.equal((await coldWitness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  // Release original host's paused reconstruction as control -> must also recover strictly once.
  releaseReconstructAppend.resolve()
  await settle(() => {
    const rec = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
    return rec !== undefined
      && host.rt.ledger.records(book).some(e => e.event === 'dispatched' && e.targetSeq === rec.seq && e.botId === writer.id && e.proof === 'native' && host.rt.ledger.isPersisted(book, e))
      && !host.rt.roomActive(room.id)
  }, 6000)
})

test('PR #3128 R18 P1-2: stop-room-work while native claim is paused carries self-contained identity cancellation even if original append rolls back', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)

  for (const rollBack of [false, true]) {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r18stopclaim${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const appendEntered = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let eioCount = 0
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof data === 'string'
        && data.includes(rid)
        && data.includes('"dispatch":"pending"')
        && eioCount === 0
      ) {
        appendEntered.resolve()
        await releaseAppend.promise
        if (rollBack) {
          eioCount += 1
          throw Object.assign(new Error('R18 P1-2 one-shot source ledger EIO'), { code: 'EIO' })
        }
      }
      return realAppendFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const atRequest = Promise.withResolvers()
    const releaseNative = Promise.withResolvers()
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid) {
        atRequest.resolve()
        await releaseNative.promise
      }
      return next()
    })
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseAppend.resolve()
      releaseNative.resolve()
      releaseMaint.resolve()
      host.holdGate.resolve()
      offReq()
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maintenance not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([appendEntered.promise, delay(5000).then(() => assert.fail('first appendFile not reached'))])
    const original = host.rt.ledger.records(book).find(r => r.rpcId === rid && r.dispatch === 'pending')
    assert.ok(original)
    releaseMaint.resolve()
    await maint
    await Promise.race([atRequest.promise, delay(5000).then(() => assert.fail('native agent/request not reached'))])
    assert.equal(host.rt.roomInbox.get(room.id)?.filter(p => p.rpcId === rid).length ?? 0, 0)

    const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
    await settle(() => host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === original.seq && r.cancelled === true), 5000)
    host.holdGate.resolve()
    releaseAppend.resolve()
    assert.deepEqual((await stopPromise).body, { ok: true, value: true })

    // Persisted cancellation mark must carry self-contained rpcId even if original row rolled back.
    const cancelById = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === rid && host.rt.ledger.isPersisted(book, r))
    assert.equal(cancelById.length, 1, `rollBack=${rollBack}: cancellation mark must persist self-contained rpcId`)

    // Release the already-claimed native turn without any retry -> member must receive 0 copies.
    releaseNative.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 5000)
    await host.root.sessions.flush(agent.session)
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const writerSid = witness.rt.roomOf(room.id).sessions[writer.id]
    if (writerSid) {
      const disk = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(disk.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room'), marker), 0, `rollBack=${rollBack}: member must not receive cancelled message`)
    }
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, rollBack ? 0 : 1)

    // Cold same-ID retry must also stay 0, while a brand-new message works normally.
    await witness.root.sessionController.resolveAgent(sid)
    assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(400)
    const freshRid = randomUUID()
    const freshMarker = `r18fresh${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshRid, text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const liveWriterSid = host.rt.roomOf(room.id).sessions[writer.id]
    const liveWriter = host.root.get('agents')?.get(liveWriterSid)
    if (liveWriter) { await liveWriter.whenIdle(); assert.equal(await host.root.sessions.flush(liveWriter.session), true) }
    await host.rt.ledger.flush()
    const freshWitness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const freshEv = await freshWitness.rt.readSessionEvidence(liveWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    const freshInputs = freshEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
    assert.equal(allCopies(freshInputs, marker), 0)
    assert.equal(allCopies(freshInputs, freshMarker), 1, `rollBack=${rollBack}: fresh message after stop must deliver once`)
  }
})

test('PR #3128 R19 P1-1: cold crash after assistant relay request (TOOL_NOT_STARTED) or mid-relay (TOOL_OUTCOME_UNKNOWN) recovers unreceived work and dedups already-received work by message identity', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Case A: crash after assistant/message (tool-call) persisted, before tools.execute starts (TOOL_NOT_STARTED).
  {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r19notstarted${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let writesFailed = 0
    fsPromises.appendFile = async function (path, line, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R19 P1-1a one-shot EIO'), { code: 'EIO' })
      }
      return realAppendFile.call(this, path, line, ...rest)
    }
    syncBuiltinESMExports()

    const realExecute = host.root.tools.execute
    const atExecute = Promise.withResolvers()
    const releaseExecute = Promise.withResolvers()
    host.root.tools.execute = async function (input) {
      if (input.agent?.id === sid && input.calls.some(c => c.name === 'group_relay' || c.name === 'run_code')) {
        atExecute.resolve()
        await releaseExecute.promise
      }
      return realExecute.call(this, input)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseExecute.resolve()
      host.holdGate.resolve()
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
      host.root.tools.execute = realExecute
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseMaint.resolve()
    await maint
    await Promise.race([atExecute.promise, delay(5000).then(() => assert.fail('tools.execute not reached'))])

    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await cold.rt.load()
    const { agent: coldAgent } = await cold.root.sessionController.resolveAgent(sid)
    const tail = coldAgent.session.snapshotEvents().slice(coldAgent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    assert.equal(tail.find(e => e.type === 'tool/result')?.data?.error?.code, 'TOOL_NOT_STARTED')
    assert.equal(tail.find(e => e.type === 'turn/end')?.data?.reason?.kind, 'interrupted')

    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
    const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'TOOL_NOT_STARTED crash must recover strictly 1 member input')
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

    releaseExecute.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 5000)
  }

  // Case B1: crash mid-relay AFTER `tool/call` is on disk, BEFORE member receives (`TOOL_OUTCOME_UNKNOWN`) -> recovers strictly 1 member input.
  {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r19unknownunreceived${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let writesFailed = 0
    fsPromises.appendFile = async function (path, line, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R19 P1-1b1 one-shot EIO'), { code: 'EIO' })
      }
      return realAppendFile.call(this, path, line, ...rest)
    }
    syncBuiltinESMExports()

    const realLoad = host.rt.load
    const inRelayLoad = Promise.withResolvers()
    const releaseRelayLoad = Promise.withResolvers()
    let armedRelayLoad = false
    let caughtRelayLoad = false
    host.rt.load = async function (...args) {
      if (armedRelayLoad && !caughtRelayLoad) {
        const evs = agent.session.snapshotEvents()
        const idx = evs.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid)
        if (idx >= 0 && evs.slice(idx).some(e => e.type === 'tool/call' && (e.data?.name === 'group_relay' || e.data?.name === 'run_code'))) {
          caughtRelayLoad = true
          inRelayLoad.resolve()
          await releaseRelayLoad.promise
        }
      }
      return realLoad.apply(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseRelayLoad.resolve()
      host.holdGate.resolve()
      host.rt.load = realLoad
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    armedRelayLoad = true
    releaseMaint.resolve()
    await maint
    await Promise.race([inRelayLoad.promise, delay(6000).then(() => assert.fail('group_relay rt.load after tool/call not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await cold.rt.load()
    const { agent: coldAgent } = await cold.root.sessionController.resolveAgent(sid)
    const tail = coldAgent.session.snapshotEvents().slice(coldAgent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    assert.equal(tail.find(e => e.type === 'tool/result')?.data?.error?.code, 'TOOL_OUTCOME_UNKNOWN')

    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
    const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'TOOL_OUTCOME_UNKNOWN before member receipt must recover strictly 1 input')
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

    releaseRelayLoad.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 5000)
  }

  // Case B2: crash mid-relay AFTER `tool/call` is on disk AND member already persisted `user/message`
  // (`TOOL_OUTCOME_UNKNOWN`, no `tool/result` on disk) -> must deduplicate by `roomMessageIdentities`.
  {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r19outcomeunknown${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    let writesFailed = 0
    fsPromises.appendFile = async function (path, line, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R19 P1-1b2 one-shot EIO'), { code: 'EIO' })
      }
      return realAppendFile.call(this, path, line, ...rest)
    }
    syncBuiltinESMExports()

    const realLoad = host.rt.load
    const inRelayLoad = Promise.withResolvers()
    const releaseRelayLoad = Promise.withResolvers()
    let armedRelayLoad = false
    let caughtRelayLoad = false
    host.rt.load = async function (...args) {
      if (armedRelayLoad && !caughtRelayLoad) {
        const evs = agent.session.snapshotEvents()
        const idx = evs.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid)
        if (idx >= 0 && evs.slice(idx).some(e => e.type === 'tool/call' && (e.data?.name === 'group_relay' || e.data?.name === 'run_code'))) {
          caughtRelayLoad = true
          inRelayLoad.resolve()
          await releaseRelayLoad.promise
        }
      }
      return realLoad.apply(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseRelayLoad.resolve()
      host.holdGate.resolve()
      host.rt.load = realLoad
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    armedRelayLoad = true
    releaseMaint.resolve()
    await maint
    await Promise.race([inRelayLoad.promise, delay(6000).then(() => assert.fail('group_relay rt.load after tool/call not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    // Snapshot 1: room session has `tool/call` persisted with NO `tool/result` yet, and 0 pending ledger rows.
    const crashDir = host.snapshotCrashDisk()

    // Now let the original host finish delivering to `writer`, so `writer`'s real DSH session
    // persists `user/message` (carrying `source.roomMessageIdentities`).
    releaseRelayLoad.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
    const writerAgent = host.root.get('agents')?.get(writerSid)
    if (writerAgent) { await writerAgent.whenIdle(); assert.equal(await host.root.sessions.flush(writerAgent.session), true) }
    await host.rt.save()

    // Overlay ONLY `writer`'s persisted session + team state onto Snapshot 1, faithfully producing
    // the real crash cut where `writer` already received the message while room `tool/result` did not flush.
    const afterWriterDir = host.snapshotCrashDisk()
    const copyWriterSession = async (srcDir, dstDir) => {
      for (const entry of await fsPromises.readdir(srcDir, { withFileTypes: true })) {
        const s = join(srcDir, entry.name)
        const d = join(dstDir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === writerSid) {
            await fsPromises.cp(s, d, { recursive: true, force: true })
          } else {
            await fsPromises.mkdir(d, { recursive: true })
            await copyWriterSession(s, d)
          }
        } else if (entry.name.includes(writerSid)) {
          await fsPromises.copyFile(s, d)
        }
      }
    }
    await copyWriterSession(join(afterWriterDir, 'dsh'), join(crashDir, 'dsh'))
    await fsPromises.copyFile(join(afterWriterDir, 'bot-home', 'state.json'), join(crashDir, 'bot-home', 'state.json'))

    const cold = await createRealDshWebHost(t, { baseDir: crashDir })
    await cold.rt.load()
    const { agent: coldAgent } = await cold.root.sessionController.resolveAgent(sid)
    const tail = coldAgent.session.snapshotEvents().slice(coldAgent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    assert.equal(tail.find(e => e.type === 'tool/result')?.data?.error?.code, 'TOOL_OUTCOME_UNKNOWN')

    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    await delay(600)
    await settle(() => !cold.rt.roomActive(room.id), 5000)
    const coldWriter = cold.root.get('agents')?.get(writerSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'TOOL_OUTCOME_UNKNOWN after member receipt must NOT duplicate delivery')
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
  }
})

test('PR #3128 R19 P1-2: transient EIO during cold orphan reconstruction retains recovery obligation and self-recovers after disk heals without manual retry', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
  const book = `group-${room.id}`
  const rid = randomUUID()
  const marker = `r19coldretry${randomUUID().replaceAll('-', '')}`
  const text = `@${writer.name} ${marker}`

  const realAppendFile = fsPromises.appendFile
  const firstAppendEntered = Promise.withResolvers()
  const releaseFirstAppend = Promise.withResolvers()
  const warmReconstructEntered = Promise.withResolvers()
  const releaseWarmReconstruct = Promise.withResolvers()
  let warmPendingCount = 0
  let coldBaseDir = ''
  let coldDiskDown = true
  let coldAttempts = 0
  let coldFailures = 0

  fsPromises.appendFile = async function (path, data, ...rest) {
    if (typeof path === 'string' && typeof data === 'string' && data.includes(rid) && data.includes('"dispatch":"pending"')) {
      if (path.startsWith(host.baseDir + sep)) {
        warmPendingCount += 1
        if (warmPendingCount === 1) {
          firstAppendEntered.resolve()
          await releaseFirstAppend.promise
          throw Object.assign(new Error('R19 P1-2 warm original EIO'), { code: 'EIO' })
        }
        if (warmPendingCount === 2) {
          warmReconstructEntered.resolve()
          await releaseWarmReconstruct.promise
        }
      } else if (coldBaseDir !== '' && path.startsWith(coldBaseDir + sep)) {
        coldAttempts += 1
        if (coldDiskDown) {
          coldFailures += 1
          throw Object.assign(new Error('R19 P1-2 transient cold reconstruction EIO'), { code: 'EIO' })
        }
      }
    }
    return realAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const enteredMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const reachedA = Promise.withResolvers()
  const failA = Promise.withResolvers()
  let failedA = false
  const offStream = host.root.on('llm/stream', (options, next) => {
    if (options.sessionId !== sid) return next()
    const lastUser = (options.messages ?? []).findLast(m => m.role === 'user' && m.source?.kind === 'user')
    if (lastUser?.source?.rpcId === rid && !failedA) {
      return (async function* () {
        reachedA.resolve()
        await failA.promise
        failedA = true
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MALFORMED_RESPONSE', message: 'R19 P1-2 pre-relay error' } } }
      })()
    }
    return next()
  }, { prepend: true })
  const maint = agent.runMaintenance(() => {
    enteredMaint.resolve()
    return releaseMaint.promise
  })
  t.after(() => {
    releaseFirstAppend.resolve()
    releaseWarmReconstruct.resolve()
    releaseMaint.resolve()
    failA.resolve()
    host.holdGate.resolve()
    offStream()
    fsPromises.appendFile = realAppendFile
    syncBuiltinESMExports()
  })

  await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
  round.nudge()
  await Promise.race([firstAppendEntered.promise, delay(5000).then(() => assert.fail('first append not reached'))])
  releaseMaint.resolve()
  await maint
  await Promise.race([reachedA.promise, delay(5000).then(() => assert.fail('turn A not reached'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)
  releaseFirstAppend.resolve()
  host.holdGate.resolve()
  await settle(() => warmPendingCount === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)

  failA.resolve()
  await Promise.race([warmReconstructEntered.promise, delay(5000).then(() => assert.fail('warm reconstruct not reached'))])
  await agent.whenIdle()
  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.save()

  coldBaseDir = host.snapshotCrashDisk()
  const cold = await createRealDshWebHost(t, { baseDir: coldBaseDir })
  await cold.root.sessionController.resolveAgent(sid)
  await cold.rt.adoptLiveWork({ lazy: true })
  await cold.rt.ledger.flush().catch(() => {})
  assert.ok(coldFailures >= 2, `expected transient cold failures >= 2, got ${coldFailures}`)
  assert.equal(cold.rt.ledger.records(book).filter(r => r.rpcId === rid && r.dispatch === 'pending').length, 0)

  // Restore disk health WITHOUT any manual retry, new send, or restart -> must auto-recover!
  coldDiskDown = false
  await settle(() => (
    coldAttempts - coldFailures >= 1
    && !cold.rt.roomActive(room.id)
    && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined
  ), 8000, 'cold host did not spontaneously reconstruct and dispatch after disk healed')

  const coldWriterSid = cold.rt.roomOf(room.id).sessions[writer.id]
  const coldWriter = cold.root.get('agents')?.get(coldWriterSid)
  if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
  await cold.rt.ledger.flush()

  const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
  const diskEv = await witness.rt.readSessionEvidence(coldWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(allCopies(roomInputs(diskEv.events), marker), 1, 'spontaneous cold recovery must deliver strictly once')
  assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
  assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)

  releaseWarmReconstruct.resolve()
})

test('PR #3128 R20 P1: cold restart after async group_relay succeeded with rolled-back ledger recovers unreceived/partial members without duplicating received members or completed rounds, and honors stop', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  const cutAfterSuccess = async ({ partial = false, stopBeforeCut = false } = {}) => {
    const { host, room, sid, agent, round, writer } = await setupActiveGroupForR6(t)
    const chief = host.rt.botOf(host.rt.roomOf(room.id).admin)
    const book = `group-${room.id}`
    const rid = randomUUID()
    const marker = `r20aftersuccess${randomUUID().replaceAll('-', '')}`
    const text = `${partial ? `@${chief.name} ` : ''}@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const realDeliver = host.rt.deliver
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    const atWriterDeliver = Promise.withResolvers()
    const releaseWriterDeliver = Promise.withResolvers()
    let writesFailed = 0
    fsPromises.appendFile = async function (path, line, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R20 P1 one-shot write-ahead EIO'), { code: 'EIO' })
      }
      return realAppendFile.call(this, path, line, ...rest)
    }
    syncBuiltinESMExports()
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(marker)) {
        atWriterDeliver.resolve()
        await releaseWriterDeliver.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseWriterDeliver.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('append not reached'))])
    releaseAppend.resolve()
    host.holdGate.resolve()
    await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.dispatch === 'pending' && r.rpcId === rid) && !host.rt.roomActive(room.id), 6000)
    releaseMaint.resolve()
    await maint
    await Promise.race([atWriterDeliver.promise, delay(6000).then(() => assert.fail('writer deliver gate not reached'))])
    await agent.whenIdle()
    if (partial) {
      const chiefSid = host.rt.roomOf(room.id).sessions[chief.id]
      const chiefAgent = host.root.get('agents')?.get(chiefSid)
      assert.ok(chiefAgent)
      await chiefAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
    }
    if (stopBeforeCut) {
      const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
      releaseWriterDeliver.resolve()
      assert.deepEqual((await stopPromise).body, { ok: true, value: true })
      await settle(() => !host.rt.roomActive(room.id), 5000)
    }
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    // Confirm raw disk state before cold boot has 0 non-session rows for `rid` and a non-error `tool/result`.
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && r.rpcId === rid).length, 0)
    const rawTail = agent.session.snapshotEvents().slice(agent.session.snapshotEvents().findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid))
    const relayRes = rawTail.find(e => e.type === 'tool/result')
    assert.ok(relayRes && relayRes.data?.error === undefined && relayRes.data?.message?.isError !== true)

    const diskCut = host.snapshotCrashDisk()
    return { host, room, sid, agent, writer, chief, book, rid, marker, text, diskCut, releaseWriterDeliver }
  }

  // Case 1: single member, 0 received after successful async group_relay -> cold adopt recovers strictly 1/1/1.
  {
    const d = await cutAfterSuccess({ partial: false })
    const cold = await createRealDshWebHost(t, { baseDir: d.diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    await settle(() => !cold.rt.roomActive(d.room.id) && cold.rt.roomOf(d.room.id).sessions[d.writer.id] !== undefined, 6500)
    assert.deepEqual((await cold.postBot('send', { sessionId: d.room.id, requestId: d.rid, text: d.text })).body, { ok: true, value: true })
    await delay(400)
    const writerSid = cold.rt.roomOf(d.room.id).sessions[d.writer.id]
    const coldWriter = cold.root.get('agents')?.get(writerSid)
    if (coldWriter) { await coldWriter.whenIdle(); assert.equal(await cold.root.sessions.flush(coldWriter.session), true) }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const diskEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(diskEv.events), d.marker), 1, 'after-success single member must recover strictly 1 input')
    assert.equal((await witness.postBot('group-search', { roomId: d.room.id, query: d.marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: d.room.id })).body.value.items.filter(e => e.requestId === d.rid).length, 1)
    // Prior completed opener round must NOT be reconstructed as a synthetic dispatch:pending row.
    assert.equal(witness.rt.ledger.records(d.book).filter(r => r.dispatch === 'pending' && r.rpcId !== d.rid).length, 0)

    d.releaseWriterDeliver.resolve()
    await settle(() => !d.host.rt.roomActive(d.room.id), 6000)
  }

  // Case 2: two members, Chief already persisted receipt & Writer missed -> cold adopt delivers ONLY to Writer (1 / 1).
  {
    const d = await cutAfterSuccess({ partial: true })
    const cold = await createRealDshWebHost(t, { baseDir: d.diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    await settle(() => !cold.rt.roomActive(d.room.id) && cold.rt.roomOf(d.room.id).sessions[d.writer.id] !== undefined, 6500)
    assert.deepEqual((await cold.postBot('send', { sessionId: d.room.id, requestId: d.rid, text: d.text })).body, { ok: true, value: true })
    await delay(400)
    for (const bot of [d.chief, d.writer]) {
      const mSid = cold.rt.roomOf(d.room.id).sessions[bot.id]
      const mAgent = cold.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(mAgent.session), true) }
    }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const chiefEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(d.room.id).sessions[d.chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const writerEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(d.room.id).sessions[d.writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(chiefEv.events), d.marker), 1, 'already-received member must stay at 1 input')
    assert.equal(allCopies(roomInputs(writerEv.events), d.marker), 1, 'missing member must recover strictly 1 input')
    assert.equal((await witness.postBot('group-search', { roomId: d.room.id, query: d.marker })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: d.room.id })).body.value.items.filter(e => e.requestId === d.rid).length, 1)

    d.releaseWriterDeliver.resolve()
    await settle(() => !d.host.rt.roomActive(d.room.id), 6000)
  }

  // Case 3: stop-room-work after async group_relay succeeded with rolled-back ledger blocks cold revival and same-ID retry.
  {
    const d = await cutAfterSuccess({ partial: false, stopBeforeCut: true })
    const cold = await createRealDshWebHost(t, { baseDir: d.diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    assert.deepEqual((await cold.postBot('send', { sessionId: d.room.id, requestId: d.rid, text: d.text })).body, { ok: true, value: true })
    await delay(500)
    const writerSid = cold.rt.roomOf(d.room.id).sessions[d.writer.id]
    if (writerSid) {
      const ev = await cold.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(ev.events), d.marker), 0, 'stopped async relay must not revive on cold restart or retry')
    }
    assert.equal((await cold.postBot('room-chat', { roomId: d.room.id })).body.value.items.filter(e => e.requestId === d.rid).length, 1)
  }
})

test('PR #3128 R21 P1-1: sibling pending ledger dispatch never suppresses orphaned joinRound recovery and unrelated round [from,to] never marks missed message complete', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const cBeforeB of [true, false]) {
    const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
    const chief = host.rt.botOf(host.rt.roomOf(room.id).admin)
    const book = `group-${room.id}`
    const ridB = randomUUID()
    const ridC = randomUUID()
    const markerB = `r21b${cBeforeB ? 'afterc' : 'beforec'}${randomUUID().replaceAll('-', '')}`
    const markerC = `r21c${cBeforeB ? 'beforeb' : 'afterb'}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textC = `@${chief.name} ${markerC}`

    const realAppendFile = fsPromises.appendFile
    const realDeliver = host.rt.deliver
    const atAppendB = Promise.withResolvers()
    const releaseAppendB = Promise.withResolvers()
    const atWriterDeliverB = Promise.withResolvers()
    const releaseWriterDeliverB = Promise.withResolvers()
    let bWritesFailed = 0
    fsPromises.appendFile = async function (path, line, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(ridB)
        && line.includes('"dispatch":"pending"')
        && bWritesFailed === 0
      ) {
        atAppendB.resolve()
        await releaseAppendB.promise
        bWritesFailed += 1
        throw Object.assign(new Error('R21 P1-1 one-shot B write-ahead EIO'), { code: 'EIO' })
      }
      return realAppendFile.call(this, path, line, ...rest)
    }
    syncBuiltinESMExports()
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterDeliverB.resolve()
        await releaseWriterDeliverB.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppendB.resolve()
      releaseWriterDeliverB.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])

    // If cBeforeB, seed C's durable pending ledger record with a seq LOWER than B's session:true seq.
    const liveRoom = host.rt.roomOf(room.id)
    let seqC
    if (cBeforeB) {
      liveRoom.seq += 1
      seqC = liveRoom.seq
      host.rt.ledger.append(book, {
        seq: seqC,
        who: 'User',
        text: textC,
        rpcId: ridC,
        messageId: randomUUID(),
        dispatch: 'pending',
        time: Date.now(),
      })
      await host.rt.ledger.flush()
    }

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppendB.promise, delay(5000).then(() => assert.fail('B append not reached'))])
    releaseAppendB.resolve()
    await settle(() => bWritesFailed === 1 && !host.rt.ledger.records(book).some(r => r.rpcId === ridB && r.dispatch === 'pending'), 5000)

    // Keep opener round A active (`holdGate` still held) so B's `group_relay` joins A via `joinRound`.
    releaseMaint.resolve()
    await maint
    await Promise.race([atWriterDeliverB.promise, delay(6000).then(() => assert.fail('B joinRound deliver gate not reached'))])
    await agent.whenIdle()

    const bSessionRow = host.rt.ledger.records(book).find(r => r.event === undefined && r.session === true && r.rpcId === ridB)
    assert.ok(bSessionRow, 'B must have a persisted session:true row from joinRound')
    if (!cBeforeB) {
      liveRoom.seq += 1
      seqC = liveRoom.seq
      host.rt.ledger.append(book, {
        seq: seqC,
        who: 'User',
        text: textC,
        rpcId: ridC,
        messageId: randomUUID(),
        dispatch: 'pending',
        time: Date.now(),
      })
    }
    assert.equal(cBeforeB ? seqC < bSessionRow.seq : seqC > bSessionRow.seq, true)

    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    // Snapshot 1: C is persisted pending, B has NO non-session ledger row, Writer has 0 inputs for B.
    const diskCut = host.snapshotCrashDisk()
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && r.rpcId === ridB).length, 0)

    // Cold boot 1: adoptLiveWork must recover BOTH C (Chief) AND B (Writer) without any manual retry!
    const cold = await createRealDshWebHost(t, { baseDir: diskCut })
    await cold.rt.adoptLiveWork({ lazy: true })
    await settle(() => (
      !cold.rt.roomActive(room.id)
      && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined
      && cold.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === seqC && r.botId === chief.id && r.proof === 'native')
    ), 7000, `cBeforeB=${cBeforeB}: cold boot did not recover both C and B`)
    for (const bot of [chief, writer]) {
      const mSid = cold.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = cold.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(mAgent.session), true) }
    }
    await cold.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    const chiefEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const writerEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(chiefEv.events), markerC), 1, `cBeforeB=${cBeforeB}: Chief must receive C once`)
    assert.equal(allCopies(roomInputs(writerEv.events), markerB), 1, `cBeforeB=${cBeforeB}: Writer must receive B once without manual retry`)
    assert.equal((await witness.postBot('group-search', { roomId: room.id, query: markerB })).body.value.results.length, 1)
    assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1)

    // For cBeforeB, also verify directly that an already-completed unrelated recovery round for C whose
    // numeric [from, to] spans B's sessionSeq STILL does not suppress B on a subsequent cold restart!
    if (cBeforeB) {
      const spanCut = host.snapshotCrashDisk()
      const ledgerFile = join(spanCut, 'bot-home', 'ledger', `${book}.jsonl`)
      const syntheticCOnlyRound = JSON.stringify({
        event: 'round',
        from: seqC,
        to: bSessionRow.seq + 2,
        userIdentities: [`rpc:${ridC}`],
        passed: [],
        failed: [],
        time: Date.now(),
      })
      const syntheticCDispatched = JSON.stringify({
        event: 'dispatched',
        targetSeq: seqC,
        botId: chief.id,
        proof: 'native',
        time: Date.now(),
      })
      await fsPromises.appendFile(ledgerFile, `${syntheticCOnlyRound}\n${syntheticCDispatched}\n`)
      const cold2 = await createRealDshWebHost(t, { baseDir: spanCut })
      await cold2.rt.adoptLiveWork({ lazy: true })
      await settle(() => !cold2.rt.roomActive(room.id) && cold2.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'second cold restart did not recover B past unrelated spanning round')
      const wSid2 = cold2.rt.roomOf(room.id).sessions[writer.id]
      const wAgent2 = cold2.root.get('agents')?.get(wSid2)
      if (wAgent2) { await wAgent2.whenIdle(); assert.equal(await cold2.root.sessions.flush(wAgent2.session), true) }
      await cold2.rt.ledger.flush()
      const witness2 = await createRealDshWebHost(t, { baseDir: cold2.snapshotCrashDisk() })
      const wEv2 = await witness2.rt.readSessionEvidence(wSid2, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(wEv2.events), markerB), 1, 'unrelated round spanning B seq must never mark B complete')
    }

    // Release warm host opener round A + Writer delivery -> A finishes normally with B in round.anchors/userIdentities;
    // cold restart from THAT completed round must NOT re-deliver B!
    releaseWriterDeliverB.resolve()
    host.holdGate.resolve()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
    const warmWriterSid = host.rt.roomOf(room.id).sessions[writer.id]
    const warmWriter = host.root.get('agents')?.get(warmWriterSid)
    if (warmWriter) { await warmWriter.whenIdle(); assert.equal(await host.root.sessions.flush(warmWriter.session), true) }
    await host.rt.ledger.flush()
    await host.rt.save()
    const bCompletedRound = host.rt.ledger.records(book).find(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${ridB}`))
    assert.ok(bCompletedRound, 'completed joinRound must record B identity')
    const afterComplete = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await afterComplete.rt.adoptLiveWork({ lazy: true })
    await delay(400)
    assert.equal(afterComplete.rt.ledger.records(book).filter(r => r.dispatch === 'pending' && r.rpcId === ridB).length, 0, 'completed joinRound must not reconstruct B')
    const afterEv = await afterComplete.rt.readSessionEvidence(warmWriterSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(allCopies(roomInputs(afterEv.events), markerB), 1, 'completed joinRound must retain strictly 1 Writer input for B')
  }
})

test('PR #3128 R21 P1-2: IM-prefixed room messages preserve cold recovery across before-relay, after-success joinRound, and stop cancellation', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['before-relay', 'after-success-join', 'stop']) {
    const { host, room, agent, round, writer } = await setupActiveGroupForR6(t)
    const book = `group-${room.id}`
    const rid = `im:weixin:${randomUUID()}`
    const marker = `r21im${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    const text = `@${writer.name} ${marker}`

    const realAppendFile = fsPromises.appendFile
    const realLoad = host.rt.load
    const realDeliver = host.rt.deliver
    const atAppend = Promise.withResolvers()
    const releaseAppend = Promise.withResolvers()
    const atToolLoad = Promise.withResolvers()
    const releaseToolLoad = Promise.withResolvers()
    const atWriterDeliver = Promise.withResolvers()
    const releaseWriterDeliver = Promise.withResolvers()
    let writesFailed = 0
    let armedLoad = false
    let caughtLoad = false

    fsPromises.appendFile = async function (path, line, ...rest) {
      if (
        typeof path === 'string'
        && path.startsWith(host.baseDir + sep)
        && typeof line === 'string'
        && line.includes(rid)
        && line.includes('"dispatch":"pending"')
        && writesFailed === 0
      ) {
        atAppend.resolve()
        await releaseAppend.promise
        writesFailed += 1
        throw Object.assign(new Error('R21 P1-2 one-shot IM EIO'), { code: 'EIO' })
      }
      return realAppendFile.call(this, path, line, ...rest)
    }
    syncBuiltinESMExports()
    host.rt.load = async function (...args) {
      if (armedLoad && !caughtLoad) {
        const evs = agent.session.snapshotEvents()
        const idx = evs.findIndex(e => e.type === 'user/message' && e.data?.source?.rpcId === rid)
        if (idx >= 0 && evs.slice(idx).some(e => e.type === 'tool/call' && (e.data?.name === 'group_relay' || e.data?.name === 'run_code'))) {
          caughtLoad = true
          atToolLoad.resolve()
          await releaseToolLoad.promise
        }
      }
      return realLoad.apply(this, args)
    }
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(marker)) {
        atWriterDeliver.resolve()
        await releaseWriterDeliver.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseAppend.resolve()
      releaseToolLoad.resolve()
      releaseWriterDeliver.resolve()
      host.holdGate.resolve()
      host.rt.load = realLoad
      host.rt.deliver = realDeliver
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
    round.nudge()
    await Promise.race([atAppend.promise, delay(5000).then(() => assert.fail('IM append not reached'))])
    releaseAppend.resolve()
    if (mode === 'before-relay') {
      host.holdGate.resolve()
      await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.rpcId === rid && r.dispatch === 'pending') && !host.rt.roomActive(room.id), 6000)
      armedLoad = true
      releaseMaint.resolve()
      await maint
      await Promise.race([atToolLoad.promise, delay(6000).then(() => assert.fail('IM tool/call load gate not reached'))])
    } else {
      await settle(() => writesFailed === 1 && !host.rt.ledger.records(book).some(r => r.rpcId === rid && r.dispatch === 'pending'), 6000)
      releaseMaint.resolve()
      await maint
      await Promise.race([atWriterDeliver.promise, delay(6000).then(() => assert.fail('IM writer deliver gate not reached'))])
      await agent.whenIdle()
      if (mode === 'stop') {
        const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
        releaseWriterDeliver.resolve()
        host.holdGate.resolve()
        assert.deepEqual((await stopPromise).body, { ok: true, value: true })
        await settle(() => !host.rt.roomActive(room.id), 5000)
      }
    }
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()

    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await cold.rt.adoptLiveWork({ lazy: true })
    if (mode === 'stop') {
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      await delay(500)
      const wSid = cold.rt.roomOf(room.id).sessions[writer.id]
      if (wSid) {
        const ev = await cold.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
        assert.equal(allCopies(roomInputs(ev.events), marker), 0, 'stopped IM message must not revive')
      }
    } else {
      await settle(() => !cold.rt.roomActive(room.id) && cold.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6500, `IM ${mode}: cold adopt did not recover Writer`)
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      await delay(400)
      const wSid = cold.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = cold.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(wAgent.session), true) }
      await cold.rt.ledger.flush()
      const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(wEv.events), marker), 1, `IM ${mode}: must recover strictly 1 member input`)
      assert.equal((await witness.postBot('group-search', { roomId: room.id, query: marker })).body.value.results.length, 1)
      assert.equal((await witness.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === rid).length, 1)
    }

    releaseToolLoad.resolve()
    releaseWriterDeliver.resolve()
    host.holdGate.resolve()
    await agent.whenIdle()
    await settle(() => !host.rt.roomActive(room.id), 6000)
  }
})

test('PR #3128 R22/R23 P1: shared group_relay anchor never masks laterPosts message and recovery preserves persisted session-reference content across cold restart, same-host opening EIO, completion, and stop', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const allCopies = (events, needle) => events.reduce((n, ev) => n + copiesOf(textOf(ev.data), needle), 0)
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['crash-and-complete', 'same-host-opening-eio', 'explicit-stop']) {
    const { host, room, agent, chief, writer } = await setupActiveGroupForR6(t, undefined, { withSessionReferences: true })
    const book = `group-${room.id}`

    // Create a real persisted reference session so SessionReferenceResolver injects a genuine
    // `session-reference` event onto message B, causing `joinRound` to bounce B to `laterPosts`.
    const refMarker = `r22ref${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: chief.sessionId, requestId: randomUUID(), text: refMarker })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(chief.sessionId)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridA = randomUUID()
    const markerB = `r22b${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    const markerA = `r22a${mode.replaceAll('-', '')}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB} ${formatSessionReferenceMention({ sessionId: chief.sessionId, label: 'RefNotes' })}`
    const textA = `@${chief.name} ${markerA}`

    const realDeliver = host.rt.deliver
    const realWriteFile = fsPromises.writeFile
    const atWriterDeliverB = Promise.withResolvers()
    const releaseWriterDeliverB = Promise.withResolvers()
    let armOpeningSaveEio = false
    let openingSaveEioCount = 0
    if (mode === 'same-host-opening-eio') {
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (
          armOpeningSaveEio
          && openingSaveEioCount === 0
          && typeof path === 'string'
          && path.startsWith(join(host.baseDir, 'bot-home') + sep)
          && path.includes('state.json')
        ) {
          openingSaveEioCount += 1
          throw Object.assign(new Error('R23 same-host Round 2 opening save EIO'), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
    } else {
      host.rt.deliver = async function (args) {
        if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
          atWriterDeliverB.resolve()
          await releaseWriterDeliverB.promise
        }
        return realDeliver.call(this, args)
      }
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseWriterDeliverB.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    const relayResultsBefore = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length

    // Enqueue both B (with real session-reference) and A while the room agent is paused in maintenance,
    // then place B in DSH's `next-step` lane while A remains in `next-turn` so DSH's real `claim()`
    // genuinely claims BOTH B and A in one native step under one shared `group_relay` `{ from, anchor }`.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
    const bInboxEntry = agent.inbox.nextTurn.find(m => m?.source?.rpcId === ridB)
    assert.ok(bInboxEntry, 'B must be queued in room agent next-turn inbox')
    assert.equal(agent.inbox.remove(bInboxEntry.id), true)
    agent.inbox.append('next-step', bInboxEntry)
    releaseMaint.resolve()
    await maint
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= relayResultsBefore + 1, 6000, 'shared group_relay result')
    await agent.whenIdle()

    // Verify BOTH B and A (plus B's real session-reference containing refMarker) were claimed in the
    // exact same native step BEFORE the single `group_relay` tool call, with 0 ledger-drained rows.
    const roomEvents = agent.session.snapshotEvents()
    const relayResults = roomEvents.filter(ev => ev.type === 'tool/result')
    assert.equal(relayResults.length, relayResultsBefore + 1, 'B and A must share one group_relay result')
    const sharedResultIdx = roomEvents.indexOf(relayResults.at(-1))
    const idxB = roomEvents.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.kind === 'user' && ev.data?.source?.rpcId === ridB)
    const idxRef = roomEvents.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.kind === 'session-reference' && textOf(ev.data).includes(refMarker))
    const idxA = roomEvents.findIndex(ev => ev.type === 'user/message' && ev.data?.source?.kind === 'user' && ev.data?.source?.rpcId === ridA)
    assert.ok(idxB >= 0 && idxRef > idxB && idxA > idxRef && sharedResultIdx > idxA, 'B, its session-reference, and A must all land before the single shared group_relay result')
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && (r.rpcId === ridA || r.rpcId === ridB)).length, 0, 'neither A nor B may be ledger-drained')

    if (mode === 'same-host-opening-eio') {
      // Wait for Round 1 to finish its own `rt.save()` or arm EIO right as Round 2 starts (`starting: true` for B).
      const realSave = host.rt.save
      host.rt.save = async function (...args) {
        const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
        if (active?.starting === true && active?.userIdentities?.has(`rpc:${ridB}`)) {
          armOpeningSaveEio = true
        }
        return realSave.apply(this, args)
      }
      t.after(() => { host.rt.save = realSave })

      host.holdGate.resolve()
      await settle(() => openingSaveEioCount === 1, 6000, 'Round 2 opening state.json writeFile EIO did not fire')
      // Without any manual retry or new message, the live host must auto-recover B to Writer strictly once WITH refMarker!
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'same-host opening EIO did not auto-recover B')
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = host.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
      const cSid = host.rt.roomOf(room.id).sessions[chief.id]
      const cAgent = host.root.get('agents')?.get(cSid)
      if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
      await host.rt.ledger.flush()

      // Same-ID retry must stay idempotent at 1 input with both markerB and refMarker.
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await delay(300)
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      const wInputsForB = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
      assert.equal(wInputsForB.length, 1, 'same-host opening EIO must deliver B to Writer strictly once')
      assert.equal(copiesOf(textOf(wInputsForB[0].data), markerB), 1, 'Writer input must carry B text')
      assert.equal(copiesOf(textOf(wInputsForB[0].data), refMarker), 1, 'same-host opening EIO recovery must preserve persisted session-reference content')
      const cEv = await witness.rt.readSessionEvidence(cSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(cEv.events), markerA), 1, 'Chief must receive A')
      assert.equal(allCopies(roomInputs(cEv.events), refMarker), 0, 'Round 1 A must NEVER receive B exclusive reference')
      continue
    }

    // Let Round 1 finish normally: it admits A (writing `userIdentities` containing A, NOT B), then
    // starts Round 2 from `laterPosts` for B, which writes B's `session:true` row and pauses at Writer deliver.
    host.holdGate.resolve()
    await Promise.race([atWriterDeliverB.promise, delay(6000).then(() => assert.fail('Round 2 Writer deliver gate not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const cSidWarm = host.rt.roomOf(room.id).sessions[chief.id]
    const cAgentWarm = host.root.get('agents')?.get(cSidWarm)
    if (cAgentWarm) { await cAgentWarm.whenIdle(); assert.equal(await host.root.sessions.flush(cAgentWarm.session), true) }
    await host.rt.ledger.flush()
    await host.rt.save()

    const round1Rec = host.rt.ledger.records(book).find(r => r.event === 'round')
    assert.ok(round1Rec, 'Round 1 must have persisted event:round')
    assert.ok(round1Rec.userIdentities.includes(`rpc:${ridA}`), 'Round 1 must own A')
    assert.ok(!round1Rec.userIdentities.includes(`rpc:${ridB}`), 'Round 1 must NOT own bounced B')
    assert.ok(host.rt.ledger.records(book).some(r => r.event === undefined && r.session === true && r.rpcId === ridB), 'Round 2 must have persisted B session:true row')
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && r.rpcId === ridB).length, 0)

    if (mode === 'crash-and-complete') {
      // Cold boot 1: without any manual retry, B must recover and deliver to Writer strictly once WITH refMarker!
      const diskCut = host.snapshotCrashDisk()
      const cold1 = await createRealDshWebHost(t, { baseDir: diskCut, withSessionReferences: true })
      await cold1.rt.adoptLiveWork({ lazy: true })
      await settle(() => !cold1.rt.roomActive(room.id) && cold1.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'cold1 did not recover B')
      const wSid1 = cold1.rt.roomOf(room.id).sessions[writer.id]
      const wAgent1 = cold1.root.get('agents')?.get(wSid1)
      if (wAgent1) { await wAgent1.whenIdle(); assert.equal(await cold1.root.sessions.flush(wAgent1.session), true) }
      await cold1.rt.ledger.flush()

      const witness1 = await createRealDshWebHost(t, { baseDir: cold1.snapshotCrashDisk(), withSessionReferences: true })
      const wEv1 = await witness1.rt.readSessionEvidence(wSid1, AbortSignal.timeout(5000), { preferPersisted: true })
      const wInputs1 = roomInputs(wEv1.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
      assert.equal(wInputs1.length, 1, 'cold1 must deliver bounced B to Writer once')
      assert.equal(copiesOf(textOf(wInputs1[0].data), markerB), 1, 'cold1 Writer input must carry B text')
      assert.equal(copiesOf(textOf(wInputs1[0].data), refMarker), 1, 'cold1 recovery must preserve persisted session-reference content')
      const cEv1 = await witness1.rt.readSessionEvidence(cSidWarm, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(cEv1.events), markerA), 1, 'Chief must receive A')
      assert.equal(allCopies(roomInputs(cEv1.events), refMarker), 0, 'Round 1 A must NEVER receive B exclusive reference')
      assert.equal((await witness1.postBot('group-search', { roomId: room.id, query: markerB })).body.value.results.length, 1)
      assert.equal((await witness1.postBot('room-chat', { roomId: room.id })).body.value.items.filter(e => e.requestId === ridB).length, 1)

      // Same-ID retry + second cold boot must stay idempotent (still 1 copy with refMarker).
      assert.deepEqual((await cold1.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await delay(300)
      const cold2 = await createRealDshWebHost(t, { baseDir: cold1.snapshotCrashDisk(), withSessionReferences: true })
      await cold2.rt.adoptLiveWork({ lazy: true })
      await delay(400)
      const wEv2 = await cold2.rt.readSessionEvidence(wSid1, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(wEv2.events), markerB), 1, 'same-ID retry + cold2 must keep strictly 1 copy of B')
      assert.equal(allCopies(roomInputs(wEv2.events), refMarker), 1, 'same-ID retry + cold2 must keep strictly 1 copy of refMarker')

      // Completed-both-rounds control: release warm Round 2 so both rounds finish cleanly; cold restart must NOT re-deliver B.
      releaseWriterDeliverB.resolve()
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000)
      const warmWSid = host.rt.roomOf(room.id).sessions[writer.id]
      const warmWAgent = host.root.get('agents')?.get(warmWSid)
      if (warmWAgent) { await warmWAgent.whenIdle(); assert.equal(await host.root.sessions.flush(warmWAgent.session), true) }
      await host.rt.ledger.flush()
      await host.rt.save()
      const round2Rec = host.rt.ledger.records(book).findLast(r => r.event === 'round')
      assert.ok(round2Rec?.userIdentities?.includes(`rpc:${ridB}`), 'completed Round 2 must own B')
      const afterComplete = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      await afterComplete.rt.adoptLiveWork({ lazy: true })
      await delay(400)
      assert.equal(afterComplete.rt.ledger.records(book).filter(r => r.dispatch === 'pending' && r.rpcId === ridB).length, 0)
      const afterEv = await afterComplete.rt.readSessionEvidence(warmWSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(allCopies(roomInputs(afterEv.events), markerB), 1, 'completed Round 2 must not re-deliver B on cold boot')
      assert.equal(allCopies(roomInputs(afterEv.events), refMarker), 1, 'completed Round 2 must retain refMarker once')
    } else {
      // Explicit stop while Round 2 is paused before Writer receives B: must persist independent cancellation for B and never revive.
      const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
      releaseWriterDeliverB.resolve()
      assert.deepEqual((await stopPromise).body, { ok: true, value: true })
      await settle(() => !host.rt.roomActive(room.id), 6000)
      await host.rt.ledger.flush()
      await host.rt.save()
      assert.ok(
        host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridB),
        'explicit stop must persist independent cancellation for B despite Round 1 sharing its anchor',
      )
      const coldStopped = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      await coldStopped.rt.adoptLiveWork({ lazy: true })
      assert.deepEqual((await coldStopped.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
      await delay(400)
      const wSidStopped = coldStopped.rt.roomOf(room.id).sessions[writer.id]
      if (wSidStopped) {
        const wEvStopped = await coldStopped.rt.readSessionEvidence(wSidStopped, AbortSignal.timeout(5000), { preferPersisted: true })
        assert.equal(allCopies(roomInputs(wEvStopped.events), markerB), 0, 'stopped B must not revive on cold boot or same-ID retry')
      }
    }
  }
})

test('PR #3128 R24 P1: reference-bearing recovery round never admits plain C during retry, and segment switch recovers immutable snapshot from eventSession', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Helper: produce a crash snapshot where B (with real session-reference `refMarker`, addressed to Writer)
  // was bounced to Round 2 via a real shared-anchor `group_relay` and paused BEFORE Writer receives B.
  const prepareBouncedRefBCut = async (tag) => {
    const { host, room, agent, chief, writer } = await setupActiveGroupForR6(t, undefined, { withSessionReferences: true })
    const book = `group-${room.id}`
    const oldRoomSid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const refMarker = `r24ref${tag}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: chief.sessionId, requestId: randomUUID(), text: refMarker })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(chief.sessionId)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridA = randomUUID()
    const markerB = `r24b${tag}${randomUUID().replaceAll('-', '')}`
    const markerA = `r24a${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB} ${formatSessionReferenceMention({ sessionId: chief.sessionId, label: 'RefNotes' })}`
    const textA = `@${chief.name} ${markerA}`

    const realDeliver = host.rt.deliver
    const atWriterDeliverB = Promise.withResolvers()
    const releaseWriterDeliverB = Promise.withResolvers()
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterDeliverB.resolve()
        await releaseWriterDeliverB.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    t.after(() => {
      releaseMaint.resolve()
      releaseWriterDeliverB.resolve()
      host.holdGate.resolve()
      host.rt.deliver = realDeliver
    })

    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    const relayResultsBefore = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })).body, { ok: true, value: true })
    const bInboxEntry = agent.inbox.nextTurn.find(m => m?.source?.rpcId === ridB)
    assert.ok(bInboxEntry)
    assert.equal(agent.inbox.remove(bInboxEntry.id), true)
    agent.inbox.append('next-step', bInboxEntry)
    releaseMaint.resolve()
    await maint
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= relayResultsBefore + 1, 6000)
    await agent.whenIdle()

    host.holdGate.resolve()
    await Promise.race([atWriterDeliverB.promise, delay(6000).then(() => assert.fail('Round 2 Writer deliver gate not reached'))])
    assert.equal(await host.root.sessions.flush(agent.session), true)
    await host.rt.ledger.flush()
    await host.rt.save()
    return { host, room, book, oldRoomSid, chief, writer, ridB, markerB, textB, refMarker, releaseWriterDeliverB }
  }

  // Case 1 (R23 P1-1): B (with references) starts recovery round FIRST and pauses while plain C stays pending;
  // automatic recovery retry MUST NOT merge C into B's active reference round (Chief must NEVER see B's refMarker).
  {
    const { host, room, book, chief, writer, ridB, markerB, refMarker, releaseWriterDeliverB } = await prepareBouncedRefBCut('iso')
    const diskCut = host.snapshotCrashDisk()
    releaseWriterDeliverB.resolve()

    const cold = await createRealDshWebHost(t, { baseDir: diskCut, withSessionReferences: true })
    const realColdDeliver = cold.rt.deliver
    const atColdWriterB = Promise.withResolvers()
    const releaseColdWriterB = Promise.withResolvers()
    cold.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atColdWriterB.resolve()
        await releaseColdWriterB.promise
      }
      return realColdDeliver.call(this, args)
    }
    t.after(() => {
      releaseColdWriterB.resolve()
      cold.rt.deliver = realColdDeliver
    })

    // Boot cold host: B reconstructs and opens its isolated reference round, pausing before Writer delivers.
    await cold.rt.adoptLiveWork({ lazy: true })
    await Promise.race([atColdWriterB.promise, delay(6000).then(() => assert.fail('cold B recovery deliver gate not reached'))])

    // Seed plain C (`@Chief`) into ledger as `dispatch: 'pending'` with a higher seq than B, then wait past
    // the automatic retry window (or re-trigger adoptLiveWork) while B's reference round is STILL active!
    const ridC = randomUUID()
    const markerC = `r24ciso${randomUUID().replaceAll('-', '')}`
    const liveRoom = cold.rt.roomOf(room.id)
    liveRoom.seq += 1
    const seqC = liveRoom.seq
    cold.rt.ledger.append(book, {
      seq: seqC,
      who: 'User',
      text: `@${chief.name} ${markerC}`,
      rpcId: ridC,
      messageId: randomUUID(),
      dispatch: 'pending',
      time: Date.now(),
    })
    await cold.rt.ledger.flush()
    // Explicitly invoke public recovery path + allow automatic timer tick while B's round is open.
    await cold.rt.adoptLiveWork({ lazy: true })
    await delay(350)

    // Verify B's active round did NOT absorb C while B was open.
    const activeB = [...cold.rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.ok(activeB?.userIdentities?.has(`rpc:${ridB}`), 'active recovery round must own B')
    assert.ok(!activeB?.userIdentities?.has(`rpc:${ridC}`), 'active reference round for B must NEVER admit plain C')

    // Release B -> B finishes its round, then C runs in its OWN subsequent round.
    releaseColdWriterB.resolve()
    await settle(() => (
      !cold.rt.roomActive(room.id)
      && cold.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === seqC && r.botId === chief.id && r.proof === 'native')
    ), 7000, 'C did not complete in its own round after B')

    for (const bot of [chief, writer]) {
      const mSid = cold.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = cold.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await cold.root.sessions.flush(mAgent.session), true) }
    }
    await cold.rt.ledger.flush()

    const rounds = cold.rt.ledger.records(book).filter(r => r.event === 'round')
    const bRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridB}`))
    const cRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridC}`))
    assert.ok(bRound && cRound && bRound !== cRound, 'B and C must settle in strictly separate rounds')
    assert.ok(!bRound.userIdentities.includes(`rpc:${ridC}`), 'B round must not include C')
    assert.ok(!cRound.userIdentities.includes(`rpc:${ridB}`), 'C round must not include B')

    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsB = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
    const cInputsC = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridC}`) || textOf(ev.data).includes(markerC))
    assert.equal(wInputsB.length, 1, 'Writer must receive B once')
    assert.equal(copiesOf(textOf(wInputsB[0].data), refMarker), 1, 'Writer B input must include full refMarker')
    assert.equal(cInputsC.length, 1, 'Chief must receive C once')
    assert.equal(copiesOf(textOf(cInputsC[0].data), refMarker), 0, 'Chief C input must NEVER receive B reference snapshot')
  }

  // Case 2 (R23 P1-2): Pending B (`hasReferences: true`, `eventSession: oldRoomSid`) survives real `update-room`
  // folder rotation onto a new segment, defers fail-closed while oldRoomSid is unreadable (even though newRoomSid
  // is readable), and once oldRoomSid heals delivers B once with the IMMUTABLE original snapshot (not mutated ref).
  {
    const { host, room, book, oldRoomSid, chief, writer, ridB, markerB, textB, refMarker, releaseWriterDeliverB } = await prepareBouncedRefBCut('seg')
    const cutBeforeReconstruct = host.snapshotCrashDisk()
    releaseWriterDeliverB.resolve()

    // Cold boot 1: reconstruct B's durable `dispatch: 'pending'` row (`hasReferences: true`, `eventSession: oldRoomSid`),
    // pause before Writer receives B, then rotate the room to a new workDir/segment via real `update-room` RPC.
    const cold1 = await createRealDshWebHost(t, { baseDir: cutBeforeReconstruct, withSessionReferences: true })
    const realCold1Deliver = cold1.rt.deliver
    const atCold1WriterB = Promise.withResolvers()
    const releaseCold1WriterB = Promise.withResolvers()
    cold1.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atCold1WriterB.resolve()
        await releaseCold1WriterB.promise
      }
      return realCold1Deliver.call(this, args)
    }
    t.after(() => {
      releaseCold1WriterB.resolve()
      cold1.rt.deliver = realCold1Deliver
    })

    await cold1.rt.adoptLiveWork({ lazy: true })
    await Promise.race([atCold1WriterB.promise, delay(6000).then(() => assert.fail('cold1 B deliver gate not reached'))])
    const pendingB = cold1.rt.ledger.records(book).find(r => r.dispatch === 'pending' && r.rpcId === ridB)
    assert.ok(pendingB?.hasReferences === true && pendingB?.eventSession === oldRoomSid, 'reconstructed B must record hasReferences and old eventSession')

    // Mutate the original referenced session (Chief DM) after snapshot time so we prove recovery does NOT re-read it.
    const mutatedMarker = `r24mutated${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await cold1.postBot('send', { sessionId: chief.sessionId, requestId: randomUUID(), text: mutatedMarker })).body, { ok: true, value: true })
    const { agent: refAgent2 } = await cold1.root.sessionController.resolveAgent(chief.sessionId)
    await refAgent2.whenIdle()
    assert.equal(await cold1.root.sessions.flush(refAgent2.session), true)

    // Rotate the group folder via real `update-room` RPC while B is still undelivered.
    const newWorkDir = mkdtempSync(join(tmpdir(), 'ds-bot-r24-workdir-'))
    tempDirs.push(newWorkDir)
    const updated = await cold1.postBot('update-room', { id: room.id, workDir: newWorkDir })
    assert.equal(updated.body.ok, true, 'update-room must succeed')
    await settle(() => cold1.rt.sessionOfRoom(cold1.rt.roomOf(room.id)) !== oldRoomSid, 5000, 'update-room folder change did not rotate the room to a new segment')
    const newRoomSid = cold1.rt.sessionOfRoom(cold1.rt.roomOf(room.id))
    assert.notEqual(newRoomSid, oldRoomSid, 'update-room folder change must rotate the room to a new segment')
    await cold1.rt.ledger.flush()
    await cold1.rt.save()

    // Snapshot while B is pending in ledger (pointing to oldRoomSid), current room segment is newRoomSid,
    // and Writer has 0 inputs for B.
    const rotatedCut = cold1.snapshotCrashDisk()
    releaseCold1WriterB.resolve()

    // Cold boot 2: fail reads of oldRoomSid transiently (2 attempts) while newRoomSid is readable;
    // verify fail-closed deferral (0 dispatches, 0 Writer inputs), then heal and verify automatic recovery
    // delivers B once with original `refMarker` and 0 `mutatedMarker`.
    const cold2 = await createRealDshWebHost(t, { baseDir: rotatedCut, withSessionReferences: true })
    const realReadEvidence = cold2.rt.readSessionEvidence
    let oldSidFailCount = 0
    cold2.rt.readSessionEvidence = async function (targetSid, signal, opts) {
      if (targetSid === oldRoomSid && oldSidFailCount < 2) {
        oldSidFailCount += 1
        return { status: 'error', error: new Error('R24 transient old segment EIO') }
      }
      return realReadEvidence.call(this, targetSid, signal, opts)
    }
    t.after(() => { cold2.rt.readSessionEvidence = realReadEvidence })

    await cold2.rt.adoptLiveWork({ lazy: true })
    assert.equal(oldSidFailCount >= 1, true, 'cold2 must attempt to read oldRoomSid for B references')
    // While oldRoomSid failed, B must NOT have been dispatched or settled without its reference snapshot.
    assert.equal(
      cold2.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === pendingB.seq && r.botId === writer.id),
      false,
      'unreadable old segment must fail closed without settling B',
    )

    // Wait for automatic retry to heal after 2 transient errors and complete delivery to Writer.
    await settle(() => (
      oldSidFailCount === 2
      && !cold2.rt.roomActive(room.id)
      && cold2.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === pendingB.seq && r.botId === writer.id && r.proof === 'native')
    ), 7000, 'cold2 did not recover B after oldRoomSid healed')

    const wSid2 = cold2.rt.roomOf(room.id).sessions[writer.id]
    const wAgent2 = cold2.root.get('agents')?.get(wSid2)
    if (wAgent2) { await wAgent2.whenIdle(); assert.equal(await cold2.root.sessions.flush(wAgent2.session), true) }
    await cold2.rt.ledger.flush()

    // Same-ID retry must stay idempotent at 1 input with original immutable snapshot.
    assert.deepEqual((await cold2.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await delay(300)

    const witness2 = await createRealDshWebHost(t, { baseDir: cold2.snapshotCrashDisk(), withSessionReferences: true })
    const wEv2 = await witness2.rt.readSessionEvidence(wSid2, AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputs2 = roomInputs(wEv2.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
    assert.equal(wInputs2.length, 1, 'segment-switched cold recovery + same-ID retry must deliver B strictly once')
    assert.equal(copiesOf(textOf(wInputs2[0].data), markerB), 1, 'Writer input must carry B text')
    assert.equal(copiesOf(textOf(wInputs2[0].data), refMarker), 1, 'Writer input must carry immutable original refMarker from oldRoomSid')
    assert.equal(copiesOf(textOf(wInputs2[0].data), mutatedMarker), 0, 'Writer input must NOT re-read mutated reference session')
  }
})

test('PR #3128 R25 P1: inbox drain never pulls plain C into an open reference round, and startRound splits laterPosts at every reference-bearing post during finalizing', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  // Case 1 (R24 P1-1): plain C sent while room agent is in maintenance and reference round B is open
  // must NOT be drained into B's round; Chief must never receive B's reference snapshot.
  {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR25A', role: 'Writer' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefSourceR25A', role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R25DrainIso', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const refB = `r25refb${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refB })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridC = randomUUID()
    const markerB = `r25b${randomUUID().replaceAll('-', '')}`
    const markerC = `r25c${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefB' })}`
    const textC = `@${chief.name} ${markerC}`

    const realDeliver = host.rt.deliver
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterB.resolve()
        await releaseWriterB.promise
      }
      return realDeliver.call(this, args)
    }

    const enteredMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    t.after(() => {
      releaseMaint.resolve()
      releaseWriterB.resolve()
      host.rt.deliver = realDeliver
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B round deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const activeB = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.ok(activeB?.references?.length > 0 && activeB?.userIdentities?.has(`rpc:${ridB}`), 'B reference round must be active')

    // Hold room agent in maintenance, send plain C, and nudge B's active round to exercise `drainRoomInbox`.
    const maint = agent.runMaintenance(() => {
      enteredMaint.resolve()
      return releaseMaint.promise
    })
    await Promise.race([enteredMaint.promise, delay(5000).then(() => assert.fail('maint not entered'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: textC })).body, { ok: true, value: true })
    activeB.nudge?.()
    await delay(250)

    assert.ok(!activeB.userIdentities.has(`rpc:${ridC}`), 'inbox drain must NEVER merge plain C into open reference round B')
    assert.equal(host.rt.ledger.records(book).filter(r => r.dispatch === 'pending' && r.rpcId === ridC).length, 0, 'C must stay out of B round drain')

    releaseMaint.resolve()
    await maint
    await agent.whenIdle()
    releaseWriterB.resolve()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined && host.rt.roomOf(room.id).sessions[writer.id] !== undefined, 7000, 'B and C rounds did not finish')

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const rounds = host.rt.ledger.records(book).filter(r => r.event === 'round')
    const bRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridB}`))
    const cRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridC}`))
    assert.ok(bRound && cRound && bRound !== cRound, 'B and C must settle in strictly separate rounds')

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsB = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridB}`) || textOf(ev.data).includes(markerB))
    const cInputsC = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridC}`) || textOf(ev.data).includes(markerC))
    assert.equal(wInputsB.length, 1, 'Writer must receive B once')
    assert.equal(textOf(wInputsB[0].data).includes(refB), true, 'Writer B input must include refB')
    assert.equal(cInputsC.length, 1, 'Chief must receive C once')
    assert.equal(copiesOf(textOf(cInputsC[0].data), refB), 0, 'Chief C input must NEVER contain B reference snapshot')
    assert.equal(textOf(cInputsC[0].data).includes('Conversations the user referenced in this round:'), false, 'Chief C input must have no reference block')
  }

  // Case 2 (R24 P1-2): during `finalizing` of round B, `laterPosts` already holds reference-bearing D;
  // native `group_relay` for plain C arrives during `finalizing`. `startRound` must split `[D, C]` so
  // D and C settle in separate rounds and Chief never sees D's reference snapshot.
  {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR25B', role: 'Writer' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefSourceR25B', role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R25FinalizingIso', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const refD = `r25refd${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refD })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridC = randomUUID()
    const markerB = `r25fb${randomUUID().replaceAll('-', '')}`
    const markerD = `r25fd${randomUUID().replaceAll('-', '')}`
    const markerC = `r25fc${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefD' })}`
    const textC = `@${chief.name} ${markerC}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    let pausedFinalizing = false
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterB.resolve()
        await releaseWriterB.promise
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
    })

    // Start plain round B and pause at Writer deliver.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    // While B is open, send reference-bearing D via native `group_relay` -> `joinRound` bounces D to `laterPosts`.
    const resultsBeforeD = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= resultsBeforeD + 1, 6000, 'D relay result')
    await agent.whenIdle()

    // Release B so it enters `finalizing` (paused inside `goalDrive`: `roomActive` true, no active `roomProgress`).
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])
    assert.equal(host.rt.roomActive(room.id), true, 'room must be active in finalizing')
    assert.equal([...host.rt.roomProgress.values()].some(r => r.roomId === room.id), false, 'roomProgress must be empty during finalizing')

    // Send plain C via native `group_relay` during `finalizing` -> queued after D in `laterPosts`.
    const resultsBeforeC = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: textC })).body, { ok: true, value: true })
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= resultsBeforeC + 1, 6000, 'C relay result during finalizing')
    await agent.whenIdle()

    // Release `finalizing` -> `startRound` must split `[D, C]` into two strictly separate rounds!
    releaseFinalizingB.resolve()
    await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 7000, 'D and C rounds did not finish')

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const rounds = host.rt.ledger.records(book).filter(r => r.event === 'round')
    const dRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridD}`))
    const cRound = rounds.find(r => r.userIdentities?.includes(`rpc:${ridC}`))
    assert.ok(dRound && cRound && dRound !== cRound, 'D and C must settle in strictly separate rounds after finalizing')
    assert.ok(!dRound.userIdentities.includes(`rpc:${ridC}`), 'D round must not include C')
    assert.ok(!cRound.userIdentities.includes(`rpc:${ridD}`), 'C round must not include D')

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
    const cInputsC = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridC}`) || textOf(ev.data).includes(markerC))
    assert.equal(wInputsD.length, 1, 'Writer must receive D once')
    assert.equal(textOf(wInputsD[0].data).includes(refD), true, 'Writer D input must include refD')
    assert.equal(cInputsC.length, 1, 'Chief must receive C once')
    assert.equal(copiesOf(textOf(cInputsC[0].data), refD), 0, 'Chief C input must NEVER contain D reference snapshot')
    assert.equal(textOf(cInputsC[0].data).includes('Conversations the user referenced in this round:'), false, 'Chief C input must have no reference block')
  }
})

test('PR #3128 R26/R27 P1: splitRoundBatch opening state.json EIO on non-user Bot call P preserves strict D -> E -> Q FIFO order live without restart, with real route.to calls and stop', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['no-eio-control', 'live-recover-eio', 'stop-after-fail']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR26', role: 'Writer' })).body.value
    const refSourceD = (await host.postBot('create-bot', { name: 'RefSourceR26D', role: 'Source' })).body.value
    const refSourceE = (await host.postBot('create-bot', { name: 'RefSourceR26E', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSidD = stateBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = stateBots.find(b => b.id === refSourceE.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R26SplitFifo', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refD = `r26refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r26refe${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
      assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(refAgent.session), true)
    }

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const markerB = `r26b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r26p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r26d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r26e${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ = `r26q${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${writer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    let pausedFinalizing = false
    let armPrefixEio = false
    let prefixEioCount = 0
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.text.includes(markerB)) {
          atWriterB.resolve()
          await releaseWriterB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerP)) deliveryOrder.push('P')
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
        if (args.toId === writer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === chief.id && currentSection.includes(markerQ)) deliveryOrder.push('Q')
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    if (mode !== 'no-eio-control') {
      host.rt.save = async function (...args) {
        const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
        if (pausedFinalizing && active?.starting === true && active?.hasReferences !== true && active?.userIdentities?.size === 0) {
          armPrefixEio = true
        }
        return realSave.apply(this, args)
      }
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (
          armPrefixEio
          && prefixEioCount === 0
          && typeof path === 'string'
          && path.startsWith(join(host.baseDir, 'bot-home') + sep)
          && path.includes('state.json')
        ) {
          prefixEioCount += 1
          throw Object.assign(new Error('R26 split prefix opening state.json EIO'), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
    }
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    // Start round B, pause at Writer deliver, then release into `finalizing` (paused at `goalDrive`).
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    // During `finalizing`, enqueue `[Bot call P (to Writer), Ref D (to Writer), Ref E (to Writer), Bot call Q (to Chief)]`
    // using real `route: { kind: 'call', to: [...] }` and real `send` + native `group_relay`.
    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(
      () => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }),
      'P relay result',
    )
    await waitRelay(
      async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }),
      'D relay result',
    )
    await waitRelay(
      async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }),
      'E relay result',
    )
    await waitRelay(
      () => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } }),
      'Q relay result',
    )
    assert.equal(await host.root.sessions.flush(agent.session), true)
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === undefined && r.session !== true && (r.rpcId === ridD || r.rpcId === ridE)).length, 0)

    if (mode === 'stop-after-fail') {
      releaseFinalizingB.resolve()
      await settle(() => prefixEioCount === 1, 5000, 'prefix opening EIO did not fire')
      assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
      await delay(500)
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
      await delay(400)
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = host.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(wEv.events).filter(ev => textOf(ev.data).includes(markerD) || textOf(ev.data).includes(markerE)).length, 0, 'stopped split suffixes D/E must not revive')
      continue
    }

    releaseFinalizingB.resolve()
    if (mode === 'live-recover-eio') {
      await settle(() => prefixEioCount === 1, 5000, 'prefix opening EIO did not fire')
    }
    await settle(() => (
      !host.rt.roomActive(room.id)
      && host.rt.roomOf(room.id).sessions[chief.id] !== undefined
      && deliveryOrder.includes('D')
      && deliveryOrder.includes('E')
      && deliveryOrder.includes('Q')
    ), 9000, `${mode}: D, E, Q did not all complete (seen=${deliveryOrder.join(',')})`)

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    // Verify exact FIFO delivery order and persisted round order!
    if (mode === 'no-eio-control') {
      assert.deepEqual(deliveryOrder, ['P', 'D', 'E', 'Q'], 'no-eio control must wake P and follow P -> D -> E -> Q')
    } else {
      assert.deepEqual(deliveryOrder, ['D', 'E', 'Q'], 'live recovery after P opening EIO must preserve strict D -> E -> Q FIFO order')
    }
    const rounds = host.rt.ledger.records(book).filter(r => r.event === 'round')
    const idxRoundD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
    const idxRoundE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
    const idxRoundQ = rounds.findIndex((r, i) => i > idxRoundD && !r.userIdentities?.includes(`rpc:${ridD}`) && !r.userIdentities?.includes(`rpc:${ridE}`))
    assert.ok(idxRoundD >= 0 && idxRoundE > idxRoundD && idxRoundQ > idxRoundE, `${mode}: persisted rounds must order D < E < Q (${idxRoundD}, ${idxRoundE}, ${idxRoundQ})`)

    // Same-ID retries must remain idempotent.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
    await delay(300)

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wInputsD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
    const wInputsE = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
    const cInputsQ = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ))
    assert.equal(wInputsD.length, 1, `${mode}: Writer must receive D strictly once`)
    assert.equal(copiesOf(textOf(wInputsD[0].data), markerD), 1)
    assert.equal(textOf(wInputsD[0].data).includes(refD), true, `${mode}: Writer D input must preserve refD`)
    assert.equal(textOf(wInputsD[0].data).includes(refE), false, `${mode}: Writer D input must not contain refE`)
    assert.equal(wInputsE.length, 1, `${mode}: Writer must receive E strictly once`)
    assert.equal(copiesOf(textOf(wInputsE[0].data), markerE), 1)
    assert.equal(textOf(wInputsE[0].data).includes(refE), true, `${mode}: Writer E input must preserve refE`)
    assert.equal(textOf(wInputsE[0].data).includes(refD), false, `${mode}: Writer E input must not contain refD`)
    assert.equal(cInputsQ.length, 1, `${mode}: Chief must receive Q strictly once`)
    assert.equal(textOf(cInputsQ[0].data).includes(refD), false, `${mode}: Chief Q must not contain refD`)
    assert.equal(textOf(cInputsQ[0].data).includes(refE), false, `${mode}: Chief Q must not contain refE`)
    assert.equal(textOf(cInputsQ[0].data).includes('Conversations the user referenced in this round:'), false, `${mode}: Chief Q must have no reference block`)
  }
})

test('PR #3128 R28 P1: consecutive opening state.json EIOs preserve bound laterPosts FIFO across [P,D,E,F,Q], [P,D,Q1,E,Q2], concurrent joinRound during P opening EIO, and explicit stop', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['p-and-e-eio', 'interleaved-p-and-d-eio', 'join-during-p-eio', 'stop-after-e-eio']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR28', role: 'Writer' })).body.value
    const refSourceD = (await host.postBot('create-bot', { name: 'RefSourceR28D', role: 'Source' })).body.value
    const refSourceE = (await host.postBot('create-bot', { name: 'RefSourceR28E', role: 'Source' })).body.value
    const refSourceF = (await host.postBot('create-bot', { name: 'RefSourceR28F', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSidD = stateBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = stateBots.find(b => b.id === refSourceE.id).sessionId
    const refSidF = stateBots.find(b => b.id === refSourceF.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R28MultiEioFifo', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refD = `r28refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r28refe${tag}${randomUUID().replaceAll('-', '')}`
    const refF = `r28reff${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE], [refSidF, refF]]) {
      assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(refAgent.session), true)
    }

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const ridF = randomUUID()
    const markerB = `r28b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r28p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r28d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r28e${tag}${randomUUID().replaceAll('-', '')}`
    const markerF = `r28f${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ = `r28q${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r28q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r28q2${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${writer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`
    const textF = `@${writer.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSidF, label: 'RefF' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    const atOpeningP = Promise.withResolvers()
    const releaseOpeningP = Promise.withResolvers()
    let pausedFinalizing = false
    let pausedOpeningP = false
    let armedTag = null
    const eioFired = new Set()
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.text.includes(markerB)) {
          atWriterB.resolve()
          await releaseWriterB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerP)) deliveryOrder.push('P')
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
        if (args.toId === writer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === writer.id && currentSection.includes(markerF)) deliveryOrder.push('F')
        if (args.toId === chief.id && currentSection.includes(markerQ)) deliveryOrder.push('Q')
        if (args.toId === chief.id && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
        if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      if (pausedFinalizing && active?.starting === true) {
        if (active.hasReferences !== true && active.userIdentities?.size === 0 && !eioFired.has('P')) {
          if (mode === 'join-during-p-eio' && !pausedOpeningP) {
            pausedOpeningP = true
            atOpeningP.resolve()
            await releaseOpeningP.promise
          }
          armedTag = 'P'
        } else if ((mode === 'p-and-e-eio' || mode === 'stop-after-e-eio') && active.userIdentities?.has(`rpc:${ridE}`) && !eioFired.has('E')) {
          armedTag = 'E'
        } else if (mode === 'interleaved-p-and-d-eio' && active.userIdentities?.has(`rpc:${ridD}`) && !eioFired.has('D')) {
          armedTag = 'D'
        }
      }
      try {
        return await realSave.apply(this, args)
      } finally {
        armedTag = null
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedTag !== null
        && !eioFired.has(armedTag)
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        eioFired.add(armedTag)
        throw Object.assign(new Error(`R28 opening state.json EIO (${armedTag})`), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      releaseOpeningP.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    // Start round B, pause at Writer deliver, then release into `finalizing` (paused at `goalDrive`).
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }

    if (mode === 'p-and-e-eio' || mode === 'stop-after-e-eio') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true }), 'F relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q relay')
      assert.equal(await host.root.sessions.flush(agent.session), true)
    } else if (mode === 'interleaved-p-and-d-eio') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q1 relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
      assert.equal(await host.root.sessions.flush(agent.session), true)
    } else {
      // `join-during-p-eio`: `[P, D, E]` sit in `laterPosts` during B finalizing; once P enters
      // opening `rt.save()`, a new Bot call `Q` arrives via `group_relay -> joinRound` and awaits
      // `P.ready`. When P throws EIO, `joinRound` must prepend `laterPosts` (`[D, E]`) before `Q`
      // so actual delivery & persisted rounds stay strictly `D -> E -> Q`.
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      assert.equal(await host.root.sessions.flush(agent.session), true)
      releaseFinalizingB.resolve()
      await Promise.race([atOpeningP.promise, delay(6000).then(() => assert.fail('P opening save gate not reached'))])
      const toolCallsBeforeQ = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/call').length
      const lateQPromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/call').length >= toolCallsBeforeQ + 1, 6000, 'Q group_relay tool/call')
      await delay(50)
      releaseOpeningP.resolve()
      await lateQPromise
    }

    if (mode !== 'join-during-p-eio') releaseFinalizingB.resolve()

    if (mode === 'stop-after-e-eio') {
      await settle(() => eioFired.has('P') && eioFired.has('E'), 9000, 'P and E opening EIOs did not fire')
      assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
      await delay(500)
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
      await delay(400)
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = host.root.get('agents')?.get(wSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(wEv.events).filter(ev => textOf(ev.data).includes(markerE) || textOf(ev.data).includes(markerF)).length, 0, 'stopped E/F must not revive after E opening EIO')
      continue
    }

    if (mode === 'p-and-e-eio') {
      await settle(() => (
        eioFired.has('P') && eioFired.has('E')
        && !host.rt.roomActive(room.id)
        && deliveryOrder.includes('D') && deliveryOrder.includes('E') && deliveryOrder.includes('F') && deliveryOrder.includes('Q')
      ), 12000, `p-and-e-eio did not finish (eio=${[...eioFired].join(',')}, seen=${deliveryOrder.join(',')})`)
    } else if (mode === 'interleaved-p-and-d-eio') {
      await settle(() => (
        eioFired.has('P') && eioFired.has('D')
        && !host.rt.roomActive(room.id)
        && deliveryOrder.includes('D') && deliveryOrder.includes('Q1') && deliveryOrder.includes('E') && deliveryOrder.includes('Q2')
      ), 12000, `interleaved-p-and-d-eio did not finish (eio=${[...eioFired].join(',')}, seen=${deliveryOrder.join(',')})`)
    } else {
      await settle(() => (
        eioFired.has('P')
        && !host.rt.roomActive(room.id)
        && deliveryOrder.includes('D') && deliveryOrder.includes('E') && deliveryOrder.includes('Q')
      ), 12000, `join-during-p-eio did not finish (eio=${[...eioFired].join(',')}, seen=${deliveryOrder.join(',')})`)
    }

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const records = host.rt.ledger.records(book)
    const rounds = records.filter(r => r.event === 'round')
    const roundForMarker = (marker) => {
      const line = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(marker))
      assert.ok(line !== undefined, `${mode}: ledger line for ${marker} missing`)
      return rounds.findIndex(r => r.from <= line.seq && r.to >= line.seq && !(r.userIdentities?.length > 0))
    }

    if (mode === 'p-and-e-eio') {
      assert.deepEqual(deliveryOrder, ['D', 'E', 'F', 'Q'], 'P+E opening EIO must keep strict D -> E -> F -> Q order')
      const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
      const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
      const idxF = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridF}`))
      const idxQ = roundForMarker(markerQ)
      assert.ok(idxD >= 0 && idxE > idxD && idxF > idxE && idxQ > idxF, `p-and-e-eio: persisted rounds must order D < E < F < Q (${idxD}, ${idxE}, ${idxF}, ${idxQ})`)

      for (const [rid, text] of [[ridD, textD], [ridE, textE], [ridF, textF]]) {
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      }
      await delay(300)

      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      for (const [label, rid, marker, ownRef, otherRefs] of [
        ['D', ridD, markerD, refD, [refE, refF]],
        ['E', ridE, markerE, refE, [refD, refF]],
        ['F', ridF, markerF, refF, [refD, refE]],
      ]) {
        const inputs = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${rid}`) || textOf(ev.data).includes(marker))
        assert.equal(inputs.length, 1, `p-and-e-eio: Writer must receive ${label} strictly once`)
        assert.equal(copiesOf(textOf(inputs[0].data), marker), 1)
        assert.equal(textOf(inputs[0].data).includes(ownRef), true, `p-and-e-eio: Writer ${label} must preserve ${ownRef}`)
        for (const other of otherRefs) assert.equal(textOf(inputs[0].data).includes(other), false, `p-and-e-eio: Writer ${label} must isolate ${other}`)
      }
      const cInputsQ = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ))
      assert.equal(cInputsQ.length, 1)
      assert.equal(textOf(cInputsQ[0].data).includes('Conversations the user referenced in this round:'), false)
    } else if (mode === 'interleaved-p-and-d-eio') {
      assert.deepEqual(deliveryOrder, ['D', 'Q1', 'E', 'Q2'], 'P+D opening EIO must keep strict D -> Q1 -> E -> Q2 order')
      const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
      const idxQ1 = roundForMarker(markerQ1)
      const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
      const idxQ2 = roundForMarker(markerQ2)
      assert.ok(idxD >= 0 && idxQ1 > idxD && idxE > idxQ1 && idxQ2 > idxE, `interleaved-p-and-d-eio: persisted rounds must order D < Q1 < E < Q2 (${idxD}, ${idxQ1}, ${idxE}, ${idxQ2})`)

      for (const [rid, text] of [[ridD, textD], [ridE, textE]]) {
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      }
      await delay(300)

      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
      const wE = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
      assert.equal(wD.length, 1)
      assert.equal(textOf(wD[0].data).includes(refD), true)
      assert.equal(textOf(wD[0].data).includes(refE), false)
      assert.equal(wE.length, 1)
      assert.equal(textOf(wE[0].data).includes(refE), true)
      assert.equal(textOf(wE[0].data).includes(refD), false)
      const cQ1 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ1))
      const cQ2 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2))
      assert.equal(cQ1.length, 1, 'Chief must receive Q1 in its own persisted input')
      assert.equal(cQ2.length, 1, 'Chief must receive Q2 in its own persisted input')
      assert.notEqual(cQ1[0], cQ2[0], 'Q1 and Q2 must not merge into the same Chief input')
      assert.equal(textOf(cQ1[0].data).includes(markerQ2), false)
      assert.equal(textOf(cQ2[0].data).includes(markerQ1), false)
      assert.equal(textOf(cQ1[0].data).includes('Conversations the user referenced in this round:'), false)
      assert.equal(textOf(cQ2[0].data).includes('Conversations the user referenced in this round:'), false)
    } else {
      assert.deepEqual(deliveryOrder, ['D', 'E', 'Q'], 'joinRound during P opening EIO must prepend laterPosts [D, E] before Q')
      const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
      const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
      const idxQ = roundForMarker(markerQ)
      assert.ok(idxD >= 0 && idxE > idxD && idxQ > idxE, `join-during-p-eio: persisted rounds must order D < E < Q (${idxD}, ${idxE}, ${idxQ})`)

      for (const [rid, text] of [[ridD, textD], [ridE, textE]]) {
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text })).body, { ok: true, value: true })
      }
      await delay(300)

      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
      const wE = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
      assert.equal(wD.length, 1)
      assert.equal(textOf(wD[0].data).includes(refD), true)
      assert.equal(textOf(wD[0].data).includes(refE), false)
      assert.equal(wE.length, 1)
      assert.equal(textOf(wE[0].data).includes(refE), true)
      assert.equal(textOf(wE[0].data).includes(refD), false)
      const cQ = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ))
      assert.equal(cQ.length, 1)
      assert.equal(textOf(cQ[0].data).includes('Conversations the user referenced in this round:'), false)
    }
  }
})

test('PR #3128 R29 P1-1: temporarily unready head D (appendFile EIO or timed cold receipt read error) preserves strict D -> Q1 -> E -> Q2 FIFO without E jumping ahead or merging Q1+Q2', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const copiesOf = (text, needle) => String(text).split(needle).length - 1
  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['d-append-eio', 'd-cold-receipt-unreadable-timed']) {
    const seedHost = await createRealDshWebHost(t, { withSessionReferences: true })
    const seedRoster = (await seedHost.postBot('state', {})).body.value
    const chief = seedRoster.bots.find(bot => bot.id === seedRoster.mainBotId)
    const writer = (await seedHost.postBot('create-bot', { name: 'WriterR29', role: 'Writer' })).body.value
    const reviewer = (await seedHost.postBot('create-bot', { name: 'ReviewerR29', role: 'Reviewer' })).body.value
    const refSourceD = (await seedHost.postBot('create-bot', { name: 'RefSourceR29D', role: 'Source' })).body.value
    const refSourceE = (await seedHost.postBot('create-bot', { name: 'RefSourceR29E', role: 'Source' })).body.value
    const seedBots = (await seedHost.postBot('state', {})).body.value.bots
    const refSidD = seedBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = seedBots.find(b => b.id === refSourceE.id).sessionId
    const room = (await seedHost.postBot('create-room', { name: 'R29HeadBlockedFifo', members: [chief.id, writer.id, reviewer.id] })).body.value
    const tag = mode.replaceAll('-', '')
    const refD = `r29refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r29refe${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
      assert.deepEqual((await seedHost.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await seedHost.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await seedHost.root.sessions.flush(refAgent.session), true)
    }

    let host = seedHost
    let coldWriterSid
    if (mode === 'd-cold-receipt-unreadable-timed') {
      // Establish a real persisted Writer group session on disk, then restart into a cold host
      // so Writer's member session is genuinely cold when reconciliation inspects it.
      const warmMarker = `r29warm${randomUUID().replaceAll('-', '')}`
      assert.deepEqual((await seedHost.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${warmMarker}` })).body, { ok: true, value: true })
      await settle(() => !seedHost.rt.roomActive(room.id) && seedHost.rt.roomOf(room.id).sessions[writer.id] !== undefined, 6000, 'warm writer round')
      coldWriterSid = seedHost.rt.roomOf(room.id).sessions[writer.id]
      const wAgent = seedHost.root.get('agents')?.get(coldWriterSid)
      if (wAgent) { await wAgent.whenIdle(); assert.equal(await seedHost.root.sessions.flush(wAgent.session), true) }
      const rAgent = seedHost.root.get('agents')?.get(seedHost.rt.sessionOfRoom(seedHost.rt.roomOf(room.id)))
      if (rAgent) { await rAgent.whenIdle(); assert.equal(await seedHost.root.sessions.flush(rAgent.session), true) }
      await seedHost.rt.ledger.flush()
      host = await createRealDshWebHost(t, { baseDir: seedHost.snapshotCrashDisk(), withSessionReferences: true })
      assert.equal(host.root.get('agents')?.get(coldWriterSid), undefined, 'Writer session must be cold after restart')
    }

    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`
    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const markerB = `r29b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r29p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r29d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r29e${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r29q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r29q2${tag}${randomUUID().replaceAll('-', '')}`
    // Target Chief in round B so Writer stays cold in `d-cold-receipt-unreadable-timed`.
    const textB = `@${chief.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${reviewer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const realAppendFile = fsPromises.appendFile
    const realReadEvidence = host.rt.readSessionEvidence
    const realQueryStatus = host.rt.queryDeliveryStatus
    const atChiefB = Promise.withResolvers()
    const releaseChiefB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    let pausedFinalizing = false
    let armedPDepth = 0
    let pEioCount = 0
    let dAppendEioCount = 0
    let readFaultActive = false
    let readFaultTimer = null
    let readFaultHits = 0
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === chief.id && args.text.includes(markerB)) {
          atChiefB.resolve()
          await releaseChiefB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerP)) deliveryOrder.push('P')
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
        if (args.toId === reviewer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === chief.id && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
        if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      const armHere = pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && pEioCount === 0
      if (armHere) armedPDepth += 1
      try {
        return await realSave.apply(this, args)
      } finally {
        if (armHere) armedPDepth -= 1
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedPDepth > 0
        && pEioCount === 0
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        pEioCount += 1
        if (mode === 'd-cold-receipt-unreadable-timed') {
          readFaultActive = true
          readFaultTimer = setTimeout(() => { readFaultActive = false }, 350)
        }
        throw Object.assign(new Error('R29 opening state.json EIO (P)'), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    if (mode === 'd-append-eio') {
      fsPromises.appendFile = async function (path, data, ...rest) {
        if (
          pEioCount === 1
          && dAppendEioCount === 0
          && typeof path === 'string'
          && path.startsWith(join(host.baseDir, 'bot-home') + sep)
          && path.includes(book)
          && typeof data === 'string'
          && data.includes(ridD)
          && data.includes('"dispatch":"pending"')
        ) {
          dAppendEioCount += 1
          throw Object.assign(new Error('R29 D pending reconstruction appendFile EIO'), { code: 'EIO' })
        }
        return realAppendFile.call(this, path, data, ...rest)
      }
    } else {
      const ioErr = Object.assign(new Error('R29 transient cold writer receipt EIO'), { code: 'EIO' })
      host.rt.readSessionEvidence = async (targetSid, ...rest) => {
        if (readFaultActive && targetSid === coldWriterSid) {
          readFaultHits += 1
          return { status: 'error', error: ioErr }
        }
        return realReadEvidence(targetSid, ...rest)
      }
      host.rt.queryDeliveryStatus = async (targetSid, ...rest) => {
        if (readFaultActive && targetSid === coldWriterSid) {
          readFaultHits += 1
          throw ioErr
        }
        return realQueryStatus(targetSid, ...rest)
      }
    }
    syncBuiltinESMExports()
    t.after(() => {
      if (readFaultTimer !== null) clearTimeout(readFaultTimer)
      releaseChiefB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      host.rt.readSessionEvidence = realReadEvidence
      host.rt.queryDeliveryStatus = realQueryStatus
      fsPromises.writeFile = realWriteFile
      fsPromises.appendFile = realAppendFile
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atChiefB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseChiefB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q1 relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
    assert.equal(await host.root.sessions.flush(agent.session), true)

    releaseFinalizingB.resolve()
    await settle(() => (
      pEioCount === 1
      && (mode === 'd-append-eio' ? dAppendEioCount === 1 : readFaultHits > 0 && !readFaultActive)
      && !host.rt.roomActive(room.id)
      && deliveryOrder.includes('D')
      && deliveryOrder.includes('Q1')
      && deliveryOrder.includes('E')
      && deliveryOrder.includes('Q2')
    ), 15000, `${mode}: automatic recovery did not complete (pEio=${pEioCount}, dEio=${dAppendEioCount}, readHits=${readFaultHits}, seen=${deliveryOrder.join(',')})`)

    for (const bot of [chief, writer, reviewer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    assert.deepEqual(deliveryOrder, ['D', 'Q1', 'E', 'Q2'], `${mode}: must preserve strict D -> Q1 -> E -> Q2 delivery order`)
    const records = host.rt.ledger.records(book)
    const rounds = records.filter(r => r.event === 'round')
    const roundForMarker = (marker) => {
      const line = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(marker))
      assert.ok(line !== undefined, `${mode}: ledger line for ${marker} missing`)
      return rounds.findIndex(r => r.from <= line.seq && r.to >= line.seq && !(r.userIdentities?.length > 0))
    }
    const idxD = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
    const idxQ1 = roundForMarker(markerQ1)
    const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
    const idxQ2 = roundForMarker(markerQ2)
    assert.ok(idxD >= 0 && idxQ1 > idxD && idxE > idxQ1 && idxQ2 > idxE, `${mode}: persisted rounds must order D < Q1 < E < Q2 (${idxD}, ${idxQ1}, ${idxE}, ${idxQ2})`)

    // Same-ID retries remain idempotent.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
    await delay(300)

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const rEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[reviewer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) || textOf(ev.data).includes(markerD))
    const rE = roomInputs(rEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`) || textOf(ev.data).includes(markerE))
    assert.equal(wD.length, 1, `${mode}: Writer must receive D once`)
    assert.equal(copiesOf(textOf(wD[0].data), markerD), 1)
    assert.equal(textOf(wD[0].data).includes(refD), true)
    assert.equal(textOf(wD[0].data).includes(refE), false)
    assert.equal(rE.length, 1, `${mode}: Reviewer must receive E once`)
    assert.equal(copiesOf(textOf(rE[0].data), markerE), 1)
    assert.equal(textOf(rE[0].data).includes(refE), true)
    assert.equal(textOf(rE[0].data).includes(refD), false)
    const cQ1 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ1))
    const cQ2 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2))
    assert.equal(cQ1.length, 1, `${mode}: Chief must receive Q1 in its own persisted input`)
    assert.equal(cQ2.length, 1, `${mode}: Chief must receive Q2 in its own persisted input`)
    assert.notEqual(cQ1[0], cQ2[0], `${mode}: Q1 and Q2 must not merge into the same Chief input`)
    assert.equal(textOf(cQ1[0].data).includes(markerQ2), false)
    assert.equal(textOf(cQ2[0].data).includes(markerQ1), false)
    assert.equal(textOf(cQ1[0].data).includes('Conversations the user referenced in this round:'), false)
    assert.equal(textOf(cQ2[0].data).includes('Conversations the user referenced in this round:'), false)
  }
})

test('PR #3128 R29 P1-2: stop-room-work cancels a dequeued Bot call waiting in joinRound on a starting round even when the opening save then fails with EIO, while post-stop work still runs', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const host = await createRealDshWebHost(t, { withSessionReferences: true })
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR29Stop', role: 'Writer' })).body.value
  const refSourceD = (await host.postBot('create-bot', { name: 'RefSourceR29StopD', role: 'Source' })).body.value
  const refSourceE = (await host.postBot('create-bot', { name: 'RefSourceR29StopE', role: 'Source' })).body.value
  const stateBots = (await host.postBot('state', {})).body.value.bots
  const refSidD = stateBots.find(b => b.id === refSourceD.id).sessionId
  const refSidE = stateBots.find(b => b.id === refSourceE.id).sessionId
  const room = (await host.postBot('create-room', { name: 'R29StopInflightBot', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const refD = `r29stoprefd${randomUUID().replaceAll('-', '')}`
  const refE = `r29stoprefe${randomUUID().replaceAll('-', '')}`
  for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
    assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)
  }

  const ridB = randomUUID()
  const ridD = randomUUID()
  const ridE = randomUUID()
  const markerB = `r29sb${randomUUID().replaceAll('-', '')}`
  const markerP = `r29sp${randomUUID().replaceAll('-', '')}`
  const markerD = `r29sd${randomUUID().replaceAll('-', '')}`
  const markerE = `r29se${randomUUID().replaceAll('-', '')}`
  const markerQ = `r29sq${randomUUID().replaceAll('-', '')}`
  const markerPostStop = `r29spost${randomUUID().replaceAll('-', '')}`
  const textB = `@${writer.name} ${markerB}`
  const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
  const textE = `@${writer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

  const realDeliver = host.rt.deliver
  const realGoalDrive = host.rt.goalDrive
  const realSave = host.rt.save
  const realWriteFile = fsPromises.writeFile
  const atWriterB = Promise.withResolvers()
  const releaseWriterB = Promise.withResolvers()
  const atFinalizingB = Promise.withResolvers()
  const releaseFinalizingB = Promise.withResolvers()
  const atOpeningP = Promise.withResolvers()
  const releaseOpeningP = Promise.withResolvers()
  let pausedFinalizing = false
  let pausedOpeningP = false
  let armedPDepth = 0
  let pEioCount = 0

  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
      atWriterB.resolve()
      await releaseWriterB.promise
    }
    return realDeliver.call(this, args)
  }
  host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
    if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
      pausedFinalizing = true
      atFinalizingB.resolve()
      await releaseFinalizingB.promise
    }
    return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
  }
  host.rt.save = async function (...args) {
    const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
    let armHere = false
    if (pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && !pausedOpeningP) {
      pausedOpeningP = true
      atOpeningP.resolve()
      await releaseOpeningP.promise
      armHere = true
      armedPDepth += 1
    }
    try {
      return await realSave.apply(this, args)
    } finally {
      if (armHere) armedPDepth -= 1
    }
  }
  fsPromises.writeFile = async function (path, data, ...rest) {
    if (
      armedPDepth > 0
      && pEioCount === 0
      && typeof path === 'string'
      && path.startsWith(join(host.baseDir, 'bot-home') + sep)
      && path.includes('state.json')
    ) {
      pEioCount += 1
      throw Object.assign(new Error('R29 opening state.json EIO (P)'), { code: 'EIO' })
    }
    return realWriteFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseWriterB.resolve()
    releaseFinalizingB.resolve()
    releaseOpeningP.resolve()
    host.rt.deliver = realDeliver
    host.rt.goalDrive = realGoalDrive
    host.rt.save = realSave
    fsPromises.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
  await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  releaseWriterB.resolve()
  await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

  const waitRelay = async (fn, label) => {
    const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    await fn()
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
    await agent.whenIdle()
  }
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
  assert.equal(await host.root.sessions.flush(agent.session), true)

  releaseFinalizingB.resolve()
  await Promise.race([atOpeningP.promise, delay(6000).then(() => assert.fail('P opening save gate not reached'))])

  // Dispatch Bot call Q while P is still paused in opening save; wait until Q's group_relay writes
  // its anchor and drains roomInbox (so Q is waiting inside joinRound on P.ready, tool/result not yet written).
  const anchorsBeforeQ = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
  const toolResultsBeforeQ = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
  const lateQPromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
  await settle(() => (
    host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsBeforeQ + 1
    && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0
  ), 6000, 'Q group_relay anchor written and roomInbox drained')
  assert.equal(agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length, toolResultsBeforeQ, 'Q group_relay must still be awaiting P.ready')

  // Stop the entire room BEFORE releasing P's opening save.
  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  const cancelledAfterStop = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true)
  assert.ok(cancelledAfterStop.some(r => r.rpcId === ridD), 'D cancellation must be persisted after stop')
  assert.ok(cancelledAfterStop.some(r => r.rpcId === ridE), 'E cancellation must be persisted after stop')

  // Now release P so its opening save throws EIO; Q must NOT open a round or deliver to Chief!
  releaseOpeningP.resolve()
  await lateQPromise
  await settle(() => pEioCount === 1 && !host.rt.roomActive(room.id), 6000, 'P opening EIO settle')
  await delay(500)
  await host.rt.ledger.flush()

  const chiefSidBeforeNew = host.rt.roomOf(room.id).sessions[chief.id]
  if (chiefSidBeforeNew !== undefined) {
    const cAgent = host.root.get('agents')?.get(chiefSidBeforeNew)
    if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
    const cEv = await host.rt.readSessionEvidence(chiefSidBeforeNew, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ)).length, 0, 'stopped in-flight Bot call Q must not deliver to Chief')
  }
  const roundsAfterStop = host.rt.ledger.records(book).filter(r => r.event === 'round')
  assert.equal(roundsAfterStop.length, 1, 'only round B should have completed on disk after stop')

  // Cold restart + same-ID retries for D/E still yield 0 deliveries.
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
  assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
  await delay(400)
  const wEvCold = await cold.rt.readSessionEvidence(cold.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(roomInputs(wEvCold.events).filter(ev => textOf(ev.data).includes(markerD) || textOf(ev.data).includes(markerE)).length, 0, 'stopped D/E must not revive on cold same-ID retry')

  // An independent fresh request AFTER stop must still run normally.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerPostStop}` })).body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 6000, 'post-stop fresh request')
  const cSidAfter = host.rt.roomOf(room.id).sessions[chief.id]
  const cAgentAfter = host.root.get('agents')?.get(cSidAfter)
  if (cAgentAfter) { await cAgentAfter.whenIdle(); assert.equal(await host.root.sessions.flush(cAgentAfter.session), true) }
  const cEvAfter = await host.rt.readSessionEvidence(cSidAfter, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(roomInputs(cEvAfter.events).filter(ev => textOf(ev.data).includes(markerPostStop)).length, 1, 'fresh post-stop request must execute normally')
  assert.equal(roomInputs(cEvAfter.events).filter(ev => textOf(ev.data).includes(markerQ)).length, 0, 'stopped Q must still remain absent after fresh post-stop request')
})

test('PR #3128 R30 P1-1: partial delivery of multi-target head D holds laterPosts until remaining unreadable target finishes so same member persists D before Q1', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const seedHost = await createRealDshWebHost(t, { withSessionReferences: true })
  const seedRoster = (await seedHost.postBot('state', {})).body.value
  const chief = seedRoster.bots.find(bot => bot.id === seedRoster.mainBotId)
  const writer = (await seedHost.postBot('create-bot', { name: 'WriterR30', role: 'Writer' })).body.value
  const third = (await seedHost.postBot('create-bot', { name: 'ThirdR30', role: 'Tester' })).body.value
  const reviewer = (await seedHost.postBot('create-bot', { name: 'ReviewerR30', role: 'Reviewer' })).body.value
  const refSourceD = (await seedHost.postBot('create-bot', { name: 'RefSourceR30D', role: 'Source' })).body.value
  const refSourceE = (await seedHost.postBot('create-bot', { name: 'RefSourceR30E', role: 'Source' })).body.value
  const seedBots = (await seedHost.postBot('state', {})).body.value.bots
  const refSidD = seedBots.find(b => b.id === refSourceD.id).sessionId
  const refSidE = seedBots.find(b => b.id === refSourceE.id).sessionId
  const room = (await seedHost.postBot('create-room', { name: 'R30PartialHeadFifo', members: [chief.id, writer.id, third.id, reviewer.id] })).body.value
  const refD = `r30refd${randomUUID().replaceAll('-', '')}`
  const refE = `r30refe${randomUUID().replaceAll('-', '')}`
  for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE]]) {
    assert.deepEqual((await seedHost.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
    const { agent: refAgent } = await seedHost.root.sessionController.resolveAgent(targetRefSid)
    await refAgent.whenIdle()
    assert.equal(await seedHost.root.sessions.flush(refAgent.session), true)
  }

  // Establish a cold persisted session on disk for Third so reconciliation hits readSessionEvidence.
  assert.deepEqual((await seedHost.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} r30warm${randomUUID().replaceAll('-', '')}` })).body, { ok: true, value: true })
  await settle(() => !seedHost.rt.roomActive(room.id) && seedHost.rt.roomOf(room.id).sessions[third.id] !== undefined, 6000, 'warm third round')
  const coldThirdSid = seedHost.rt.roomOf(room.id).sessions[third.id]
  for (const targetSid of [coldThirdSid, seedHost.rt.sessionOfRoom(seedHost.rt.roomOf(room.id))]) {
    const a = seedHost.root.get('agents')?.get(targetSid)
    if (a) { await a.whenIdle(); assert.equal(await seedHost.root.sessions.flush(a.session), true) }
  }
  await seedHost.rt.ledger.flush()

  const host = await createRealDshWebHost(t, { baseDir: seedHost.snapshotCrashDisk(), withSessionReferences: true })
  assert.equal(host.root.get('agents')?.get(coldThirdSid), undefined, 'Third session must be cold after restart')
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const ridB = randomUUID()
  const ridD = randomUUID()
  const ridE = randomUUID()
  const markerB = `r30b${randomUUID().replaceAll('-', '')}`
  const markerP = `r30p${randomUUID().replaceAll('-', '')}`
  const markerD = `r30d${randomUUID().replaceAll('-', '')}`
  const markerE = `r30e${randomUUID().replaceAll('-', '')}`
  const markerQ1 = `r30q1${randomUUID().replaceAll('-', '')}`
  const markerQ2 = `r30q2${randomUUID().replaceAll('-', '')}`
  const textB = `@${chief.name} ${markerB}`
  const textD = `@${writer.name} @${third.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
  const textE = `@${reviewer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`

  const realDeliver = host.rt.deliver
  const realGoalDrive = host.rt.goalDrive
  const realSave = host.rt.save
  const realWriteFile = fsPromises.writeFile
  const realReadEvidence = host.rt.readSessionEvidence
  const realQueryStatus = host.rt.queryDeliveryStatus
  const atChiefB = Promise.withResolvers()
  const releaseChiefB = Promise.withResolvers()
  const atFinalizingB = Promise.withResolvers()
  const releaseFinalizingB = Promise.withResolvers()
  let pausedFinalizing = false
  let armedPDepth = 0
  let pEioCount = 0
  let readFaultActive = false
  let readFaultTimer = null
  let readFaultHits = 0
  const deliveryOrder = []

  host.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.toId === chief.id && args.text.includes(markerB)) {
        atChiefB.resolve()
        await releaseChiefB.promise
      }
      const currentSection = args.text.split('This round so far').at(-1) ?? args.text
      if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D_writer')
      if (args.toId === third.id && currentSection.includes(markerD)) deliveryOrder.push('D_third')
      if (args.toId === third.id && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
      if (args.toId === reviewer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
      if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
    }
    const res = await realDeliver.call(this, args)
    // Start a 500ms heal timer ONLY AFTER Writer's partial delivery of D has completed,
    // ensuring Third stays unreadable across the entire boundary of D(Writer)'s round close.
    if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerD) && readFaultActive && readFaultTimer === null) {
      readFaultTimer = setTimeout(() => { readFaultActive = false }, 500)
    }
    return res
  }
  host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
    if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
      pausedFinalizing = true
      atFinalizingB.resolve()
      await releaseFinalizingB.promise
    }
    return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
  }
  host.rt.save = async function (...args) {
    const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
    const armHere = pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && pEioCount === 0
    if (armHere) armedPDepth += 1
    try {
      return await realSave.apply(this, args)
    } finally {
      if (armHere) armedPDepth -= 1
    }
  }
  fsPromises.writeFile = async function (path, data, ...rest) {
    if (
      armedPDepth > 0
      && pEioCount === 0
      && typeof path === 'string'
      && path.startsWith(join(host.baseDir, 'bot-home') + sep)
      && path.includes('state.json')
    ) {
      pEioCount += 1
      readFaultActive = true
      throw Object.assign(new Error('R30 opening state.json EIO (P)'), { code: 'EIO' })
    }
    return realWriteFile.call(this, path, data, ...rest)
  }
  const ioErr = Object.assign(new Error('R30 transient cold Third receipt EIO'), { code: 'EIO' })
  host.rt.readSessionEvidence = async (targetSid, ...rest) => {
    if (readFaultActive && targetSid === coldThirdSid) {
      readFaultHits += 1
      return { status: 'error', error: ioErr }
    }
    return realReadEvidence(targetSid, ...rest)
  }
  host.rt.queryDeliveryStatus = async (targetSid, ...rest) => {
    if (readFaultActive && targetSid === coldThirdSid) {
      readFaultHits += 1
      throw ioErr
    }
    return realQueryStatus(targetSid, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    if (readFaultTimer !== null) clearTimeout(readFaultTimer)
    releaseChiefB.resolve()
    releaseFinalizingB.resolve()
    host.rt.deliver = realDeliver
    host.rt.goalDrive = realGoalDrive
    host.rt.save = realSave
    host.rt.readSessionEvidence = realReadEvidence
    host.rt.queryDeliveryStatus = realQueryStatus
    fsPromises.writeFile = realWriteFile
    syncBuiltinESMExports()
  })

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
  await Promise.race([atChiefB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  releaseChiefB.resolve()
  await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

  const waitRelay = async (fn, label) => {
    const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
    await fn()
    await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
    await agent.whenIdle()
  }
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [third.id] } }), 'Q1 relay')
  await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
  await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
  assert.equal(await host.root.sessions.flush(agent.session), true)

  releaseFinalizingB.resolve()
  await settle(() => (
    pEioCount === 1
    && readFaultHits > 0
    && !readFaultActive
    && !host.rt.roomActive(room.id)
    && deliveryOrder.includes('D_writer')
    && deliveryOrder.includes('D_third')
    && deliveryOrder.includes('Q1')
    && deliveryOrder.includes('E')
    && deliveryOrder.includes('Q2')
  ), 15000, `R30 P1-1 did not finish (readHits=${readFaultHits}, seen=${deliveryOrder.join(',')})`)

  for (const bot of [chief, writer, third, reviewer]) {
    const mSid = host.rt.roomOf(room.id).sessions[bot.id]
    const mAgent = host.root.get('agents')?.get(mSid)
    if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
  }
  await host.rt.ledger.flush()

  assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'E', 'Q2'], 'partial D must finish Third before Q1/E/Q2 drain')

  // Same-ID retries remain idempotent.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true })
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true })
  await delay(300)

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
  const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const tEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[third.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const rEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[reviewer.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
  const wD = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`))
  assert.equal(wD.length, 1, 'Writer must receive D strictly once with no duplicate on Third retry')
  assert.equal(textOf(wD[0].data).includes(refD), true)
  const tRoomInputs = roomInputs(tEv.events)
  const tIdxD = tRoomInputs.findIndex(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`))
  const tIdxQ1 = tRoomInputs.findIndex(ev => (textOf(ev.data).split('This round so far').at(-1) ?? '').includes(markerQ1))
  assert.ok(tIdxD >= 0 && tIdxQ1 > tIdxD, `Third persistent session must receive D before Q1 (D=${tIdxD}, Q1=${tIdxQ1})`)
  assert.equal(textOf(tRoomInputs[tIdxD].data).includes(refD), true)
  assert.equal(textOf(tRoomInputs[tIdxQ1].data).includes('Conversations the user referenced in this round:'), false)
  const rE = roomInputs(rEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridE}`))
  assert.equal(rE.length, 1)
  assert.equal(textOf(rE[0].data).includes(refE), true)
  assert.equal(textOf(rE[0].data).includes(refD), false)
  const cQ2 = roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2))
  assert.equal(cQ2.length, 1)
  assert.equal(textOf(cQ2[0].data).includes('Conversations the user referenced in this round:'), false)
  const records = host.rt.ledger.records(book)
  const rounds = records.filter(r => r.event === 'round')
  const lineQ1 = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(markerQ1))
  const lineQ2 = records.find(r => r.event === undefined && Number.isInteger(r.seq) && typeof r.text === 'string' && r.text.includes(markerQ2))
  const idxDLast = rounds.findLastIndex(r => r.userIdentities?.includes(`rpc:${ridD}`))
  const idxQ1 = rounds.findIndex(r => lineQ1 && r.from <= lineQ1.seq && r.to >= lineQ1.seq && !(r.userIdentities?.length > 0))
  const idxE = rounds.findIndex(r => r.userIdentities?.includes(`rpc:${ridE}`))
  const idxQ2 = rounds.findIndex(r => lineQ2 && r.from <= lineQ2.seq && r.to >= lineQ2.seq && !(r.userIdentities?.length > 0))
  assert.ok(idxDLast >= 0 && idxQ1 > idxDLast && idxE > idxQ1 && idxQ2 > idxE, `persisted rounds must order D(last) < Q1 < E < Q2 (${idxDLast}, ${idxQ1}, ${idxE}, ${idxQ2})`)
})

test('PR #3128 R30 P1-2 & P1-3: stopped opening save creates zero orphan works and fresh post-stop Bot/user requests survive across old save success or EIO', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['internal-opener-save-ok', 'fresh-bot-before-old-eio', 'fresh-bot-before-old-save-ok', 'fresh-user-before-old-save-ok']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR30S', role: 'Writer' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefSourceR30S', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSid = stateBots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R30StopPostGen', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refF = `r30reff${tag}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refF })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridF = randomUUID()
    const markerB = `r30sb${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r30sp${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r30sd${tag}${randomUUID().replaceAll('-', '')}`
    const markerQBefore = `r30sqb${tag}${randomUUID().replaceAll('-', '')}`
    const markerQAfter = `r30sqa${tag}${randomUUID().replaceAll('-', '')}`
    const markerF = `r30sf${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${writer.name} ${markerB}`
    const textD = `@${writer.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefD' })}`
    const textF = `@${chief.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefF' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const atWriterB = Promise.withResolvers()
    const releaseWriterB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    const atOpeningP = Promise.withResolvers()
    const releaseOpeningP = Promise.withResolvers()
    let pausedFinalizing = false
    let pausedOpeningP = false
    let armedPEioDepth = 0
    let pEioCount = 0

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerB)) {
        atWriterB.resolve()
        await releaseWriterB.promise
      }
      return realDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      let armHere = false
      if (pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && !pausedOpeningP) {
        pausedOpeningP = true
        atOpeningP.resolve()
        await releaseOpeningP.promise
        if (mode === 'fresh-bot-before-old-eio') {
          armHere = true
          armedPEioDepth += 1
        }
      }
      try {
        return await realSave.apply(this, args)
      } finally {
        if (armHere) armedPEioDepth -= 1
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedPEioDepth > 0
        && pEioCount === 0
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        pEioCount += 1
        throw Object.assign(new Error('R30 opening state.json EIO (P)'), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      releaseWriterB.resolve()
      releaseFinalizingB.resolve()
      releaseOpeningP.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atWriterB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseWriterB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    const pOpts = mode === 'internal-opener-save-ok'
      ? { route: { kind: 'call', to: [writer.id] } }
      : { externalPost: true, route: { kind: 'call', to: [writer.id] } }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, pOpts), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    assert.equal(await host.root.sessions.flush(agent.session), true)

    releaseFinalizingB.resolve()
    await Promise.race([atOpeningP.promise, delay(6000).then(() => assert.fail('P opening save gate not reached'))])

    let qBeforePromise
    if (mode === 'internal-opener-save-ok' || mode === 'fresh-user-before-old-save-ok') {
      const anchorsBefore = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
      qBeforePromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQBefore, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
      await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsBefore + 1 && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'pre-stop Q anchor')
    }

    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

    let qAfterPromise
    if (mode === 'fresh-bot-before-old-eio' || mode === 'fresh-bot-before-old-save-ok') {
      const anchorsAfterStop = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
      qAfterPromise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQAfter, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
      await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsAfterStop + 1 && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'post-stop Q anchor')
    } else if (mode === 'fresh-user-before-old-save-ok') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
    }

    releaseOpeningP.resolve()
    if (qBeforePromise) await qBeforePromise
    if (qAfterPromise) await qAfterPromise

    if (mode === 'internal-opener-save-ok') {
      await settle(() => !host.rt.roomActive(room.id), 6000, 'stopped opener exit')
      await delay(300)
      const activeCalls = host.rt.coordDb.listWorks({ roomId: room.id, kind: 'room_work', limit: 30 })
        .filter(w => w.workId.startsWith('rw_call_') && (w.status === 'running' || w.status === 'waiting'))
      assert.deepEqual(activeCalls, [], 'stopped internal opener must not create active rw_call works after save resolves')
      assert.equal(host.rt.roomBatchPending(room.id), false, 'roomBatchPending must remain false after stopped opener save resolves')
      const wSid = host.rt.roomOf(room.id).sessions[writer.id]
      const wEv = await host.rt.readSessionEvidence(wSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(wEv.events).filter(ev => textOf(ev.data).includes(markerP) || textOf(ev.data).includes(markerD)).length, 0)
      assert.equal(host.rt.roomOf(room.id).sessions[chief.id], undefined, 'stopped Q_before must not open Chief session')
    } else if (mode === 'fresh-bot-before-old-eio' || mode === 'fresh-bot-before-old-save-ok') {
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 9000, `${mode}: post-stop Q_after did not deliver`)
      if (mode === 'fresh-bot-before-old-eio') assert.equal(pEioCount, 1)
      const cSid = host.rt.roomOf(room.id).sessions[chief.id]
      const cAgent = host.root.get('agents')?.get(cSid)
      if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const cEv = await witness.rt.readSessionEvidence(cSid, AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQAfter)).length, 1, `${mode}: post-stop Bot call Q_after must deliver strictly once`)
    } else {
      await settle(() => !host.rt.roomActive(room.id) && host.rt.roomOf(room.id).sessions[chief.id] !== undefined, 9000, 'post-stop user F did not deliver')
      const cSid = host.rt.roomOf(room.id).sessions[chief.id]
      const cAgent = host.root.get('agents')?.get(cSid)
      if (cAgent) { await cAgent.whenIdle(); assert.equal(await host.root.sessions.flush(cAgent.session), true) }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      const cEv = await witness.rt.readSessionEvidence(cSid, AbortSignal.timeout(5000), { preferPersisted: true })
      const cInputsF = roomInputs(cEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF}`) || textOf(ev.data).includes(markerF))
      assert.equal(cInputsF.length, 1, 'post-stop user request F must deliver automatically once')
      assert.equal(textOf(cInputsF[0].data).includes(refF), true, 'post-stop user request F must preserve its session reference')
      assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQBefore)).length, 0, 'pre-stop Q_before must not deliver')
    }
  }
})

test('PR #3128 R31 P1-1 & P1-2: new relay/user during partial-head idle retry never jumps ahead of D(Third), and removing Third drains pure-Bot suffix automatically', { timeout: 120000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['new-bot-during-retry', 'new-user-during-retry', 'remove-remaining-member-drains-bot-suffix']) {
    const seedHost = await createRealDshWebHost(t, { withSessionReferences: true })
    const seedRoster = (await seedHost.postBot('state', {})).body.value
    const chief = seedRoster.bots.find(bot => bot.id === seedRoster.mainBotId)
    const writer = (await seedHost.postBot('create-bot', { name: 'WriterR31', role: 'Writer' })).body.value
    const third = (await seedHost.postBot('create-bot', { name: 'ThirdR31', role: 'Tester' })).body.value
    const reviewer = (await seedHost.postBot('create-bot', { name: 'ReviewerR31', role: 'Reviewer' })).body.value
    const refSourceD = (await seedHost.postBot('create-bot', { name: 'RefSourceR31D', role: 'Source' })).body.value
    const refSourceE = (await seedHost.postBot('create-bot', { name: 'RefSourceR31E', role: 'Source' })).body.value
    const refSourceF = (await seedHost.postBot('create-bot', { name: 'RefSourceR31F', role: 'Source' })).body.value
    const seedBots = (await seedHost.postBot('state', {})).body.value.bots
    const refSidD = seedBots.find(b => b.id === refSourceD.id).sessionId
    const refSidE = seedBots.find(b => b.id === refSourceE.id).sessionId
    const refSidF = seedBots.find(b => b.id === refSourceF.id).sessionId
    const room = (await seedHost.postBot('create-room', { name: 'R31RetryBarrier', members: [chief.id, writer.id, third.id, reviewer.id] })).body.value
    const tag = mode.replaceAll('-', '')
    const refD = `r31refd${tag}${randomUUID().replaceAll('-', '')}`
    const refE = `r31refe${tag}${randomUUID().replaceAll('-', '')}`
    const refF = `r31reff${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSidD, refD], [refSidE, refE], [refSidF, refF]]) {
      assert.deepEqual((await seedHost.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await seedHost.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await seedHost.root.sessions.flush(refAgent.session), true)
    }

    assert.deepEqual((await seedHost.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} r31warm${randomUUID().replaceAll('-', '')}` })).body, { ok: true, value: true })
    await settle(() => !seedHost.rt.roomActive(room.id) && seedHost.rt.roomOf(room.id).sessions[third.id] !== undefined, 6000, 'warm third')
    const coldThirdSid = seedHost.rt.roomOf(room.id).sessions[third.id]
    for (const targetSid of [coldThirdSid, seedHost.rt.sessionOfRoom(seedHost.rt.roomOf(room.id))]) {
      const a = seedHost.root.get('agents')?.get(targetSid)
      if (a) { await a.whenIdle(); assert.equal(await seedHost.root.sessions.flush(a.session), true) }
    }
    await seedHost.rt.ledger.flush()

    const host = await createRealDshWebHost(t, { baseDir: seedHost.snapshotCrashDisk(), withSessionReferences: true })
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`
    const ridB = randomUUID()
    const ridD = randomUUID()
    const ridE = randomUUID()
    const ridF = randomUUID()
    const markerB = `r31b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r31p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r31d${tag}${randomUUID().replaceAll('-', '')}`
    const markerE = `r31e${tag}${randomUUID().replaceAll('-', '')}`
    const markerF = `r31f${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r31q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r31q2${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ3 = `r31q3${tag}${randomUUID().replaceAll('-', '')}`
    const textB = `@${chief.name} ${markerB}`
    const textD = `@${writer.name} @${third.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSidD, label: 'RefD' })}`
    const textE = `@${reviewer.name} ${markerE} ${formatSessionReferenceMention({ sessionId: refSidE, label: 'RefE' })}`
    const textF = `@${reviewer.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSidF, label: 'RefF' })}`

    const realDeliver = host.rt.deliver
    const realGoalDrive = host.rt.goalDrive
    const realSave = host.rt.save
    const realWriteFile = fsPromises.writeFile
    const realReadEvidence = host.rt.readSessionEvidence
    const realQueryStatus = host.rt.queryDeliveryStatus
    const atChiefB = Promise.withResolvers()
    const releaseChiefB = Promise.withResolvers()
    const atFinalizingB = Promise.withResolvers()
    const releaseFinalizingB = Promise.withResolvers()
    const atDWriterDone = Promise.withResolvers()
    let pausedFinalizing = false
    let armedPDepth = 0
    let pEioCount = 0
    let readFaultActive = false
    let readFaultTimer = null
    let readFaultHits = 0
    const deliveryOrder = []

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === chief.id && args.text.includes(markerB)) {
          atChiefB.resolve()
          await releaseChiefB.promise
        }
        const currentSection = args.text.split('This round so far').at(-1) ?? args.text
        if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D_writer')
        if (args.toId === third.id && currentSection.includes(markerD)) deliveryOrder.push('D_third')
        if ((args.toId === third.id || args.toId === chief.id) && currentSection.includes(markerQ1)) deliveryOrder.push('Q1')
        if (args.toId === reviewer.id && currentSection.includes(markerE)) deliveryOrder.push('E')
        if (args.toId === reviewer.id && currentSection.includes(markerF)) deliveryOrder.push('F')
        if (args.toId === chief.id && currentSection.includes(markerQ2)) deliveryOrder.push('Q2')
        if (args.toId === chief.id && currentSection.includes(markerQ3)) deliveryOrder.push('Q3')
      }
      const res = await realDeliver.call(this, args)
      if (args.roomId === room.id && args.toId === writer.id && args.text.includes(markerD)) {
        atDWriterDone.resolve()
        if (mode !== 'remove-remaining-member-drains-bot-suffix' && readFaultActive && readFaultTimer === null) {
          readFaultTimer = setTimeout(() => { readFaultActive = false }, 700)
        }
      }
      return res
    }
    host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
      if (targetRoom?.id === room.id && !pausedFinalizing && targetRound?.userIdentities?.has(`rpc:${ridB}`)) {
        pausedFinalizing = true
        atFinalizingB.resolve()
        await releaseFinalizingB.promise
      }
      return realGoalDrive?.call(this, targetRoom, targetRound, ...rest)
    }
    host.rt.save = async function (...args) {
      const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
      const armHere = pausedFinalizing && active?.starting === true && active.hasReferences !== true && active.userIdentities?.size === 0 && pEioCount === 0
      if (armHere) armedPDepth += 1
      try {
        return await realSave.apply(this, args)
      } finally {
        if (armHere) armedPDepth -= 1
      }
    }
    fsPromises.writeFile = async function (path, data, ...rest) {
      if (
        armedPDepth > 0
        && pEioCount === 0
        && typeof path === 'string'
        && path.startsWith(join(host.baseDir, 'bot-home') + sep)
        && path.includes('state.json')
      ) {
        pEioCount += 1
        readFaultActive = true
        throw Object.assign(new Error('R31 opening state.json EIO (P)'), { code: 'EIO' })
      }
      return realWriteFile.call(this, path, data, ...rest)
    }
    const ioErr = Object.assign(new Error('R31 transient cold Third receipt EIO'), { code: 'EIO' })
    host.rt.readSessionEvidence = async (targetSid, ...rest) => {
      if (readFaultActive && targetSid === coldThirdSid) {
        readFaultHits += 1
        return { status: 'error', error: ioErr }
      }
      return realReadEvidence(targetSid, ...rest)
    }
    host.rt.queryDeliveryStatus = async (targetSid, ...rest) => {
      if (readFaultActive && targetSid === coldThirdSid) {
        readFaultHits += 1
        throw ioErr
      }
      return realQueryStatus(targetSid, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      if (readFaultTimer !== null) clearTimeout(readFaultTimer)
      releaseChiefB.resolve()
      releaseFinalizingB.resolve()
      host.rt.deliver = realDeliver
      host.rt.goalDrive = realGoalDrive
      host.rt.save = realSave
      host.rt.readSessionEvidence = realReadEvidence
      host.rt.queryDeliveryStatus = realQueryStatus
      fsPromises.writeFile = realWriteFile
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: textB })).body, { ok: true, value: true })
    await Promise.race([atChiefB.promise, delay(6000).then(() => assert.fail('B deliver gate not reached'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    releaseChiefB.resolve()
    await Promise.race([atFinalizingB.promise, delay(6000).then(() => assert.fail('B finalizing gate not reached'))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length >= before + 1, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    if (mode === 'remove-remaining-member-drains-bot-suffix') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q1 relay')
    } else {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [third.id] } }), 'Q1 relay')
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridE, text: textE })).body, { ok: true, value: true }), 'E relay')
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q2 relay')
    }
    assert.equal(await host.root.sessions.flush(agent.session), true)

    releaseFinalizingB.resolve()
    await Promise.race([atDWriterDone.promise, delay(8000).then(() => assert.fail('D(Writer) did not run'))])
    await settle(() => !host.rt.roomActive(room.id), 6000, 'D(Writer) round did not exit into idle retry gap')
    assert.equal(readFaultActive, true, 'Third must still be unreadable during idle retry gap')

    if (mode === 'new-bot-during-retry') {
      await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(reviewer.id), markerQ3, { externalPost: true, route: { kind: 'call', to: [chief.id] } }), 'Q3 relay during retry')
      await settle(() => !readFaultActive && !host.rt.roomActive(room.id) && deliveryOrder.includes('Q3') && deliveryOrder.includes('D_third'), 15000, `new-bot-during-retry did not finish (seen=${deliveryOrder.join(',')})`)
      assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'E', 'Q2', 'Q3'])
    } else if (mode === 'new-user-during-retry') {
      await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true }), 'F relay during retry')
      await settle(() => !readFaultActive && !host.rt.roomActive(room.id) && deliveryOrder.includes('F') && deliveryOrder.includes('D_third'), 15000, `new-user-during-retry did not finish (seen=${deliveryOrder.join(',')})`)
      assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'E', 'Q2', 'F'])
    } else {
      // Remove Third from room while D(Third) is still unreadable and only pure-Bot suffix [Q1] sits in laterPosts.
      assert.equal((await host.postBot('update-room', { id: room.id, members: [chief.id, writer.id, reviewer.id] })).body.ok, true)
      await settle(() => (
        !host.rt.roomActive(room.id)
        && host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.all === true)
        && deliveryOrder.includes('Q1')
      ), 12000, `remove-remaining-member did not auto-drain Q1 (seen=${deliveryOrder.join(',')})`)
      assert.deepEqual(deliveryOrder, ['D_writer', 'Q1'], 'pure-Bot suffix Q1 must drain automatically without external wake and without waking removed Third')
    }

    for (const bot of [chief, writer, third, reviewer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`)).length, 1, `${mode}: Writer must receive D strictly once`)
    if (mode !== 'remove-remaining-member-drains-bot-suffix') {
      const tEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[third.id], AbortSignal.timeout(5000), { preferPersisted: true })
      const tInputs = roomInputs(tEv.events)
      const tIdxD = tInputs.findIndex(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`))
      const tIdxQ1 = tInputs.findIndex(ev => (textOf(ev.data).split('This round so far').at(-1) ?? '').includes(markerQ1))
      assert.ok(tIdxD >= 0 && tIdxQ1 > tIdxD, `${mode}: Third must persist D before Q1 (D=${tIdxD}, Q1=${tIdxQ1})`)
      if (mode === 'new-user-during-retry') {
        const rEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[reviewer.id], AbortSignal.timeout(5000), { preferPersisted: true })
        const rInputsF = roomInputs(rEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF}`) || textOf(ev.data).includes(markerF))
        assert.equal(rInputsF.length, 1)
        assert.equal(textOf(rInputsF[0].data).includes(refF), true)
        assert.equal(textOf(rInputsF[0].data).includes(refE), false)
      }
    } else {
      const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(roomInputs(cEv.events).filter(ev => (textOf(ev.data).split('This round so far').at(-1) ?? '').includes(markerQ1)).length, 1, 'Chief must persist Q1 once')
    }
    assert.ok(readFaultHits > 0, `${mode}: read fault must have been exercised`)
  }
})

test('PR #3128 R31 P1-3: second stop-room-work cancels confirmed user request still sitting in DSH native inbox during save-opening or image-opening while preserving post-second-stop work', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')

  for (const stage of ['save-opening', 'image-opening']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR31S', role: 'Writer' })).body.value
    const refSource1 = (await host.postBot('create-bot', { name: 'RefR31S1', role: 'Source' })).body.value
    const refSource2 = (await host.postBot('create-bot', { name: 'RefR31S2', role: 'Source' })).body.value
    const stateBots = (await host.postBot('state', {})).body.value.bots
    const refSid1 = stateBots.find(b => b.id === refSource1.id).sessionId
    const refSid2 = stateBots.find(b => b.id === refSource2.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R31DoubleStopInbox', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = stage.replaceAll('-', '')
    const ref1 = `r31sref1${tag}${randomUUID().replaceAll('-', '')}`
    const ref2 = `r31sref2${tag}${randomUUID().replaceAll('-', '')}`
    for (const [targetRefSid, refText] of [[refSid1, ref1], [refSid2, ref2]]) {
      assert.deepEqual((await host.postBot('send', { sessionId: targetRefSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
      const { agent: refAgent } = await host.root.sessionController.resolveAgent(targetRefSid)
      await refAgent.whenIdle()
      assert.equal(await host.root.sessions.flush(refAgent.session), true)
    }

    const ridP = randomUUID()
    const ridF1 = randomUUID()
    const ridF2 = randomUUID()
    const markerP = `r31sp${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r31sq1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ2 = `r31sq2${tag}${randomUUID().replaceAll('-', '')}`
    const markerF1 = `r31sf1${tag}${randomUUID().replaceAll('-', '')}`
    const markerF2 = `r31sf2${tag}${randomUUID().replaceAll('-', '')}`
    const textF1 = `@${writer.name} ${markerF1} ${formatSessionReferenceMention({ sessionId: refSid1, label: 'Ref1' })}`
    const textF2 = `@${writer.name} ${markerF2} ${formatSessionReferenceMention({ sessionId: refSid2, label: 'Ref2' })}`

    const realSave = host.rt.save
    const realImagesForGroup = host.rt.imagesForGroup
    const atOldOpening = Promise.withResolvers()
    const releaseOldOpening = Promise.withResolvers()
    let pausedOld = false

    if (stage === 'save-opening') {
      host.rt.save = async function (...args) {
        const active = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
        if (!pausedOld && active?.starting === true && active.userIdentities?.has(`rpc:${ridP}`)) {
          pausedOld = true
          atOldOpening.resolve()
          await releaseOldOpening.promise
        }
        return realSave.apply(this, args)
      }
    } else {
      host.rt.imagesForGroup = async function (images, targetSid) {
        if (!pausedOld && targetSid === sid) {
          pausedOld = true
          atOldOpening.resolve()
          await releaseOldOpening.promise
          return ['[image: test pixel]']
        }
        return realImagesForGroup.call(this, images, targetSid)
      }
    }
    t.after(() => {
      releaseOldOpening.resolve()
      host.rt.save = realSave
      host.rt.imagesForGroup = realImagesForGroup
    })

    // Start old round P and pause it inside opening save or image reading.
    let imgId
    if (stage === 'image-opening') {
      const staged = await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'dot.png' })
      assert.equal(staged.body.ok, true)
      imgId = staged.body.value.id
    }
    const sendBodyP = { sessionId: room.id, requestId: ridP, text: `@${writer.name} ${markerP}`, ...(imgId === undefined ? {} : { images: [imgId] }) }
    assert.deepEqual((await host.postBot('send', sendBodyP)).body, { ok: true, value: true })
    await Promise.race([atOldOpening.promise, delay(6000).then(() => assert.fail(`${stage}: old opening gate not reached`))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    // First stop-room-work succeeds.
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

    // Between stop #1 and stop #2: enqueue Bot Q1 (blocks roomAgent inside joinRound on old P.ready)
    // and then send user F1 (confirmed by DSH, sitting in roomAgent.inbox with no user/message yet).
    const anchorsBeforeQ1 = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
    const q1Promise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length >= anchorsBeforeQ1 + 1 && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'Q1 waiting on old P')
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    const inNativeInboxBeforeStop2 = [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === ridF1)
    assert.equal(inNativeInboxBeforeStop2, true, `${stage}: F1 must sit in DSH native inbox before stop #2`)

    // Second stop-room-work must cancel both Q1 and the inbox-resident F1 (persisting tombstone & pruning inbox).
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
    const inNativeInboxAfterStop2 = [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === ridF1)
    assert.equal(inNativeInboxAfterStop2, false, `${stage}: F1 must be pruned from DSH native inbox after stop #2`)
    assert.equal(host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridF1), true, `${stage}: F1 cancellation must be persisted after stop #2`)

    // Submit fresh post-second-stop Bot Q2 and user F2, then release old P.
    const q2Promise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ2, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF2, text: textF2 })).body, { ok: true, value: true })
    releaseOldOpening.resolve()
    await q1Promise
    await q2Promise

    await settle(() => (
      !host.rt.roomActive(room.id)
      && host.rt.roomOf(room.id).sessions[chief.id] !== undefined
      && host.rt.roomOf(room.id).sessions[writer.id] !== undefined
      && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${ridF2}`))
    ), 12000, `${stage}: post-second-stop Q2/F2 did not complete`)

    for (const bot of [chief, writer]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    // Same-ID retry of cancelled F1 (live & cold) must still produce 0 deliveries.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    await delay(300)
    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    await delay(300)

    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ1)).length, 0, `${stage}: Q1 must be cancelled (0 deliveries)`)
    assert.equal(roomInputs(cEv.events).filter(ev => textOf(ev.data).includes(markerQ2)).length, 1, `${stage}: Q2 must deliver once`)
    assert.equal(roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF1}`) || textOf(ev.data).includes(markerF1)).length, 0, `${stage}: F1 must be cancelled (0 deliveries)`)
    const wF2 = roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF2}`) || textOf(ev.data).includes(markerF2))
    assert.equal(wF2.length, 1, `${stage}: F2 must deliver once`)
    assert.equal(textOf(wF2[0].data).includes(ref2), true, `${stage}: F2 must preserve ref2`)
    assert.equal(textOf(wF2[0].data).includes(ref1), false, `${stage}: F2 must not leak ref1`)
  }
})

test('PR #3128 R32 P1-1: late external Bot postToRoom during partial head D cannot bypass D(Third) or Q1 whether its write settles before or after D closes', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const mode of ['write-after-close', 'write-while-open']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR32P1', role: 'Writer' })).body.value
    const third = (await host.postBot('create-bot', { name: 'ThirdR32P1', role: 'Reader' })).body.value
    const refSource = (await host.postBot('create-bot', { name: 'RefR32P1', role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
    const room = (await host.postBot('create-room', { name: 'R32LatePost', members: [chief.id, writer.id, third.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const tag = mode.replaceAll('-', '')
    const refD = `r32p1ref${tag}${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refD })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    // Warm Third's member session and evict it to cold storage so recovery uses cold receipt checks.
    const handles = new Map()
    const registry = host.root.get('agents')
    const origCreate = registry.create
    const origResume = registry.resume
    registry.create = async function (...args) {
      const handle = await origCreate.apply(this, args)
      handles.set(handle.agent.id, handle)
      return handle
    }
    registry.resume = async function (...args) {
      const handle = await origResume.apply(this, args)
      handles.set(handle.agent.id, handle)
      return handle
    }
    t.after(() => {
      registry.create = origCreate
      registry.resume = origResume
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-r32-${tag}` })).body, { ok: true, value: true })
    await settle(() => host.rt.roomOf(room.id).sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000, 'warm Third')
    const thirdSid = host.rt.roomOf(room.id).sessions[third.id]
    const thirdHandle = handles.get(thirdSid)
    assert.ok(thirdHandle, 'captured Third handle')
    await thirdHandle.agent.whenIdle()
    assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
    await thirdHandle.dispose()

    const ridB = randomUUID()
    const ridD = randomUUID()
    const markerB = `r32b${tag}${randomUUID().replaceAll('-', '')}`
    const markerP = `r32p${tag}${randomUUID().replaceAll('-', '')}`
    const markerD = `r32d${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ1 = `r32q1${tag}${randomUUID().replaceAll('-', '')}`
    const markerQ3 = `r32q3${tag}${randomUUID().replaceAll('-', '')}`
    const textD = `@${writer.name} @${third.name} ${markerD} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefD' })}`

    const atB = Promise.withResolvers()
    const goB = Promise.withResolvers()
    const atFinalB = Promise.withResolvers()
    const goFinalB = Promise.withResolvers()
    const atDWriter = Promise.withResolvers()
    const goDWriter = Promise.withResolvers()
    const atQ3Write = Promise.withResolvers()
    const goQ3Write = Promise.withResolvers()

    let afterB = false
    let failedP = false
    let readFaultActive = true
    let readFaultTimer
    let readFaultHits = 0
    let heldQ3Write = false
    const deliveryOrder = []
    const currentSection = text => text.split(/Earlier in the group, before this round \(context only\):|This round so far/).at(-1) ?? text

    const origDeliver = host.rt.deliver
    const origGoalDrive = host.rt.goalDrive
    const origSave = host.rt.save
    const origReadEvidence = host.rt.readSessionEvidence
    const origQueryDelivery = host.rt.queryDeliveryStatus
    const origWritten = host.rt.ledger.written

    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (!afterB && args.toId === writer.id && args.text.includes(markerB)) {
          atB.resolve()
          await goB.promise
        } else if (afterB) {
          const cur = currentSection(args.text)
          if (args.toId === writer.id && cur.includes(markerD)) {
            deliveryOrder.push('D_writer')
            atDWriter.resolve()
            await goDWriter.promise
          } else if (args.toId === third.id && cur.includes(markerD)) {
            deliveryOrder.push('D_third')
          } else if (args.toId === third.id && cur.includes(markerQ1)) {
            deliveryOrder.push('Q1')
          } else if (args.toId === chief.id && cur.includes(markerQ3)) {
            deliveryOrder.push('Q3')
          }
        }
      }
      return origDeliver.call(this, args)
    }
    host.rt.goalDrive = async function (r, turn, ...rest) {
      if (r.id === room.id && !afterB && turn.userIdentities?.has(`rpc:${ridB}`)) {
        afterB = true
        atFinalB.resolve()
        await goFinalB.promise
      }
      return origGoalDrive.call(this, r, turn, ...rest)
    }
    host.rt.save = async function (...args) {
      const starting = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id && r.starting)
      if (afterB && starting && !failedP && (starting.userIdentities?.size ?? 0) === 0) {
        failedP = true
        throw Object.assign(new Error('r32 opening EIO P'), { code: 'EIO' })
      }
      return origSave.apply(this, args)
    }
    if (mode === 'write-after-close') {
      host.rt.ledger.written = function (b) {
        const pending = origWritten.call(this, b)
        if (!heldQ3Write && b === book && host.rt.ledger.records(book).at(-1)?.text?.includes(markerQ3)) {
          heldQ3Write = true
          atQ3Write.resolve()
          return Promise.resolve(pending).then(() => goQ3Write.promise)
        }
        return pending
      }
    }
    const shouldFailThirdRead = (targetSid) => {
      if (!afterB || targetSid !== thirdSid || !readFaultActive) return false
      const dRec = host.rt.ledger.records(book).find(r => r.dispatch === 'pending' && r.rpcId === ridD)
      if (
        dRec !== undefined
        && readFaultTimer === undefined
        && host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === dRec.seq && r.botId === writer.id && r.proof === 'native' && host.rt.ledger.isPersisted(book, r))
      ) {
        readFaultTimer = setTimeout(() => { readFaultActive = false }, 700)
        readFaultTimer.unref?.()
      }
      return readFaultActive
    }
    host.rt.readSessionEvidence = async function (targetSid, ...rest) {
      if (shouldFailThirdRead(targetSid)) {
        readFaultHits += 1
        return { status: 'error', error: Object.assign(new Error('r32 unreadable third'), { code: 'EIO' }) }
      }
      return origReadEvidence.call(this, targetSid, ...rest)
    }
    host.rt.queryDeliveryStatus = async function (targetSid, ...rest) {
      if (shouldFailThirdRead(targetSid)) {
        readFaultHits += 1
        throw Object.assign(new Error('r32 unreadable third'), { code: 'EIO' })
      }
      return origQueryDelivery.call(this, targetSid, ...rest)
    }
    t.after(() => {
      clearTimeout(readFaultTimer)
      goB.resolve()
      goFinalB.resolve()
      goDWriter.resolve()
      goQ3Write.resolve()
      host.rt.deliver = origDeliver
      host.rt.goalDrive = origGoalDrive
      host.rt.save = origSave
      host.rt.readSessionEvidence = origReadEvidence
      host.rt.queryDeliveryStatus = origQueryDelivery
      host.rt.ledger.written = origWritten
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    await Promise.race([atB.promise, delay(6000).then(() => assert.fail(`${mode}: B deliver not reached`))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    goB.resolve()
    await Promise.race([atFinalB.promise, delay(6000).then(() => assert.fail(`${mode}: B finalizing not reached`))])

    const waitRelay = async (fn, label) => {
      const before = agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length
      await fn()
      await settle(() => agent.session.snapshotEvents().filter(ev => ev.type === 'tool/result').length > before, 6000, label)
      await agent.whenIdle()
    }
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(chief.id), markerP, { externalPost: true, route: { kind: 'call', to: [writer.id] } }), 'P relay')
    await waitRelay(async () => assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridD, text: textD })).body, { ok: true, value: true }), 'D relay')
    await waitRelay(() => host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ1, { externalPost: true, route: { kind: 'call', to: [third.id] } }), 'Q1 relay')
    assert.equal(await host.root.sessions.flush(agent.session), true)

    goFinalB.resolve()
    await Promise.race([atDWriter.promise, delay(8000).then(() => assert.fail(`${mode}: D(Writer) did not start`))])

    const q3Promise = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerQ3, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    if (mode === 'write-after-close') {
      await Promise.race([atQ3Write.promise, delay(6000).then(() => assert.fail('Q3 write pause not reached'))])
      goDWriter.resolve()
      await settle(() => readFaultTimer !== undefined && !host.rt.roomActive(room.id), 6000, 'partial D did not close')
      assert.equal(readFaultActive, true, 'Third must still be unreadable before Q3 resumes')
      goQ3Write.resolve()
      await q3Promise
    } else {
      await q3Promise
      assert.deepEqual(deliveryOrder, ['D_writer'], 'Q3 must not jump ahead while partial D is still running')
      goDWriter.resolve()
    }

    await settle(() => !readFaultActive && !host.rt.roomActive(room.id) && deliveryOrder.includes('Q3') && deliveryOrder.includes('Q1') && deliveryOrder.includes('D_third'), 15000, `${mode}: sequence did not finish (seen=${deliveryOrder.join(',')})`)
    assert.deepEqual(deliveryOrder, ['D_writer', 'D_third', 'Q1', 'Q3'], `${mode}: strict FIFO must hold Q3 behind D(Third) and Q1`)
    assert.ok(readFaultHits > 0, `${mode}: read fault must have been exercised`)

    for (const bot of [chief, writer, third]) {
      const mSid = host.rt.roomOf(room.id).sessions[bot.id]
      const mAgent = host.root.get('agents')?.get(mSid)
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
    const wEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(wEv.events).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`)).length, 1, `${mode}: Writer must have 1 durable D`)
    const tEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[third.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const tInputs = roomInputs(tEv.events)
    const idxD = tInputs.findIndex(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`) && textOf(ev.data).includes(refD))
    const idxQ1 = tInputs.findIndex(ev => currentSection(textOf(ev.data)).includes(markerQ1))
    assert.ok(idxD >= 0 && idxQ1 > idxD, `${mode}: Third must persist D with ref before Q1 (D=${idxD}, Q1=${idxQ1})`)
    const cEv = await witness.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[chief.id], AbortSignal.timeout(5000), { preferPersisted: true })
    const cQ3 = roomInputs(cEv.events).filter(ev => currentSection(textOf(ev.data)).includes(markerQ3))
    assert.equal(cQ3.length, 1, `${mode}: Chief must persist Q3 once`)
    assert.equal(textOf(cQ3[0].data).includes(refD), false, `${mode}: Q3 must not leak D reference snapshot`)
  }
})

test('PR #3128 R32 P1-2: stop-room-work retries transient cancel EIO, reports persistent cancel EIO honestly without pruning unpersisted inbox proof, and never leaks cancelled peers', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const inInbox = (agent, rid) => [...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === rid)

  for (const mode of ['transient-first-eio', 'persistent-first-eio']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR32P2', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: 'R32CancelEio', members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const ridOld = randomUUID()
    const ridF1 = randomUUID()
    const ridF2 = randomUUID()
    const textF1 = `@${chief.name} r32p2-f1-${mode}-${randomUUID()}`
    const textF2 = `@${chief.name} r32p2-f2-${mode}-${randomUUID()}`

    const atOld = Promise.withResolvers()
    const goOld = Promise.withResolvers()
    const realSave = host.rt.save
    let pausedOld = false
    host.rt.save = async function (...args) {
      if (!pausedOld && [...host.rt.roomProgress.values()].some(r => r.starting && r.userIdentities?.has(`rpc:${ridOld}`))) {
        pausedOld = true
        atOld.resolve()
        await goOld.promise
      }
      return realSave.apply(this, args)
    }
    const origAppendFile = fsPromises.appendFile
    let failF1 = false
    let f1EioHits = 0
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (failF1 && String(path).endsWith(`/${book}.jsonl`) && String(data).includes(ridF1) && String(data).includes('"cancelled":true')) {
        f1EioHits += 1
        if (mode === 'transient-first-eio') failF1 = false
        throw Object.assign(new Error(`r32 cancel EIO ${mode}`), { code: 'EIO' })
      }
      return origAppendFile.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()
    t.after(() => {
      goOld.resolve()
      host.rt.save = realSave
      fsPromises.appendFile = origAppendFile
      syncBuiltinESMExports()
    })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridOld, text: `@${writer.name} old-r32p2` })).body, { ok: true, value: true })
    await Promise.race([atOld.promise, delay(6000).then(() => assert.fail('old opening not paused'))])
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

    const anchorsBefore = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
    const botWait = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), `block-r32p2-${randomUUID()}`, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length > anchorsBefore && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'botWait blocks native relay')

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF2, text: textF2 })).body, { ok: true, value: true })
    assert.equal(inInbox(agent, ridF1), true)
    assert.equal(inInbox(agent, ridF2), true)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    failF1 = true
    const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
    assert.ok(f1EioHits >= 1, `${mode}: F1 EIO must have fired`)

    if (mode === 'transient-first-eio') {
      assert.deepEqual(stop2.body, { ok: true, value: true }, 'transient first cancel EIO must self-heal via retry')
      assert.equal(inInbox(agent, ridF1), false, 'F1 pruned after retry persisted tombstone')
      assert.equal(inInbox(agent, ridF2), false, 'F2 pruned after persisted tombstone')
      goOld.resolve()
      await botWait
      await agent.whenIdle()
      await settle(() => !host.rt.roomActive(room.id), 6000)
      await host.rt.ledger.flush()
      const diskRows = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      for (const rid of [ridF1, ridF2]) {
        assert.equal(diskRows.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === rid).length, 1, `durable tombstone for ${rid}`)
        assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: rid === ridF1 ? textF1 : textF2 })).body, { ok: true, value: true })
      }
      const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      for (const rid of [ridF1, ridF2]) {
        assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: rid, text: rid === ridF1 ? textF1 : textF2 })).body, { ok: true, value: true })
      }
      const chiefSid = host.rt.roomOf(room.id).sessions?.[chief.id]
      if (chiefSid !== undefined) {
        const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
        for (const rid of [ridF1, ridF2]) {
          assert.equal(roomInputs(cEv.events ?? []).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${rid}`)).length, 0)
        }
      }
    } else {
      // Persistent EIO on F1: stop must return error (F2 success never masks F1), F2 is pruned & tombstoned,
      // and F1 MUST remain in agent.inbox so its confirmation proof is never destroyed.
      assert.equal(stop2.body.ok, false, 'persistent F1 cancel EIO must fail stop-room-work honestly')
      assert.equal(inInbox(agent, ridF2), false, 'persisted F2 must still be pruned')
      assert.equal(inInbox(agent, ridF1), true, 'unpersisted F1 must remain in native inbox as confirmation proof')
      await host.rt.ledger.flush()
      assert.equal(await host.root.sessions.flush(agent.session), true)
      const diskRowsBeforeHeal = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      assert.equal(diskRowsBeforeHeal.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF2).length, 1)
      assert.equal(diskRowsBeforeHeal.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF1).length, 0)

      // Cold witness before disk heals: F1 same-ID retry MUST stay idempotent (NOT bot/unavailable), F2 stays cancelled.
      const witnessBeforeHeal = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
      assert.deepEqual((await witnessBeforeHeal.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
      assert.deepEqual((await witnessBeforeHeal.postBot('send', { sessionId: room.id, requestId: ridF2, text: textF2 })).body, { ok: true, value: true })

      // Once disk heals, retrying stop-room-work persists F1's tombstone, prunes F1, and keeps 0 deliveries.
      failF1 = false
      assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
      assert.equal(inInbox(agent, ridF1), false, 'F1 pruned once retried stop persists tombstone')
      goOld.resolve()
      await botWait
      await agent.whenIdle()
      await settle(() => !host.rt.roomActive(room.id), 6000)
      await host.rt.ledger.flush()
      const diskRowsAfterHeal = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
      assert.equal(diskRowsAfterHeal.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF1).length, 1)
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF1, text: textF1 })).body, { ok: true, value: true })
      const chiefSid = host.rt.roomOf(room.id).sessions?.[chief.id]
      if (chiefSid !== undefined) {
        const cEv = await host.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
        assert.equal(roomInputs(cEv.events ?? []).filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF1}`) || ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF2}`)).length, 0)
      }
    }
  }
})

test('PR #3128 R32 P1-3: second stop-room-work cancels confirmed user message already claimed from DSH inbox while paused in prepended agent/pre-step and preserves post-stop deferred images (#1894)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const pngBase64 = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082', 'hex').toString('base64')

  const host = await createRealDshWebHost(t, { withSessionReferences: true })
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(bot => bot.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR32P3', role: 'Writer' })).body.value
  const refSource = (await host.postBot('create-bot', { name: 'RefR32P3', role: 'Source' })).body.value
  const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refSource.id).sessionId
  const room = (await host.postBot('create-room', { name: 'R32ClaimGap', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const refMarker = `r32p3ref-${randomUUID()}`
  assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refMarker })).body, { ok: true, value: true })
  const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
  await refAgent.whenIdle()
  assert.equal(await host.root.sessions.flush(refAgent.session), true)

  const ridOld = randomUUID()
  const ridF = randomUUID()
  const ridPost = randomUUID()
  const markerBot = `r32p3bot-${randomUUID()}`
  const markerF = `r32p3f-${randomUUID()}`
  const markerPost = `r32p3post-${randomUUID()}`
  const textF = `@${chief.name} ${markerF} ${formatSessionReferenceMention({ sessionId: refSid, label: 'Ref' })}`

  const atOld = Promise.withResolvers()
  const goOld = Promise.withResolvers()
  const atClaimed = Promise.withResolvers()
  const goClaimed = Promise.withResolvers()
  const atBotDeliver = Promise.withResolvers()
  const goBotDeliver = Promise.withResolvers()

  const realSave = host.rt.save
  const realDeliver = host.rt.deliver
  const realImages = host.rt.imagesForGroup
  let pausedOld = false
  let imageReadCount = 0
  host.rt.save = async function (...args) {
    if (!pausedOld && [...host.rt.roomProgress.values()].some(r => r.starting && r.userIdentities?.has(`rpc:${ridOld}`))) {
      pausedOld = true
      atOld.resolve()
      await goOld.promise
    }
    return realSave.apply(this, args)
  }
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.text.includes(markerBot) && !args.roomMessageIdentities?.includes(`rpc:${ridF}`)) {
      atBotDeliver.resolve()
      await goBotDeliver.promise
    }
    return realDeliver.call(this, args)
  }
  host.rt.imagesForGroup = async function (images, targetSid) {
    if (targetSid === sid) {
      imageReadCount += 1
      return ['[image: r32 deferred pixel]']
    }
    return realImages.call(this, images, targetSid)
  }
  const offPreStep = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.agent?.id === sid && payload.messages?.some(m => m?.source?.rpcId === ridF)) {
      atClaimed.resolve()
      await goClaimed.promise
    }
    return next()
  }, true)
  t.after(() => {
    goOld.resolve()
    goClaimed.resolve()
    goBotDeliver.resolve()
    offPreStep()
    host.rt.save = realSave
    host.rt.deliver = realDeliver
    host.rt.imagesForGroup = realImages
  })

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridOld, text: `@${writer.name} old-r32p3` })).body, { ok: true, value: true })
  await Promise.race([atOld.promise, delay(6000).then(() => assert.fail('old opening not paused'))])
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })

  const anchorsBefore = host.rt.ledger.records(book).filter(r => r.event === 'anchor').length
  const botPost = host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerBot, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
  await settle(() => host.rt.ledger.records(book).filter(r => r.event === 'anchor').length > anchorsBefore && (host.rt.roomInbox.get(room.id)?.length ?? 0) === 0, 6000, 'botPost waiting')
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })

  goOld.resolve()
  await Promise.race([atClaimed.promise, delay(6000).then(() => assert.fail('F not claimed into prepended pre-step'))])
  await Promise.race([atBotDeliver.promise, delay(6000).then(() => assert.fail('bot round not active'))])

  // Verify F is in the claim gap: out of inbox, no user/message yet, not in roomInbox.
  assert.equal([...(agent.inbox.nextStep ?? []), ...(agent.inbox.nextTurn ?? [])].some(m => m?.source?.rpcId === ridF), false)
  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridF), false)
  assert.equal((host.rt.roomInbox.get(room.id) ?? []).some(m => m?.rpcId === ridF), false)

  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  const diskBeforeRelease = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.equal(diskBeforeRelease.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF).length, 1, 'stop must persist tombstone for claimed-not-yet-landed F')

  goBotDeliver.resolve()
  goClaimed.resolve()
  await botPost
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id), 6000)

  assert.equal(agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridF), false, 'stripped F must never write user/message')

  // Fresh post-stop user request with a deferred image (#1894) must still execute normally once.
  const attachmentsSvc = host.root.get('attachments')
  const origAdmit = attachmentsSvc.admitPromptContent
  attachmentsSvc.admitPromptContent = async content => content.map(block => (
    block?.type === 'image'
      ? { type: 'image', attachment: { attachmentId: 'sha256:r32deferred', mediaType: block.mediaType ?? 'image/png', name: block.name ?? 'r32.png' } }
      : block
  ))
  t.after(() => { attachmentsSvc.admitPromptContent = origAdmit })
  const staged = await host.postBot('stage-image', { mediaType: 'image/png', data: pngBase64, name: 'r32.png' })
  assert.equal(staged.body.ok, true)
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridPost, text: `@${chief.name} ${markerPost}`, images: [staged.body.value.id] })).body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${ridPost}`)), 8000, 'post-stop deferred image request did not complete')
  assert.equal(imageReadCount, 1, 'post-stop deferred image must still be read (#1894)')

  // Live and cold same-ID retries of cancelled F must stay idempotent with 0 deliveries.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
  const chiefSid = host.rt.roomOf(room.id).sessions[chief.id]
  const chiefAgent = host.root.get('agents')?.get(chiefSid)
  if (chiefAgent) { await chiefAgent.whenIdle(); assert.equal(await host.root.sessions.flush(chiefAgent.session), true) }
  await host.rt.ledger.flush()

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withSessionReferences: true })
  assert.deepEqual((await witness.postBot('send', { sessionId: room.id, requestId: ridF, text: textF })).body, { ok: true, value: true })
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const cInputs = roomInputs(cEv.events ?? [])
  assert.equal(cInputs.filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridF}`) || textOf(ev.data).includes(markerF) || textOf(ev.data).includes(refMarker)).length, 0, 'cancelled claimed F must have 0 durable deliveries')
  assert.equal(cInputs.filter(ev => ev.data?.source?.roomMessageIdentities?.includes(`rpc:${ridPost}`) && textOf(ev.data).includes('[image: r32 deferred pixel]')).length, 1, 'post-stop request with deferred image must deliver once')
})

test('PR #3128 R33 P1-1: plain partially deliverable recovered head D (no references, no laterPosts suffix) blocks both external postToRoom and native send from waking ahead of D(Third)', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')
  const currentSection = text => text.split(/Earlier in the group, before this round \(context only\):|This round so far/).at(-1) ?? text

  for (const mode of ['postToRoom', 'native-user']) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR33P1', role: 'Writer' })).body.value
    const third = (await host.postBot('create-bot', { name: 'ThirdR33P1', role: 'Reader' })).body.value
    const room = (await host.postBot('create-room', { name: 'R33PlainFifo', members: [chief.id, writer.id, third.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`

    const registry = host.root.get('agents')
    const handles = new Map()
    const origCreate = registry.create
    const origResume = registry.resume
    registry.create = async function (...args) { const out = await origCreate.apply(this, args); handles.set(out.agent.id, out); return out }
    registry.resume = async function (...args) { const out = await origResume.apply(this, args); handles.set(out.agent.id, out); return out }
    t.after(() => { registry.create = origCreate; registry.resume = origResume })

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-r33-${mode}` })).body, { ok: true, value: true })
    await settle(() => liveRoom.sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000, 'warm Third')
    const thirdSid = liveRoom.sessions[third.id]
    const thirdHandle = handles.get(thirdSid)
    assert.ok(thirdHandle)
    await thirdHandle.agent.whenIdle()
    assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
    await thirdHandle.dispose()

    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridD = randomUUID()
    const ridQ = randomUUID()
    const markerD = `r33d-${mode}-${randomUUID()}`
    const markerQ = `r33q-${mode}-${randomUUID()}`
    const order = []
    let readHits = 0
    let unavailable = true
    const atWriter = Promise.withResolvers()
    const goWriter = Promise.withResolvers()

    const origDeliver = host.rt.deliver
    const origRead = host.rt.readSessionEvidence
    const origQuery = host.rt.queryDeliveryStatus
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
          order.push('D(Writer)')
          atWriter.resolve()
          await goWriter.promise
        } else if (args.toId === third.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
          order.push('D(Third)')
        } else if (args.toId === chief.id && currentSection(args.text).includes(markerQ)) {
          order.push('Q')
        }
      }
      return origDeliver.call(this, args)
    }
    const ioErr = Object.assign(new Error('r33 cold third receipt EIO'), { code: 'EIO' })
    host.rt.readSessionEvidence = async function (targetSid, ...rest) {
      if (targetSid === thirdSid && unavailable) { readHits += 1; return { status: 'error', error: ioErr } }
      return origRead.call(this, targetSid, ...rest)
    }
    host.rt.queryDeliveryStatus = async function (targetSid, ...rest) {
      if (targetSid === thirdSid && unavailable) { readHits += 1; throw ioErr }
      return origQuery.call(this, targetSid, ...rest)
    }
    t.after(() => {
      goWriter.resolve()
      host.rt.deliver = origDeliver
      host.rt.readSessionEvidence = origRead
      host.rt.queryDeliveryStatus = origQuery
    })

    liveRoom.seq += 1
    host.rt.ledger.append(book, { who: 'User', text: `@${writer.name} @${third.name} ${markerD}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridD, time: Date.now() })
    await host.rt.ledger.written(book)
    await host.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
    await Promise.race([atWriter.promise, delay(6000).then(() => assert.fail(`${mode}: D(Writer) did not start`))])
    assert.ok(readHits > 0)

    if (mode === 'native-user') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${chief.name} ${markerQ}` })).body, { ok: true, value: true })
      await agent.whenIdle()
    } else {
      await host.rt.postToRoom(liveRoom, host.rt.botOf(writer.id), markerQ, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
    }
    goWriter.resolve()
    await settle(() => !host.rt.roomActive(room.id), 6000, `${mode}: first partial round did not exit`)
    assert.deepEqual(order, ['D(Writer)'], `${mode}: Q must not wake before unreadable Third heals`)

    unavailable = false
    await settle(() => !host.rt.roomActive(room.id) && order.includes('D(Third)') && order.includes('Q'), 10000, `${mode}: recovery did not finish (order=${order.join(',')})`)
    assert.deepEqual(order, ['D(Writer)', 'D(Third)', 'Q'], `${mode}: strict FIFO required`)

    for (const bot of [chief, writer, third]) {
      const mAgent = registry.get(liveRoom.sessions[bot.id])
      if (mAgent) { await mAgent.whenIdle(); assert.equal(await host.root.sessions.flush(mAgent.session), true) }
    }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    for (const bot of [chief, writer, third]) {
      const ev = await witness.rt.readSessionEvidence(liveRoom.sessions[bot.id], AbortSignal.timeout(5000), { preferPersisted: true })
      assert.equal(ev.persisted, true)
      const inputs = roomInputs(ev.events)
      if (bot.id === chief.id) assert.equal(inputs.filter(e => currentSection(textOf(e.data)).includes(markerQ)).length, 1)
      else assert.equal(inputs.filter(e => e.data?.source?.roomMessageIdentities?.includes(`rpc:${ridD}`)).length, 1)
    }
  }
})

test('PR #3128 R33 P1-2: claimed pre-step stripped while cancel tombstone write is in-flight and later fails with EIO preserves live/cold same-ID confirmation and allows later stop recovery', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR33P2', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R33ClaimPendingWrite', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)

  const warmId = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: warmId, text: `@${chief.name} warm-r33p2` })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${warmId}`)), 6000)

  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const maintenance = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  const ridF = randomUUID()
  const sendBody = { sessionId: room.id, requestId: ridF, text: `@${writer.name} r33p2-claimed-${randomUUID()}` }

  const preAt = Promise.withResolvers()
  const preGo = Promise.withResolvers()
  const writeAt = Promise.withResolvers()
  const writeGo = Promise.withResolvers()
  const origAppendFile = fsPromises.appendFile
  let failEnabled = true
  let eioHits = 0
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (failEnabled && String(path).endsWith(`/${book}.jsonl`) && String(data).includes(ridF) && String(data).includes('"cancelled":true')) {
      eioHits += 1
      writeAt.resolve()
      await writeGo.promise
      throw Object.assign(new Error('r33 persistent claimed cancel EIO'), { code: 'EIO' })
    }
    return origAppendFile.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const offPre = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.agent?.id === sid && payload.messages?.some(m => m?.source?.rpcId === ridF)) {
      preAt.resolve()
      await preGo.promise
    }
    return next()
  }, true)
  t.after(() => {
    maintGo.resolve()
    preGo.resolve()
    writeGo.resolve()
    offPre()
    fsPromises.appendFile = origAppendFile
    syncBuiltinESMExports()
  })

  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', sendBody)).body, { ok: true, value: true })
  assert.equal(await host.root.sessions.flush(agent.session), true)
  maintGo.resolve()
  await maintenance
  await Promise.race([preAt.promise, delay(6000).then(() => assert.fail('F not claimed into pre-step'))])

  const stopping = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([writeAt.promise, delay(6000).then(() => assert.fail('cancel write did not start'))])
  preGo.resolve()
  await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('agent did not exit after filtering F'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)
  writeGo.resolve()

  const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
  assert.equal(stopRes.body.ok, false, 'stop must report persistent cancel EIO')
  assert.ok(eioHits >= 2, 'stop must retry once before failing')
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridF).length, 0)

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  assert.deepEqual((await host.postBot('send', sendBody)).body, { ok: true, value: true }, 'live same-ID retry must stay confirmable')
  assert.deepEqual((await witness.postBot('send', sendBody)).body, { ok: true, value: true }, 'cold same-ID retry must stay confirmable')

  failEnabled = false
  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true }, 'later stop after disk heals must recover missed tombstone')
  await host.rt.ledger.flush()
  const diskRows = readFileSync(join(host.home, 'ledger', `${book}.jsonl`), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  assert.equal(diskRows.filter(r => r.event === 'dispatched' && r.all === true && r.cancelled === true && r.rpcId === ridF).length, 1)
})

test('PR #3128 R33 P2: stop-room-work during DSH agent/request prevents cancelled user and api: messages from writing room user/message while preserving post-stop sends', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const roomInputs = events => events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room')

  for (const prefix of ['', 'api:r33:']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR33Req', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: 'R33RequestStop', members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const rid = `${prefix}${randomUUID()}`
    const marker = `r33req-${randomUUID()}`
    const freshId = randomUUID()
    const freshMarker = `r33fresh-${randomUUID()}`
    const reqAt = Promise.withResolvers()
    const reqGo = Promise.withResolvers()
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    let armed = false

    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (armed && payload.agent?.id === sid) {
        armed = false
        reqAt.resolve()
        await reqGo.promise
      }
      return next()
    }, true)
    t.after(() => { reqGo.resolve(); maintGo.resolve(); offReq() })

    const maintenance = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: `@${writer.name} ${marker}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maintenance

    await Promise.race([reqAt.promise, delay(6000).then(() => assert.fail('agent/request gate not reached'))])
    assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
    reqGo.resolve()
    await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('agent did not become idle'))])
    await settle(() => !host.rt.roomActive(room.id), 5000)

    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0, 'cancelled message paused in agent/request must not append room user/message')

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshId, text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${freshId}`)), 8000, 'post-stop fresh message did not complete')

    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }
    await host.rt.ledger.flush()

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    const wEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(roomInputs(wEv.events).filter(e => e.data?.source?.roomMessageIdentities?.includes(`rpc:${rid}`) || textOf(e.data).includes(marker)).length, 0)
    assert.equal(roomInputs(wEv.events).filter(e => e.data?.source?.roomMessageIdentities?.includes(`rpc:${freshId}`)).length, 1)
  }
})

test('PR #3128 R34 P1-1: completed handoff takeover on superseded room part does not confirm replacement pre-step failure', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR34Handoff', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R34HandoffRoom', members: [chief.id, writer.id] })).body.value
  const liveRoom = host.rt.roomOf(room.id)
  const oldSid = host.rt.sessionOfRoom(liveRoom)
  const book = `group-${room.id}`
  const { agent: oldAgent } = await host.root.sessionController.resolveAgent(oldSid)

  const warmId = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: warmId, text: `@${chief.name} warm-${warmId}` })).body, { ok: true, value: true })
  await oldAgent.whenIdle()
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${warmId}`)), 6000)

  const rid = randomUUID()
  const sendBody = { sessionId: room.id, requestId: rid, text: `@${writer.name} handoff-${rid}` }
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const oldAt = Promise.withResolvers()
  const oldGo = Promise.withResolvers()
  const newAt = Promise.withResolvers()
  const newGo = Promise.withResolvers()

  const offPre = host.root.on('agent/pre-step', async (payload, next) => {
    if (payload.messages.some(m => m.source?.rpcId === rid)) {
      if (payload.agent.id === oldSid) {
        oldAt.resolve()
        await oldGo.promise
      } else {
        newAt.resolve(payload.agent.id)
        await newGo.promise
        throw new Error('R34 isolated replacement pre-step failure')
      }
    }
    return next()
  }, true)
  t.after(() => { maintGo.resolve(); oldGo.resolve(); newGo.resolve(); offPre() })

  const maintenance = oldAgent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('old maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', sendBody)).body, { ok: true, value: true })
  maintGo.resolve()
  await maintenance
  await Promise.race([oldAt.promise, delay(5000).then(() => assert.fail('old part did not claim'))])

  const nextFolder = join(host.baseDir, 'r34-replacement-folder')
  mkdirSync(nextFolder, { recursive: true })
  assert.equal((await host.postBot('update-room', { id: room.id, workDir: nextFolder })).body.ok, true)
  oldGo.resolve()

  const newSid = await Promise.race([newAt.promise, delay(6000).then(() => assert.fail('replacement part did not claim'))])
  assert.notEqual(newSid, oldSid)
  const newAgent = host.root.get('agents').get(newSid)
  newGo.resolve()
  await Promise.race([Promise.all([oldAgent.whenIdle(), newAgent.whenIdle()]), delay(6000).then(() => assert.fail('parts did not settle'))])
  assert.equal(await host.root.sessions.flush(oldAgent.session), true)
  assert.equal(await host.root.sessions.flush(newAgent.session), true)
  await host.rt.ledger.flush()

  const oldEvents = oldAgent.session.snapshotEvents()
  const newEvents = newAgent.session.snapshotEvents()
  assert.equal(oldEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)
  assert.equal(newEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)
  assert.equal(oldEvents.filter(e => e.type === 'turn/end').at(-1)?.data?.reason?.kind, 'completed')
  assert.equal(newEvents.filter(e => e.type === 'turn/end').at(-1)?.data?.reason?.kind, 'error')

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const proof = await witness.rt.findAdmittedForSend({ ref: room.id, sessionId: newSid, requestId: rid })
  assert.equal(proof.admitted, false, 'superseded old part completed takeover must not confirm failed replacement')
  const retry = await witness.postBot('send', sendBody)
  assert.equal(retry.body.ok, false, 'same-ID retry must report unavailable rather than false success')
})

test('PR #3128 R34 P1-2a: durable suffix Q waits behind partially deliverable D while remaining target receipt is unreadable', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR34Fifo', role: 'Writer' })).body.value
  const third = (await host.postBot('create-bot', { name: 'ThirdR34Fifo', role: 'Reader' })).body.value
  const room = (await host.postBot('create-room', { name: 'R34DurableSuffix', members: [chief.id, writer.id, third.id] })).body.value
  const liveRoom = host.rt.roomOf(room.id)
  const sid = host.rt.sessionOfRoom(liveRoom)
  const book = `group-${room.id}`
  const registry = host.root.get('agents')
  const handles = new Map()
  for (const method of ['create', 'resume']) {
    const orig = registry[method]
    registry[method] = async function (...args) {
      const out = await orig.apply(this, args)
      handles.set(out.agent.id, out)
      return out
    }
    t.after(() => { registry[method] = orig })
  }

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-${randomUUID()}` })).body, { ok: true, value: true })
  await settle(() => liveRoom.sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000)
  const thirdSid = liveRoom.sessions[third.id]
  const thirdHandle = handles.get(thirdSid)
  assert.ok(thirdHandle)
  await thirdHandle.agent.whenIdle()
  assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
  await thirdHandle.dispose()

  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()
  const ridD = randomUUID()
  const ridQ = randomUUID()
  const markerD = `r34head-${randomUUID()}`
  const markerQ = `r34tail-${randomUUID()}`
  const order = []
  const writerAt = Promise.withResolvers()
  const writerGo = Promise.withResolvers()
  let thirdBroken = true
  let coldReads = 0
  const err = Object.assign(new Error('R34 isolated cold member EIO'), { code: 'EIO' })
  const origDeliver = host.rt.deliver
  const origQuery = host.rt.queryDeliveryStatus
  const origRead = host.rt.readSessionEvidence
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.toId === writer.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
        order.push('D(Writer)')
        writerAt.resolve()
        await writerGo.promise
      }
      if (args.toId === third.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D(Third)')
      if (args.toId === chief.id && args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  host.rt.queryDeliveryStatus = async function (target, ...args) {
    if (target === thirdSid && thirdBroken) { coldReads += 1; throw err }
    return origQuery.call(this, target, ...args)
  }
  host.rt.readSessionEvidence = async function (target, ...args) {
    if (target === thirdSid && thirdBroken) { coldReads += 1; return { status: 'error', error: err } }
    return origRead.call(this, target, ...args)
  }
  t.after(() => {
    writerGo.resolve()
    host.rt.deliver = origDeliver
    host.rt.queryDeliveryStatus = origQuery
    host.rt.readSessionEvidence = origRead
  })

  liveRoom.seq += 1
  host.rt.ledger.append(book, { who: 'User', text: `@${writer.name} @${third.name} ${markerD}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridD, time: Date.now() })
  liveRoom.seq += 1
  host.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
  await host.rt.ledger.written(book)

  await host.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  await Promise.race([writerAt.promise, delay(5000).then(() => assert.fail('D(Writer) did not start'))])
  assert.ok(coldReads > 0)
  writerGo.resolve()
  await settle(() => !host.rt.roomActive(room.id), 6000)
  assert.deepEqual(order, ['D(Writer)'], 'durable Q must not jump ahead while D(Third) is unreadable')

  thirdBroken = false
  await settle(() => !host.rt.roomActive(room.id) && order.includes('D(Third)') && order.includes('Q'), 8000, 'D(Third) and Q did not finish after heal')
  assert.deepEqual(order, ['D(Writer)', 'D(Third)', 'Q'])
})

test('PR #3128 R34 P1-2b: cold unreadable or non-persisted room session blocks newer durable Q and preserves original FIFO order after heal', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['io', 'nonpersisted']) {
    const first = await createRealDshWebHost(t)
    const roster = (await first.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await first.postBot('create-bot', { name: 'WriterR34Cold', role: 'Writer' })).body.value
    const room = (await first.postBot('create-room', { name: `R34Cold-${mode}`, members: [chief.id, writer.id] })).body.value
    const firstRoom = first.rt.roomOf(room.id)
    const roomSid = first.rt.sessionOfRoom(firstRoom)
    const book = `group-${room.id}`
    const { agent } = await first.root.sessionController.resolveAgent(roomSid)
    await agent.whenIdle()

    const ridD = randomUUID()
    const markerD = `r34coldD-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const relayAt = Promise.withResolvers()
    const relayGo = Promise.withResolvers()
    const origAppend = fsPromises.appendFile
    let failedPendingAppend = false
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (!failedPendingAppend && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
        failedPendingAppend = true
        throw Object.assign(new Error('R34 original write-ahead EIO'), { code: 'EIO' })
      }
      return origAppend.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()
    const origLoad = first.rt.load
    first.rt.load = async function (...args) {
      if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
        && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
        relayAt.resolve()
        await relayGo.promise
      }
      return origLoad.apply(this, args)
    }
    t.after(() => {
      maintGo.resolve()
      relayGo.resolve()
      fsPromises.appendFile = origAppend
      syncBuiltinESMExports()
      first.rt.load = origLoad
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
    maintGo.resolve()
    await maint
    await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
    assert.equal(await first.root.sessions.flush(agent.session), true)
    await first.rt.ledger.flush()
    const diskCut = first.snapshotCrashDisk()
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
    first.rt.load = origLoad
    relayGo.resolve()

    const cold = await createRealDshWebHost(t, { baseDir: diskCut })
    await cold.rt.load()
    const liveRoom = cold.rt.roomOf(room.id)
    const origRead = cold.rt.readSessionEvidence
    const origDeliver = cold.rt.deliver
    let broken = true
    let reads = 0
    const order = []
    const ridQ = randomUUID()
    const markerQ = `r34coldQ-${randomUUID()}`
    cold.rt.readSessionEvidence = async function (sid, ...args) {
      if (sid === roomSid && broken) {
        reads += 1
        if (mode === 'io') return { status: 'error', error: Object.assign(new Error('R34 cold EIO'), { code: 'EIO' }) }
        const r = await origRead.call(this, sid, ...args)
        return r.status === 'ok' ? { ...r, persisted: false } : r
      }
      return origRead.call(this, sid, ...args)
    }
    cold.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
        if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
      }
      return origDeliver.call(this, args)
    }
    t.after(() => { cold.rt.readSessionEvidence = origRead; cold.rt.deliver = origDeliver })

    liveRoom.seq = (liveRoom.seq ?? 0) + 1
    cold.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
    await cold.rt.ledger.written(book)

    const opened = await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 0, `${mode}: must not open Q while cold room evidence is unreadable/non-persisted`)
    assert.ok(reads >= 2)
    assert.deepEqual(order, [], `${mode}: no premature delivery before cold read heals`)

    broken = false
    await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
    await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, `${mode}: both did not deliver after heal`)
    assert.deepEqual(order, ['D', 'Q'], `${mode}: reconstructed native D must precede newer durable Q`)
  }
})

test('PR #3128 R34 P2: stop-room-work while DSH llm.prepareCall awaits aborts before user/message is written', { timeout: 30000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const roster = (await host.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR34Prepare', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R34PrepareTail', members: [chief.id, writer.id] })).body.value
  const liveRoom = host.rt.roomOf(room.id)
  const sid = host.rt.sessionOfRoom(liveRoom)
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()

  const prepAt = Promise.withResolvers()
  const prepGo = Promise.withResolvers()
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  let armed = false
  const llmProto = Object.getPrototypeOf(host.root.llm)
  const origPrepare = llmProto.prepareCall
  assert.equal(typeof origPrepare, 'function')
  llmProto.prepareCall = async function (...args) {
    if (armed) {
      armed = false
      prepAt.resolve()
      await prepGo.promise
    }
    return origPrepare.apply(this, args)
  }
  t.after(() => { prepGo.resolve(); maintGo.resolve(); llmProto.prepareCall = origPrepare })

  const rid = randomUUID()
  const marker = `r34prep-${randomUUID()}`
  const freshId = randomUUID()
  const freshMarker = `r34prep-fresh-${randomUUID()}`
  const maintenance = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: `@${writer.name} ${marker}` })).body, { ok: true, value: true })
  armed = true
  maintGo.resolve()
  await maintenance
  await Promise.race([prepAt.promise, delay(6000).then(() => assert.fail('llm.prepareCall gate not reached'))])
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0)

  assert.deepEqual((await host.postBot('stop-room-work', { roomId: room.id })).body, { ok: true, value: true })
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === rid && host.rt.ledger.isPersisted(book, r)).length, 1)
  prepGo.resolve()
  await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('agent did not settle after stop'))])
  assert.equal(await host.root.sessions.flush(agent.session), true)

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: freshId, text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
  await settle(() => !host.rt.roomActive(room.id) && host.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${freshId}`)), 8000, 'post-stop fresh send did not complete')
  const writerSid = liveRoom.sessions[writer.id]
  const wAgent = host.root.get('agents').get(writerSid)
  if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const [coldRoom, coldWriter] = await Promise.all([
    witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
    witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
  ])
  assert.equal(coldRoom.persisted, true)
  assert.equal(coldWriter.persisted, true)
  assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 0, 'cancelled message paused in llm.prepareCall must not write room user/message')
  assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(marker)).length, 0)
  assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.roomMessageIdentities?.includes(`rpc:${freshId}`)).length, 1)
})

test('PR #3128 R35 P1-1: same-ID retry of durable suffix Q during in-flight partial head D never overtakes D(Third) for disjoint or shared targets', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const shared of [false, true]) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR35Retry', role: 'Writer' })).body.value
    const third = (await host.postBot('create-bot', { name: 'ThirdR35Retry', role: 'Reader' })).body.value
    const room = (await host.postBot('create-room', { name: `R35Retry-${shared ? 'shared' : 'disjoint'}`, members: [chief.id, writer.id, third.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const registry = host.root.get('agents')
    const handles = new Map()
    for (const method of ['create', 'resume']) {
      const orig = registry[method]
      registry[method] = async function (...args) {
        const out = await orig.apply(this, args)
        handles.set(out.agent.id, out)
        return out
      }
      t.after(() => { registry[method] = orig })
    }

    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${third.name} warm-${randomUUID()}` })).body, { ok: true, value: true })
    await settle(() => liveRoom.sessions?.[third.id] !== undefined && !host.rt.roomActive(room.id), 6000)
    const thirdSid = liveRoom.sessions[third.id]
    const thirdHandle = handles.get(thirdSid)
    assert.ok(thirdHandle)
    await thirdHandle.agent.whenIdle()
    assert.equal(await host.root.sessions.flush(thirdHandle.agent.session), true)
    await thirdHandle.dispose()

    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()
    const laterTarget = shared ? third : chief
    const ridD = randomUUID()
    const ridQ = randomUUID()
    const markerD = `r35head-${randomUUID()}`
    const markerQ = `r35tail-${randomUUID()}`
    const order = []
    const writerAt = Promise.withResolvers()
    const writerGo = Promise.withResolvers()
    let thirdBroken = true
    const err = Object.assign(new Error('R35 isolated cold member EIO'), { code: 'EIO' })
    const origDeliver = host.rt.deliver
    const origQuery = host.rt.queryDeliveryStatus
    const origRead = host.rt.readSessionEvidence
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id) {
        if (args.toId === writer.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) {
          order.push('D(Writer)')
          writerAt.resolve()
          await writerGo.promise
        }
        if (args.toId === third.id && args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D(Third)')
        if (args.toId === laterTarget.id && args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
      }
      return origDeliver.call(this, args)
    }
    host.rt.queryDeliveryStatus = async function (target, ...args) {
      if (target === thirdSid && thirdBroken) throw err
      return origQuery.call(this, target, ...args)
    }
    host.rt.readSessionEvidence = async function (target, ...args) {
      if (target === thirdSid && thirdBroken) return { status: 'error', error: err }
      return origRead.call(this, target, ...args)
    }
    t.after(() => {
      writerGo.resolve()
      host.rt.deliver = origDeliver
      host.rt.queryDeliveryStatus = origQuery
      host.rt.readSessionEvidence = origRead
    })

    liveRoom.seq = (liveRoom.seq ?? 0) + 1
    host.rt.ledger.append(book, { who: 'User', text: `@${writer.name} @${third.name} ${markerD}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridD, time: Date.now() })
    liveRoom.seq += 1
    host.rt.ledger.append(book, { who: 'User', text: `@${laterTarget.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
    await host.rt.ledger.written(book)

    await host.rt.recoverPendingRoomLedgerDispatches(room.id, agent)
    await Promise.race([writerAt.promise, delay(5000).then(() => assert.fail('D(Writer) did not start'))])
    assert.equal(host.rt.roomActive(room.id), true)

    // Real same-ID retry of Q while D(Writer) is in-flight and D(Third) is still unreadable.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${laterTarget.name} ${markerQ}` })).body, { ok: true, value: true })
    assert.deepEqual(order, ['D(Writer)'], `shared=${shared}: retry recovery must not wake Q while D is partial`)

    writerGo.resolve()
    await settle(() => !host.rt.roomActive(room.id), 6000)
    assert.deepEqual(order, ['D(Writer)'], `shared=${shared}: Q must remain blocked until D(Third) heals`)

    thirdBroken = false
    await settle(() => !host.rt.roomActive(room.id) && order.includes('D(Third)') && order.includes('Q'), 8000, 'D(Third) and Q did not finish after heal')
    assert.deepEqual(order, ['D(Writer)', 'D(Third)', 'Q'])
  }
})

test('PR #3128 R35 P1-2: cold room read success with rebuild ledger append EIO blocks newer durable Q across direct and automatic retries', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const first = await createRealDshWebHost(t)
  const roster = (await first.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await first.postBot('create-bot', { name: 'WriterR35Rebuild', role: 'Writer' })).body.value
  const room = (await first.postBot('create-room', { name: 'R35RebuildEio', members: [chief.id, writer.id] })).body.value
  const firstRoom = first.rt.roomOf(room.id)
  const roomSid = first.rt.sessionOfRoom(firstRoom)
  const book = `group-${room.id}`
  const { agent } = await first.root.sessionController.resolveAgent(roomSid)
  await agent.whenIdle()

  const ridD = randomUUID()
  const markerD = `r35rebuildD-${randomUUID()}`
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origAppend = fsPromises.appendFile
  let failedOriginalAppend = false
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (!failedOriginalAppend && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedOriginalAppend = true
      throw Object.assign(new Error('R35 original write-ahead EIO'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origLoad = first.rt.load
  first.rt.load = async function (...args) {
    if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
    first.rt.load = origLoad
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await first.root.sessions.flush(agent.session), true)
  await first.rt.ledger.flush()
  const diskCut = first.snapshotCrashDisk()
  first.rt.load = origLoad
  relayGo.resolve()

  const cold = await createRealDshWebHost(t, { baseDir: diskCut })
  await cold.rt.load()
  const liveRoom = cold.rt.roomOf(room.id)
  let rebuildBroken = true
  let rebuildAttempts = 0
  const order = []
  const ridQ = randomUUID()
  const markerQ = `r35rebuildQ-${randomUUID()}`
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (rebuildBroken && String(path).startsWith(cold.baseDir + sep) && String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      rebuildAttempts += 1
      throw Object.assign(new Error('R35 cold rebuild ledger EIO'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
      if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  t.after(() => { cold.rt.deliver = origDeliver })

  liveRoom.seq = (liveRoom.seq ?? 0) + 1
  cold.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
  await cold.rt.ledger.written(book)

  const opened = await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 0, 'direct recovery must not dispatch Q when earlier native D rebuild append hits EIO')
  await settle(() => rebuildAttempts >= 2, 4000, 'automatic retry did not attempt D rebuild')
  assert.deepEqual(order, [], 'automatic retry must also keep Q blocked while D rebuild append hits EIO')

  rebuildBroken = false
  await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, 'D and Q did not finish after EIO healed')
  assert.deepEqual(order, ['D', 'Q'])
})

test('PR #3128 R35 P1-3: mixed cancel EIO (A) and durable cancel (B) in one claimed batch excludes B from transcript/LLM while preserving A and post-stop FIFO order', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const windowName of ['agent/request', 'llm.prepareCall']) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR35Mixed', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R35Mixed-${windowName}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridA = randomUUID()
    const ridB = randomUUID()
    const ridC = randomUUID()
    const markerA = `r35keepA-${randomUUID()}`
    const markerB = `r35stopB-${randomUUID()}`
    const markerC = `r35postC-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    let armed = false
    const pause = async () => {
      if (armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
    }

    const llmProto = Object.getPrototypeOf(host.root.llm)
    const origPrepare = llmProto.prepareCall
    const offReq = windowName === 'agent/request'
      ? host.root.on('agent/request', async (payload, next) => {
          if (payload.agent?.id === sid) await pause()
          return next()
        }, true)
      : () => {}
    if (windowName === 'llm.prepareCall') {
      llmProto.prepareCall = async function (...args) {
        await pause()
        return origPrepare.apply(this, args)
      }
    }

    const requestsWithB = []
    const deliveredOrder = []
    const offStream = host.root.on('llm/stream', (opts, next) => {
      if (opts.sessionId === sid && opts.messages?.some(m => textOf(m).includes(markerB))) requestsWithB.push(true)
      return next()
    }, true)
    const origDeliver = host.rt.deliver
    host.rt.deliver = async function (args) {
      if (args.roomId === room.id && args.toId === writer.id) {
        if (args.text.includes(markerA)) deliveredOrder.push('A')
        if (args.text.includes(markerB)) deliveredOrder.push('B')
        if (args.text.includes(markerC)) deliveredOrder.push('C')
      }
      return origDeliver.call(this, args)
    }
    const origAppend = fsPromises.appendFile
    t.after(() => {
      release.resolve()
      maintGo.resolve()
      offReq()
      offStream()
      llmProto.prepareCall = origPrepare
      fsPromises.appendFile = origAppend
      syncBuiltinESMExports()
      host.rt.deliver = origDeliver
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${windowName} gate not reached`))])

    let failA = 0
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        failA += 1
        throw Object.assign(new Error('R35 isolated cancel EIO for A only'), { code: 'EIO' })
      }
      return origAppend.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const stopRes = await host.postBot('stop-room-work', { roomId: room.id })
    assert.equal(stopRes.body.ok, false, `${windowName}: stop must report persistent EIO for A`)
    assert.ok(failA >= 2)
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()

    // Post-stop new send C arrives before the paused aborted turn releases.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${writer.name} ${markerC}` })).body, { ok: true, value: true })

    release.resolve()
    await Promise.race([agent.whenIdle(), delay(6000).then(() => assert.fail('room agent did not settle'))])
    await settle(() => !host.rt.roomActive(room.id) && deliveredOrder.includes('A') && deliveredOrder.includes('C'), 8000, `${windowName}: A and C did not complete`)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await witness.rt.load()
    const [coldRoom, coldWriter] = await Promise.all([
      witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
      witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    ])
    assert.equal(coldRoom.persisted, true)
    assert.equal(coldWriter.persisted, true)
    const roomUsers = id => coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === id).length
    const memberCopies = marker => coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(marker)).length
    assert.equal(requestsWithB.length, 0, `${windowName}: durably cancelled B must never reach LLM request`)
    assert.equal(roomUsers(ridB), 0, `${windowName}: durably cancelled B must never enter room transcript`)
    assert.equal(memberCopies(markerB), 0, `${windowName}: durably cancelled B must never reach member`)
    assert.equal(roomUsers(ridA), 1, `${windowName}: uncancelled A must be preserved once`)
    assert.equal(roomUsers(ridC), 1, `${windowName}: post-stop C must run once`)
    assert.equal(memberCopies(markerA), 1)
    assert.equal(memberCopies(markerC), 1)
    assert.deepEqual(deliveredOrder, ['A', 'C'], `${windowName}: restored A must precede post-stop C`)
  }
})

test('PR #3128 R36 P1-1: concurrent cold recovery while first native D rebuild append is still unpersisted in memory never supersedes or lets Q overtake D', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const first = await createRealDshWebHost(t)
  const roster = (await first.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await first.postBot('create-bot', { name: 'WriterR36Conc', role: 'Writer' })).body.value
  const room = (await first.postBot('create-room', { name: 'R36ConcurrentRebuild', members: [chief.id, writer.id] })).body.value
  const firstRoom = first.rt.roomOf(room.id)
  const roomSid = first.rt.sessionOfRoom(firstRoom)
  const book = `group-${room.id}`
  const { agent } = await first.root.sessionController.resolveAgent(roomSid)
  await agent.whenIdle()

  const ridD = randomUUID()
  const markerD = `r36concD-${randomUUID()}`
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origAppend = fsPromises.appendFile
  let failedOriginal = false
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (!failedOriginal && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedOriginal = true
      throw Object.assign(new Error('R36 original write-ahead EIO'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origLoad = first.rt.load
  first.rt.load = async function (...args) {
    if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
    first.rt.load = origLoad
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await first.root.sessions.flush(agent.session), true)
  await first.rt.ledger.flush()
  const diskCut = first.snapshotCrashDisk()
  first.rt.load = origLoad
  relayGo.resolve()

  const cold = await createRealDshWebHost(t, { baseDir: diskCut })
  await cold.rt.load()
  const liveRoom = cold.rt.roomOf(room.id)
  const ridQ = randomUUID()
  const markerQ = `r36concQ-${randomUUID()}`
  const order = []
  let broken = true
  let rebuildWrites = 0
  let blockedSeq
  let phantomSupersedes = 0
  const entered = Promise.withResolvers()
  const resumeWrite = Promise.withResolvers()
  const origLedgerAppend = cold.rt.ledger.append
  cold.rt.ledger.append = function (b, rec) {
    if (b === book && rec?.event === 'supersede' && rec.targetSeq === blockedSeq) phantomSupersedes += 1
    return origLedgerAppend.call(this, b, rec)
  }
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (broken && String(path).startsWith(cold.baseDir + sep) && String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      rebuildWrites += 1
      if (rebuildWrites === 1) {
        blockedSeq = JSON.parse(String(data).trim()).seq
        entered.resolve()
        await resumeWrite.promise
      }
      throw Object.assign(new Error('R36 concurrent rebuild EIO'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
      if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  t.after(() => {
    resumeWrite.resolve()
    cold.rt.ledger.append = origLedgerAppend
    cold.rt.deliver = origDeliver
  })

  liveRoom.seq = (liveRoom.seq ?? 0) + 1
  cold.rt.ledger.append(book, { who: 'User', text: `@${chief.name} ${markerQ}`, seq: liveRoom.seq, dispatch: 'pending', rpcId: ridQ, time: Date.now() })
  await cold.rt.ledger.written(book)

  const rec1 = cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.race([entered.promise, delay(5000).then(() => assert.fail('first rebuild append did not pause'))])
  const inMemoryD = cold.rt.ledger.records(book).find(r => r.seq === blockedSeq)
  assert.equal(inMemoryD?.rpcId, ridD)
  assert.equal(cold.rt.ledger.isPersisted(book, inMemoryD), false)

  const rec2 = cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(await Promise.race([rec2, delay(5000).then(() => assert.fail('second recovery did not finish'))]), 0)
  assert.equal(phantomSupersedes, 0, 'concurrent recovery must not supersede unpersisted D')
  resumeWrite.resolve()
  assert.equal(await Promise.race([rec1, delay(5000).then(() => assert.fail('first recovery did not finish'))]), 0)
  assert.deepEqual(order, [], 'Q must stay blocked during concurrent rebuild EIO')

  broken = false
  await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, 'D and Q did not finish after heal')
  assert.deepEqual(order, ['D', 'Q'])
})

test('PR #3128 R36 P1-2: mixed cancel aborts old turn before restore flush so B never enters user/message or LLM even when old turn resumes first or flush returns false', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const scenario of [
    { windowName: 'agent/request', flushReturnsFalse: false },
    { windowName: 'llm.prepareCall', flushReturnsFalse: false },
    { windowName: 'agent/request', flushReturnsFalse: true },
  ]) {
    const { windowName, flushReturnsFalse } = scenario
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR36Flush', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R36Flush-${windowName}-${flushReturnsFalse}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridA = randomUUID()
    const ridB = randomUUID()
    const markerA = `r36keepA-${randomUUID()}`
    const markerB = `r36stopB-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    const restoreFlushAt = Promise.withResolvers()
    const restoreFlushGo = Promise.withResolvers()
    let armed = false
    const pause = async () => {
      if (armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
    }

    const llmProto = Object.getPrototypeOf(host.root.llm)
    const origPrepare = llmProto.prepareCall
    const offReq = windowName === 'agent/request'
      ? host.root.on('agent/request', async (payload, next) => {
          if (payload.agent?.id === sid) await pause()
          return next()
        }, true)
      : () => {}
    if (windowName === 'llm.prepareCall') {
      llmProto.prepareCall = async function (...args) {
        await pause()
        return origPrepare.apply(this, args)
      }
    }

    const requestsWithB = []
    const offStream = host.root.on('llm/stream', (opts, next) => {
      if (opts.sessionId === sid && opts.messages?.some(m => textOf(m).includes(markerB))) requestsWithB.push(true)
      return next()
    }, true)
    const origAppend = fsPromises.appendFile
    const origFlush = host.root.sessions.flush
    t.after(() => {
      release.resolve()
      maintGo.resolve()
      restoreFlushGo.resolve()
      offReq()
      offStream()
      llmProto.prepareCall = origPrepare
      fsPromises.appendFile = origAppend
      syncBuiltinESMExports()
      host.root.sessions.flush = origFlush
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${windowName} gate not reached`))])

    fsPromises.appendFile = async function (path, data, ...rest) {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        throw Object.assign(new Error('R36 isolated cancel EIO for A only'), { code: 'EIO' })
      }
      return origAppend.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    let interceptedFlush = false
    host.root.sessions.flush = async function (s, ...args) {
      if (!interceptedFlush && s === agent.session && agent.inbox.nextStep.some(m => m.source?.rpcId === ridA)) {
        interceptedFlush = true
        restoreFlushAt.resolve()
        await restoreFlushGo.promise
        if (flushReturnsFalse) return false
      }
      return origFlush.call(this, s, ...args)
    }

    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([restoreFlushAt.promise, delay(6000).then(() => assert.fail('restore flush gate not reached'))])

    // Release the paused old turn BEFORE restore flush completes.
    release.resolve()
    await settle(() => agent.status !== 'running', 6000, 'aborted old turn did not exit before flush completed')
    const usersNow = id => agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === id).length
    assert.equal(usersNow(ridB), 0, `${windowName}/${flushReturnsFalse}: B must not cross admission while restore flush awaits`)
    assert.equal(usersNow(ridA), 0, `${windowName}/${flushReturnsFalse}: A must wait until restore flush settles`)

    restoreFlushGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
    assert.equal(stopRes.body.ok, false)
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
    host.root.sessions.flush = origFlush

    await settle(() => agent.status === 'idle' && !host.rt.roomActive(room.id) && usersNow(ridA) === 1, 8000, `${windowName}/${flushReturnsFalse}: restored A did not finish`)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await witness.rt.load()
    const [coldRoom, coldWriter] = await Promise.all([
      witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
      witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    ])
    assert.equal(coldRoom.persisted, true)
    assert.equal(coldWriter.persisted, true)
    assert.equal(requestsWithB.length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridB).length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerB)).length, 0)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerA)).length, 1)
  }
})

test('PR #3128 R37 P1-1: fresh Web send Q during cold native D rebuild append stays blocked behind unpersisted D and executes strictly D then Q after heal', { timeout: 35000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const first = await createRealDshWebHost(t)
  const roster = (await first.postBot('state', {})).body.value
  const chief = roster.bots.find(b => b.id === roster.mainBotId)
  const writer = (await first.postBot('create-bot', { name: 'WriterR37LiveSend', role: 'Writer' })).body.value
  const room = (await first.postBot('create-room', { name: 'R37LiveSendBarrier', members: [chief.id, writer.id] })).body.value
  const firstRoom = first.rt.roomOf(room.id)
  const roomSid = first.rt.sessionOfRoom(firstRoom)
  const book = `group-${room.id}`
  const { agent } = await first.root.sessionController.resolveAgent(roomSid)
  await agent.whenIdle()

  // Warm Chief so Chief's group session already exists before cold cut (warmer than cold Writer).
  const warmId = randomUUID()
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: warmId, text: `@${chief.name} warm-${warmId}` })).body, { ok: true, value: true })
  await agent.whenIdle()
  await settle(() => !first.rt.roomActive(room.id) && first.rt.ledger.records(book).some(r => r.event === 'round' && r.userIdentities?.includes(`rpc:${warmId}`)), 6000)

  const ridD = randomUUID()
  const markerD = `r37liveD-${randomUUID()}`
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origAppend = fsPromises.appendFile
  let failedOriginal = false
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (!failedOriginal && String(path).startsWith(first.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedOriginal = true
      throw Object.assign(new Error('R37 original write-ahead EIO'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origLoad = first.rt.load
  first.rt.load = async function (...args) {
    if (agent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && agent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
    first.rt.load = origLoad
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await first.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await first.root.sessions.flush(agent.session), true)
  await first.rt.ledger.flush()
  const diskCut = first.snapshotCrashDisk()
  first.rt.load = origLoad
  relayGo.resolve()

  const cold = await createRealDshWebHost(t, { baseDir: diskCut })
  await cold.rt.load()
  const ridQ = randomUUID()
  const markerQ = `r37liveQ-${randomUUID()}`
  const order = []
  let broken = true
  let writes = 0
  const atD = Promise.withResolvers()
  const releaseD = Promise.withResolvers()
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (broken && String(path).startsWith(cold.baseDir + sep) && String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      writes += 1
      if (writes === 1) {
        atD.resolve()
        await releaseD.promise
      }
      throw Object.assign(new Error('R37 cold rebuild EIO'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origDeliver = cold.rt.deliver
  cold.rt.deliver = async function (args) {
    if (args.roomId === room.id) {
      if (args.roomMessageIdentities?.includes(`rpc:${ridD}`)) order.push('D')
      if (args.roomMessageIdentities?.includes(`rpc:${ridQ}`)) order.push('Q')
    }
    return origDeliver.call(this, args)
  }
  t.after(() => { releaseD.resolve(); cold.rt.deliver = origDeliver })

  const recovering = cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.race([atD.promise, delay(5000).then(() => assert.fail('D rebuild append did not pause'))])
  const sending = cold.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${chief.name} ${markerQ}` })
  const sendRes = await Promise.race([sending, delay(5000).then(() => assert.fail('live send Q did not return'))])
  assert.deepEqual(sendRes.body, { ok: true, value: true })
  await delay(250)
  releaseD.resolve()
  await Promise.race([recovering, delay(5000).then(() => assert.fail('initial recovery did not settle'))])
  await settle(() => !cold.rt.roomActive(room.id), 5000)
  assert.deepEqual(order, [], 'fresh Web send Q must not deliver while native D rebuild is unpersisted or failing')

  broken = false
  await cold.rt.recoverPendingRoomLedgerDispatches(room.id)
  await settle(() => order.includes('D') && order.includes('Q') && !cold.rt.roomActive(room.id), 8000, 'D and Q did not finish after heal')
  assert.deepEqual(order, ['D', 'Q'], 'cold-reconstructed D must deliver strictly before warmer Chief Q')
})

test('PR #3128 R37 P1-2: mixed cancel aborts old turn before cancel-write retry so durably cancelled B cannot enter transcript or LLM during A retry wait', { timeout: 45000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const windowName of ['agent/request', 'llm.prepareCall']) {
    const host = await createRealDshWebHost(t)
    const roster = (await host.postBot('state', {})).body.value
    const chief = roster.bots.find(b => b.id === roster.mainBotId)
    const writer = (await host.postBot('create-bot', { name: 'WriterR37Retry', role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R37Retry-${windowName}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    await agent.whenIdle()

    const ridA = randomUUID()
    const ridB = randomUUID()
    const markerA = `r37keepA-${randomUUID()}`
    const markerB = `r37stopB-${randomUUID()}`
    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    const retryAt = Promise.withResolvers()
    const retryGo = Promise.withResolvers()
    let armed = false
    const pause = async () => {
      if (armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
    }

    const llmProto = Object.getPrototypeOf(host.root.llm)
    const origPrepare = llmProto.prepareCall
    const offReq = windowName === 'agent/request'
      ? host.root.on('agent/request', async (payload, next) => {
          if (payload.agent?.id === sid) await pause()
          return next()
        }, true)
      : () => {}
    if (windowName === 'llm.prepareCall') {
      llmProto.prepareCall = async function (...args) {
        await pause()
        return origPrepare.apply(this, args)
      }
    }

    const requestsWithB = []
    const offStream = host.root.on('llm/stream', (opts, next) => {
      if (opts.sessionId === sid && opts.messages?.some(m => textOf(m).includes(markerB))) requestsWithB.push(true)
      return next()
    }, true)
    const origAppend = fsPromises.appendFile
    t.after(() => {
      release.resolve()
      maintGo.resolve()
      retryGo.resolve()
      offReq()
      offStream()
      llmProto.prepareCall = origPrepare
      fsPromises.appendFile = origAppend
      syncBuiltinESMExports()
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${windowName} gate not reached`))])

    let failA = 0
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        failA += 1
        if (failA === 2) {
          retryAt.resolve()
          await retryGo.promise
        }
        throw Object.assign(new Error('R37 isolated cancel EIO for A only'), { code: 'EIO' })
      }
      return origAppend.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([retryAt.promise, delay(6000).then(() => assert.fail('A cancel retry gate not reached'))])
    assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridB && host.rt.ledger.isPersisted(book, r)).length, 1)

    // Resume the paused old turn WHILE A's cancel retry write is still paused.
    release.resolve()
    await settle(() => agent.status === 'idle', 6000, 'aborted old turn did not exit while A cancel retry awaited')
    const usersNow = id => agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === id).length
    assert.equal(usersNow(ridB), 0, `${windowName}: B must not enter room transcript while A cancel retries`)
    assert.equal(requestsWithB.length, 0, `${windowName}: B must not enter LLM stream while A cancel retries`)

    retryGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
    assert.equal(stopRes.body.ok, false)
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()

    await settle(() => agent.status === 'idle' && !host.rt.roomActive(room.id) && usersNow(ridA) === 1, 8000, `${windowName}: restored A did not finish`)
    assert.equal(await host.root.sessions.flush(agent.session), true)
    const writerSid = liveRoom.sessions[writer.id]
    const wAgent = host.root.get('agents').get(writerSid)
    if (wAgent) { await wAgent.whenIdle(); assert.equal(await host.root.sessions.flush(wAgent.session), true) }

    const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
    await witness.rt.load()
    const [coldRoom, coldWriter] = await Promise.all([
      witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true }),
      witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    ])
    assert.equal(coldRoom.persisted, true)
    assert.equal(coldWriter.persisted, true)
    assert.equal(requestsWithB.length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridB).length, 0)
    assert.equal(coldRoom.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerB)).length, 0)
    assert.equal(coldWriter.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerA)).length, 1)
  }
})


test('PR #3128 R38 P1-1: fresh Web send Q and external Bot post cannot join or overtake an active cold-reconstructed opener D while D deliver is paused', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const seed = await createRealDshWebHost(t)
  const st = (await seed.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await seed.postBot('create-bot', { name: 'WriterR38P1', role: 'Writer' })).body.value
  const room = (await seed.postBot('create-room', { name: 'R38ColdOpenDeliver', members: [chief.id, writer.id] })).body.value
  const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
  const book = `group-${room.id}`

  // Warm Chief so Chief has an existing session while Writer stays cold.
  const warmMarker = `r38warm${randomUUID().replaceAll('-', '')}`
  assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${warmMarker}` })).body, { ok: true, value: true })
  await settle(() => !seed.rt.roomActive(room.id) && seed.rt.roomOf(room.id).sessions[chief.id] !== undefined, 8000, 'warm chief')
  for (const targetSid of [sid, seed.rt.roomOf(room.id).sessions[chief.id]]) {
    const a = seed.root.get('agents').get(targetSid)
    if (a) { await a.whenIdle(); assert.equal(await seed.root.sessions.flush(a.session), true) }
  }
  await seed.rt.ledger.flush()

  // Seed persisted native user/message D in room session via real DSH flow, cutting before group_relay completes.
  const ridD = randomUUID()
  const markerD = `r38d${randomUUID().replaceAll('-', '')}`
  const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const relayAt = Promise.withResolvers()
  const relayGo = Promise.withResolvers()
  const origSeedAppend = fsPromises.appendFile
  let failedSeedOriginal = false
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (!failedSeedOriginal && String(path).startsWith(seed.baseDir + sep) && String(data).includes(ridD) && String(data).includes('"dispatch":"pending"')) {
      failedSeedOriginal = true
      throw Object.assign(new Error('R38 original write-ahead EIO'), { code: 'EIO' })
    }
    return origSeedAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  const origSeedLoad = seed.rt.load
  seed.rt.load = async function (...args) {
    if (seedAgent.session.snapshotEvents().some(e => e.type === 'tool/call' && e.data?.name === 'group_relay')
      && seedAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.rpcId === ridD)) {
      relayAt.resolve()
      await relayGo.promise
    }
    return origSeedLoad.apply(this, args)
  }
  t.after(() => {
    maintGo.resolve()
    relayGo.resolve()
    fsPromises.appendFile = origSeedAppend
    syncBuiltinESMExports()
    seed.rt.load = origSeedLoad
  })

  const maint = seedAgent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridD, text: `@${writer.name} ${markerD}` })).body, { ok: true, value: true })
  maintGo.resolve()
  await maint
  await Promise.race([relayAt.promise, delay(6000).then(() => assert.fail('native relay did not pause before cut'))])
  assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
  await seed.rt.ledger.flush()
  const disk = seed.snapshotCrashDisk()
  seed.rt.load = origSeedLoad
  fsPromises.appendFile = origSeedAppend
  syncBuiltinESMExports()
  relayGo.resolve()

  const host = await createRealDshWebHost(t, { baseDir: disk })
  await host.rt.load()
  const chiefSid = host.rt.roomOf(room.id).sessions[chief.id]
  const atDeliverD = Promise.withResolvers()
  const releaseDeliverD = Promise.withResolvers()
  const deliveryOrder = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = async function (args) {
    if (args.roomId === room.id && args.toId === writer.id && args.text?.includes(markerD)) {
      atDeliverD.resolve()
      await releaseDeliverD.promise
    }
    const res = await origDeliver.call(this, args)
    if (args.roomId === room.id) {
      const currentSection = args.text?.split('This round so far').at(-1) ?? args.text ?? ''
      if (args.toId === writer.id && currentSection.includes(markerD)) deliveryOrder.push('D')
      if (args.toId === chief.id && currentSection.includes(markerQ)) deliveryOrder.push('Q')
      if (args.toId === chief.id && currentSection.includes(markerBot)) deliveryOrder.push('BOT')
    }
    return res
  }
  t.after(() => {
    releaseDeliverD.resolve()
    host.rt.deliver = origDeliver
  })

  const ridQ = randomUUID()
  const markerQ = `r38q${randomUUID().replaceAll('-', '')}`
  const markerBot = `r38bot${randomUUID().replaceAll('-', '')}`

  const recP = host.rt.recoverPendingRoomLedgerDispatches(room.id)
  await Promise.race([atDeliverD.promise, delay(8000).then(() => assert.fail('cold-reconstructed D did not reach paused deliver'))])

  // While D's round is active and D -> Writer is paused BEFORE delivery, submit fresh Web send Q
  // and an external Bot call targeting warm Chief. Neither may join D's round or deliver ahead of D.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridQ, text: `@${chief.name} ${markerQ}` })).body, { ok: true, value: true })
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()
  await host.rt.postToRoom(host.rt.roomOf(room.id), host.rt.botOf(writer.id), markerBot, { externalPost: true, route: { kind: 'call', to: [chief.id] } })
  await delay(150)

  const activeRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(activeRound, 'D round must still be active while deliver is paused')
  assert.equal(activeRound.userIdentities.has(`rpc:${ridD}`), true, 'active round must own D')
  assert.equal(activeRound.userIdentities.has(`rpc:${ridQ}`), false, 'active round must NOT admit Q while D is undelivered')
  assert.deepEqual(deliveryOrder, [], 'neither Q nor external Bot post may deliver before D')

  const [chiefEvBefore, writerEvBefore] = await Promise.all([
    host.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true }),
    host.rt.roomOf(room.id).sessions[writer.id]
      ? host.rt.readSessionEvidence(host.rt.roomOf(room.id).sessions[writer.id], AbortSignal.timeout(5000), { preferPersisted: true })
      : Promise.resolve({ status: 'not_found', events: [] }),
  ])
  assert.equal((chiefEvBefore.events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerQ)).length, 0, 'Chief must have 0 Q before D delivers')
  assert.equal((chiefEvBefore.events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerBot)).length, 0, 'Chief must have 0 external Bot post before D delivers')
  assert.equal((writerEvBefore.events ?? []).filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(markerD)).length, 0, 'Writer must have 0 D while deliver is paused')

  releaseDeliverD.resolve()
  await recP
  await settle(() => (
    !host.rt.roomActive(room.id)
    && deliveryOrder.includes('D')
    && deliveryOrder.includes('Q')
    && deliveryOrder.includes('BOT')
  ), 12000, `D/Q/BOT did not complete after releasing D (order=${deliveryOrder.join(',')})`)

  assert.equal(deliveryOrder[0], 'D', `D must deliver strictly first (got ${deliveryOrder.join(',')})`)
  assert.equal(deliveryOrder.filter(x => x === 'D').length, 1, 'D must deliver strictly once')
  assert.equal(deliveryOrder.filter(x => x === 'Q').length, 1, 'Q must deliver strictly once')
  assert.equal(deliveryOrder.filter(x => x === 'BOT').length, 1, 'BOT must deliver strictly once')
  assert.ok(host.rt.ledger.records(book).some(r => r.event === 'dispatched' && r.botId === writer.id))
})

test('PR #3128 R38 P1-2: cold restart after pre-stop abort while cancel write is unpersisted recovers uncancelled A (preserving refs/order) and excludes durably cancelled B', { timeout: 120000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['single-all-fail', 'mixed-with-durable-B']) {
    const host = await createRealDshWebHost(t, { withSessionReferences: true })
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR38P2${mode.slice(0, 3)}`, role: 'Writer' })).body.value
    const refBot = (await host.postBot('create-bot', { name: `RefR38P2${mode.slice(0, 3)}`, role: 'Source' })).body.value
    const refSid = (await host.postBot('state', {})).body.value.bots.find(b => b.id === refBot.id).sessionId
    const refText = `r38ref${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await host.postBot('send', { sessionId: refSid, requestId: randomUUID(), text: refText })).body, { ok: true, value: true })
    const { agent: refAgent } = await host.root.sessionController.resolveAgent(refSid)
    await refAgent.whenIdle()
    assert.equal(await host.root.sessions.flush(refAgent.session), true)

    const room = (await host.postBot('create-room', { name: `R38CrashStop-${mode}`, members: [chief.id, writer.id] })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const sid = host.rt.sessionOfRoom(liveRoom)
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)
    const ridA = randomUUID()
    const ridB = randomUUID()
    const markerA = `r38a${randomUUID().replaceAll('-', '')}`
    const markerB = `r38b${randomUUID().replaceAll('-', '')}`
    const textA = `@${writer.name} ${markerA} ${formatSessionReferenceMention({ sessionId: refSid, label: 'RefA' })}`

    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const paused = Promise.withResolvers()
    const release = Promise.withResolvers()
    let armed = false
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid && armed) {
        armed = false
        paused.resolve()
        await release.promise
      }
      return next()
    }, true)

    const origAppend = fsPromises.appendFile
    let aAttempts = 0
    const retryHit = Promise.withResolvers()
    const retryGo = Promise.withResolvers()
    t.after(() => {
      maintGo.resolve()
      release.resolve()
      retryGo.resolve()
      offReq()
      fsPromises.appendFile = origAppend
      syncBuiltinESMExports()
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail(`${mode}: maintenance did not start`))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: textA })).body, { ok: true, value: true })
    if (mode === 'mixed-with-durable-B') {
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridB, text: `@${writer.name} ${markerB}` })).body, { ok: true, value: true })
    }
    armed = true
    maintGo.resolve()
    await maint
    await Promise.race([paused.promise, delay(6000).then(() => assert.fail(`${mode}: turn did not pause at agent/request`))])

    fsPromises.appendFile = async function (path, data, ...rest) {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        aAttempts += 1
        if (aAttempts === 2) {
          retryHit.resolve()
          await retryGo.promise
        }
        throw Object.assign(new Error('R38 isolated cancel EIO for A'), { code: 'EIO' })
      }
      return origAppend.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([retryHit.promise, delay(6000).then(() => assert.fail(`${mode}: A cancel retry did not pause`))])

    // Release the synchronously aborted old turn and flush BEFORE stopRoomWork restores A,
    // then capture the crash disk snapshot at this exact window!
    release.resolve()
    await settle(() => agent.status === 'idle', 6000, `${mode}: aborted old turn did not exit`)
    assert.equal(await host.root.sessions.flush(agent.session), true)

    const preCrashEvents = agent.session.snapshotEvents()
    assert.ok(preCrashEvents.some(e => e.type === 'turn/end' && e.data?.reason?.kind === 'aborted' && e.data?.reason?.reason?.reason === 'ds-bot/stopped'), `${mode}: aborted turn/end must be on disk`)
    assert.equal(preCrashEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: A must have 0 user/message at crash point`)
    if (mode === 'mixed-with-durable-B') {
      assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridB && host.rt.ledger.isPersisted(book, r)).length, 1, `${mode}: B cancel must be persisted at crash point`)
    }
    const crashDisk1 = host.snapshotCrashDisk()
    const crashDisk2 = host.snapshotCrashDisk()

    // Let original host finish cleanly before testing cold restarts.
    retryGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])
    assert.equal(stopRes.body.ok, false)
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()

    // Cold Host 1: same-ID retry of A confirms ok:true (never bot/unavailable) AND startup recovery runs A once (B=0).
    const cold1 = await createRealDshWebHost(t, { baseDir: crashDisk1, withSessionReferences: true })
    await cold1.rt.load()
    const retryARes = await cold1.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })
    assert.deepEqual(retryARes.body, { ok: true, value: true }, `${mode}: cold same-ID retry of A must confirm ok:true`)
    await cold1.rt.recoverPendingRoomLedgerDispatches(room.id)
    const { agent: cold1Agent } = await cold1.root.sessionController.resolveAgent(sid)
    await settle(() => (
      cold1Agent.status === 'idle'
      && !cold1.rt.roomActive(room.id)
      && cold1Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length === 1
    ), 10000, `${mode}: cold1 did not recover A`)
    const cold1Events = cold1Agent.session.snapshotEvents()
    assert.equal(cold1Events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1, `${mode}: cold1 A user/message must be 1`)
    assert.equal(cold1Events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridB).length, 0, `${mode}: cold1 B user/message must be 0`)
    assert.ok(cold1Events.some(e => e.type === 'user/message' && e.data?.source?.kind === 'session-reference'), `${mode}: cold1 must preserve A companion reference message`)

    // Cold Host 2: fresh Web send C on cold restart restores A ahead of C (A then C, B=0).
    const cold2 = await createRealDshWebHost(t, { baseDir: crashDisk2, withSessionReferences: true })
    await cold2.rt.load()
    const ridC = randomUUID()
    const markerC = `r38c${randomUUID().replaceAll('-', '')}`
    assert.deepEqual((await cold2.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
    const { agent: cold2Agent } = await cold2.root.sessionController.resolveAgent(sid)
    await settle(() => (
      cold2Agent.status === 'idle'
      && !cold2.rt.roomActive(room.id)
      && cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length === 1
      && cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: cold2 did not run A and C`)
    const cold2Users = cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.kind === 'user')
    const idxA = cold2Users.findIndex(e => e.data?.source?.rpcId === ridA)
    const idxC = cold2Users.findIndex(e => e.data?.source?.rpcId === ridC)
    assert.ok(idxA >= 0 && idxC > idxA, `${mode}: cold2 must execute restored A before fresh C (idxA=${idxA}, idxC=${idxC})`)
    assert.equal(cold2Users.filter(e => e.data?.source?.rpcId === ridB).length, 0, `${mode}: cold2 B must remain 0`)
  }
})

test('PR #3128 R38 P2: fresh post-stop message C arriving during full-cancel-failure retry is never aborted or parked', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR38P2C', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R38ScopeC', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)

  const ridA = randomUUID()
  const ridC = randomUUID()
  const markerA = `r38p2a${randomUUID().replaceAll('-', '')}`
  const markerC = `r38p2c${randomUUID().replaceAll('-', '')}`

  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const pausedA = Promise.withResolvers()
  const releaseA = Promise.withResolvers()
  const pausedC = Promise.withResolvers()
  const releaseC = Promise.withResolvers()
  let pauseStage = 0
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid) {
      if (pauseStage === 1) {
        pauseStage = 2
        pausedA.resolve()
        await releaseA.promise
      } else if (pauseStage === 3) {
        pauseStage = 4
        pausedC.resolve()
        await releaseC.promise
      }
    }
    return next()
  }, true)

  const origAppend = fsPromises.appendFile
  let aAttempts = 0
  const retryHit = Promise.withResolvers()
  const retryGo = Promise.withResolvers()
  t.after(() => {
    maintGo.resolve()
    releaseA.resolve()
    releaseC.resolve()
    retryGo.resolve()
    offReq()
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
  pauseStage = 1
  maintGo.resolve()
  await maint
  await Promise.race([pausedA.promise, delay(6000).then(() => assert.fail('A did not pause at agent/request'))])

  fsPromises.appendFile = async function (path, data, ...rest) {
    if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
      aAttempts += 1
      if (aAttempts === 2) {
        retryHit.resolve()
        await retryGo.promise
      }
      throw Object.assign(new Error('R38 P2 cancel EIO for A'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const stopping = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([retryHit.promise, delay(6000).then(() => assert.fail('A cancel retry did not pause'))])
  releaseA.resolve()
  await settle(() => agent.status === 'idle', 6000, 'old turn A did not exit')

  // Submit fresh Web send C while A's cancel retry is still hanging; pause C's new turn at agent/request.
  pauseStage = 3
  const sendC = host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })
  await Promise.race([pausedC.promise, delay(6000).then(() => assert.fail('C new turn did not reach agent/request'))])

  // Complete A's failed cancel retry and release C's new turn.
  retryGo.resolve()
  const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not finish'))])
  assert.equal(stopRes.body.ok, false)
  fsPromises.appendFile = origAppend
  syncBuiltinESMExports()
  releaseC.resolve()

  const sendCRes = await Promise.race([sendC, delay(6000).then(() => assert.fail('send C did not finish'))])
  assert.deepEqual(sendCRes.body, { ok: true, value: true }, 'first Web send of C must confirm ok:true (never bot/unavailable)')
  await settle(() => (
    agent.status === 'idle'
    && !host.rt.roomActive(room.id)
    && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
  ), 10000, 'C must execute cleanly without being aborted or parked')
  const cCancelCount = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length
  assert.equal(cCancelCount, 0, 'C must never be swept into stop cancel records')
})


test('PR #3128 R39 P1-1: fresh Web or native prompt C arriving during cancelRoomQueues resolveAgent after old turn exits is never cancelled or dropped', { timeout: 120000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['web-queued', 'native-queued', 'web-running', 'native-running']) {
    const host = await createRealDshWebHost(t)
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR39${mode.replaceAll('-', '')}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R39StopScope-${mode}`, members: [chief.id, writer.id] })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const book = `group-${room.id}`
    const { agent } = await host.root.sessionController.resolveAgent(sid)

    const ridA = randomUUID()
    const ridC = randomUUID()
    const markerA = `r39a${randomUUID().replaceAll('-', '')}`
    const markerC = `r39c${randomUUID().replaceAll('-', '')}`

    const maintAt = Promise.withResolvers()
    const maintGo = Promise.withResolvers()
    const pausedA = Promise.withResolvers()
    const releaseA = Promise.withResolvers()
    const pausedC = Promise.withResolvers()
    const releaseC = Promise.withResolvers()
    const resolvePauseAt = Promise.withResolvers()
    const resolvePauseGo = Promise.withResolvers()
    let stage = 0
    const offReq = host.root.on('agent/request', async (payload, next) => {
      if (payload?.agent?.id === sid) {
        if (stage === 1) {
          stage = 2
          pausedA.resolve()
          await releaseA.promise
        } else if (stage === 3) {
          stage = 4
          pausedC.resolve()
          await releaseC.promise
        }
      }
      return next()
    }, true)

    const origAppend = fsPromises.appendFile
    const origResolveAgent = host.rt.resolveAgent
    let holdCancelQueuesResolve = false
    let heldOnce = false
    host.rt.resolveAgent = async function (targetSid, ...rest) {
      if (holdCancelQueuesResolve && !heldOnce && targetSid === sid) {
        heldOnce = true
        resolvePauseAt.resolve()
        await resolvePauseGo.promise
      }
      return origResolveAgent.call(this, targetSid, ...rest)
    }
    t.after(() => {
      maintGo.resolve()
      releaseA.resolve()
      releaseC.resolve()
      resolvePauseGo.resolve()
      offReq()
      host.rt.resolveAgent = origResolveAgent
      fsPromises.appendFile = origAppend
      syncBuiltinESMExports()
    })

    const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
    await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail(`${mode}: maint not started`))])
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    stage = 1
    maintGo.resolve()
    await maint
    await Promise.race([pausedA.promise, delay(6000).then(() => assert.fail(`${mode}: A did not pause at agent/request`))])

    // Fail A's cancel writes (both pass 1 and retry) while allowing any other record to persist.
    fsPromises.appendFile = async function (path, data, ...rest) {
      if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
        throw Object.assign(new Error('R39 isolated cancel EIO for A'), { code: 'EIO' })
      }
      return origAppend.call(this, path, data, ...rest)
    }
    syncBuiltinESMExports()

    holdCancelQueuesResolve = true
    const stopping = host.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([resolvePauseAt.promise, delay(6000).then(() => assert.fail(`${mode}: cancelRoomQueues resolveAgent pause not reached`))])

    // Let A's synchronously aborted old turn exit BEFORE C arrives.
    releaseA.resolve()
    await settle(() => agent.status === 'idle', 6000, `${mode}: old turn A did not exit`)

    let sendCPromise
    let maintC
    let maintCGo
    if (mode.endsWith('-queued')) {
      // Hold maintenance briefly so C is confirmed in `next-turn` (flushed) while stop's second scan runs.
      const maintCAt = Promise.withResolvers()
      maintCGo = Promise.withResolvers()
      t.after(() => maintCGo.resolve())
      maintC = agent.runMaintenance(() => { maintCAt.resolve(); return maintCGo.promise })
      await Promise.race([maintCAt.promise, delay(5000).then(() => assert.fail(`${mode}: maintC not entered`))])
    } else {
      stage = 3
    }

    if (mode.startsWith('web-')) {
      sendCPromise = host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })
    } else {
      const msgC = {
        id: `native-${ridC}`,
        content: [{ type: 'text', text: `@${chief.name} ${markerC}` }],
        source: { kind: 'user', rpcId: ridC },
      }
      agent.followup(msgC)
      assert.equal(await host.root.sessions.flush(agent.session), true)
      sendCPromise = Promise.resolve({ body: { ok: true, value: true } })
    }

    if (mode.endsWith('-queued')) {
      assert.deepEqual((await sendCPromise).body, { ok: true, value: true }, `${mode}: queued C must confirm ok:true`)
      assert.ok(agent.inbox.nextTurn.some(m => m?.source?.rpcId === ridC), `${mode}: C must sit in next-turn before second scan`)
    } else {
      await Promise.race([pausedC.promise, delay(6000).then(() => assert.fail(`${mode}: running C did not reach agent/request`))])
    }

    // Resume cancelRoomQueues (triggering stop's second scan) and let stop finish.
    resolvePauseGo.resolve()
    const stopRes = await Promise.race([stopping, delay(6000).then(() => assert.fail(`${mode}: stop did not return`))])
    assert.equal(stopRes.body.ok, false)
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()

    if (mode.endsWith('-queued')) {
      maintCGo.resolve()
      await maintC
    } else {
      releaseC.resolve()
      assert.deepEqual((await sendCPromise).body, { ok: true, value: true }, `${mode}: running C must confirm ok:true`)
    }

    await settle(() => (
      agent.status === 'idle'
      && !host.rt.roomActive(room.id)
      && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: C did not land 1 user/message`)

    const cCancels = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC)
    assert.equal(cCancels.length, 0, `${mode}: C must have 0 persisted cancel records`)
    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: C must land exactly 1 user/message`)
  }
})

test('PR #3128 R39 P1-2: if restored A fails on second claim before user/message, second cold restart does not falsely confirm A from stale stop-abort', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR39Cold2', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R39SecondCold', members: [chief.id, writer.id] })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  const { agent } = await host.root.sessionController.resolveAgent(sid)

  const ridA = randomUUID()
  const markerA = `r39cold2a${randomUUID().replaceAll('-', '')}`
  const textA = `@${writer.name} ${markerA}`

  const maintAt = Promise.withResolvers()
  const maintGo = Promise.withResolvers()
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  let armed = false
  const offReq = host.root.on('agent/request', async (payload, next) => {
    if (payload?.agent?.id === sid && armed) {
      armed = false
      paused.resolve()
      await release.promise
    }
    return next()
  }, true)

  const origAppend = fsPromises.appendFile
  let aAttempts = 0
  const retryHit = Promise.withResolvers()
  const retryGo = Promise.withResolvers()
  t.after(() => {
    maintGo.resolve()
    release.resolve()
    retryGo.resolve()
    offReq()
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
  })

  const maint = agent.runMaintenance(() => { maintAt.resolve(); return maintGo.promise })
  await Promise.race([maintAt.promise, delay(5000).then(() => assert.fail('maint not started'))])
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'steer', text: textA })).body, { ok: true, value: true })
  armed = true
  maintGo.resolve()
  await maint
  await Promise.race([paused.promise, delay(6000).then(() => assert.fail('A did not pause at agent/request'))])

  fsPromises.appendFile = async function (path, data, ...rest) {
    if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
      aAttempts += 1
      if (aAttempts === 2) {
        retryHit.resolve()
        await retryGo.promise
      }
      throw Object.assign(new Error('R39 P1-2 cancel EIO for A'), { code: 'EIO' })
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()

  const stopping = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([retryHit.promise, delay(6000).then(() => assert.fail('A cancel retry did not pause'))])
  release.resolve()
  await settle(() => agent.status === 'idle', 6000, 'old turn A did not exit')
  assert.equal(await host.root.sessions.flush(agent.session), true)
  const crashDisk1 = host.snapshotCrashDisk()

  retryGo.resolve()
  assert.equal((await Promise.race([stopping, delay(6000).then(() => assert.fail('stop did not return'))])).body.ok, false)
  fsPromises.appendFile = origAppend
  syncBuiltinESMExports()

  // Cold Host 1: auto-restores A, then fails A's second claim in agent/pre-step before user/message.
  const cold1 = await createRealDshWebHost(t, { baseDir: crashDisk1 })
  await cold1.rt.load()
  let trippedSecondClaim = false
  const offPreStep = cold1.root.on('agent/pre-step', async (payload, next) => {
    if (payload?.agent?.id === sid && !trippedSecondClaim && (payload.messages ?? []).some(m => m?.source?.rpcId === ridA)) {
      trippedSecondClaim = true
      throw new Error('R39 simulated second claim failure before user/message')
    }
    return next()
  }, true)
  t.after(() => offPreStep())

  await cold1.rt.recoverPendingRoomLedgerDispatches(room.id)
  const { agent: cold1Agent } = await cold1.root.sessionController.resolveAgent(sid)
  await settle(() => trippedSecondClaim && cold1Agent.status === 'idle', 8000, 'second claim did not fail and go idle')
  assert.equal(await cold1.root.sessions.flush(cold1Agent.session), true)
  await cold1.rt.ledger.flush()

  const cold1Events = cold1Agent.session.snapshotEvents()
  assert.equal(cold1Events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, 'cold1 must have 0 user/message for A')
  assert.equal(cold1Agent.inbox.nextStep.length + cold1Agent.inbox.nextTurn.length, 0, 'cold1 inbox must be empty after failed second claim')
  const crashDisk2 = cold1.snapshotCrashDisk()

  // Cold Host 2: stale first ds-bot/stopped abort must NOT falsely confirm A when there is no
  // recovery path left (either A lands 1 user/message on retry, or same-ID retry explicitly
  // returns bot/unavailable — never ok:true with 0 user/message).
  const cold2 = await createRealDshWebHost(t, { baseDir: crashDisk2 })
  await cold2.rt.load()
  const preRetryEvidence = await cold2.rt.findAdmittedForSend({ ref: room.id, sessionId: sid, requestId: ridA, callerSupplied: true })
  assert.equal(preRetryEvidence.admitted, false, 'stale ds-bot/stopped abort must NOT report admitted:true after restored claim failed with error')

  const retryRes = await cold2.postBot('send', { sessionId: room.id, requestId: ridA, text: textA })
  const { agent: cold2Agent } = await cold2.root.sessionController.resolveAgent(sid)
  await settle(() => cold2Agent.status === 'idle' && !cold2.rt.roomActive(room.id), 10000, 'cold2 did not settle')
  const aLanded = cold2Agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length
  if (retryRes.body.ok === true) {
    assert.equal(aLanded, 1, 'if same-ID retry confirms ok:true, A must land 1 user/message')
  } else {
    assert.equal(retryRes.body.error?.code, 'bot/unavailable', 'when DSH dedups previously-errored requestId, host must return bot/unavailable instead of false ok:true')
    assert.equal(aLanded, 0)
  }
})

test('PR #3128 R40 P1-1: cold room stop awaiting readSessionEvidence preserves subsequently confirmed Web & native prompts while still cancelling pre-stop cold pending input', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['web', 'native', 'web-with-prestop-cold']) {
    const seed = await createRealDshWebHost(t)
    const st = (await seed.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await seed.postBot('create-bot', { name: `WriterR40Cold${mode}`, role: 'Writer' })).body.value
    const room = (await seed.postBot('create-room', { name: `R40Cold${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
    const book = `group-${room.id}`

    let ridA
    let coldBaseDir
    if (mode === 'web-with-prestop-cold') {
      const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
      const seedMaintAt = Promise.withResolvers()
      const seedMaintGo = Promise.withResolvers()
      const seedMaint = seedAgent.runMaintenance(() => { seedMaintAt.resolve(); return seedMaintGo.promise })
      await Promise.race([seedMaintAt.promise, delay(5000).then(() => assert.fail(`${mode}: seed maintenance not started`))])
      ridA = randomUUID()
      assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'queue', text: `@${chief.name} prestop-${ridA}` })).body, { ok: true, value: true })
      assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
      const snapDisk = seed.snapshotCrashDisk()
      seedMaintGo.resolve()
      await seedMaint
      await seedAgent.whenIdle()
      coldBaseDir = snapDisk
    } else {
      coldBaseDir = seed.snapshotCrashDisk()
    }

    const cold = await createRealDshWebHost(t, { baseDir: coldBaseDir })
    await cold.rt.load()
    assert.equal(cold.root.get('agents').get(sid), undefined, `${mode}: room agent must start cold`)

    const atEvidence = Promise.withResolvers()
    const resumeEvidence = Promise.withResolvers()
    const atMaint = Promise.withResolvers()
    const resumeMaint = Promise.withResolvers()
    const origReadEvidence = cold.rt.readSessionEvidence
    let heldEvidence = false
    cold.rt.readSessionEvidence = async function (requested, ...args) {
      if (requested === sid && !heldEvidence) {
        heldEvidence = true
        atEvidence.resolve()
        await resumeEvidence.promise
      }
      return origReadEvidence.call(this, requested, ...args)
    }
    t.after(() => {
      resumeEvidence.resolve()
      resumeMaint.resolve()
      cold.rt.readSessionEvidence = origReadEvidence
    })

    const stopPromise = cold.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([atEvidence.promise, delay(6000).then(() => assert.fail(`${mode}: stop did not reach readSessionEvidence`))])

    const { agent } = await cold.root.sessionController.resolveAgent(sid)
    const maint = agent.runMaintenance(() => { atMaint.resolve(); return resumeMaint.promise })
    await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail(`${mode}: cold maintenance not started`))])

    const ridC = randomUUID()
    const textC = `@${chief.name} poststop-${ridC}`
    if (mode === 'native') {
      const promptRes = await cold.root.sessionController.prompt(
        { requestId: ridC, sessionId: sid, mode: 'queue', content: [{ type: 'text', text: textC }] },
        AbortSignal.timeout(5000),
      )
      assert.equal(promptRes.accepted, true, `${mode}: native prompt must be accepted`)
    } else {
      assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: ridC, text: textC })).body, { ok: true, value: true })
    }
    assert.equal(await cold.root.sessions.flush(agent.session), true)
    assert.ok(agent.inbox.nextTurn.some(m => m.source?.rpcId === ridC), `${mode}: C must be queued in nextTurn`)

    resumeEvidence.resolve()
    assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail(`${mode}: stop did not return`))])).body.ok, true)

    const cCancels = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC)
    assert.equal(cCancels.length, 0, `${mode}: post-stop C must have 0 cancel records`)
    assert.equal(agent.inbox.nextTurn.some(m => m.source?.rpcId === ridC), true, `${mode}: post-stop C must stay queued`)
    if (ridA !== undefined) {
      const aCancels = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA)
      assert.equal(aCancels.length, 1, `${mode}: pre-stop cold A must be durably cancelled`)
      assert.equal(cold.rt.ledger.isPersisted(book, aCancels[0]), true, `${mode}: A cancel record must be persisted`)
    }

    resumeMaint.resolve()
    await maint
    await settle(() => (
      agent.status === 'idle'
      && !cold.rt.roomActive(room.id)
      && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: C did not land 1 user/message`)

    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: C must land strictly once`)
    if (ridA !== undefined) {
      assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: pre-stop cold A must land 0 user/message`)
    }
  }
})

test('PR #3128 R40 P1-2: stop second scan preserves waiting members of a brand-new post-stop everyone round', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const onFirstMemberStream = Promise.withResolvers()
  const resumeFirstMember = Promise.withResolvers()
  const atCleanup = Promise.withResolvers()
  const resumeCleanup = Promise.withResolvers()
  const marker = `r40ordered-${randomUUID()}`
  let firstMemberHit = false
  let sid
  const memberStreamSessions = []

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      if (opts.sessionId === sid || !opts.messages.some(m => textOf(m).includes(marker))) return
      memberStreamSessions.push(opts.sessionId)
      if (firstMemberHit) return
      firstMemberHit = true
      onFirstMemberStream.resolve()
      await resumeFirstMember.promise
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR40Ord', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R40Ordered', members: [chief.id, writer.id], admin: chief.id })).body.value
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  assert.equal((await host.postBot('update-room', { id: room.id, mode: 'everyone' })).body.ok, true)

  const { agent } = await host.root.sessionController.resolveAgent(sid)
  await agent.whenIdle()

  const directed = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.role === 'room') directed.push(args.toId)
    return origDeliver.call(this, args)
  }
  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup) {
      heldCleanup = true
      atCleanup.resolve()
      await resumeCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    resumeCleanup.resolve()
    resumeFirstMember.resolve()
    host.rt.deliver = origDeliver
    host.rt.resolveAgent = origResolveAgent
  })

  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues resolveAgent'))])

  const rid = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: rid, text: marker })).body, { ok: true, value: true })
  await Promise.race([onFirstMemberStream.promise, delay(8000).then(() => assert.fail('post-stop ordered round did not reach first member'))])

  const round = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(round !== undefined, 'fresh post-stop round must be running')
  const statuses = () => Object.fromEntries(round.slots.map(slot => [slot.id, slot.status]))
  assert.equal(statuses()[chief.id], 'speaking', 'first member must be speaking before stop resumes')
  assert.equal(statuses()[writer.id], 'waiting', 'second member must be waiting before stop resumes')

  resumeCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('stop did not return'))])).body.ok, true)
  assert.equal(statuses()[writer.id], 'waiting', 'second scan of older stop must NOT cancel waiting slot of brand-new round')

  resumeFirstMember.resolve()
  await settle(() => agent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'fresh ordered round did not complete')

  assert.deepEqual(directed, [chief.id, writer.id], 'both Chief and Writer must be delivered strictly once in order')
  assert.equal(memberStreamSessions.length, 2, 'both member streams must observe the message')
  const cancels = host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === rid)
  assert.equal(cancels.length, 0, 'fresh post-stop round must have 0 cancel records')
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === rid).length, 1)

  assert.equal(await host.root.sessions.flush(agent.session), true)
  await host.rt.ledger.flush()
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const witnessRoom = witness.rt.roomOf(room.id)
  for (const bot of [chief, writer]) {
    const mSid = witnessRoom.sessions[bot.id]
    assert.ok(mSid !== undefined, `witness must have persisted session for ${bot.name}`)
    const mEv = await witness.rt.readSessionEvidence(mSid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(mEv.status, 'ok')
    const landed = mEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'room' && textOf(e.data).includes(marker))
    assert.equal(landed.length, 1, `witness ${bot.name} must have persisted C strictly once`)
  }
})

test('PR #3128 R41 P1-1: cold room stop awaiting readSessionEvidence blocks unpaused pre-stop A across queue and steer claims while preserving post-stop C', { timeout: 90000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['queue', 'steer']) {
    const seed = await createRealDshWebHost(t)
    const st = (await seed.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await seed.postBot('create-bot', { name: `WriterR41Cold${mode}`, role: 'Writer' })).body.value
    const room = (await seed.postBot('create-room', { name: `R41Cold${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
    const book = `group-${room.id}`

    const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
    const seedMaintAt = Promise.withResolvers()
    const seedMaintGo = Promise.withResolvers()
    const seedMaint = seedAgent.runMaintenance(() => { seedMaintAt.resolve(); return seedMaintGo.promise })
    await Promise.race([seedMaintAt.promise, delay(5000).then(() => assert.fail(`${mode}: seed maintenance not started`))])
    const ridA = randomUUID()
    const markerA = `r41colda-${mode}-${randomUUID()}`
    assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'queue', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
    assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
    assert.equal(seed.rt.ledger.records(book).filter(r => r.rpcId === ridA).length, 0, `${mode}: A must have no ledger row on seed disk`)
    const snapDisk = seed.snapshotCrashDisk()
    seedMaintGo.resolve()
    await seedMaint
    await seedAgent.whenIdle()

    const cold = await createRealDshWebHost(t, { baseDir: snapDisk })
    await cold.rt.load()
    assert.equal(cold.root.get('agents').get(sid), undefined, `${mode}: room agent must start cold`)

    const deliveredTexts = []
    const origDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === room.id && args.role === 'room') deliveredTexts.push(String(args.text ?? ''))
      return origDeliver.call(this, args)
    }
    const atEvidence = Promise.withResolvers()
    const resumeEvidence = Promise.withResolvers()
    const origReadEvidence = cold.rt.readSessionEvidence
    let heldEvidence = false
    let readSawC = false
    const ridC = randomUUID()
    const markerC = `r41coldc-${mode}-${randomUUID()}`
    cold.rt.readSessionEvidence = async function (requested, ...args) {
      if (requested === sid && !heldEvidence) {
        heldEvidence = true
        atEvidence.resolve()
        await resumeEvidence.promise
        const res = await origReadEvidence.call(this, requested, ...args)
        readSawC = Array.isArray(res?.events) && res.events.some(e => JSON.stringify(e).includes(ridC))
        return res
      }
      return origReadEvidence.call(this, requested, ...args)
    }
    t.after(() => {
      resumeEvidence.resolve()
      cold.rt.deliver = origDeliver
      cold.rt.readSessionEvidence = origReadEvidence
    })

    const stopPromise = cold.postBot('stop-room-work', { roomId: room.id })
    await Promise.race([atEvidence.promise, delay(6000).then(() => assert.fail(`${mode}: stop did not reach readSessionEvidence`))])

    // Open room agent and send C via native sessionController.prompt WITHOUT pausing A in agent/pre-step.
    const { agent } = await cold.root.sessionController.resolveAgent(sid)
    const promptRes = await cold.root.sessionController.prompt(
      { requestId: ridC, sessionId: sid, mode, content: [{ type: 'text', text: `@${writer.name} ${markerC}` }] },
      AbortSignal.timeout(5000),
    )
    assert.equal(promptRes.accepted, true, `${mode}: native C must be accepted`)
    assert.equal(await cold.root.sessions.flush(agent.session), true, `${mode}: C must flush to disk before cold evidence read`)

    // Give DSH a brief window to attempt claiming/running unpaused A while stop is still paused on cold read.
    await delay(120)
    assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: A must be gated before user/message while cold evidence read is in flight`)

    resumeEvidence.resolve()
    const stopRes = await Promise.race([stopPromise, delay(8000).then(() => assert.fail(`${mode}: stop did not return`))])
    assert.deepEqual(stopRes.body, { ok: true, value: true }, `${mode}: stop must report true because pre-stop cold A was cancelled`)
    assert.equal(readSawC, true, `${mode}: cold evidence read must have observed flushed C on disk`)

    await settle(() => (
      agent.status === 'idle'
      && !cold.rt.roomActive(room.id)
      && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
    ), 10000, `${mode}: post-stop C did not finish`)

    const roomEvents = agent.session.snapshotEvents()
    assert.equal(roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: pre-stop A must land 0 user/message`)
    assert.equal(roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: post-stop C must land 1 user/message`)
    assert.equal(deliveredTexts.filter(txt => txt.includes(markerA)).length, 0, `${mode}: pre-stop A must have 0 member deliveries`)
    assert.equal(deliveredTexts.filter(txt => txt.includes(markerC)).length, 1, `${mode}: post-stop C must have 1 member delivery`)

    const cancelsA = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA)
    const cancelsC = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC)
    assert.equal(cancelsA.length, 1, `${mode}: pre-stop A must have 1 cancel record`)
    assert.equal(cold.rt.ledger.isPersisted(book, cancelsA[0]), true, `${mode}: A cancel record must be persisted`)
    assert.equal(cancelsC.length, 0, `${mode}: post-stop C must have 0 cancel records`)

    assert.equal(await cold.root.sessions.flush(agent.session), true)
    await cold.rt.ledger.flush()
    const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
    await witness.rt.load()
    const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
    assert.equal(wEv.status, 'ok')
    assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0, `${mode}: witness A must have 0 user/message`)
    assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1, `${mode}: witness C must have 1 user/message`)
    assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA).length, 1)
    assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)
  }
})

test('PR #3128 R41 P1-2: old round stop resuming member resolveAgent after old turn exits never cancels brand-new post-stop round member turn', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r41olda-${randomUUID()}`
  const markerC = `r41newc-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atNewChiefStream = Promise.withResolvers()
  const releaseNewChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let freshSignal
  let sawOldChief = false
  let sawNewChief = false

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      if (!sawOldChief && joined.includes(markerA)) {
        sawOldChief = true
        chiefSid = actualSid
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!sawNewChief && actualSid === chiefSid && joined.includes(markerC)) {
        sawNewChief = true
        freshSignal = opts.signal
        atNewChiefStream.resolve()
        await releaseNewChiefStream.promise
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR41Member', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R41OldMemberStop', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  assert.equal((await host.postBot('update-room', { id: room.id, mode: 'everyone' })).body.ok, true)

  const directedC = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.role === 'room' && String(args.text ?? '').includes(markerC)) {
      directedC.push(args.toId)
    }
    return origDeliver.call(this, args)
  }
  const origResolveAgent = host.rt.resolveAgent
  let heldChiefResolve = false
  let armChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseNewChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    host.rt.deliver = origDeliver
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Open old round A; Chief is streaming, Writer is waiting.
  const ridA = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridA, text: markerA })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])
  const oldRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(oldRound !== undefined, 'old round must be active')
  assert.equal(oldRound.slots.find(s => s.id === chief.id)?.status, 'speaking')
  assert.equal(oldRound.slots.find(s => s.id === writer.id)?.status, 'waiting')

  // 2. Start stop-room-work and pause ONLY stopMemberWork's resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])
  assert.equal(oldRound.abort.signal.aborted, true, 'old round must already be aborted synchronously')

  // 3. Let old Chief turn and old round exit completely, then send fresh C to start a brand-new round.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  await settle(() => chiefAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old Chief turn and old round did not exit')

  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: markerC })).body, { ok: true, value: true })
  await Promise.race([atNewChiefStream.promise, delay(8000).then(() => assert.fail('new Chief stream for C did not start'))])
  const newRound = [...host.rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(newRound !== undefined && newRound !== oldRound, 'new round must be a distinct round instance')
  assert.equal(newRound.abort.signal.aborted, false, 'new round must not be aborted')
  assert.equal(newRound.slots.find(s => s.id === chief.id)?.status, 'speaking')
  assert.equal(newRound.slots.find(s => s.id === writer.id)?.status, 'waiting')

  // 4. Release old stop's resolveAgent(chiefSid) while Chief is streaming C in the brand-new round.
  assert.equal(freshSignal?.aborted, false, 'new Chief stream signal must be live before old stop resumes')
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })
  assert.equal(freshSignal?.aborted, false, 'old stop must NOT abort new Chief stream signal')
  assert.equal(newRound.abort.signal.aborted, false, 'new round must stay un-aborted after old stop finishes')
  assert.equal(chiefAgent.status, 'running', 'new Chief turn must stay running after old stop finishes')

  // 5. Release new Chief stream and wait for the entire new round (Chief + Writer) to complete.
  releaseNewChiefStream.resolve()
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id) && chiefAgent.status === 'idle', 10000, 'new round did not finish')

  assert.deepEqual(directedC, [chief.id, writer.id], 'both Chief and Writer must receive C once in order')
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0, 'C must have 0 cancel records')

  const writerSid = host.rt.roomOf(room.id).sessions[writer.id]
  const writerAgent = host.root.get('agents').get(writerSid)
  assert.ok(writerAgent !== undefined, 'Writer agent must have run')
  await writerAgent.whenIdle()
  assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
  assert.equal(await host.root.sessions.flush(writerAgent.session), true)
  assert.equal(await host.root.sessions.flush(roomAgent.session), true)
  await host.rt.ledger.flush()

  // Verify Chief's C turn completed normally (not aborted) and produced a real reply on both live and cold witness.
  const verifyMemberTurnCompleted = (events, label) => {
    const idxUser = events.findIndex(e => e.type === 'user/message' && textOf(e.data).includes(markerC))
    assert.ok(idxUser >= 0, `${label}: must have user/message for C`)
    const after = events.slice(idxUser + 1)
    const turnEnd = after.find(e => e.type === 'turn/end')
    assert.ok(turnEnd !== undefined, `${label}: must have turn/end after C`)
    assert.notEqual(turnEnd.data?.reason?.kind, 'aborted', `${label}: C turn must NOT be aborted (${JSON.stringify(turnEnd.data?.reason)})`)
    const assistantAfter = after.slice(0, after.indexOf(turnEnd)).some(e => e.type === 'assistant/message')
    assert.equal(assistantAfter, true, `${label}: must have produced an assistant reply for C`)
  }
  verifyMemberTurnCompleted(chiefAgent.session.snapshotEvents(), 'live Chief')
  verifyMemberTurnCompleted(writerAgent.session.snapshotEvents(), 'live Writer')

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  const wEv = await witness.rt.readSessionEvidence(writerSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(cEv.status, 'ok')
  assert.equal(wEv.status, 'ok')
  verifyMemberTurnCompleted(cEv.events, 'cold witness Chief')
  verifyMemberTurnCompleted(wEv.events, 'cold witness Writer')
})

test('PR #3128 R42 P1-1: cold cancel failing twice consecutively fails stop explicitly and never writes a late tombstone after A lands in user/message', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const seed = await createRealDshWebHost(t)
  const st = (await seed.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await seed.postBot('create-bot', { name: 'WriterR42ColdFail', role: 'Writer' })).body.value
  const room = (await seed.postBot('create-room', { name: 'R42ColdDoubleEio', members: [chief.id, writer.id], admin: chief.id })).body.value
  const sid = seed.rt.sessionOfRoom(seed.rt.roomOf(room.id))
  const book = `group-${room.id}`

  const { agent: seedAgent } = await seed.root.sessionController.resolveAgent(sid)
  const seedMaintAt = Promise.withResolvers()
  const seedMaintGo = Promise.withResolvers()
  const seedMaint = seedAgent.runMaintenance(() => { seedMaintAt.resolve(); return seedMaintGo.promise })
  await Promise.race([seedMaintAt.promise, delay(5000).then(() => assert.fail('seed maintenance not started'))])
  const ridA = randomUUID()
  const markerA = `r42colda-${randomUUID()}`
  assert.deepEqual((await seed.postBot('send', { sessionId: room.id, requestId: ridA, mode: 'queue', text: `@${writer.name} ${markerA}` })).body, { ok: true, value: true })
  assert.equal(await seed.root.sessions.flush(seedAgent.session), true)
  const snapDisk = seed.snapshotCrashDisk()
  seedMaintGo.resolve()
  await seedMaint
  await seedAgent.whenIdle()

  const cold = await createRealDshWebHost(t, { baseDir: snapDisk })
  await cold.rt.load()
  assert.equal(cold.root.get('agents').get(sid), undefined)

  const atEvidence = Promise.withResolvers()
  const resumeEvidence = Promise.withResolvers()
  const origReadEvidence = cold.rt.readSessionEvidence
  let heldEvidence = false
  cold.rt.readSessionEvidence = async function (requested, ...args) {
    if (requested === sid && !heldEvidence) {
      heldEvidence = true
      atEvidence.resolve()
      await resumeEvidence.promise
    }
    return origReadEvidence.call(this, requested, ...args)
  }

  const origAppend = fsPromises.appendFile
  let aCancelAttempts = 0
  fsPromises.appendFile = async function (path, data, ...rest) {
    if (String(path).endsWith(`${book}.jsonl`) && String(data).includes(ridA) && String(data).includes('"cancelled":true')) {
      aCancelAttempts += 1
      if (aCancelAttempts <= 2) {
        throw Object.assign(new Error(`R42 cold cancel EIO #${aCancelAttempts}`), { code: 'EIO' })
      }
    }
    return origAppend.call(this, path, data, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    resumeEvidence.resolve()
    cold.rt.readSessionEvidence = origReadEvidence
    fsPromises.appendFile = origAppend
    syncBuiltinESMExports()
  })

  const stopPromise = cold.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atEvidence.promise, delay(6000).then(() => assert.fail('stop did not reach readSessionEvidence'))])

  const ridC = randomUUID()
  const markerC = `r42coldc-${randomUUID()}`
  const { agent } = await cold.root.sessionController.resolveAgent(sid)
  const promptRes = await cold.root.sessionController.prompt(
    { requestId: ridC, sessionId: sid, mode: 'steer', content: [{ type: 'text', text: `@${writer.name} ${markerC}` }] },
    AbortSignal.timeout(5000),
  )
  assert.equal(promptRes.accepted, true)
  assert.equal(await cold.root.sessions.flush(agent.session), true)
  await delay(100)
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 0)

  resumeEvidence.resolve()
  const stopRes = await Promise.race([stopPromise, delay(8000).then(() => assert.fail('stop did not return'))])
  assert.equal(stopRes.body.ok, false, 'stop must fail explicitly when cold cancel fails twice consecutively')
  assert.equal(aCancelAttempts, 2, 'must NOT attempt a 3rd late cancel write after cold boundary was released')

  await settle(() => (
    agent.status === 'idle'
    && !cold.rt.roomActive(room.id)
    && agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length === 1
  ), 10000, 'room did not settle after failed cold cancel')

  const roomEvents = agent.session.snapshotEvents()
  const aLanded = roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length
  const cLanded = roomEvents.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length
  const cancelsA = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA).length
  const cancelsC = cold.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length
  assert.equal(aLanded, 1, 'uncancelled A must land in room transcript when its cancel failed twice')
  assert.equal(cancelsA, 0, 'A must have 0 cancel records when it was admitted to transcript')
  assert.equal(cLanded, 1, 'C must land strictly once')
  assert.equal(cancelsC, 0, 'C must have 0 cancel records')

  assert.equal(await cold.root.sessions.flush(agent.session), true)
  await cold.rt.ledger.flush()
  const witness = await createRealDshWebHost(t, { baseDir: cold.snapshotCrashDisk() })
  await witness.rt.load()
  const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(wEv.status, 'ok')
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridA).length, 1)
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.rpcId === ridC).length, 1)
  assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridA).length, 0)
  assert.equal(witness.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)
})

test('PR #3128 R42 P1-2: old stop resuming member resolveAgent after new round and turn already ended never kills background job from new round', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r42joba-${randomUUID()}`
  const markerC = `r42jobc-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  const newJobDone = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let sawOldChief = false
  let startedNewJob = false
  let newJobId
  let newJobCancelCount = 0

  const host = await createRealDshWebHost(t, {
    withJobs: true,
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      if (!sawOldChief && joined.includes(markerA)) {
        sawOldChief = true
        chiefSid = actualSid
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!startedNewJob && actualSid === chiefSid && joined.includes(markerC)) {
        startedNewJob = true
        const jobs = hostRef.root.get('jobs')
        assert.ok(jobs !== undefined, 'real DSH jobs service must exist')
        newJobId = jobs.start({
          kind: 'bash',
          label: 'R42 new round background job',
          owner: chiefSid,
          run: () => ({
            done: newJobDone.promise,
            cancel: () => {
              newJobCancelCount += 1
              newJobDone.resolve({ status: 'killed' })
            },
          }),
        })
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR42Job', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R42JobRace', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`
  assert.equal((await host.postBot('update-room', { id: room.id, mode: 'everyone' })).body.ok, true)

  const origResolveAgent = host.rt.resolveAgent
  let armChiefResolve = false
  let heldChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    newJobDone.resolve({ status: 'completed', result: 'cleanup' })
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Open old round A and pause Chief streaming.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: markerA })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])

  // 2. Start stop-room-work, pausing at stopMemberWork's resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])

  // 3. Let old Chief turn and old round finish completely.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old round did not exit')

  // 4. Send C; Chief starts a real background job, AND BOTH C's Chief turn and C's room round finish while job stays running.
  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: markerC })).body, { ok: true, value: true })
  await settle(() => (
    startedNewJob
    && chiefAgent.status === 'idle'
    && roomAgent.status === 'idle'
    && !host.rt.roomActive(room.id)
  ), 10000, 'new round C did not finish while background job stayed running')
  assert.ok(host.rt.runningJobs(chiefSid).some(job => job.id === newJobId), 'new round background job must still be running before old stop resumes')

  // 5. Resume old stop; it MUST NOT kill the background job started by the newer round.
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })

  assert.equal(newJobCancelCount, 0, 'old stop must NOT call cancel on background job started by newer round')
  assert.ok(host.rt.runningJobs(chiefSid).some(job => job.id === newJobId), 'background job started by newer round must remain running after old stop finishes')
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)

  assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(cEv.status, 'ok')
  const killedJobSettled = cEv.events.some(e => e.type === 'job/settled' && e.data?.jobId === newJobId && e.data?.status === 'killed')
  assert.equal(killedJobSettled, false, 'cold disk witness must have no killed job/settled for newer round job')
})

test('PR #3128 R42 P1-3: late-completing stop-room-work never re-parks an active group goal already woken by a post-stop Web send', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerC = `r42goalc-${randomUUID()}`
  const atNewChiefStream = Promise.withResolvers()
  const releaseNewChiefStream = Promise.withResolvers()
  const atCleanup = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  let sid
  let chiefId
  let roomId
  let hostRef
  let sawC = false

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      if (!sawC && opts.messages.some(m => textOf(m).includes(markerC))) {
        sawC = true
        atNewChiefStream.resolve()
        await releaseNewChiefStream.promise
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR42Goal', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R42GoalWake', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const book = `group-${room.id}`

  // Start a real active group goal via the real `group_goal` tool.
  const liveRoom = host.rt.roomOf(room.id)
  const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.ok(goalTool !== undefined, 'real group_goal tool must be registered')
  const startedGoal = await goalTool.execute(
    {
      action: 'start',
      group: room.name,
      title: 'Ship R42',
      objective: 'Keep goal awake after post-stop user message',
      acceptance: 'done',
      stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
    },
    { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
  )
  assert.match(String(startedGoal), /Started\./, 'group_goal start must succeed')
  assert.equal(liveRoom.goal?.status, 'active')

  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()

  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup) {
      heldCleanup = true
      atCleanup.resolve()
      await releaseCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseCleanup.resolve()
    releaseNewChiefStream.resolve()
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Start stop-room-work and pause at cancelRoomQueues resolveAgent(sid).
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues resolveAgent'))])
  assert.equal(liveRoom.goal.idle, true, 'stop must park active goal synchronously at stop entry')

  // 2. Send fresh C via real Web send; C wakes the goal (`idle` cleared).
  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
  await Promise.race([atNewChiefStream.promise, delay(8000).then(() => assert.fail('C did not reach Chief stream'))])
  assert.notEqual(liveRoom.goal.idle, true, 'post-stop user message C must wake the parked goal')
  const revAfterWake = liveRoom.goal.revision

  // 3. Let old stop finish; it MUST NOT re-park the goal back to `idle: true`.
  releaseCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('stop did not return'))])).body.ok, true)
  assert.notEqual(liveRoom.goal.idle, true, 'late-completing old stop must NOT re-park goal woken by C')
  assert.equal(liveRoom.goal.revision, revAfterWake, 'late-completing old stop must NOT bump goal revision')

  // Persist and verify cold disk witness while C's round is still awake (before goalDrive's
  // own idle-nudge ceiling parks it on empty mock replies).
  await host.rt.save()
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  assert.notEqual(witness.rt.roomOf(room.id)?.goal?.idle, true, 'cold disk witness must preserve awake goal state')

  // Release Chief's stream and verify `goalDrive` actually advances (nudges >= 1) instead of
  // staying silently stuck in `idle: true`.
  releaseNewChiefStream.resolve()
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id) && liveRoom.goal.nudges >= 1, 10000, 'C round and goalDrive did not advance')
  assert.equal(host.rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.rpcId === ridC).length, 0)
})

test('PR #3128 R43 P1-1: late-completing stop-room-work preserves a post-stop goal check nudge already queued in room inbox so admin receives it once', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerC = `r43goalnudgec-${randomUUID()}`
  const atCleanup = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  const atGoalMaint = Promise.withResolvers()
  const releaseGoalMaint = Promise.withResolvers()
  const host = await createRealDshWebHost(t)

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR43Goal', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R43GoalNudge', members: [chief.id, writer.id], admin: chief.id })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const liveRoom = host.rt.roomOf(room.id)

  const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.ok(goalTool !== undefined)
  assert.match(String(await goalTool.execute(
    {
      action: 'start',
      group: room.name,
      title: 'Ship R43',
      objective: 'Preserve post-stop goal check nudge across late stop',
      acceptance: 'done',
      stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
    },
    { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
  )), /Started\./)

  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()

  const adminDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.role === 'room') {
      adminDeliveries.push(String(args.text ?? ''))
    }
    return origDeliver.call(this, args)
  }

  let maintPromise
  const origGoalDrive = host.rt.goalDrive
  let armedGoalDrive = false
  host.rt.goalDrive = async function (targetRoom, targetRound, ...rest) {
    if (armedGoalDrive && targetRoom?.id === room.id && targetRound?.userMessage === true) {
      armedGoalDrive = false
      maintPromise = roomAgent.runMaintenance(() => {
        atGoalMaint.resolve()
        return releaseGoalMaint.promise
      })
      await Promise.race([atGoalMaint.promise, delay(5000).then(() => assert.fail('room maintenance did not start before goalDrive'))])
    }
    return origGoalDrive.call(this, targetRoom, targetRound, ...rest)
  }

  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup && new Error().stack.includes('cancelRoomQueues')) {
      heldCleanup = true
      atCleanup.resolve()
      await releaseCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseCleanup.resolve()
    releaseGoalMaint.resolve()
    host.rt.deliver = origDeliver
    host.rt.goalDrive = origGoalDrive
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Start old stop-room-work and hold it at cancelRoomQueues.
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues'))])
  assert.equal(liveRoom.goal.idle, true)

  // 2. Send C via real Web send; hold roomAgent in maintenance so C's goalDrive nudge stays queued in inbox.
  armedGoalDrive = true
  const ridC = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: ridC, text: `@${writer.name} ${markerC}` })).body, { ok: true, value: true })
  await settle(() => (
    liveRoom.goal.nudges >= 1
    && roomAgent.inbox.nextTurn.some(m => m?.source?.role === 'goal' && m?.source?.goal === 'nudge')
  ), 10000, 'post-stop goalDrive did not queue nudge into room inbox')
  const queuedNudge = roomAgent.inbox.nextTurn.find(m => m?.source?.role === 'goal' && m?.source?.goal === 'nudge')
  assert.ok(queuedNudge !== undefined)
  const nudgeMsgId = queuedNudge.id
  assert.equal(await host.root.sessions.flush(roomAgent.session), true)

  // 3. Let old stop-room-work finish; it MUST NOT delete the post-stop goal check nudge from inbox.
  releaseCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body.ok, true)
  assert.notEqual(liveRoom.goal.idle, true, 'goal must remain awake')
  assert.equal(roomAgent.inbox.nextTurn.some(m => m.id === nudgeMsgId), true, 'old stop must NOT delete post-stop goal check nudge from inbox')

  // 4. Release maintenance and verify the goal check lands once in room transcript and reaches admin once.
  releaseGoalMaint.resolve()
  await maintPromise
  await settle(() => (
    roomAgent.status === 'idle'
    && !host.rt.roomActive(room.id)
    && roomAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.id === nudgeMsgId)
    && adminDeliveries.some(txt => txt.includes('Goal check from DS Bot:'))
  ), 10000, 'queued post-stop goal check nudge was not delivered to admin')

  assert.equal(roomAgent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.id === nudgeMsgId).length, 1)
  assert.equal(adminDeliveries.filter(txt => txt.includes('Goal check from DS Bot:')).length >= 1, true, 'admin must receive the post-stop goal check')

  assert.equal(await host.root.sessions.flush(roomAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(wEv.status, 'ok')
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.id === nudgeMsgId).length, 1, 'cold witness must have 1 persisted user/message for post-stop goal check')
})

test('PR #3128 R43 P1-2: old stop resuming after newer round closes pre-stop direct secret card A while keeping post-stop direct secret card C actionable on live and cold disk', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r43seca-${randomUUID()}`
  const markerC = `r43secc-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let sawOld = false
  let sawNew = false

  const host = await createRealDshWebHost(t, {
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      const reqSecretTool = hostRef.rt.teamTools.find(entry => entry.name === 'request_secret')
      if (!sawOld && joined.includes(markerA)) {
        sawOld = true
        chiefSid = actualSid
        await reqSecretTool.execute({ name: 'R43_KEY_OLD', purpose: 'Old secret A' }, { agent: { id: chiefSid }, concludeTurn() {} })
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!sawNew && actualSid === chiefSid && joined.includes(markerC)) {
        sawNew = true
        await reqSecretTool.execute({ name: 'R43_KEY_NEW', purpose: 'New secret C' }, { agent: { id: chiefSid }, concludeTurn() {} })
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR43Sec', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R43SecretScope', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  const origResolveAgent = host.rt.resolveAgent
  let armChiefResolve = false
  let heldChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve && new Error().stack.includes('stopMemberWork')) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Send A -> Chief creates direct secret card A while streaming.
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerA}` })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])
  const cardA = (host.rt.state.secretRequests[chief.id] ?? []).find(r => r.name === 'R43_KEY_OLD')
  assert.ok(cardA !== undefined && cardA.status === 'pending', 'card A must be pending at stop entry')

  // 2. Start stop-room-work, holding stopMemberWork at resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])

  // 3. Let old round exit, then send C -> Chief creates direct secret card C and finishes C's round.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old round did not exit')

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
  await settle(() => sawNew && chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'new round C did not finish')
  const cardC = (host.rt.state.secretRequests[chief.id] ?? []).find(r => r.name === 'R43_KEY_NEW')
  assert.ok(cardC !== undefined && cardC.status === 'pending', 'card C must be pending before old stop resumes')

  // 4. Resume old stop -> old card A MUST be canceled (and persisted), new card C MUST stay pending!
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })
  assert.equal(cardA.status, 'canceled', 'pre-stop direct secret card A must be canceled by old stop')
  assert.equal(cardA.closedByStop, true)
  assert.equal(cardC.status, 'pending', 'post-stop direct secret card C must stay pending')

  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const coldA = (witness.rt.state.secretRequests[chief.id] ?? []).find(r => r.id === cardA.id)
  const coldC = (witness.rt.state.secretRequests[chief.id] ?? []).find(r => r.id === cardC.id)
  assert.equal(coldA?.status, 'canceled', 'cold witness must persist card A as canceled')
  assert.equal(coldC?.status, 'pending', 'cold witness must persist card C as pending')
  const cancelARes = await witness.postBot('secret-cancel', { requestId: cardA.id })
  assert.equal(cancelARes.body.ok, false, 'cold canceled card A must no longer be actionable')
  const cancelCRes = await witness.postBot('secret-cancel', { requestId: cardC.id })
  assert.equal(cancelCRes.body.ok, true, 'cold pending card C must remain actionable')
})

test('PR #3128 R43 P2-1: old stop resuming after newer round clears queued real tool-jobs notice for pre-stop job A while preserving post-stop job C notice', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const markerA = `r43noticea-${randomUUID()}`
  const markerC = `r43noticec-${randomUUID()}`
  const atOldChiefStream = Promise.withResolvers()
  const releaseOldChiefStream = Promise.withResolvers()
  const atStopMemberResolve = Promise.withResolvers()
  const releaseStopMemberResolve = Promise.withResolvers()
  const atChiefMaint = Promise.withResolvers()
  const releaseChiefMaint = Promise.withResolvers()
  const jobADone = Promise.withResolvers()
  const jobCDone = Promise.withResolvers()
  let sid
  let chiefSid
  let chiefId
  let roomId
  let hostRef
  let jobAId
  let jobCId
  let sawOld = false
  let sawNew = false

  const host = await createRealDshWebHost(t, {
    withJobs: true,
    onStream: async (opts) => {
      const actualSid = hostRef?.rt.originalSessionId?.(opts) ?? opts.sessionId
      const currentChiefSid = hostRef?.rt.roomOf(roomId)?.sessions?.[chiefId]
      if (actualSid === sid || typeof currentChiefSid !== 'string' || actualSid !== currentChiefSid) return
      const joined = opts.messages.map(textOf).join('\n')
      if (!sawOld && joined.includes(markerA)) {
        sawOld = true
        chiefSid = actualSid
        jobAId = hostRef.root.jobs.start({
          kind: 'bash',
          label: 'Pre-stop job A',
          owner: chiefSid,
          run: () => ({ done: jobADone.promise, cancel: () => jobADone.resolve({ status: 'killed' }) }),
        })
        atOldChiefStream.resolve()
        await releaseOldChiefStream.promise
      } else if (!sawNew && actualSid === chiefSid && joined.includes(markerC)) {
        sawNew = true
        jobCId = hostRef.root.jobs.start({
          kind: 'bash',
          label: 'Post-stop job C',
          owner: chiefSid,
          run: () => ({ done: jobCDone.promise, cancel: () => jobCDone.resolve({ status: 'killed' }) }),
        })
      }
    },
  })

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR43Notice', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R43JobNotice', members: [chief.id, writer.id], admin: chief.id })).body.value
  hostRef = host
  roomId = room.id
  chiefId = chief.id
  sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))

  const origResolveAgent = host.rt.resolveAgent
  let armChiefResolve = false
  let heldChiefResolve = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (armChiefResolve && chiefSid !== undefined && requested === chiefSid && !heldChiefResolve && new Error().stack.includes('stopMemberWork')) {
      heldChiefResolve = true
      atStopMemberResolve.resolve()
      await releaseStopMemberResolve.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseOldChiefStream.resolve()
    releaseStopMemberResolve.resolve()
    releaseChiefMaint.resolve()
    jobADone.resolve({ status: 'completed', result: 'cleanup-a' })
    jobCDone.resolve({ status: 'completed', result: 'cleanup-c' })
    host.rt.resolveAgent = origResolveAgent
  })

  // 1. Old round A starts real jobA (running at stop entry).
  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerA}` })).body, { ok: true, value: true })
  await Promise.race([atOldChiefStream.promise, delay(8000).then(() => assert.fail('old Chief stream did not start'))])
  assert.ok(host.rt.runningJobs(chiefSid).some(j => j.id === jobAId))

  // 2. Start stop-room-work pausing at stopMemberWork resolveAgent(chiefSid).
  armChiefResolve = true
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atStopMemberResolve.promise, delay(6000).then(() => assert.fail('stop did not reach stopMemberWork resolveAgent(chiefSid)'))])

  // 3. Let old round exit, send C to start real jobC and finish C's round.
  releaseOldChiefStream.resolve()
  const chiefAgent = host.root.get('agents').get(chiefSid)
  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await settle(() => chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 8000, 'old round did not exit')

  assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${markerC}` })).body, { ok: true, value: true })
  await settle(() => sawNew && chiefAgent.status === 'idle' && roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 10000, 'new round C did not finish')

  // 4. Hold Chief in maintenance and settle BOTH jobA and jobC so both real tool-jobs notices queue in inbox.
  const chiefMaint = chiefAgent.runMaintenance(() => {
    atChiefMaint.resolve()
    return releaseChiefMaint.promise
  })
  await Promise.race([atChiefMaint.promise, delay(5000).then(() => assert.fail('Chief maintenance did not start'))])
  jobADone.resolve({ status: 'completed', result: 'old-job-a-output' })
  jobCDone.resolve({ status: 'completed', result: 'new-job-c-output' })
  const inboxNotices = () => [...(chiefAgent.inbox.nextStep ?? []), ...(chiefAgent.inbox.nextTurn ?? [])].filter(m => m?.source?.kind === 'tool-jobs')
  await settle(() => (
    inboxNotices().some(m => textOf(m).includes(jobAId))
    && inboxNotices().some(m => textOf(m).includes(jobCId))
  ), 6000, 'both real tool-jobs notices did not queue in Chief inbox')

  // 5. Release old stop: MUST remove jobA notice, flush removal to disk before returning, and preserve jobC notice.
  releaseStopMemberResolve.resolve()
  assert.deepEqual((await Promise.race([stopPromise, delay(8000).then(() => assert.fail('old stop did not finish'))])).body, { ok: true, value: true })
  assert.equal(inboxNotices().some(m => textOf(m).includes(jobAId)), false, 'old stop must remove queued tool-jobs notice for pre-stop job A')
  assert.equal(inboxNotices().some(m => textOf(m).includes(jobCId)), true, 'old stop must preserve queued tool-jobs notice for post-stop job C')

  // 5b. Immediately snapshot crash disk BEFORE releasing maintenance or calling any extra flush:
  // restarting from this exact cut point and waking Chief with a fresh Web message must NOT revive jobA.
  const immediateCutDisk = host.snapshotCrashDisk()
  const immediateCold = await createRealDshWebHost(t, { baseDir: immediateCutDisk })
  await immediateCold.rt.load()
  const { agent: coldChiefAgent } = await immediateCold.root.sessionController.resolveAgent(chiefSid)
  const coldInboxNotices = [...(coldChiefAgent.inbox.nextStep ?? []), ...(coldChiefAgent.inbox.nextTurn ?? [])].filter(m => m?.source?.kind === 'tool-jobs')
  assert.equal(coldInboxNotices.some(m => textOf(m).includes(jobAId)), false, 'immediate cold snapshot must NOT restore removed pre-stop job A notice')
  assert.equal(coldInboxNotices.some(m => textOf(m).includes(jobCId)), true, 'immediate cold snapshot must preserve post-stop job C notice')
  const wakeMarker = `r44wake-${randomUUID()}`
  assert.deepEqual((await immediateCold.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${chief.name} ${wakeMarker}` })).body, { ok: true, value: true })
  await settle(() => (
    coldChiefAgent.status === 'idle'
    && !immediateCold.rt.roomActive(room.id)
    && coldChiefAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId))
  ), 10000, 'immediate cold host did not process preserved job C notice')
  const coldCutEvents = coldChiefAgent.session.snapshotEvents()
  assert.equal(coldCutEvents.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobAId)).length, 0, 'immediate cold cut must have 0 user/message for pre-stop job A notice')
  assert.equal(coldCutEvents.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId)).length, 1, 'immediate cold cut must have 1 user/message for post-stop job C notice')

  // 6. Release maintenance on live host and verify cold witness sees ONLY jobC's notice in transcript (0 for jobA, 1 for jobC).
  releaseChiefMaint.resolve()
  await chiefMaint
  await settle(() => (
    chiefAgent.status === 'idle'
    && chiefAgent.session.snapshotEvents().some(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId))
  ), 8000, 'post-stop job C notice did not land in Chief transcript')

  assert.equal(await host.root.sessions.flush(chiefAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const cEv = await witness.rt.readSessionEvidence(chiefSid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(cEv.status, 'ok')
  const noticesA = cEv.events.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobAId))
  const noticesC = cEv.events.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'tool-jobs' && textOf(e.data).includes(jobCId))
  assert.equal(noticesA.length, 0, 'cold witness must have 0 user/message for pre-stop job A notice')
  assert.equal(noticesC.length, 1, 'cold witness must have 1 user/message for post-stop job C notice')
})

test('PR #3128 R44 P1: pre-stop goal-control resume paused across rt.save() never borrows post-stop stopGen or wakes admin after stop succeeds', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const atResumeSave = Promise.withResolvers()
  const releaseResumeSave = Promise.withResolvers()
  const atCleanup = Promise.withResolvers()
  const releaseCleanup = Promise.withResolvers()
  const atMaint = Promise.withResolvers()
  const releaseMaint = Promise.withResolvers()
  const host = await createRealDshWebHost(t)

  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const writer = (await host.postBot('create-bot', { name: 'WriterR44Resume', role: 'Writer' })).body.value
  const room = (await host.postBot('create-room', { name: 'R44ResumeStop', members: [chief.id, writer.id], admin: chief.id })).body.value
  const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
  const liveRoom = host.rt.roomOf(room.id)

  const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
  assert.ok(goalTool !== undefined)
  assert.match(String(await goalTool.execute(
    {
      action: 'start',
      group: room.name,
      title: 'Ship R44',
      objective: 'Pre-stop resume must not survive newer stop',
      acceptance: 'done',
      stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
    },
    { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
  )), /Started\./)
  const goalId = liveRoom.goal.id
  assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)
  assert.equal(liveRoom.goal.status, 'paused')

  const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
  await roomAgent.whenIdle()

  const adminDeliveries = []
  const origDeliver = host.rt.deliver
  host.rt.deliver = function (args) {
    if (args.roomId === room.id && args.toId === chief.id && args.role === 'room') {
      adminDeliveries.push(String(args.text ?? ''))
    }
    return origDeliver.call(this, args)
  }

  const origSave = host.rt.save
  let armResumeSave = false
  let heldResumeSave = false
  host.rt.save = async function (...args) {
    if (armResumeSave && !heldResumeSave && new Error().stack.includes('goalControl')) {
      heldResumeSave = true
      const out = await origSave.apply(this, args)
      atResumeSave.resolve()
      await releaseResumeSave.promise
      return out
    }
    return origSave.apply(this, args)
  }

  const origResolveAgent = host.rt.resolveAgent
  let heldCleanup = false
  host.rt.resolveAgent = async function (requested, ...args) {
    if (requested === sid && !heldCleanup && new Error().stack.includes('cancelRoomQueues')) {
      heldCleanup = true
      atCleanup.resolve()
      await releaseCleanup.promise
    }
    return origResolveAgent.call(this, requested, ...args)
  }
  t.after(() => {
    releaseResumeSave.resolve()
    releaseCleanup.resolve()
    releaseMaint.resolve()
    host.rt.deliver = origDeliver
    host.rt.save = origSave
    host.rt.resolveAgent = origResolveAgent
  })

  // Hold roomAgent in maintenance so any queued relay stays observable in inbox until stop returns.
  const maint = roomAgent.runMaintenance(() => { atMaint.resolve(); return releaseMaint.promise })
  await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail('maintenance did not start'))])

  // 1. Start pre-stop `goal-control` resume and pause right across its `rt.save()`.
  armResumeSave = true
  const resumePromise = host.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })
  await Promise.race([atResumeSave.promise, delay(6000).then(() => assert.fail('resume did not reach rt.save'))])

  // 2. User presses Stop AFTER resume was accepted; hold stop at cancelRoomQueues.
  const stopPromise = host.postBot('stop-room-work', { roomId: room.id })
  await Promise.race([atCleanup.promise, delay(6000).then(() => assert.fail('stop did not reach cancelRoomQueues'))])
  assert.equal(liveRoom.goal.idle, true, 'stop must park the goal synchronously at stop entry')

  // 3. Resume's save returns while stop is in flight; resume must NOT borrow post-stop stopGen or enqueue.
  releaseResumeSave.resolve()
  assert.equal((await Promise.race([resumePromise, delay(6000).then(() => assert.fail('resume did not return'))])).body.ok, true)

  // 4. Finish stop and release maintenance: admin must NOT be woken and room must have 0 `[Goal resumed]` user/message.
  releaseCleanup.resolve()
  assert.equal((await Promise.race([stopPromise, delay(6000).then(() => assert.fail('stop did not return'))])).body.ok, true)
  assert.equal(roomAgent.inbox.nextTurn.some(m => m?.source?.role === 'goal' && m?.source?.goal === 'resume'), false, 'stale pre-stop resume must NOT remain in room inbox after stop')

  releaseMaint.resolve()
  await maint
  await settle(() => roomAgent.status === 'idle' && !host.rt.roomActive(room.id), 6000, 'room did not settle')
  await delay(150)

  assert.equal(liveRoom.goal.idle, true, 'goal must remain parked after stop')
  assert.equal(roomAgent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data?.source?.role === 'goal' && e.data?.source?.goal === 'resume').length, 0, 'pre-stop resume must land 0 user/message in room transcript')
  assert.equal(adminDeliveries.length, 0, 'admin must NOT be woken by pre-stop resume after stop succeeded')

  assert.equal(await host.root.sessions.flush(roomAgent.session), true)
  const witness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  await witness.rt.load()
  const wEv = await witness.rt.readSessionEvidence(sid, AbortSignal.timeout(5000), { preferPersisted: true })
  assert.equal(wEv.status, 'ok')
  assert.equal(wEv.events.filter(e => e.type === 'user/message' && e.data?.source?.role === 'goal' && e.data?.source?.goal === 'resume').length, 0, 'cold witness must have 0 resume user/message')
  assert.equal(witness.rt.roomOf(room.id)?.goal?.idle, true, 'cold witness must keep goal parked')
})

test('PR #3128 R45 P1: stop-room-work flushes cancelled room goal resume before ACK so immediate cold restart + goal reactivation cannot revive it, and fails explicitly if flush returns false', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['durable-immediate-cut', 'flush-returns-false']) {
    const atMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const host = await createRealDshWebHost(t)

    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR45${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R45ColdGoal${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const liveRoom = host.rt.roomOf(room.id)

    const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
    assert.ok(goalTool !== undefined)
    assert.match(String(await goalTool.execute(
      {
        action: 'start',
        group: room.name,
        title: `Ship R45 ${mode}`,
        objective: 'Flush cancelled room goal relay before stop ACK',
        acceptance: 'done',
        stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
      },
      { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
    )), /Started\./)
    const goalId = liveRoom.goal.id
    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)

    const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
    await roomAgent.whenIdle()

    // Hold roomAgent in maintenance so the pre-stop goal resume queues and flushes to disk without executing.
    const maint = roomAgent.runMaintenance(() => { atMaint.resolve(); return releaseMaint.promise })
    t.after(() => releaseMaint.resolve())
    await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail(`${mode}: maintenance did not start`))])

    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })).body.ok, true)
    const oldResume = roomAgent.inbox.nextTurn.find(m => m?.source?.role === 'goal' && m?.source?.goal === 'resume')
    assert.ok(oldResume !== undefined, `${mode}: pre-stop resume must be queued in room inbox`)
    const oldResumeId = oldResume.id
    const oldExchangeId = oldResume.source.exchangeId

    if (mode === 'flush-returns-false') {
      const origFlush = host.root.sessions.flush.bind(host.root.sessions)
      let tripped = false
      host.root.sessions.flush = async function (session, ...args) {
        if (!tripped && session?.id === sid) {
          tripped = true
          return false
        }
        return origFlush(session, ...args)
      }
      t.after(() => { host.root.sessions.flush = origFlush })
      const stopRes = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(tripped, true, 'room session flush must have been invoked for removed relay')
      assert.equal(stopRes.body.ok, false, 'stop-room-work must fail explicitly when room inbox flush returns false')
      releaseMaint.resolve()
      await maint
      continue
    }

    // Stop room work; removal of oldResume MUST flush to disk before ACK.
    const stopRes = await host.postBot('stop-room-work', { roomId: room.id })
    assert.equal(stopRes.body.ok, true, 'stop-room-work must succeed')
    assert.equal(roomAgent.inbox.nextTurn.some(m => m.id === oldResumeId), false, 'live inbox must have removed old resume')

    // IMMEDIATELY snapshot crash disk BEFORE releasing maintenance or calling any extra flush.
    const immediateDisk = host.snapshotCrashDisk()
    releaseMaint.resolve()
    await maint

    // Independent cold Host: re-activate the exact same goal (holding the new resume at resolveAgent)
    // and send a normal Web message; oldResume MUST NOT exist in cold inbox, transcript, or admin deliveries.
    const cold = await createRealDshWebHost(t, { baseDir: immediateDisk })
    await cold.rt.load()
    assert.equal(cold.rt.roomOf(room.id)?.goal?.idle, true, 'cold host must retain goal.idle=true')

    const { agent: coldRoomAgent } = await cold.root.sessionController.resolveAgent(sid)
    assert.equal(
      [...(coldRoomAgent.inbox.nextStep ?? []), ...(coldRoomAgent.inbox.nextTurn ?? [])].some(m => m.id === oldResumeId || m?.source?.exchangeId === oldExchangeId),
      false,
      'immediate cold restart must NOT restore cancelled goal resume in room inbox',
    )

    const coldAdminDeliveries = []
    const origColdDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === room.id && args.toId === chief.id && args.role === 'room') {
        coldAdminDeliveries.push(String(args.text ?? ''))
      }
      return origColdDeliver.call(this, args)
    }
    const atNewResumeResolve = Promise.withResolvers()
    const releaseNewResumeResolve = Promise.withResolvers()
    const origColdResolve = cold.rt.resolveAgent
    let armNewResume = false
    let heldNewResume = false
    cold.rt.resolveAgent = async function (requested, ...args) {
      if (armNewResume && requested === sid && !heldNewResume && new Error().stack.includes('queueGoalRelay')) {
        heldNewResume = true
        atNewResumeResolve.resolve()
        await releaseNewResumeResolve.promise
      }
      return origColdResolve.call(this, requested, ...args)
    }
    t.after(() => {
      releaseNewResumeResolve.resolve()
      cold.rt.deliver = origColdDeliver
      cold.rt.resolveAgent = origColdResolve
    })

    assert.equal((await cold.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)
    armNewResume = true
    const newResumePromise = cold.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })
    await Promise.race([atNewResumeResolve.promise, delay(6000).then(() => assert.fail('new resume did not reach queueGoalRelay resolveAgent'))])

    // Send a normal Web message addressed only to Writer; oldResume must NOT revive or wake Chief (admin).
    const freshMarker = `r45fresh-${randomUUID()}`
    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => (
      coldRoomAgent.status === 'idle'
      && !cold.rt.roomActive(room.id)
      && coldRoomAgent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(freshMarker))
    ), 10000, 'cold fresh message did not settle')

    const coldRoomEvents = coldRoomAgent.session.snapshotEvents()
    assert.equal(
      coldRoomEvents.filter(e => e.type === 'user/message' && (e.data?.id === oldResumeId || e.data?.source?.exchangeId === oldExchangeId)).length,
      0,
      'old cancelled goal resume must have 0 user/message in cold room transcript',
    )
    assert.equal(
      coldAdminDeliveries.filter(txt => txt.includes('The user resumed the goal. Take the next step now.')).length,
      0,
      'old cancelled goal resume must NOT wake admin in cold host',
    )

    releaseNewResumeResolve.resolve()
    assert.equal((await Promise.race([newResumePromise, delay(6000).then(() => assert.fail('new resume did not finish'))])).body.ok, true)
  }
})

test('PR #3128 R46 P1-1: stop retry after JSONL EIO or false flush and overlapping stop during hung room flush wait for durable inbox removal before ACK', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const assertColdResumeGone = async (diskDir, roomId, sid, goalId, chiefId, writerName, oldResumeId, oldExchangeId, label) => {
    const cold = await createRealDshWebHost(t, { baseDir: diskDir })
    await cold.rt.load()
    assert.equal(cold.rt.roomOf(roomId)?.goal?.idle, true, `${label}: cold host must retain goal.idle=true`)

    const { agent: coldRoomAgent } = await cold.root.sessionController.resolveAgent(sid)
    assert.equal(
      [...(coldRoomAgent.inbox.nextStep ?? []), ...(coldRoomAgent.inbox.nextTurn ?? [])].some(m => m.id === oldResumeId || m?.source?.exchangeId === oldExchangeId),
      false,
      `${label}: immediate cold restart must NOT restore cancelled goal resume in room inbox`,
    )

    const coldAdminDeliveries = []
    const origColdDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === roomId && args.toId === chiefId && args.role === 'room') {
        coldAdminDeliveries.push(String(args.text ?? ''))
      }
      return origColdDeliver.call(this, args)
    }
    const atNewResumeResolve = Promise.withResolvers()
    const releaseNewResumeResolve = Promise.withResolvers()
    const origColdResolve = cold.rt.resolveAgent
    let armNewResume = false
    let heldNewResume = false
    cold.rt.resolveAgent = async function (requested, ...args) {
      if (armNewResume && requested === sid && !heldNewResume && new Error().stack.includes('queueGoalRelay')) {
        heldNewResume = true
        atNewResumeResolve.resolve()
        await releaseNewResumeResolve.promise
      }
      return origColdResolve.call(this, requested, ...args)
    }
    t.after(() => {
      releaseNewResumeResolve.resolve()
      cold.rt.deliver = origColdDeliver
      cold.rt.resolveAgent = origColdResolve
    })

    assert.equal((await cold.postBot('goal-control', { roomId, goalId, action: 'pause' })).body.ok, true)
    armNewResume = true
    const newResumePromise = cold.postBot('goal-control', { roomId, goalId, action: 'resume' })
    await Promise.race([atNewResumeResolve.promise, delay(6000).then(() => assert.fail(`${label}: new resume did not reach queueGoalRelay resolveAgent`))])

    const freshMarker = `r46p11fresh-${randomUUID()}`
    assert.deepEqual((await cold.postBot('send', { sessionId: roomId, requestId: randomUUID(), text: `@${writerName} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => (
      coldRoomAgent.status === 'idle'
      && !cold.rt.roomActive(roomId)
      && coldRoomAgent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(freshMarker))
    ), 10000, `${label}: cold fresh message did not settle`)

    const coldRoomEvents = coldRoomAgent.session.snapshotEvents()
    assert.equal(
      coldRoomEvents.filter(e => e.type === 'user/message' && (e.data?.id === oldResumeId || e.data?.source?.exchangeId === oldExchangeId)).length,
      0,
      `${label}: old cancelled goal resume must have 0 user/message in cold room transcript`,
    )
    assert.equal(
      coldAdminDeliveries.filter(txt => txt.includes('The user resumed the goal. Take the next step now.')).length,
      0,
      `${label}: old cancelled goal resume must NOT wake admin in cold host`,
    )
    releaseNewResumeResolve.resolve()
    assert.equal((await Promise.race([newResumePromise, delay(6000).then(() => assert.fail(`${label}: new resume did not finish`))])).body.ok, true)
  }

  for (const mode of ['eio-retry', 'false-retry', 'overlap-hang']) {
    const atMaint = Promise.withResolvers()
    const releaseMaint = Promise.withResolvers()
    const host = await createRealDshWebHost(t)

    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR46P11${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R46P11Room${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const sid = host.rt.sessionOfRoom(host.rt.roomOf(room.id))
    const liveRoom = host.rt.roomOf(room.id)

    const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
    assert.ok(goalTool !== undefined)
    assert.match(String(await goalTool.execute(
      {
        action: 'start',
        group: room.name,
        title: `Ship R46 P1-1 ${mode}`,
        objective: 'Ensure stop retry and overlap wait for durable room inbox flush',
        acceptance: 'done',
        stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
      },
      { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
    )), /Started\./)
    const goalId = liveRoom.goal.id
    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'pause' })).body.ok, true)

    const { agent: roomAgent } = await host.root.sessionController.resolveAgent(sid)
    await roomAgent.whenIdle()

    const maint = roomAgent.runMaintenance(() => { atMaint.resolve(); return releaseMaint.promise })
    t.after(() => releaseMaint.resolve())
    await Promise.race([atMaint.promise, delay(5000).then(() => assert.fail(`${mode}: maintenance did not start`))])

    assert.equal((await host.postBot('goal-control', { roomId: room.id, goalId, action: 'resume' })).body.ok, true)
    const oldResume = roomAgent.inbox.nextTurn.find(m => m?.source?.role === 'goal' && m?.source?.goal === 'resume')
    assert.ok(oldResume !== undefined, `${mode}: pre-stop resume must be queued in room inbox`)
    const oldResumeId = oldResume.id
    const oldExchangeId = oldResume.source.exchangeId

    // Confirm oldResume is already durably on disk BEFORE stop starts.
    assert.equal(await host.root.sessions.flush(roomAgent.session), true)
    {
      const preWitness = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
      const { agent: preAgent } = await preWitness.root.sessionController.resolveAgent(sid)
      assert.equal(preAgent.inbox.nextTurn.some(m => m.id === oldResumeId), true, `${mode}: pre-stop disk snapshot must contain old resume`)
    }

    if (mode === 'eio-retry') {
      const realOpen = fsPromises.open
      let eioCount = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (
          eioCount === 0
          && flags === 'a'
          && typeof path === 'string'
          && path.startsWith(host.baseDir + sep)
          && path.includes(sid)
          && path.includes('.jsonl')
        ) {
          eioCount += 1
          throw Object.assign(new Error('R46 P1-1 single-shot room JSONL append EIO'), { code: 'EIO' })
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      const stop1 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(eioCount, 1, 'eio-retry: single-shot JSONL EIO must fire once')
      assert.equal(stop1.body.ok, false, 'eio-retry: first stop must fail explicitly on JSONL EIO')

      const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop2.body.ok, true, 'eio-retry: retry stop must retry flush and succeed')
      assert.equal(eioCount, 1, 'eio-retry: fault must only have fired once')

      const immediateDisk = host.snapshotCrashDisk()
      releaseMaint.resolve()
      await maint
      await assertColdResumeGone(immediateDisk, room.id, sid, goalId, chief.id, writer.name, oldResumeId, oldExchangeId, mode)
    } else if (mode === 'false-retry') {
      const origFlush = host.root.sessions.flush.bind(host.root.sessions)
      let flushCalls = 0
      host.root.sessions.flush = async function (session, ...args) {
        if (session?.id === sid) {
          flushCalls += 1
          if (flushCalls === 1) return false
        }
        return origFlush(session, ...args)
      }
      t.after(() => { host.root.sessions.flush = origFlush })

      const stop1 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop1.body.ok, false, 'false-retry: first stop must fail when flush returns false')
      assert.equal(flushCalls, 1)

      const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop2.body.ok, true, 'false-retry: retry stop must re-flush and succeed')
      assert.equal(flushCalls, 2, 'false-retry: retry stop must invoke a second flush')

      const immediateDisk = host.snapshotCrashDisk()
      releaseMaint.resolve()
      await maint
      await assertColdResumeGone(immediateDisk, room.id, sid, goalId, chief.id, writer.name, oldResumeId, oldExchangeId, mode)
    } else {
      const origFlush = host.root.sessions.flush.bind(host.root.sessions)
      const atFlush = Promise.withResolvers()
      const releaseFlush = Promise.withResolvers()
      let flushCalls = 0
      host.root.sessions.flush = async function (session, ...args) {
        if (session?.id === sid) {
          flushCalls += 1
          if (flushCalls === 1) {
            atFlush.resolve()
            await releaseFlush.promise
          }
        }
        return origFlush(session, ...args)
      }
      t.after(() => {
        releaseFlush.resolve()
        host.root.sessions.flush = origFlush
      })

      const stop1Promise = host.postBot('stop-room-work', { roomId: room.id })
      await Promise.race([atFlush.promise, delay(6000).then(() => assert.fail('overlap-hang: first stop did not reach flush'))])

      let stop2Settled = false
      const stop2Promise = host.postBot('stop-room-work', { roomId: room.id }).then((res) => {
        stop2Settled = true
        return res
      })
      await delay(200)
      assert.equal(stop2Settled, false, 'overlap-hang: overlapping stop must wait for in-flight room inbox flush')
      assert.equal(flushCalls, 1, 'overlap-hang: overlapping stop must join the single in-flight flush')

      releaseFlush.resolve()
      const [stop1, stop2] = await Promise.all([stop1Promise, stop2Promise])
      assert.equal(stop1.body.ok, true, 'overlap-hang: first stop must succeed once flush completes')
      assert.equal(stop2.body.ok, true, 'overlap-hang: overlapping stop must succeed once flush completes')
      assert.equal(flushCalls, 1, 'overlap-hang: total room flushes must remain 1')

      const immediateDisk = host.snapshotCrashDisk()
      releaseMaint.resolve()
      await maint
      await assertColdResumeGone(immediateDisk, room.id, sid, goalId, chief.id, writer.name, oldResumeId, oldExchangeId, mode)
    }
  }
})

test('PR #3128 R46 P1-2: goal park durability tracks unconfirmed state.json saves across stop retry, overlapping stop, direct member stop, and post-stop user wake', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const verifyColdGoalParked = async (diskDir, roomId, chiefId, label) => {
    const cold = await createRealDshWebHost(t, { baseDir: diskDir })
    await cold.rt.load()
    const coldRoom = cold.rt.roomOf(roomId)
    assert.equal(coldRoom?.goal?.status, 'active', `${label}: cold goal must remain active`)
    assert.equal(coldRoom?.goal?.idle, true, `${label}: cold goal must be durably parked (idle=true)`)

    const adminChecks = []
    const origDeliver = cold.rt.deliver
    cold.rt.deliver = function (args) {
      if (args.roomId === roomId && args.toId === chiefId) adminChecks.push(args)
      return origDeliver.call(this, args)
    }
    t.after(() => { cold.rt.deliver = origDeliver })

    await cold.rt.goalSettled(coldRoom)
    const { agent: coldRoomAgent } = await cold.root.sessionController.resolveAgent(cold.rt.sessionOfRoom(coldRoom))
    await coldRoomAgent.whenIdle()
    await delay(150)
    assert.equal(adminChecks.length, 0, `${label}: goalSettled on cold parked goal must NOT wake admin`)
  }

  for (const mode of ['state-eio-retry', 'state-overlap-hang', 'direct-member-eio-retry', 'late-stop-never-reparks']) {
    const host = await createRealDshWebHost(t)
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR46P12${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R46P12Room${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const liveRoom = host.rt.roomOf(room.id)

    const goalTool = host.rt.teamTools.find(entry => entry.name === 'group_goal')
    assert.ok(goalTool !== undefined)
    assert.match(String(await goalTool.execute(
      {
        action: 'start',
        group: room.name,
        title: `Ship R46 P1-2 ${mode}`,
        objective: 'Persist goal idle park durably across retry and overlap',
        acceptance: 'done',
        stages: [{ title: 'Work', acceptance: 'done', tasks: [{ bot: writer.name, task: 'work' }] }],
      },
      { agent: { id: host.rt.chatOf(chief.id) }, concludeTurn() {} },
    )), /Started\./)
    assert.equal(liveRoom.goal.status, 'active')
    assert.equal(liveRoom.goal.idle, undefined)

    const realWriteFile = fsPromises.writeFile
    const isStateTmpWrite = (p) => typeof p === 'string' && p.startsWith(join(host.baseDir, 'bot-home') + sep) && p.includes('state.json')

    if (mode === 'state-eio-retry' || mode === 'direct-member-eio-retry') {
      let eioCount = 0
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (eioCount === 0 && isStateTmpWrite(path)) {
          eioCount += 1
          throw Object.assign(new Error(`R46 P1-2 ${mode} single-shot state.json tmp EIO`), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.writeFile = realWriteFile
        syncBuiltinESMExports()
      })

      const callStop = () => (
        mode === 'direct-member-eio-retry'
          ? host.postBot('stop-member-work', { roomId: room.id, botId: writer.id })
          : host.postBot('stop-room-work', { roomId: room.id })
      )

      const stop1 = await callStop()
      assert.equal(eioCount, 1, `${mode}: state.json tmp EIO must fire once`)
      assert.equal(stop1.body.ok, false, `${mode}: first stop must fail explicitly when state.json save fails`)

      const stop2 = await callStop()
      assert.equal(stop2.body.ok, true, `${mode}: retry stop must re-persist goal.idle=true and succeed`)
      assert.equal(eioCount, 1, `${mode}: fault must only have fired once`)

      await verifyColdGoalParked(host.snapshotCrashDisk(), room.id, chief.id, mode)
    } else if (mode === 'state-overlap-hang') {
      const atWrite = Promise.withResolvers()
      const releaseWrite = Promise.withResolvers()
      let writes = 0
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (isStateTmpWrite(path)) {
          writes += 1
          if (writes === 1) {
            atWrite.resolve()
            await releaseWrite.promise
          }
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseWrite.resolve()
        fsPromises.writeFile = realWriteFile
        syncBuiltinESMExports()
      })

      const stop1Promise = host.postBot('stop-room-work', { roomId: room.id })
      await Promise.race([atWrite.promise, delay(6000).then(() => assert.fail('state-overlap-hang: first stop did not reach state.json write'))])

      let stop2Settled = false
      const stop2Promise = host.postBot('stop-room-work', { roomId: room.id }).then((res) => {
        stop2Settled = true
        return res
      })
      await delay(200)
      assert.equal(stop2Settled, false, 'state-overlap-hang: overlapping stop must wait for in-flight goal park save')
      assert.equal(writes, 1, 'state-overlap-hang: overlapping stop must join the single in-flight save')

      releaseWrite.resolve()
      const [stop1, stop2] = await Promise.all([stop1Promise, stop2Promise])
      assert.equal(stop1.body.ok, true, 'state-overlap-hang: first stop must succeed after save completes')
      assert.equal(stop2.body.ok, true, 'state-overlap-hang: overlapping stop must succeed after save completes')

      await verifyColdGoalParked(host.snapshotCrashDisk(), room.id, chief.id, mode)
    } else {
      // Hold Stop #1 in cancelRoomQueues after its goal park save fails with EIO, wake the goal via a
      // fresh post-stop user message while Stop #1 is still in flight, then let Stop #1 finish and
      // confirm it never re-parks the woken goal in memory or on disk.
      const sid = host.rt.sessionOfRoom(liveRoom)
      const atCancelQueues = Promise.withResolvers()
      const releaseCancelQueues = Promise.withResolvers()
      const origResolve = host.rt.resolveAgent
      let heldResolve = false
      host.rt.resolveAgent = async function (requested, ...args) {
        if (!heldResolve && requested === sid && new Error().stack.includes('cancelRoomQueues')) {
          heldResolve = true
          atCancelQueues.resolve()
          await releaseCancelQueues.promise
        }
        return origResolve.call(this, requested, ...args)
      }
      let eioCount = 0
      fsPromises.writeFile = async function (path, data, ...rest) {
        if (eioCount === 0 && isStateTmpWrite(path)) {
          eioCount += 1
          throw Object.assign(new Error('R46 P1-2 late-stop single-shot state.json tmp EIO'), { code: 'EIO' })
        }
        return realWriteFile.call(this, path, data, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseCancelQueues.resolve()
        host.rt.resolveAgent = origResolve
        fsPromises.writeFile = realWriteFile
        syncBuiltinESMExports()
      })

      // Hold Writer's post-stop turn so the room stays active and goalDrive does not auto-park after 2 synthetic replies.
      const writerEntered = Promise.withResolvers()
      const releaseWriter = Promise.withResolvers()
      const offWriterStream = host.root.on('llm/stream', (options, next) => {
        const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
        if (origSid !== sid && origSid === liveRoom.sessions[writer.id]) {
          return (async function* () {
            writerEntered.resolve()
            await releaseWriter.promise
            yield { type: 'text-delta', text: 'writer-done' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        return next()
      }, { prepend: true })
      t.after(() => {
        releaseWriter.resolve()
        offWriterStream()
      })

      const stop1Promise = host.postBot('stop-room-work', { roomId: room.id })
      await Promise.race([atCancelQueues.promise, delay(6000).then(() => assert.fail('late-stop: stop1 did not reach cancelRoomQueues'))])
      assert.equal(liveRoom.goal.idle, true, 'late-stop: stop1 must park goal synchronously')

      // Post-stop user message wakes the goal while stop1 is still in flight (and its earlier park save failed).
      const wakeMarker = `r46wake-${randomUUID()}`
      assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${wakeMarker}` })).body, { ok: true, value: true })
      await settle(() => liveRoom.goal.idle === undefined, 6000, 'late-stop: post-stop user message did not wake goal while stop1 was held')
      await Promise.race([writerEntered.promise, delay(6000).then(() => assert.fail('late-stop: post-stop writer turn did not start'))])

      releaseCancelQueues.resolve()
      const stop1Res = await stop1Promise
      assert.equal(stop1Res.body.ok, false, 'late-stop: stop1 must still surface its own failed state.json save')
      await host.rt.save({ required: true })

      assert.equal(liveRoom.goal.idle, undefined, 'late-stop: finishing old stop must NEVER re-park a woken goal')
      const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
      await cold.rt.load()
      assert.equal(cold.rt.roomOf(room.id)?.goal?.idle, undefined, 'late-stop: cold host must preserve woken goal')

      releaseWriter.resolve()
      await settle(() => !host.rt.roomActive(room.id), 8000, 'late-stop: room did not settle')
    }
  }
})

test('PR #3128 R47 P1: active member native cancel marks inbox dirty so room/member stop, retry, and overlap flush cleared tool-jobs notices before ACK', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const { LocalJobRegistry } = await import('@deepseek-ai/dsh-jobs-local')
  assert.ok(LocalJobRegistry)

  for (const mode of ['room-stop-hang', 'member-stop-hang', 'room-stop-eio-retry', 'member-stop-overlap']) {
    const host = await createRealDshWebHost(t, { withJobs: true })
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const writer = (await host.postBot('create-bot', { name: `WriterR47${mode}`, role: 'Writer' })).body.value
    const room = (await host.postBot('create-room', { name: `R47MemberCancel${mode}`, members: [chief.id, writer.id], admin: chief.id })).body.value
    const liveRoom = host.rt.roomOf(room.id)
    const roomSid = host.rt.sessionOfRoom(liveRoom)

    const writerTurnEntered = Promise.withResolvers()
    const releaseWriterTurn = Promise.withResolvers()
    let holdWriterOnce = true
    const offStream = host.root.on('llm/stream', (options, next) => {
      const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
      if (holdWriterOnce && origSid !== roomSid && origSid === liveRoom.sessions[writer.id]) {
        holdWriterOnce = false
        return (async function* () {
          writerTurnEntered.resolve()
          await releaseWriterTurn.promise
          yield { type: 'text-delta', text: 'aborted' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return next()
    }, { prepend: true })
    t.after(() => {
      releaseWriterTurn.resolve()
      offStream()
    })

    // Start a real group turn on Writer and pause mid-turn.
    assert.deepEqual((await host.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} start work ${mode}` })).body, { ok: true, value: true })
    await Promise.race([writerTurnEntered.promise, delay(8000).then(() => assert.fail(`${mode}: writer turn did not start`))])
    const writerSid = liveRoom.sessions[writer.id]
    assert.ok(writerSid)
    const writerAgent = host.root.get('agents').get(writerSid)
    assert.ok(writerAgent && writerAgent.status === 'running')

    // Complete a real in-memory job on writerSid so @deepseek-ai/dsh-tool-jobs enqueues a real
    // `tool-jobs` notice into writerAgent.inbox while Writer is still mid-turn!
    const jobs = host.root.get('jobs')
    const jobMarker = `r47job-${mode}-${randomUUID()}`
    const jobDone = Promise.withResolvers()
    jobs.start({
      owner: writerSid,
      kind: 'bash',
      label: jobMarker,
      run: () => ({ done: jobDone.promise, cancel: () => jobDone.resolve({ status: 'killed' }) }),
    })
    jobDone.resolve({ status: 'completed', summary: `Finished ${jobMarker}` })

    await settle(() => (
      [...(writerAgent.inbox.nextStep ?? []), ...(writerAgent.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    ), 5000, `${mode}: real tool-jobs notice was not enqueued on running member`)

    // Flush before stop and verify via an independent cold Host that the notice is durably on disk.
    assert.equal(await host.root.sessions.flush(writerAgent.session), true)
    {
      const preCold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
      const { agent: preWriter } = await preCold.root.sessionController.resolveAgent(writerSid)
      const preHits = [...(preWriter.inbox.nextStep ?? []), ...(preWriter.inbox.nextTurn ?? [])]
        .filter(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
      assert.equal(preHits.length, 1, `${mode}: pre-stop disk snapshot must have exactly 1 tool-jobs notice`)
    }

    const realOpen = fsPromises.open
    const isWriterJsonlAppend = (p, flags) => (
      flags === 'a'
      && typeof p === 'string'
      && p.startsWith(host.baseDir + sep)
      && p.includes(writerSid)
      && p.includes('.jsonl')
    )

    if (mode === 'room-stop-hang' || mode === 'member-stop-hang' || mode === 'member-stop-overlap') {
      const atAppend = Promise.withResolvers()
      const releaseAppend = Promise.withResolvers()
      let appendHits = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (isWriterJsonlAppend(path, flags)) {
          appendHits += 1
          if (appendHits === 1) {
            atAppend.resolve()
            await releaseAppend.promise
          }
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseAppend.resolve()
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      let stop1Settled = false
      const stop1Promise = (
        mode === 'room-stop-hang'
          ? host.postBot('stop-room-work', { roomId: room.id })
          : host.postBot('stop-member-work', { roomId: room.id, botId: writer.id })
      ).then((res) => {
        stop1Settled = true
        return res
      })

      await Promise.race([atAppend.promise, delay(6000).then(() => assert.fail(`${mode}: member JSONL append did not start`))])
      await delay(150)
      assert.equal(stop1Settled, false, `${mode}: stop must NOT ACK while member inbox clear JSONL append is hung`)

      let stop2Promise
      let stop2Settled = false
      if (mode === 'member-stop-overlap') {
        stop2Promise = host.postBot('stop-member-work', { roomId: room.id, botId: writer.id }).then((res) => {
          stop2Settled = true
          return res
        })
        await delay(150)
        assert.equal(stop2Settled, false, `${mode}: overlapping stop-member-work must wait for hung member inbox flush`)
      }

      releaseAppend.resolve()
      const stop1 = await stop1Promise
      assert.equal(stop1.body.ok, true, `${mode}: stop1 must succeed after member JSONL append completes`)
      if (stop2Promise !== undefined) {
        const stop2 = await stop2Promise
        assert.equal(stop2.body.ok, true, `${mode}: overlapping stop2 must succeed after member JSONL append completes`)
      }
    } else {
      // room-stop-eio-retry: single-shot EIO on member JSONL append -> stop1 fails, stop2 retries flush and succeeds.
      let eioCount = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (eioCount === 0 && isWriterJsonlAppend(path, flags)) {
          eioCount += 1
          throw Object.assign(new Error('R47 P1 single-shot member JSONL append EIO'), { code: 'EIO' })
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      const stop1 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(eioCount, 1, 'room-stop-eio-retry: member JSONL EIO must fire once')
      assert.equal(stop1.body.ok, false, 'room-stop-eio-retry: first stop must fail on member JSONL EIO')

      const stop2 = await host.postBot('stop-room-work', { roomId: room.id })
      assert.equal(stop2.body.ok, true, 'room-stop-eio-retry: retry stop must flush member inbox and succeed')
      assert.equal(eioCount, 1, 'room-stop-eio-retry: fault must only have fired once')
    }

    // IMMEDIATELY snapshot crash disk BEFORE releasing old model turn or calling any extra flush.
    const immediateDisk = host.snapshotCrashDisk()
    const cold = await createRealDshWebHost(t, { baseDir: immediateDisk, withJobs: true })
    await cold.rt.load()
    const { agent: coldWriter } = await cold.root.sessionController.resolveAgent(writerSid)
    const coldInboxHits = [...(coldWriter.inbox.nextStep ?? []), ...(coldWriter.inbox.nextTurn ?? [])]
      .filter(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    assert.equal(coldInboxHits.length, 0, `${mode}: immediate cold restart must have 0 stale tool-jobs notice in member inbox`)

    // Wake the same member in cold host with a fresh normal group message; stale job notice must NEVER enter user/message!
    const freshMarker = `r47fresh-${mode}-${randomUUID()}`
    assert.deepEqual((await cold.postBot('send', { sessionId: room.id, requestId: randomUUID(), text: `@${writer.name} ${freshMarker}` })).body, { ok: true, value: true })
    await settle(() => (
      !cold.rt.roomActive(room.id)
      && coldWriter.status === 'idle'
      && coldWriter.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(freshMarker))
    ), 10000, `${mode}: cold fresh wake on member did not settle`)
    const coldJobUserMsgs = coldWriter.session.snapshotEvents()
      .filter(e => e.type === 'user/message' && (e.data?.source?.kind === 'tool-jobs' || textOf(e.data).includes(jobMarker)))
    assert.equal(coldJobUserMsgs.length, 0, `${mode}: stale tool-jobs notice must enter member user/message 0 times after cold wake`)

    releaseWriterTurn.resolve()
    await writerAgent.whenIdle()
  }
})

test('PR #3128 R47 P2: synchronous throws from sessions.flush and rt.save preserve original error without TDZ ReferenceError and recover on retry', async () => {
  const { ensureSessionInboxFlushed } = await import('../src/host/services.js')
  const { install: installGoals } = await import('../src/host/goals.js')

  // 1. ensureSessionInboxFlushed with synchronous throw from sessions.flush
  const session = { id: 'sync-throw-sess' }
  let flushCalls = 0
  const syncFlushErr = Object.assign(new Error('R47 P2 sync flush EIO'), { code: 'EIO' })
  const fakeCtx = {
    get(name) {
      if (name !== 'sessions') return undefined
      return {
        flush() {
          flushCalls += 1
          if (flushCalls === 1) throw syncFlushErr
          return Promise.resolve(true)
        },
      }
    },
  }
  await assert.rejects(
    () => ensureSessionInboxFlushed(fakeCtx, session, { markDirty: true, label: 'sync test' }),
    (err) => err === syncFlushErr && err.code === 'EIO' && !(err instanceof ReferenceError),
    'synchronous throw from sessions.flush must surface original EIO error without TDZ ReferenceError',
  )
  assert.equal(await ensureSessionInboxFlushed(fakeCtx, session, { markDirty: false, label: 'sync test' }), true)
  assert.equal(flushCalls, 2)

  // 2. goalUserStopped with synchronous throw from rt.save
  let saveCalls = 0
  const syncSaveErr = Object.assign(new Error('R47 P2 sync save EIO'), { code: 'EIO' })
  const room = { id: 'r-sync', name: 'SyncRoom', members: ['b1'], goal: { id: 'g1', status: 'active', revision: 1 } }
  const fakeRt = {
    ctx: { get: () => undefined },
    teamTools: [],
    roomOf: id => (id === room.id ? room : undefined),
    save() {
      saveCalls += 1
      if (saveCalls === 1) throw syncSaveErr
      return Promise.resolve()
    },
  }
  installGoals(fakeRt)
  const p1 = fakeRt.goalUserStopped(room.id)
  assert.ok(p1 !== undefined)
  await assert.rejects(
    () => p1,
    (err) => err === syncSaveErr && err.code === 'EIO' && !(err instanceof ReferenceError),
    'synchronous throw from rt.save must surface original EIO error without TDZ ReferenceError',
  )
  const p2 = fakeRt.goalUserStopped(room.id)
  assert.ok(p2 !== undefined, 'retry after failed sync save must re-attempt persistence')
  await p2
  assert.equal(saveCalls, 2)
  assert.equal(fakeRt.goalUserStopped(room.id), undefined, 'once persisted, same goal revision is a no-op')
})

test('PR #3128 R48 P1-1: whole-agent stopAgent freezes turn identities, cancels all sessions before waiting on flushes, preserves post-stop queued input, and isolates flush EIO across sessions', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t)
  const agent = (await host.postBot('add-agent', {})).body.value
  const s1 = agent.sessions[0]
  const s2 = (await host.postBot('agent-session', { agentId: agent.id })).body.value.sessionId
  assert.ok(s1 && s2 && s1 !== s2)

  const s1Entered = Promise.withResolvers()
  const releaseS1 = Promise.withResolvers()
  const s2OldEntered = Promise.withResolvers()
  const releaseS2Old = Promise.withResolvers()
  const s2NewEntered = Promise.withResolvers()
  const releaseS2New = Promise.withResolvers()
  let s1Count = 0
  let s2Count = 0
  const offStream = host.root.on('llm/stream', (options, next) => {
    const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
    if (origSid === s1) {
      s1Count += 1
      if (s1Count === 1) {
        return (async function* () {
          s1Entered.resolve()
          await releaseS1.promise
          yield { type: 'text-delta', text: 's1-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
    } else if (origSid === s2) {
      s2Count += 1
      if (s2Count === 1) {
        return (async function* () {
          s2OldEntered.resolve()
          await releaseS2Old.promise
          yield { type: 'text-delta', text: 's2-old-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      if (s2Count === 2) {
        return (async function* () {
          s2NewEntered.resolve()
          await releaseS2New.promise
          yield { type: 'text-delta', text: 's2-new-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
    }
    return next()
  }, { prepend: true })
  t.after(() => {
    releaseS1.resolve()
    releaseS2Old.resolve()
    releaseS2New.resolve()
    offStream()
  })

  // Start running turns on both s1 and s2, and queue an extra pre-stop message on s1 so cancelling s1 dirties s1 inbox.
  assert.deepEqual((await host.postBot('send', { sessionId: s1, requestId: randomUUID(), text: 's1-turn-1' })).body, { ok: true, value: true })
  assert.deepEqual((await host.postBot('send', { sessionId: s2, requestId: randomUUID(), text: 's2-turn-1' })).body, { ok: true, value: true })
  await Promise.race([Promise.all([s1Entered.promise, s2OldEntered.promise]), delay(8000).then(() => assert.fail('s1/s2 old turns did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: s1, requestId: randomUUID(), text: 's1-queued-before-stop', mode: 'queue' })).body, { ok: true, value: true })

  const { agent: agentS1 } = await host.root.sessionController.resolveAgent(s1)
  const { agent: agentS2 } = await host.root.sessionController.resolveAgent(s2)
  assert.equal(await host.root.sessions.flush(agentS1.session), true)

  // Block s1's JSONL append when stop-agent flushes s1's cleared inbox.
  const realOpen = fsPromises.open
  const atS1Append = Promise.withResolvers()
  const releaseS1Append = Promise.withResolvers()
  let s1Appends = 0
  fsPromises.open = async function (path, flags, ...rest) {
    if (flags === 'a' && typeof path === 'string' && path.startsWith(host.baseDir + sep) && path.includes(s1) && path.includes('.jsonl')) {
      s1Appends += 1
      if (s1Appends === 1) {
        atS1Append.resolve()
        await releaseS1Append.promise
      }
    }
    return realOpen.call(this, path, flags, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseS1Append.resolve()
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  })

  // Whole-agent stop (no sessionId): must cancel BOTH s1 and s2 BEFORE blocking on s1's flush!
  const stopPromise = host.postBot('stop-agent', { agentId: agent.id })
  await Promise.race([atS1Append.promise, delay(6000).then(() => assert.fail('stop-agent did not reach s1 JSONL flush'))])

  // Release s2's old turn stream so s2 finishes cancelling and becomes idle while s1 flush is STILL hung.
  releaseS2Old.resolve()
  await settle(() => agentS2.status === 'idle', 6000, 's2 old turn was not cancelled before s1 flush completed')

  // Start a brand-new post-stop turn on s2 AND queue a brand-new confirmed user message on s2 while s1 flush is STILL hung!
  const freshTurnMarker = `r48s2newturn-${randomUUID()}`
  const freshQueuedMarker = `r48s2queued-${randomUUID()}`
  const freshQueuedRid = randomUUID()
  assert.deepEqual((await host.postBot('send', { sessionId: s2, requestId: randomUUID(), text: freshTurnMarker })).body, { ok: true, value: true })
  await Promise.race([s2NewEntered.promise, delay(6000).then(() => assert.fail('s2 post-stop turn did not start'))])
  assert.deepEqual((await host.postBot('send', { sessionId: s2, requestId: freshQueuedRid, text: freshQueuedMarker, mode: 'queue' })).body, { ok: true, value: true })
  assert.equal(agentS2.inbox.nextTurn.some(m => m?.source?.rpcId === freshQueuedRid), true, 'post-stop queued message must be in s2 inbox')

  // Now release s1's flush: old stop-agent succeeds WITHOUT touching s2's new turn or queued message!
  releaseS1Append.resolve()
  assert.deepEqual((await stopPromise).body, { ok: true, value: true })
  assert.equal(agentS2.status, 'running', 'old stop-agent must NOT cancel s2 post-stop turn')
  assert.equal(agentS2.inbox.nextTurn.some(m => m?.source?.rpcId === freshQueuedRid), true, 'old stop-agent must NOT clear s2 post-stop queued message')

  // Immediate crash disk cut: post-stop queued message MUST survive on disk in cold host!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk() })
  const { agent: coldS2 } = await cold.root.sessionController.resolveAgent(s2)
  const coldQueuedHits = [...(coldS2.inbox.nextStep ?? []), ...(coldS2.inbox.nextTurn ?? [])]
    .filter(m => m?.source?.rpcId === freshQueuedRid || textOf(m).includes(freshQueuedMarker))
  assert.equal(coldQueuedHits.length, 1, 'post-stop confirmed queued message on s2 must survive cold restart')

  releaseS1.resolve()
  releaseS2New.resolve()
  await Promise.all([agentS1.whenIdle(), agentS2.whenIdle()])
})

test('PR #3128 R48 P1-2: repeated stop-chat when only a subagent is running waits for hung subagent flush and retries failed subagent EIO before returning', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  for (const mode of ['overlap-hang', 'eio-retry']) {
    const host = await createRealDshWebHost(t, { withJobs: true })
    const st = (await host.postBot('state', {})).body.value
    const chief = st.bots.find(b => b.id === st.mainBotId)
    const dmSid = host.rt.chatOf(chief.id)
    assert.ok(dmSid)

    // Ensure parent DM session exists and is IDLE.
    const { agent: dmAgent } = await host.root.sessionController.resolveAgent(dmSid)
    await dmAgent.whenIdle()

    // Create a real DSH subagent session via AgentRegistry with persisted parentSession=dmSid and origin='subagent'.
    const childSid = `session-r48sub-${randomUUID()}`
    const childHandle = await host.root.agents.create({
      sessionId: childSid,
      meta: { cwd: host.baseDir, parentSession: dmSid, origin: 'subagent' },
      agentOptions: { provider: 'durability-test', model: 'm1' },
    })
    const childAgent = childHandle.agent
    assert.ok(childAgent !== undefined, `${mode}: childAgent must resolve`)

    const childEntered = Promise.withResolvers()
    const releaseChild = Promise.withResolvers()
    let holdChildOnce = true
    const offStream = host.root.on('llm/stream', (options, next) => {
      const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
      if (holdChildOnce && origSid === childSid) {
        holdChildOnce = false
        return (async function* () {
          childEntered.resolve()
          await releaseChild.promise
          yield { type: 'text-delta', text: 'child-done' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return next()
    }, { prepend: true })
    t.after(() => {
      releaseChild.resolve()
      offStream()
    })

    // Start a running turn on the child subagent and adopt it into host live turn/subagent maps.
    childAgent.send(createUserMessage({ content: [{ type: 'text', text: `child-work-${mode}` }], source: { kind: 'user' } }), 'next-turn', true)
    await Promise.race([childEntered.promise, delay(8000).then(() => assert.fail(`${mode}: child turn did not start`))])
    await host.rt.adoptLiveTurnMaps()
    assert.equal(host.rt.hasSubagents(dmSid), true, `${mode}: host must recognize active subagent under idle DM`)

    // Enqueue and durably persist a real tool-jobs notice on the running child subagent.
    const jobs = host.root.get('jobs')
    const jobMarker = `r48subjob-${mode}-${randomUUID()}`
    const jobDone = Promise.withResolvers()
    jobs.start({
      owner: childSid,
      kind: 'bash',
      label: jobMarker,
      run: () => ({ done: jobDone.promise, cancel: () => jobDone.resolve({ status: 'killed' }) }),
    })
    jobDone.resolve({ status: 'completed', summary: `Finished ${jobMarker}` })

    await settle(() => (
      [...(childAgent.inbox.nextStep ?? []), ...(childAgent.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    ), 5000, `${mode}: real tool-jobs notice did not reach child inbox`)
    assert.equal(await host.root.sessions.flush(childAgent.session), true)

    const realOpen = fsPromises.open
    const isChildJsonlAppend = (p, flags) => (
      flags === 'a'
      && typeof p === 'string'
      && p.startsWith(host.baseDir + sep)
      && p.includes(childSid)
      && p.includes('.jsonl')
    )

    if (mode === 'overlap-hang') {
      const atAppend = Promise.withResolvers()
      const releaseAppend = Promise.withResolvers()
      let hits = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (isChildJsonlAppend(path, flags)) {
          hits += 1
          if (hits === 1) {
            atAppend.resolve()
            await releaseAppend.promise
          }
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        releaseAppend.resolve()
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      let stop1Settled = false
      const stop1Promise = host.postBot('stop-chat', { botId: chief.id }).then((res) => { stop1Settled = true; return res })
      await Promise.race([atAppend.promise, delay(6000).then(() => assert.fail('overlap-hang: stop1 did not reach child JSONL append'))])

      let stop2Settled = false
      const stop2Promise = host.postBot('stop-chat', { botId: chief.id }).then((res) => { stop2Settled = true; return res })
      await delay(150)
      assert.equal(stop1Settled, false, 'overlap-hang: first stop-chat must wait for child JSONL append')
      assert.equal(stop2Settled, false, 'overlap-hang: overlapping stop-chat must NOT return early while child JSONL append is hung')

      releaseAppend.resolve()
      const [stop1, stop2] = await Promise.all([stop1Promise, stop2Promise])
      assert.equal(stop1.body.ok, true)
      assert.equal(stop2.body.ok, true)
    } else {
      let eioCount = 0
      fsPromises.open = async function (path, flags, ...rest) {
        if (eioCount === 0 && isChildJsonlAppend(path, flags)) {
          eioCount += 1
          throw Object.assign(new Error('R48 P1-2 single-shot child JSONL append EIO'), { code: 'EIO' })
        }
        return realOpen.call(this, path, flags, ...rest)
      }
      syncBuiltinESMExports()
      t.after(() => {
        fsPromises.open = realOpen
        syncBuiltinESMExports()
      })

      const stop1 = await host.postBot('stop-chat', { botId: chief.id })
      assert.equal(eioCount, 1, 'eio-retry: single-shot child JSONL EIO must fire once')
      assert.equal(stop1.body.ok, false, 'eio-retry: first stop-chat must fail explicitly on child JSONL EIO')

      const stop2 = await host.postBot('stop-chat', { botId: chief.id })
      assert.equal(stop2.body.ok, true, 'eio-retry: retry stop-chat must flush pending child inbox and succeed')
      assert.equal(eioCount, 1)
    }

    // Immediate cold cut -> waking child session must replay 0 stale tool-jobs notice!
    const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
    const coldHandle = await cold.root.agents.resume({
      resumeSessionId: childSid,
      agentOptions: { provider: 'durability-test', model: 'm1' },
    })
    const coldChild = coldHandle.agent
    const coldInboxHits = [...(coldChild.inbox.nextStep ?? []), ...(coldChild.inbox.nextTurn ?? [])]
      .filter(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
    assert.equal(coldInboxHits.length, 0, `${mode}: immediate cold restart must have 0 stale tool-jobs notice in child inbox`)

    const wakeMarker = `r48subwake-${mode}-${randomUUID()}`
    coldChild.send(createUserMessage({ content: [{ type: 'text', text: wakeMarker }], source: { kind: 'user' } }), 'next-turn', true)
    await settle(() => (
      coldChild.status === 'idle'
      && coldChild.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(wakeMarker))
    ), 10000, `${mode}: cold child wake did not settle`)
    const coldJobUserMsgs = coldChild.session.snapshotEvents()
      .filter(e => e.type === 'user/message' && (e.data?.source?.kind === 'tool-jobs' || textOf(e.data).includes(jobMarker)))
    assert.equal(coldJobUserMsgs.length, 0, `${mode}: stale tool-jobs notice must NOT replay into child user/message`)

    releaseChild.resolve()
    await childAgent.whenIdle()
  }
})

test('PR #3128 R49 P1: old stop-chat waiting on old subagent flush never deletes a post-stop new subagent settlement notice in parent inbox', { timeout: 60000 }, async (t) => {
  clearFailedSends()
  t.after(() => clearFailedSends())

  const host = await createRealDshWebHost(t, { withJobs: true })
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const dmSid = host.rt.chatOf(chief.id)
  const { agent: dmAgent } = await host.root.sessionController.resolveAgent(dmSid)
  await dmAgent.whenIdle()

  // 1. Start old subagent under idle DM with a persisted tool-jobs notice.
  const oldChildSid = `session-r49old-${randomUUID()}`
  const oldChildHandle = await host.root.agents.create({
    sessionId: oldChildSid,
    meta: { cwd: host.baseDir, parentSession: dmSid, origin: 'subagent' },
    agentOptions: { provider: 'durability-test', model: 'm1' },
  })
  const oldChild = oldChildHandle.agent

  const oldChildEntered = Promise.withResolvers()
  const releaseOldChild = Promise.withResolvers()
  const newParentEntered = Promise.withResolvers()
  const releaseNewParent = Promise.withResolvers()
  let holdOldOnce = true
  let holdNewParentOnce = true
  const offStream = host.root.on('llm/stream', (options, next) => {
    const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
    if (holdOldOnce && origSid === oldChildSid) {
      holdOldOnce = false
      return (async function* () {
        oldChildEntered.resolve()
        await releaseOldChild.promise
        yield { type: 'text-delta', text: 'old-child-done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    if (holdNewParentOnce && origSid === dmSid) {
      holdNewParentOnce = false
      return (async function* () {
        newParentEntered.resolve()
        await releaseNewParent.promise
        yield { type: 'text-delta', text: 'new-parent-done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    return next()
  }, { prepend: true })
  t.after(() => {
    releaseOldChild.resolve()
    releaseNewParent.resolve()
    offStream()
  })

  oldChild.send(createUserMessage({ content: [{ type: 'text', text: 'old-subagent-work' }], source: { kind: 'user' } }), 'next-turn', true)
  await Promise.race([oldChildEntered.promise, delay(8000).then(() => assert.fail('old child turn did not start'))])
  await host.rt.adoptLiveTurnMaps()
  assert.equal(host.rt.hasSubagents(dmSid), true)

  const jobs = host.root.get('jobs')
  const oldJobMarker = `r49oldjob-${randomUUID()}`
  const oldJobDone = Promise.withResolvers()
  jobs.start({
    owner: oldChildSid,
    kind: 'bash',
    label: oldJobMarker,
    run: () => ({ done: oldJobDone.promise, cancel: () => oldJobDone.resolve({ status: 'killed' }) }),
  })
  oldJobDone.resolve({ status: 'completed', summary: `Finished ${oldJobMarker}` })
  await settle(() => (
    [...(oldChild.inbox.nextStep ?? []), ...(oldChild.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(oldJobMarker))
  ), 5000, 'old child tool-jobs notice not enqueued')
  assert.equal(await host.root.sessions.flush(oldChild.session), true)

  // 2. Hang oldChild's JSONL append when stop-chat flushes oldChild's cleared inbox.
  const realOpen = fsPromises.open
  const atOldAppend = Promise.withResolvers()
  const releaseOldAppend = Promise.withResolvers()
  let oldAppendHits = 0
  fsPromises.open = async function (path, flags, ...rest) {
    if (flags === 'a' && typeof path === 'string' && path.startsWith(host.baseDir + sep) && path.includes(oldChildSid) && path.includes('.jsonl')) {
      oldAppendHits += 1
      if (oldAppendHits === 1) {
        atOldAppend.resolve()
        await releaseOldAppend.promise
      }
    }
    return realOpen.call(this, path, flags, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseOldAppend.resolve()
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  })

  const stopPromise = host.postBot('stop-chat', { botId: chief.id })
  await Promise.race([atOldAppend.promise, delay(6000).then(() => assert.fail('stop-chat did not reach old child JSONL append'))])

  // 3. While old stop-chat is STILL blocked on oldChild's JSONL flush:
  //    start a brand-new post-stop DM turn AND deliver a brand-new post-stop subagent's
  //    `subagent-settled` notice into dmAgent.inbox, then persist dmAgent.session.
  const newParentMarker = `r49newparent-${randomUUID()}`
  assert.deepEqual((await host.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: newParentMarker })).body, { ok: true, value: true })
  await Promise.race([newParentEntered.promise, delay(6000).then(() => assert.fail('new parent turn did not start'))])

  const newChildSid = `session-r49new-${randomUUID()}`
  const newNoticeMarker = `r49newnotice-${randomUUID()}`
  dmAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: `Subagent result: ${newNoticeMarker}` }],
    source: { kind: 'subagent-settled', senderSessionId: newChildSid },
  }))
  assert.equal(await host.root.sessions.flush(dmAgent.session), true)

  // 4. Release oldChild's JSONL append and let old stop-chat finish!
  releaseOldAppend.resolve()
  assert.equal((await stopPromise).body.ok, true)

  // Old stop-chat MUST NOT have deleted newChild's `subagent-settled` notice from dmAgent.inbox!
  assert.equal(
    [...(dmAgent.inbox.nextStep ?? []), ...(dmAgent.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'subagent-settled' && m?.source?.senderSessionId === newChildSid && textOf(m).includes(newNoticeMarker)),
    true,
    'old stop-chat must preserve post-stop new subagent settlement notice in live parent inbox',
  )

  // 5. Immediately snapshot crash disk -> cold restart -> wake parent -> newNoticeMarker lands ONCE in parent user/message!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
  const { agent: coldDm } = await cold.root.sessionController.resolveAgent(dmSid)
  assert.equal(
    [...(coldDm.inbox.nextStep ?? []), ...(coldDm.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'subagent-settled' && m?.source?.senderSessionId === newChildSid && textOf(m).includes(newNoticeMarker)),
    true,
    'post-stop new subagent settlement notice must survive immediate cold restart in parent inbox',
  )
  const wakeMarker = `r49parentwake-${randomUUID()}`
  assert.deepEqual((await cold.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: wakeMarker })).body, { ok: true, value: true })
  await settle(() => (
    coldDm.status === 'idle'
    && coldDm.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(wakeMarker))
  ), 10000, 'cold parent wake did not settle')
  const coldNewNoticeHits = coldDm.session.snapshotEvents()
    .filter(e => e.type === 'user/message' && e.data?.source?.kind === 'subagent-settled' && textOf(e.data).includes(newNoticeMarker))
  assert.equal(coldNewNoticeHits.length, 1, 'post-stop new subagent settlement notice must enter parent user/message once after cold wake')

  releaseOldChild.resolve()
  releaseNewParent.resolve()
  await Promise.all([oldChild.whenIdle(), dmAgent.whenIdle()])
})

test('PR #3128 R50 P2-1: stopSubagents synchronously removes pre-stop subagent-settled notices from parent inbox BEFORE child JSONL flush so a post-stop DM turn never claims them', async (t) => {
  const host = await createRealDshWebHost(t, { withJobs: true })
  const st = (await host.postBot('state', {})).body.value
  const chief = st.bots.find(b => b.id === st.mainBotId)
  const dmSid = host.rt.chatOf(chief.id)
  const { agent: dmAgent } = await host.root.sessionController.resolveAgent(dmSid)
  await dmAgent.whenIdle()

  // 1. Place a pre-stop `subagent-settled` notice from an already-settled subagent into
  //    the idle parent DM inbox and flush it to disk.
  const settledChildSid = `session-r50settled-${randomUUID()}`
  const preStopNoticeMarker = `r50prestopnotice-${randomUUID()}`
  dmAgent.inbox.append('next-turn', createUserMessage({
    content: [{ type: 'text', text: `Pre-stop subagent result: ${preStopNoticeMarker}` }],
    source: { kind: 'subagent-settled', senderSessionId: settledChildSid },
  }))
  assert.equal(await host.root.sessions.flush(dmAgent.session), true)

  // 2. Also start a second running subagent under the same idle DM with a persisted tool-jobs notice.
  const runningChildSid = `session-r50running-${randomUUID()}`
  const runningChildHandle = await host.root.agents.create({
    sessionId: runningChildSid,
    meta: { cwd: host.baseDir, parentSession: dmSid, origin: 'subagent' },
    agentOptions: { provider: 'durability-test', model: 'm1' },
  })
  const runningChild = runningChildHandle.agent

  const childEntered = Promise.withResolvers()
  const releaseChild = Promise.withResolvers()
  let holdChildOnce = true
  const offStream = host.root.on('llm/stream', (options, next) => {
    const origSid = host.rt.originalSessionId?.(options) ?? options.sessionId
    if (holdChildOnce && origSid === runningChildSid) {
      holdChildOnce = false
      return (async function* () {
        childEntered.resolve()
        await releaseChild.promise
        yield { type: 'text-delta', text: 'running-child-done' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    return next()
  }, { prepend: true })
  t.after(() => {
    releaseChild.resolve()
    offStream()
  })

  runningChild.send(createUserMessage({ content: [{ type: 'text', text: 'running-child-work' }], source: { kind: 'user' } }), 'next-turn', true)
  await Promise.race([childEntered.promise, delay(8000).then(() => assert.fail('running child turn did not start'))])
  await host.rt.adoptLiveTurnMaps()
  assert.equal(host.rt.hasSubagents(dmSid), true)

  const jobs = host.root.get('jobs')
  const jobMarker = `r50job-${randomUUID()}`
  const jobDone = Promise.withResolvers()
  jobs.start({
    owner: runningChildSid,
    kind: 'bash',
    label: jobMarker,
    run: () => ({ done: jobDone.promise, cancel: () => jobDone.resolve({ status: 'killed' }) }),
  })
  jobDone.resolve({ status: 'completed', summary: `Finished ${jobMarker}` })
  await settle(() => (
    [...(runningChild.inbox.nextStep ?? []), ...(runningChild.inbox.nextTurn ?? [])].some(m => m?.source?.kind === 'tool-jobs' && textOf(m).includes(jobMarker))
  ), 5000, 'running child tool-jobs notice not enqueued')
  assert.equal(await host.root.sessions.flush(runningChild.session), true)

  // 3. Block runningChild's JSONL append when stop-chat flushes runningChild's cleared inbox.
  const realOpen = fsPromises.open
  const atChildAppend = Promise.withResolvers()
  const releaseChildAppend = Promise.withResolvers()
  let childAppendHits = 0
  fsPromises.open = async function (path, flags, ...rest) {
    if (flags === 'a' && typeof path === 'string' && path.startsWith(host.baseDir + sep) && path.includes(runningChildSid) && path.includes('.jsonl')) {
      childAppendHits += 1
      if (childAppendHits === 1) {
        atChildAppend.resolve()
        await releaseChildAppend.promise
      }
    }
    return realOpen.call(this, path, flags, ...rest)
  }
  syncBuiltinESMExports()
  t.after(() => {
    releaseChildAppend.resolve()
    fsPromises.open = realOpen
    syncBuiltinESMExports()
  })

  const stopPromise = host.postBot('stop-chat', { botId: chief.id })
  await Promise.race([atChildAppend.promise, delay(6000).then(() => assert.fail('stop-chat did not reach running child JSONL append'))])

  // 4. While old stop-chat is STILL blocked on runningChild's JSONL append, send a brand-new
  //    post-stop DM user message and let that turn run to completion!
  const newUserMarker = `r50newdm-${randomUUID()}`
  assert.deepEqual((await host.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: newUserMarker })).body, { ok: true, value: true })
  await settle(() => (
    dmAgent.status === 'idle'
    && dmAgent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(newUserMarker))
  ), 10000, 'post-stop DM turn did not settle')

  // 5. Release runningChild's JSONL append and let old stop-chat succeed.
  releaseChildAppend.resolve()
  assert.equal((await stopPromise).body.ok, true)

  // Assert: newUserMarker landed ONCE, while preStopNoticeMarker entered user/message ZERO times!
  const dmEvents = dmAgent.session.snapshotEvents()
  assert.equal(dmEvents.filter(e => e.type === 'user/message' && textOf(e.data).includes(newUserMarker)).length, 1)
  assert.equal(
    dmEvents.filter(e => e.type === 'user/message' && textOf(e.data).includes(preStopNoticeMarker)).length,
    0,
    'pre-stop subagent-settled notice must never be claimed into a post-stop DM turn while child flush is blocked',
  )
  assert.equal(
    [...(dmAgent.inbox.nextStep ?? []), ...(dmAgent.inbox.nextTurn ?? [])].some(m => textOf(m).includes(preStopNoticeMarker)),
    false,
    'pre-stop subagent-settled notice must be removed from parent inbox',
  )

  // 6. Cold crash-restart + wake: preStopNoticeMarker must STILL be 0 in cold history!
  const cold = await createRealDshWebHost(t, { baseDir: host.snapshotCrashDisk(), withJobs: true })
  const { agent: coldDm } = await cold.root.sessionController.resolveAgent(dmSid)
  const wakeMarker = `r50wake-${randomUUID()}`
  assert.deepEqual((await cold.postBot('send', { sessionId: dmSid, requestId: randomUUID(), text: wakeMarker })).body, { ok: true, value: true })
  await settle(() => (
    coldDm.status === 'idle'
    && coldDm.session.snapshotEvents().some(e => e.type === 'user/message' && textOf(e.data).includes(wakeMarker))
  ), 10000, 'cold wake did not settle')
  assert.equal(
    coldDm.session.snapshotEvents().filter(e => e.type === 'user/message' && textOf(e.data).includes(preStopNoticeMarker)).length,
    0,
    'pre-stop subagent-settled notice must not resurface after cold restart',
  )

  releaseChild.resolve()
  await runningChild.whenIdle()
})
