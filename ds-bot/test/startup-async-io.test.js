import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installLedger, bookFile } from '../src/host/ledger.js'
import { install as installStore, segmentNoteFile } from '../src/host/store.js'
import { sqliteLedger } from '../src/host/usage.js'
import { fakeContext } from './fake-ctx.js'

function patchFsSync(methods, observer) {
  const originals = {}
  for (const name of methods) {
    originals[name] = fs[name]
    fs[name] = function (...args) {
      observer(name, args[0])
      return originals[name].apply(this, args)
    }
  }
  syncBuiltinESMExports()
  return () => {
    for (const name of methods) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
}

function patchFsp(method, wrap) {
  const original = fsp[method]
  fsp[method] = wrap(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

function seedLargeHome(home, { segmentCount = 220, topicCount = 45, orphanSnapshots = 60, ledgerBooks = 12 } = {}) {
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  mkdirSync(join(home, 'memory', 'bots', 'b1'), { recursive: true })
  mkdirSync(join(home, 'memory', 'team'), { recursive: true })
  mkdirSync(join(home, 'memory', 'snapshots'), { recursive: true })
  mkdirSync(join(home, 'ledger'), { recursive: true })

  const segments = []
  const expectedNotes = new Map()
  for (let i = 0; i < segmentCount; i += 1) {
    const sid = `seg-${String(i).padStart(3, '0')}`
    const body = `# Handover ${i}\nSummary for ${sid}\n${'detail-line '.repeat(120)}`
    segments.push({ sessionId: sid, endedAt: 10_000 + i, hasNote: true })
    expectedNotes.set(sid, body)
    writeFileSync(join(home, 'segment-notes', segmentNoteFile(sid)), body)
  }

  const indexLinks = []
  for (let i = 0; i < topicCount; i += 1) {
    const topic = `topic-${String(i).padStart(2, '0')}`
    indexLinks.push(`- [[${topic}]]`)
    writeFileSync(
      join(home, 'memory', 'bots', 'b1', `${topic}.md`),
      `# ${topic}\n> About ${topic}\n\n- Fact alpha ${i} for benchmark [id: a${String(i).padStart(3, '0')}; added: 2026-01-01]\n- Fact beta ${i} token-${i} [id: b${String(i).padStart(3, '0')}; added: 2026-01-02]\n`,
    )
  }
  writeFileSync(
    join(home, 'memory', 'bots', 'b1', 'MEMORY.md'),
    `# Memory\n\n- Primary chief fact [id: 0001; added: 2026-01-01]\n\n## Index\n${indexLinks.join('\n')}\n`,
  )
  writeFileSync(join(home, 'memory', 'team', 'MEMORY.md'), '# Memory\n\n- Team shared rule [id: 0002; added: 2026-01-01]\n\n## Index\n')
  writeFileSync(
    join(home, 'memory', 'journal.jsonl'),
    `${JSON.stringify({ id: 'j-seed-1', time: '2026-01-01T00:00:00.000Z', op: 'add', scope: 'bot:b1', file: 'MEMORY.md', after: '- Primary chief fact' })}\n`,
  )
  for (let i = 0; i < orphanSnapshots; i += 1) {
    writeFileSync(join(home, 'memory', 'snapshots', `orphan-${i}.md`), 'stale snapshot')
    writeFileSync(join(home, 'memory', 'snapshots', `orphan-${i}.seen`), '2026-01-01T00:00:00.000Z')
  }
  for (let i = 0; i < ledgerBooks; i += 1) {
    const book = `group-r${i}`
    const lines = Array.from({ length: 20 }, (_, seq) => JSON.stringify({ seq: seq + 1, text: `book ${i} row ${seq + 1}` })).join('\n') + '\n'
    writeFileSync(join(home, 'ledger', bookFile(book)), lines)
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b1'],
    whaleStored: true,
    localRoutesMoved: true,
    bots: {
      b1: { id: 'b1', sessionId: 'b1-live', name: 'Chief', role: 'Lead', capabilities: [], packs: [], segments },
    },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {} },
    exchanges: [],
    exchangeTurns: {},
    works: {},
    closedWorks: {},
    pairLoops: {},
    workSeq: 0,
    requests: {},
    questions: {},
    views: {},
    closedCards: {},
    closedCardSeqs: {},
    prefs: {},
    switching: {},
    contextParts: {},
  }))

  return { segments, expectedNotes }
}

