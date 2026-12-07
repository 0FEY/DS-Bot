// Crash-durability contract tests for the ledger (Sprint #10, track S10-4).
// These tests spy on the real filesystem layer and assert ordering contracts:
//
//   1. createExclusiveSync/Async: the temp file's fsync completes before the
//      link/rename publishes it, and a directory fsync completes after publishing.
//      The sync path must hand writeFileSync a Buffer because Node 22/24's UTF-8
//      string fast path (`binding.writeFileUtf8`) silently skips fsyncSync even
//      when `flush: true` is passed.
//   2. append(): the line write fsyncs before the write resolves, so what
//      flush()/written() confirm has actually reached the disk.
//   3. Whole-book rewrites (prepend/mergeRecords): temp fsync before rename,
//      directory fsync after rename.
//   4. syncDir/syncDirSync: EACCES/EPERM propagate on POSIX, unsupported-fsync
//      platforms degrade safely, Windows is a no-op.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { install, bookFile, parseBook } from '../src/host/ledger.js'
import { syncDir, syncDirSync, writeFileFlushedSync } from '../src/host/files.js'

const cjsFs = createRequire(import.meta.url)('node:fs')

// Node's test runner executes multiple t.after() hooks in FIFO registration order.
// Keep all teardown in a single t.after() so fs spies restore before the temp
// directories are removed.
function createCleanup(t) {
  const spies = []
  const dirs = []
  t.after(() => {
    for (let i = spies.length - 1; i >= 0; i -= 1) spies[i]()
    for (let i = dirs.length - 1; i >= 0; i -= 1) rmSync(dirs[i], { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    restore: fn => { spies.push(fn) },
    dir: prefix => {
      const dir = mkdtempSync(join(tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
  }
}

const host = (t, cleanup, { home, readOnly } = {}) => {
  const warnings = []
  const rt = { home: home ?? cleanup.dir('ds-bot-ledger-dur-'), readOnly: () => readOnly?.(), warn: (...args) => warnings.push(args) }
  install(rt)
  return { rt, warnings, file: book => join(rt.home, 'ledger', bookFile(book)), dir: join(rt.home, 'ledger') }
}

let cachedFhProto = null
async function fileHandleProto(dir) {
  if (cachedFhProto !== null) return cachedFhProto
  const probe = join(dir, `.fh-probe-${process.pid}`)
  const fh = await fsp.open(probe, 'w')
  cachedFhProto = Object.getPrototypeOf(fh)
  await fh.close()
  rmSync(probe, { force: true })
  return cachedFhProto
}

// Spies on the real fs layer (no fake filesystem): every operation passes through,
// and events record the order in which writes, fsyncs, links, renames, and directory
// fsyncs actually complete. Keyed by FileHandle object and by fd because Node 22/24
// reuse raw fds quickly.
async function spyFs(cleanup, probeDir, { onSync } = {}) {
  const events = []
  const fhProto = await fileHandleProto(probeDir)
  const handlePaths = new WeakMap()
  const fdPaths = new Map()

  const origOpen = fsp.open
  const origWriteFile = fsp.writeFile
  const origAppendFile = fsp.appendFile
  const origRename = fsp.rename
  const origLink = fsp.link
  const origOpenSync = cjsFs.openSync
  const origCloseSync = cjsFs.closeSync
  const origFsyncSync = cjsFs.fsyncSync
  const origWriteFileSync = cjsFs.writeFileSync
  const origRenameSync = cjsFs.renameSync
  const origLinkSync = cjsFs.linkSync
  const origFhSync = fhProto.sync

  fsp.open = async (path, flags, mode) => {
    const fh = await origOpen(path, flags, mode)
    handlePaths.set(fh, String(path))
    const origClose = fh.close
    if (typeof origClose === 'function') {
      fh.close = async function (...args) {
        handlePaths.delete(this)
        return origClose.apply(this, args)
      }
    }
    return fh
  }
  fhProto.sync = async function (...args) {
    const path = handlePaths.get(this)
    events.push({ op: 'sync:start', path })
    try {
      const result = onSync !== undefined
        ? await onSync({ path, origSync: () => origFhSync.apply(this, args) })
        : await origFhSync.apply(this, args)
      events.push({ op: 'sync:done', path })
      return result
    } catch (error) {
      events.push({ op: 'sync:error', path, code: error?.code })
      throw error
    }
  }
  fsp.writeFile = async (path, data, options) => {
    const p = String(path)
    events.push({
      op: 'writeFile',
      path: p,
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
    })
    const result = await origWriteFile(path, data, options)
    events.push({ op: 'writeFile:done', path: p })
    return result
  }
  fsp.appendFile = async (path, data, options) => {
    const p = String(path)
    events.push({
      op: 'appendFile',
      path: p,
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
    })
    const result = await origAppendFile(path, data, options)
    events.push({ op: 'appendFile:done', path: p })
    return result
  }
  fsp.rename = async (src, dst) => {
    events.push({ op: 'rename', src: String(src), dst: String(dst) })
    const result = await origRename(src, dst)
    events.push({ op: 'rename:done', src: String(src), dst: String(dst) })
    return result
  }
  fsp.link = async (src, dst) => {
    events.push({ op: 'link', src: String(src), dst: String(dst) })
    const result = await origLink(src, dst)
    events.push({ op: 'link:done', src: String(src), dst: String(dst) })
    return result
  }
  cjsFs.writeFileSync = function (path, data, options) {
    events.push({
      op: 'writeFileSync',
      path: String(path),
      isBuffer: Buffer.isBuffer(data),
      flush: typeof options === 'object' && options?.flush === true,
    })
    return origWriteFileSync.call(this, path, data, options)
  }
  cjsFs.openSync = function (path, flags, mode) {
    const fd = origOpenSync.call(this, path, flags, mode)
    fdPaths.set(fd, String(path))
    events.push({ op: 'openSync', path: String(path), flags, fd })
    return fd
  }
  cjsFs.closeSync = function (fd) {
    fdPaths.delete(fd)
    return origCloseSync.call(this, fd)
  }
  cjsFs.fsyncSync = function (fd) {
    const result = origFsyncSync.call(this, fd)
    events.push({ op: 'fsyncSync:done', path: fdPaths.get(fd), fd })
    return result
  }
  cjsFs.renameSync = function (src, dst) {
    events.push({ op: 'renameSync', src: String(src), dst: String(dst) })
    return origRenameSync.call(this, src, dst)
  }
  cjsFs.linkSync = function (src, dst) {
    events.push({ op: 'linkSync', src: String(src), dst: String(dst) })
    return origLinkSync.call(this, src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fhProto.sync = origFhSync
    fsp.open = origOpen
    fsp.writeFile = origWriteFile
    fsp.appendFile = origAppendFile
    fsp.rename = origRename
    fsp.link = origLink
    cjsFs.writeFileSync = origWriteFileSync
    cjsFs.openSync = origOpenSync
    cjsFs.closeSync = origCloseSync
    cjsFs.fsyncSync = origFsyncSync
    cjsFs.renameSync = origRenameSync
    cjsFs.linkSync = origLinkSync
    syncBuiltinESMExports()
  })
  return { events, clear: () => { events.length = 0 } }
}

function findIndexAfter(events, startIdx, predicate) {
  for (let i = startIdx + 1; i < events.length; i += 1) {
    if (predicate(events[i])) return i
  }
  return -1
}

test('sync import createExclusiveSync: temp write is a flushed Buffer, fsyncSync precedes linkSync, directory fsyncSync follows it', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('pair-', () => [{ seq: 1, id: 'imp-1', text: 'from before' }])

  const spy = await spyFs(cleanup, rt.home)
  assert.deepEqual(rt.ledger.records('pair-r1').map(record => record.id), ['imp-1'])

  const target = file('pair-r1')
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFileSync for the import')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write must pass flush: true')
  assert.equal(spy.events[writeIdx].isBuffer, true, 'the temp write must hand writeFileSync a Buffer: Node 22/24 writeFileUtf8 skips fsyncSync for strings even with flush: true')
  const fsyncIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'fsyncSync:done')
  const linkIdx = spy.events.findIndex(e => e.op === 'linkSync' && e.dst === target)
  assert.ok(fsyncIdx > writeIdx && linkIdx > fsyncIdx, 'fsyncSync of the temp file must complete before linkSync publishes the book')
  const dirFsyncIdx = findIndexAfter(spy.events, linkIdx, e => e.op === 'fsyncSync:done' && e.path === dir)
  assert.ok(dirFsyncIdx > linkIdx, 'the ledger directory must be fsynced after linkSync publishes the book')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.id), ['imp-1'])
})

test('async import createExclusiveAsync: temp FileHandle.sync precedes link, directory fsync follows it', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'from before' }])

  const spy = await spyFs(cleanup, rt.home)
  const entry = await rt.ledger.openAsync('legacy-r1')
  assert.deepEqual(entry.records.map(record => record.text), ['from before'])

  const target = file('legacy-r1')
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFile for the import')
  assert.equal(spy.events[writeIdx].flush, true, 'the temp write must pass flush: true')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const writeDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'writeFile:done' && e.path === spy.events[writeIdx].path)
  const linkIdx = spy.events.findIndex(e => e.op === 'link' && e.dst === target)
  assert.ok(syncDoneIdx > writeIdx && syncDoneIdx < writeDoneIdx, 'FileHandle.sync() must complete before the flushed writeFile resolves')
  assert.ok(linkIdx > syncDoneIdx, 'the temp file fsync must complete before link publishes the book')
  const dirSyncIdx = findIndexAfter(spy.events, linkIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > linkIdx, 'the ledger directory must be fsynced after link publishes the book')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.text), ['from before'])
})