test('createRuntime() and rt.load() do not synchronously scan segment-notes, memory topics, memory snapshots, or ledger books', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-async-startup-'))
  seedLargeHome(home, { segmentCount: 220, topicCount: 45, orphanSnapshots: 60, ledgerBooks: 12 })

  const blockingCalls = []
  const restore = patchFsSync(['readFileSync', 'readdirSync', 'statSync', 'unlinkSync', 'openSync', 'existsSync'], (method, target) => {
    const p = String(target ?? '')
    if (!p.startsWith(home)) return
    const rel = p.slice(home.length + 1)
    if (
      rel.startsWith('segment-notes')
      || rel.startsWith('memory')
      || rel.startsWith('ledger')
    ) {
      blockingCalls.push(`${method}:${rel}`)
    }
  })

  const ctx = fakeContext()
  t.after(async () => {
    restore()
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()
  // Allow background startup effects (memory recovery, async snapshot pruning, segment-notes preload) to settle.
  await rt.preloadSegmentNotes()
  await new Promise(resolve => setTimeout(resolve, 60))
  restore()

  assert.deepEqual(blockingCalls, [], `unexpected synchronous fs calls during startup: ${blockingCalls.slice(0, 10).join(', ')}`)
  // Orphaned snapshots were still pruned asynchronously on startup.
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'orphan-0.md')), false)
  assert.equal(existsSync(join(home, 'memory', 'snapshots', 'orphan-59.seen')), false)
})

test('async concurrent loading of 220 segment-notes and 45 memory files preserves exact fidelity with zero sync reads and faster wall-clock latency', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-async-fidelity-'))
  const { segments, expectedNotes } = seedLargeHome(home, { segmentCount: 220, topicCount: 45, orphanSnapshots: 0, ledgerBooks: 12 })
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const rt = createRuntime(ctx, { home, memoryReview: false })
  await rt.load()

  const syncDuringWarm = []
  const restoreSync = patchFsSync(['readFileSync', 'readdirSync', 'statSync', 'openSync'], (method, target) => {
    const p = String(target ?? '')
    if (!p.startsWith(home)) return
    const rel = p.slice(home.length + 1)
    if (rel.startsWith('segment-notes') || rel.startsWith('memory') || rel.startsWith('ledger')) {
      syncDuringWarm.push(`${method}:${rel}`)
    }
  })

  try {
    await rt.preloadSegmentNotes()
    // After async preload, every synchronous readSegmentNote() hits cache with zero disk reads and exact content.
    for (const seg of segments) {
      assert.equal(rt.readSegmentNote(seg), expectedNotes.get(seg.sessionId))
    }

    // Async memory-view reads MEMORY.md + all 45 topics + team MEMORY.md without sync fs calls.
    const view = await rt.memoryEndpoint('memory-view', { botId: 'b1' })
    assert.equal(view.entries.length, 45 * 2 + 2)

    // Async bot_recall searches across all 45 topics without sync fs calls.
    const recallTool = rt.teamTools.find(tool => tool.name === 'bot_recall')
    const recalled = await recallTool.execute({ query: 'token-44' }, { agent: { id: 'b1-live' } })
    assert.match(recalled, /Fact beta 44 token-44/)

    // Async ledger preload loads all 12 books concurrently with exact records and zero sync calls.
    const loadedBooks = await rt.ledger.preload()
    assert.equal(loadedBooks, 12)
    for (let i = 0; i < 12; i += 1) {
      const records = rt.ledger.records(`group-r${i}`)
      assert.equal(records.length, 20)
      assert.equal(records[19].text, `book ${i} row 20`)
    }
  } finally {
    restoreSync()
  }

  assert.deepEqual(syncDuringWarm, [], `expected zero sync fs calls on async warm paths, saw: ${syncDuringWarm.slice(0, 10).join(', ')}`)

  // Verify bounded concurrency delivers measurable wall-clock speedup under realistic per-file I/O latency (e.g. AV/NTFS).
  const homeLat = mkdtempSync(join(tmpdir(), 'dsb-async-latency-'))
  seedLargeHome(homeLat, { segmentCount: 64, topicCount: 0, orphanSnapshots: 0, ledgerBooks: 0 })
  const disposers = []
  const storeRt = {
    ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
    home: homeLat,
    statePath: join(homeLat, 'state.json'),
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(homeLat, { recursive: true, force: true, maxRetries: 5 })
  })
  installStore(storeRt)
  await storeRt.load()
  await storeRt.preloadSegmentNotes()
  let inFlight = 0
  let maxConcurrent = 0
  const restoreRead = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path).startsWith(join(homeLat, 'segment-notes'))) {
      inFlight += 1
      if (inFlight > maxConcurrent) maxConcurrent = inFlight
      await new Promise(resolve => setTimeout(resolve, 5))
      try {
        return await original(path, ...args)
      } finally {
        inFlight -= 1
      }
    }
    return original(path, ...args)
  })
  try {
    const freshIds = Array.from({ length: 64 }, (_, i) => `seg-${String(i).padStart(3, '0')}`)
    // Delete from cache via deleteSegmentNotes? No, that unlinks! Use a second read-only store instance pointing at homeLat.
    const roDisposers = []
    const roRt = {
      ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') roDisposers.push(d) } },
      home: homeLat,
      statePath: join(homeLat, 'state.json'),
      autoRoomName: () => 'Room',
      retitleRoom: async () => {},
      warn: () => {},
    }
    t.after(() => Promise.allSettled(roDisposers.map(fn => fn())))
    installStore(roRt)
    const t0 = performance.now()
    const count = await roRt.preloadSegmentNotes(freshIds)
    const elapsedMs = performance.now() - t0
    assert.equal(count, 64)
    // 64 files x 5ms serial would take >= 320ms; with concurrency 16 it completes in ~20-80ms.
    assert.ok(maxConcurrent >= 4 && maxConcurrent <= 16, `expected bounded concurrency in [4..16], got ${maxConcurrent}`)
    assert.ok(elapsedMs < 200, `expected concurrent preload (<200ms) vs 320ms serial floor, got ${elapsedMs.toFixed(1)}ms`)
  } finally {
    restoreRead()
  }
})