test('append: every line write fsyncs before the write resolves, and creating the book fsyncs its directory', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const h = host(t, cleanup)
  const { rt, file, dir } = h
  const home = rt.home
  const target = file('group-r1')

  const spy = await spyFs(cleanup, rt.home)
  rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  await rt.ledger.written('group-r1')

  const appendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === target)
  assert.ok(appendIdx >= 0, 'expected appendFile for the first record')
  assert.equal(spy.events[appendIdx].flush, true, 'append must pass flush: true so the line reaches disk before the write resolves')
  const appendDoneIdx = findIndexAfter(spy.events, appendIdx, e => e.op === 'appendFile:done' && e.path === target)
  const syncDoneIdx = findIndexAfter(spy.events, appendIdx, e => e.op === 'sync:done')
  assert.ok(syncDoneIdx > appendIdx && syncDoneIdx < appendDoneIdx, 'FileHandle.sync() must complete inside the flushed appendFile, before written() can resolve')

  // The first append creates the book file itself: the ledger directory must fsync
  // after the append, and the parent directory must fsync the ledger/ entry before it.
  const homeSyncIdx = spy.events.findIndex(e => e.op === 'sync:done' && e.path === home)
  const dirSyncIdx = findIndexAfter(spy.events, appendDoneIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(homeSyncIdx >= 0 && homeSyncIdx < appendIdx, 'the parent directory must fsync the ledger/ entry before records inside it claim durability')
  assert.ok(dirSyncIdx > appendDoneIdx, 'the ledger directory must fsync after the append creates the book file')

  // A second append to the existing file still fsyncs the data but needs no extra
  // directory fsync (no new directory entry).
  spy.clear()
  rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await rt.ledger.written('group-r1')
  const secondAppendIdx = spy.events.findIndex(e => e.op === 'appendFile' && e.path === target)
  assert.ok(secondAppendIdx >= 0 && spy.events[secondAppendIdx].flush === true)
  const secondDoneIdx = findIndexAfter(spy.events, secondAppendIdx, e => e.op === 'appendFile:done' && e.path === target)
  const secondSyncIdx = findIndexAfter(spy.events, secondAppendIdx, e => e.op === 'sync:done')
  assert.ok(secondSyncIdx > secondAppendIdx && secondSyncIdx < secondDoneIdx, 'every append must fsync before resolving, not only the first')
  assert.equal(spy.events.some(e => e.op === 'sync:done' && e.path === dir), false, 'appending to an existing file must not pay a directory fsync')

  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 2])
})