test('chat-index and usage SQLite configure WAL pragmas, checkpoint cleanly on maintenance/close, and handle SQLITE_BUSY without throwing', async (t) => {
  // 1) chat-index.sqlite
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-chat-'))
    const events = Array.from({ length: 300 }, (_, seq) => ({ seq, time: seq + 1, text: `chat message payload ${seq} ${'x'.repeat(1200)}` }))
    const disposers = []
    const rt = {
      home,
      ctx: {
        effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
        sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
      resolveAgent: async () => ({ session: { seq: events.length } }),
      historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
      clock: time => String(time),
      warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
    }
    t.after(async () => {
      await Promise.allSettled(disposers.splice(0).map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installChatIndex(rt)

    const latest = await rt.latestOwnChat('b1', { limit: 5 })
    assert.equal(latest.length, 5)
    const dbPath = join(home, 'chat-index.sqlite')
    const walPath = `${dbPath}-wal`

    // Open a second connection holding an active read transaction so TRUNCATE sees SQLITE_BUSY.
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    const countBefore = reader.prepare('SELECT count(*) AS n FROM messages').get().n
    assert.equal(countBefore, 300)

    // Explicit maintenance checkpoint must not throw or stall under SQLITE_BUSY.
    const tBusy = performance.now()
    const busyRes = rt.checkpointChatIndex({ truncate: true })
    assert.ok(performance.now() - tBusy < 1000, 'checkpoint under SQLITE_BUSY must not block')
    assert.ok(busyRes !== undefined)

    // Release reader, then run truncate maintenance — WAL shrinks to 0 bytes with zero data loss.
    reader.exec('COMMIT')
    reader.close()
    const cleanRes = rt.checkpointChatIndex({ truncate: true })
    assert.equal(cleanRes?.busy, 0)
    const walSizeAfterTruncate = existsSync(walPath) ? statSync(walPath).size : 0
    assert.equal(walSizeAfterTruncate, 0, 'chat-index WAL must truncate to 0 bytes')

    // Graceful dispose checkpoints and preserves all rows.
    await Promise.all(disposers.splice(0).map(fn => fn()))
    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM messages').get().n, 300)
    } finally {
      verify.close()
    }
  }

  // 2) usage.sqlite
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-wal-usage-'))
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    const dbPath = join(home, 'usage.sqlite')
    const walPath = `${dbPath}-wal`
    const ledger = sqliteLedger(DatabaseSync, dbPath)
    const rows = Array.from({ length: 400 }, (_, i) => ({
      key: `u-${i}`,
      session: `s-${i % 4}`,
      time: (i + 1) * 1000,
      provider: 'deepseek',
      model: 'v4',
      kind: 'turn',
      input: 1000 + i,
      cacheRead: 500,
      cacheWrite: 0,
      output: 100,
      calls: 1,
    }))
    ledger.commit('s-0', { rows, reset: false, mark: { through: 400, fold: {}, sealed: false } })
    assert.ok((existsSync(walPath) ? statSync(walPath).size : 0) > 0, 'WAL should have uncheckpointed frames after bulk commit')

    // Hold a concurrent read snapshot to verify SQLITE_BUSY does not throw or block on checkpoint or close.
    const reader = new DatabaseSync(dbPath)
    reader.exec('BEGIN')
    assert.equal(reader.prepare('SELECT count(*) AS n FROM calls').get().n, 400)
    const tBusy = performance.now()
    const busyRes = ledger.checkpoint({ truncate: true })
    assert.ok(performance.now() - tBusy < 1000, 'usage checkpoint under SQLITE_BUSY must not block')
    assert.ok(busyRes !== undefined)

    reader.exec('COMMIT')
    reader.close()

    const truncRes = ledger.checkpoint({ truncate: true })
    assert.equal(truncRes?.busy, 0)
    assert.equal(existsSync(walPath) ? statSync(walPath).size : 0, 0, 'usage WAL must truncate to 0 bytes')

    // Write one more live row and close cleanly — close() must checkpoint and persist it.
    ledger.add({ key: 'live-last', session: 's-0', time: 999_000, provider: 'deepseek', model: 'v4', kind: 'memory', input: 42, cacheRead: 0, cacheWrite: 0, output: 8, calls: 1 })
    ledger.close()
    assert.equal(existsSync(walPath) ? statSync(walPath).size : 0, 0)

    const verify = new DatabaseSync(dbPath)
    try {
      assert.equal(verify.prepare('SELECT count(*) AS n FROM calls').get().n, 401)
      assert.equal(verify.prepare("SELECT input FROM calls WHERE key = 'live-last'").get()?.input, 42)
    } finally {
      verify.close()
    }
  }
})

test('concurrent preloadSegmentNotes, writeSegmentNote, deleteSegmentNotes, read-only refresh, and ledger.openAsync have zero race regressions', async (t) => {
  // 1) Segment note preload racing with deleteSegmentNotes must never resurrect a deleted note in noteCache.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-notes-'))
    mkdirSync(join(home, 'segment-notes'), { recursive: true })
    const notePath = join(home, 'segment-notes', segmentNoteFile('seg-race'))
    writeFileSync(notePath, 'OLD_DISK_NOTE')
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      revision: 1,
      mainBotIds: ['b1'],
      whaleStored: true,
      localRoutesMoved: true,
      bots: { b1: { id: 'b1', sessionId: 'b1-cur', name: 'Chief', capabilities: [], packs: [], segments: [{ sessionId: 'seg-race', endedAt: 1, hasNote: true }] } },
      rooms: {},
    }))
    const disposers = []
    const rt = {
      ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
      home,
      statePath: join(home, 'state.json'),
      autoRoomName: () => 'Room',
      retitleRoom: async () => {},
      warn: () => {},
    }
    t.after(async () => {
      await Promise.allSettled(disposers.map(fn => fn()))
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })
    installStore(rt)

    const atRead = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let blockedOnce = false
    const restore = patchFsp('readFile', original => async (path, ...args) => {
      if (String(path) === notePath && !blockedOnce) {
        blockedOnce = true
        atRead.resolve()
        await gate.promise
      }
      return original(path, ...args)
    })
    try {
      await rt.load()
      const preloading = rt.preloadSegmentNotes(['seg-race'])
      await atRead.promise
      // Delete while preload read is mid-flight.
      const deleting = rt.deleteSegmentNotes(['seg-race'])
      gate.resolve()
      await Promise.all([preloading, deleting])
    } finally {
      gate.resolve()
      restore()
    }
    assert.equal(existsSync(notePath), false)
    assert.equal(rt.readSegmentNote({ sessionId: 'seg-race', hasNote: true }), undefined)
  }

  // 2) Concurrent rt.load() + rt.save() + read-only refresh() stay consistent.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ro-'))
    const statePath = join(home, 'state.json')
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 1, prefs: { marker: 'v1' } }))
    const makeRt = () => {
      const disposers = []
      const rt = {
        ctx: { effect: fn => { const d = fn(); if (typeof d === 'function') disposers.push(d) } },
        home,
        statePath,
        autoRoomName: () => 'Room',
        retitleRoom: async () => {},
        warn: () => {},
      }
      installStore(rt)
      return { rt, dispose: () => Promise.allSettled(disposers.splice(0).map(fn => fn())) }
    }
    const writer = makeRt()
    const reader = makeRt()
    t.after(async () => {
      await reader.dispose()
      await writer.dispose()
      rmSync(home, { recursive: true, force: true, maxRetries: 5 })
    })

    // Writer claims lock first.
    await Promise.all([writer.rt.load(), writer.rt.load()])
    assert.equal(writer.rt.readOnly(), undefined)
    // Simulate a different host PID owning state.lock so reader starts read-only.
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
    await reader.rt.load()
    assert.notEqual(reader.rt.readOnly(), undefined)

    // External update on disk -> reader.refresh() adopts asynchronously without modifying disk.
    writeFileSync(statePath, JSON.stringify({ version: 1, revision: 2, prefs: { marker: 'v2' } }))
    await reader.rt.refresh()
    assert.equal(reader.rt.state.prefs.marker, 'v2')
    reader.rt.state.prefs.marker = 'ignored-ro-edit'
    await reader.rt.save()
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).prefs.marker, 'v2')
  }

  // 3) ledger.openAsync() racing with ledger.append() and ledger.drop() never loses records or resurrects dropped books.
  {
    const home = mkdtempSync(join(tmpdir(), 'dsb-race-ledger-'))
    mkdirSync(join(home, 'ledger'), { recursive: true })
    const filePath = join(home, 'ledger', bookFile('group-race'))
    writeFileSync(filePath, `${JSON.stringify({ seq: 1, text: 'disk-1' })}\n`)
    const rt = { home, readOnly: () => undefined, warn: () => {} }
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
    installLedger(rt)

    const atOpen = Promise.withResolvers()
    const gate = Promise.withResolvers()
    let paused = false
    const restore = patchFsp('open', original => async (path, ...args) => {
      if (String(path) === filePath && !paused) {
        paused = true
        atOpen.resolve()
        await gate.promise
      }
      return original(path, ...args)
    })
    try {
      const opening = rt.ledger.openAsync('group-race')
      await atOpen.promise
      // Synchronously append while openAsync is in flight.
      rt.ledger.append('group-race', { seq: 2, text: 'live-2' })
      gate.resolve()
      await opening
      await rt.ledger.flush('group-race')
    } finally {
      gate.resolve()
      restore()
    }
    assert.deepEqual(rt.ledger.records('group-race').map(r => r.seq), [1, 2])

    // Now race openAsync against drop() on another book.
    const dropFile = join(home, 'ledger', bookFile('group-drop'))
    writeFileSync(dropFile, `${JSON.stringify({ seq: 1, text: 'bye' })}\n`)
    const atDropOpen = Promise.withResolvers()
    const dropGate = Promise.withResolvers()
    let dropPaused = false
    const restore2 = patchFsp('open', original => async (path, ...args) => {
      if (String(path) === dropFile && !dropPaused) {
        dropPaused = true
        atDropOpen.resolve()
        await dropGate.promise
      }
      return original(path, ...args)
    })
    try {
      const opening = rt.ledger.openAsync('group-drop')
      await atDropOpen.promise
      rt.ledger.drop('group-drop')
      dropGate.resolve()
      await opening
      await rt.ledger.flush('group-drop')
    } finally {
      dropGate.resolve()
      restore2()
    }
    assert.equal(existsSync(dropFile), false)
    assert.deepEqual(rt.ledger.records('group-drop'), [])
  }
})