test('prepend rewrite: temp FileHandle.sync precedes rename, directory fsync follows rename', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  await rt.ledger.flush('group-r1')

  const target = file('group-r1')
  const spy = await spyFs(cleanup, rt.home)
  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 1)
  await rt.ledger.flush('group-r1')

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFile for the rewrite')
  assert.equal(spy.events[writeIdx].flush, true, 'the rewrite temp write must pass flush: true')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const renameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === target)
  const renameDoneIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'rename:done' && e.dst === target)
  assert.ok(syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the temp FileHandle.sync() must complete before the rename publishes the rewrite')
  const dirSyncIdx = findIndexAfter(spy.events, renameDoneIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(renameDoneIdx > renameIdx && dirSyncIdx > renameDoneIdx, 'the ledger directory must fsync after the rename before flush() resolves')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 3])
})

test('mergeRecords rewrite: temp FileHandle.sync precedes rename, directory fsync follows rename before true returns', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'secret' })
  await rt.ledger.flush('pair-a-b')

  const target = file('pair-a-b')
  const spy = await spyFs(cleanup, rt.home)
  const merged = await rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, text: 'scrubbed' }))
  assert.equal(merged, true)

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  assert.ok(writeIdx >= 0, 'expected a temp writeFile for the merge rewrite')
  assert.equal(spy.events[writeIdx].flush, true, 'the merge temp write must pass flush: true')
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  // mergeRecords publishes with replaceFile's synchronous rename (sync: true) so the
  // memory commit rides the rename atomically.
  const renameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === target)
  assert.ok(syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the temp FileHandle.sync() must complete before the rename publishes the merge')
  const dirSyncIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > renameIdx, 'the ledger directory must fsync after the rename before mergeRecords confirms durability with true')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.text), ['scrubbed'])
})

test('the import fallback rename path fsyncs the directory after publishing (link unsupported)', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'fallback import' }])

  const spy = await spyFs(cleanup, rt.home)
  const origLink = fsp.link
  fsp.link = async () => {
    throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' })
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.link = origLink
    syncBuiltinESMExports()
  })

  const entry = await rt.ledger.openAsync('legacy-r2')
  assert.deepEqual(entry.records.map(record => record.text), ['fallback import'])

  const target = file('legacy-r2')
  const writeIdx = spy.events.findIndex(e => e.op === 'writeFile' && e.path.startsWith(`${target}.`) && e.path.endsWith('.tmp'))
  const syncDoneIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'sync:done')
  const renameIdx = spy.events.findIndex(e => e.op === 'rename' && e.dst === target)
  const renameDoneIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'rename:done' && e.dst === target)
  assert.ok(writeIdx >= 0 && syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the fallback rename path must still fsync the temp file before publishing')
  const dirSyncIdx = findIndexAfter(spy.events, renameDoneIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > renameDoneIdx, 'the fallback rename path must fsync the ledger directory after publishing')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.text), ['fallback import'])
})

// When the append lands but the directory fsync of its new file entry fails, the write
// must still reject (durability is unconfirmed) while memory keeps the record: rolling
// it back would diverge memory from disk and a resend would write the line twice.
test('append keeps memory consistent with disk when the directory fsync after the create fails', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('group-r1')

  let failDirSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  rt.ledger.append('group-r1', { seq: 1, text: 'one' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the write must reject while the new file entry is not confirmed durable')
  assert.ok(spy.events.some(e => e.op === 'sync:error' && e.path === dir && e.code === 'EIO'), 'the directory fsync was attempted')
  assert.deepEqual(rt.ledger.records('group-r1').map(record => record.seq), [1], 'memory must keep the record that is on disk')

  // A resend dedupes by nothing (append has no dedupe), so the contract is proven by
  // what is on disk after the retry: exactly one copy of the line.
  failDirSync = false
  await rt.ledger.flush('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1], 'the line must not be written twice')
})

test('prepend keeps memory consistent with disk when the directory fsync after the rename fails', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('group-r1', { seq: 3, text: 'three' })
  await rt.ledger.flush('group-r1')
  const target = file('group-r1')

  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 1)
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the rewrite must reject while the rename entry is not confirmed durable')
  assert.deepEqual(rt.ledger.records('group-r1').map(record => record.seq), [1, 3], 'memory must keep the rewrite that is on disk')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 3], 'the rename published the rewrite')

  // A retry dedupes by seq: the rewrite converges instead of doubling, and once the
  // directory fsync succeeds the write resolves.
  failDirSync = false
  assert.equal(rt.ledger.prepend('group-r1', [{ seq: 1, text: 'one' }]), 0, 'the prepended seq is already there')
  await rt.ledger.flush('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.seq), [1, 3], 'no record may be written twice')
})

test('writeFileFlushedSync converts strings to a Buffer and completes fsyncSync before returning', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-wffs-')
  const spy = await spyFs(cleanup, dir)
  const target = join(dir, 'out.txt')
  writeFileFlushedSync(target, 'a string payload', 'utf8')

  const writeIdx = spy.events.findIndex(e => e.op === 'writeFileSync' && e.path === target)
  assert.ok(writeIdx >= 0)
  assert.equal(spy.events[writeIdx].isBuffer, true, 'string input must reach writeFileSync as a Buffer so Node 22/24 cannot skip fsyncSync')
  assert.equal(spy.events[writeIdx].flush, true)
  const fsyncIdx = findIndexAfter(spy.events, writeIdx, e => e.op === 'fsyncSync:done')
  assert.ok(fsyncIdx > writeIdx, 'fsyncSync must actually run for the write')
  assert.equal(readFileSync(target, 'utf8'), 'a string payload')
})

test('syncDirSync propagates real errors, tolerates unsupported-fsync platforms, and is a no-op on Windows', (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-sds-')

  // Real success path on POSIX; a no-op on Windows.
  syncDirSync(dir)

  if (process.platform !== 'win32') {
    // A missing directory is a real error and must propagate.
    assert.throws(() => syncDirSync(join(dir, 'missing')), { code: 'ENOENT' })

    // Fault injection: openSync failing with EACCES/EPERM must propagate, while
    // platforms that cannot fsync a directory (EINVAL/ENOSYS/ENOTSUP/EOPNOTSUPP/
    // EBADF/EISDIR/EROFS) degrade to the file-data flush alone.
    const origOpenSync = cjsFs.openSync
    for (const code of ['EACCES', 'EPERM']) {
      cjsFs.openSync = function () { throw Object.assign(new Error('denied'), { code }) }
      syncBuiltinESMExports()
      assert.throws(() => syncDirSync(dir), { code }, `${code} from open must propagate`)
    }
    for (const code of ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF', 'EISDIR', 'EROFS']) {
      cjsFs.openSync = function () { throw Object.assign(new Error('unsupported'), { code }) }
      syncBuiltinESMExports()
      syncDirSync(dir) // must not throw
    }
    cjsFs.openSync = origOpenSync
    syncBuiltinESMExports()

    // fsyncSync failing with a real error must propagate too; unsupported codes tolerated.
    const origFsyncSync = cjsFs.fsyncSync
    cjsFs.fsyncSync = function () { throw Object.assign(new Error('io error'), { code: 'EIO' }) }
    syncBuiltinESMExports()
    assert.throws(() => syncDirSync(dir), { code: 'EIO' }, 'EIO from fsync must propagate')
    cjsFs.fsyncSync = function () { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) }
    syncBuiltinESMExports()
    syncDirSync(dir) // must not throw
    cjsFs.fsyncSync = origFsyncSync
    syncBuiltinESMExports()
  }

  // Windows: directory fsync cannot be implemented, so the helper is a no-op even for
  // paths that do not exist — it must never throw or even attempt the open.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    syncDirSync(join(dir, 'missing-on-purpose'))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})

test('async syncDir propagates real errors, tolerates unsupported-fsync platforms, and is a no-op on Windows', async (t) => {
  const cleanup = createCleanup(t)
  const dir = cleanup.dir('ds-bot-sd-')

  await syncDir(dir)

  if (process.platform !== 'win32') {
    await assert.rejects(syncDir(join(dir, 'missing')), { code: 'ENOENT' })

    const origOpen = fsp.open
    for (const code of ['EACCES', 'EPERM']) {
      fsp.open = async () => { throw Object.assign(new Error('denied'), { code }) }
      syncBuiltinESMExports()
      await assert.rejects(syncDir(dir), { code }, `${code} from open must propagate`)
    }
    for (const code of ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EBADF', 'EISDIR', 'EROFS']) {
      fsp.open = async () => { throw Object.assign(new Error('unsupported'), { code }) }
      syncBuiltinESMExports()
      await syncDir(dir) // must not throw
    }
    fsp.open = origOpen
    syncBuiltinESMExports()

    // FileHandle.sync failing with a real error must propagate; unsupported tolerated.
    const probe = join(dir, '.fh-proto-probe')
    const fh = await fsp.open(probe, 'w')
    const proto = Object.getPrototypeOf(fh)
    await fh.close()
    rmSync(probe, { force: true })
    const origSync = proto.sync
    proto.sync = async function () { throw Object.assign(new Error('io error'), { code: 'EIO' }) }
    await assert.rejects(syncDir(dir), { code: 'EIO' }, 'EIO from FileHandle.sync must propagate')
    proto.sync = async function () { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) }
    await syncDir(dir) // must not throw
    proto.sync = origSync
  }

  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    await syncDir(join(dir, 'missing-on-purpose'))
  } finally {
    Object.defineProperty(process, 'platform', platform)
  }
})
