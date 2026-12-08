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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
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
  // The fallback publishes with replaceFile's synchronous rename (sync: true) so the
  // re-validation of the target's absence rides the same zero-yield window as the rename.
  const renameIdx = spy.events.findIndex(e => e.op === 'renameSync' && e.dst === target)
  assert.ok(writeIdx >= 0 && syncDoneIdx > writeIdx && renameIdx > syncDoneIdx, 'the fallback rename path must still fsync the temp file before publishing')
  const dirSyncIdx = findIndexAfter(spy.events, renameIdx, e => e.op === 'sync:done' && e.path === dir)
  assert.ok(dirSyncIdx > renameIdx, 'the fallback rename path must fsync the ledger directory after publishing')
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

    // Fault injection: openSync failing with EACCES/EPERM must propagate, as must EROFS
    // (the volume can no longer accept the owed flush — durability is lost, not absent)
    // and EBADF (an invalid descriptor is a caller bug, never a platform limitation),
    // while platforms that cannot fsync a directory (EINVAL/ENOSYS/ENOTSUP/EOPNOTSUPP/
    // EISDIR) degrade to the file-data flush alone.
    const origOpenSync = cjsFs.openSync
    for (const code of ['EACCES', 'EPERM', 'EROFS', 'EBADF']) {
      cjsFs.openSync = function () { throw Object.assign(new Error('denied'), { code }) }
      syncBuiltinESMExports()
      assert.throws(() => syncDirSync(dir), { code }, `${code} from open must propagate`)
    }
    for (const code of ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']) {
      cjsFs.openSync = function () { throw Object.assign(new Error('unsupported'), { code }) }
      syncBuiltinESMExports()
      syncDirSync(dir) // must not throw
    }
    cjsFs.openSync = origOpenSync
    syncBuiltinESMExports()

    // The same split applies when the failure surfaces at fsync time instead of open.
    const origFsyncSync = cjsFs.fsyncSync
    for (const code of ['EROFS', 'EBADF', 'EIO']) {
      cjsFs.fsyncSync = function () { throw Object.assign(new Error('failing fsync'), { code }) }
      syncBuiltinESMExports()
      assert.throws(() => syncDirSync(dir), { code }, `${code} from fsync must propagate`)
    }
    cjsFs.fsyncSync = origFsyncSync
    syncBuiltinESMExports()

    // Unsupported codes at fsync time are tolerated.
    const origFsyncSyncForDegrade = cjsFs.fsyncSync
    cjsFs.fsyncSync = function () { throw Object.assign(new Error('unsupported'), { code: 'EINVAL' }) }
    syncBuiltinESMExports()
    syncDirSync(dir) // must not throw
    cjsFs.fsyncSync = origFsyncSyncForDegrade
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
    for (const code of ['EACCES', 'EPERM', 'EROFS', 'EBADF']) {
      fsp.open = async () => { throw Object.assign(new Error('denied'), { code }) }
      syncBuiltinESMExports()
      await assert.rejects(syncDir(dir), { code }, `${code} from open must propagate`)
    }
    for (const code of ['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']) {
      fsp.open = async () => { throw Object.assign(new Error('unsupported'), { code }) }
      syncBuiltinESMExports()
      await syncDir(dir) // must not throw
    }
    fsp.open = origOpen
    syncBuiltinESMExports()

    // Failures at fsync time follow the same split: real errors (EIO, and EROFS/EBADF
    // which mean lost durability or a caller bug) propagate; unsupported tolerated.
    const probe = join(dir, '.fh-proto-probe')
    const fh = await fsp.open(probe, 'w')
    const proto = Object.getPrototypeOf(fh)
    await fh.close()
    rmSync(probe, { force: true })
    const origSync = proto.sync
    for (const code of ['EIO', 'EROFS', 'EBADF']) {
      proto.sync = async function () { throw Object.assign(new Error('failing fsync'), { code }) }
      await assert.rejects(syncDir(dir), { code }, `${code} from FileHandle.sync must propagate`)
    }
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

// ---------------------------------------------------------------------------
// Fault-injection contracts (Sprint #11, track S11-2 R1): real filesystem, real
// spies — no fake filesystem. Each test injects one failure into one fsync and
// asserts the durability barrier behavior around it.

// The mkdir chain barrier is instance-level: when creating the ledger directory
// cannot be confirmed durable, a write to another book must not publish into it
// either, and the write's retry completes once the barrier can be paid.
test('a failed mkdir chain fsync blocks writes to every book until it is paid', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const home = rt.home
  const target = file('group-r1')

  let failHomeSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failHomeSync && path === home) {
        throw Object.assign(new Error('simulated parent dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  // The first append creates the ledger directory: the parent fsync of its entry
  // fails, so the write must not touch the disk at all — the record rolls back.
  rt.ledger.append('group-r1', { seq: 1, id: 'w1', text: 'one' })
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the write must fail while the mkdir chain is unconfirmed')
  assert.deepEqual(rt.ledger.records('group-r1'), [], 'nothing published, so memory holds nothing')
  assert.equal(existsSync(target), false, 'no bytes may be written while the directory chain is unconfirmed')

  // A different book must not bypass the unpaid barrier either.
  rt.ledger.append('group-r2', { seq: 1, id: 'w2', text: 'two' })
  await assert.rejects(rt.ledger.written('group-r2'), { code: 'EIO' }, 'the barrier is instance-level, not per-book')
  assert.equal(existsSync(file('group-r2')), false)

  // Once the parent fsync can complete, the very same writes go through on retry.
  failHomeSync = false
  rt.ledger.append('group-r1', { seq: 1, id: 'w1', text: 'one' })
  rt.ledger.append('group-r2', { seq: 1, id: 'w2', text: 'two' })
  await rt.ledger.written('group-r1')
  await rt.ledger.written('group-r2')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(record => record.id), ['w1'])
  assert.deepEqual(parseBook(readFileSync(file('group-r2'), 'utf8')).map(record => record.id), ['w2'])
})

// The complete line reaches the file but the append reports failure at or after its
// flush: memory keeps the record (rolling back would write it twice), and resending
// the same record object re-confirms instead of re-appending. (Node 24 writes utf8
// string appends through its C++ fast path, so the injection wraps appendFile itself:
// the real write and fsync complete, only the error is simulated.)
test('an append whose flush never confirms re-confirms on resend without writing twice', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('group-r1')

  const origAppendFile = fsp.appendFile
  let failFsync = true
  fsp.appendFile = async (path, data, options) => {
    const result = await origAppendFile(path, data, options)
    if (failFsync && String(path) === target) {
      throw Object.assign(new Error('simulated unconfirmed flush'), { code: 'EIO' })
    }
    return result
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.appendFile = origAppendFile
    syncBuiltinESMExports()
  })

  const record = { seq: 1, text: 'one' }
  rt.ledger.append('group-r1', record)
  await assert.rejects(rt.ledger.written('group-r1'), { code: 'EIO' }, 'the write must reject while the flush is unconfirmed')
  assert.deepEqual(rt.ledger.records('group-r1').map(row => row.seq), [1], 'memory keeps the record that is fully on disk')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1], 'the complete line is in the file')

  // The resend dedupes by the record's identity: it re-confirms the file and the
  // directory barriers and writes nothing.
  failFsync = false
  rt.ledger.append('group-r1', record)
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1], 'the line must not be written twice')
  assert.deepEqual(rt.ledger.records('group-r1').map(row => row.seq), [1], 'memory must not hold the record twice')

  // A later append writes behind it normally.
  rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1, 2])
})

// A partially written line is cut back to what the file held before the append,
// so the resend starts clean instead of building on torn bytes.
test('a partially written append truncates the file back to its pre-write length', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('group-r1')

  rt.ledger.append('group-r1', { seq: 1, text: 'kept' })
  await rt.ledger.written('group-r1')
  const preSize = readFileSync(target).length

  // Truncate the line write itself mid-flight: the append lands only a prefix.
  const origAppendFile = fsp.appendFile
  let sabotage = true
  fsp.appendFile = async (path, data, options) => {
    if (sabotage && String(path) === target) {
      sabotage = false
      const cut = String(data).slice(0, 6)
      await origAppendFile(path, cut, options)
      throw Object.assign(new Error('simulated partial write'), { code: 'EIO' })
    }
    return origAppendFile(path, data, options)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.appendFile = origAppendFile
    syncBuiltinESMExports()
  })

  rt.ledger.append('group-r1', { seq: 2, text: 'lost' })
  await assert.rejects(rt.ledger.written('group-r1'))
  assert.equal(readFileSync(target).length, preSize, 'the partial bytes are cut back to the pre-write length')
  assert.deepEqual(rt.ledger.records('group-r1').map(row => row.seq), [1], 'memory holds only what the disk has')

  rt.ledger.append('group-r1', { seq: 2, text: 'two' })
  await rt.ledger.written('group-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.seq), [1, 2], 'the resend writes cleanly behind the repaired tail')
})

// A directory-barrier failure after a merge rewrite is a write failure: the merge
// returns false, memory stays consistent with the published file, and the retry
// rewrites (idempotently) once the barrier can be paid.
test('mergeRecords returns false while the post-rename directory barrier is unpaid, true after retry', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'secret' })
  await rt.ledger.flush('pair-a-b')
  const target = file('pair-a-b')

  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const scrub = record => ({ ...record, text: record.text.replaceAll('secret', '[redacted]') })
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], scrub), false, 'the merge must report failure while the rename entry is unconfirmed')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(row => row.text), ['[redacted]'], 'memory stays consistent with the published rewrite')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.text), ['[redacted]'], 'the rename did publish')

  failDirSync = false
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], scrub), true, 'the retry confirms once the barrier is payable')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.text), ['[redacted]'], 'the retry does not double or re-scrub anything')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(row => row.text), ['[redacted]'])
})

// A dedupe short-circuit still reports durable records: it must pay the owed
// directory barrier first, and the wait for that payment is a window in which a
// drop() removes the book — the merge must then report failure, not success.
test('mergeRecords re-validates drop and lease after the directory barrier wait', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'one' })
  await rt.ledger.flush('pair-a-b')
  const target = file('pair-a-b')

  // Pause exactly one ledger-directory fsync so the merge sits inside the barrier wait.
  let pausedSync = null
  let releaseSync
  const gate = new Promise(resolve => { releaseSync = resolve })
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (pausedSync === null && path === dir) {
        pausedSync = path
        await gate
      }
      return origSync()
    },
  })

  const merging = rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, marked: true }))
  while (pausedSync === null) await delay(1)
  // The rewrite is published; its directory fsync is in flight. Dropping the book now
  // must win the race: the merge cannot confirm records of a dropped generation.
  rt.ledger.drop('pair-a-b')
  releaseSync()
  assert.equal(await merging, false, 'the merge must not report success after a concurrent drop()')
  await rt.ledger.flush('pair-a-b')
  assert.equal(existsSync(target), false, 'the dropped book file is gone')
})

// Import publication on filesystems without hardlinks: an EPERM raised by the
// directory fsync after publishing is a durability failure, never a sign that
// hardlinks are unsupported — no fallback lock file may appear.
test('a directory sync EPERM after import publication never triggers the hardlink fallback', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  rt.ledger.importer('legacy-', () => [{ seq: 1, text: 'from before' }])
  const target = file('legacy-r9')

  let failDirSync = true
  const spy = await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated dir sync EPERM'), { code: 'EPERM' })
      }
      return origSync()
    },
  })

  const entry = await rt.ledger.openAsync('legacy-r9')
  assert.equal(existsSync(`${target}.import.lock`), false, 'no fallback lock file may appear: EPERM from the directory fsync is not a missing-hardlink signal')
  assert.equal(spy.events.some(e => e.op === 'link' && e.dst === target), true, 'the hardlink itself was attempted and is the publication path')
  assert.equal(spy.events.some(e => e.op === 'linkSync' && e.dst === target), false)
  assert.equal(entry.records.length, 1, 'the recovery read what the hardlink published')
  failDirSync = false
})

// The EEXIST import race: while this host's import is linking its file, another
// writer publishes the book. The import observes the foreign publication, and
// confirmations must first pay the barrier it owes before reporting success.
test('an import losing the publication race pays the foreign entry barrier before written() succeeds', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file, dir } = host(t, cleanup)
  const target = file('pair-r1')
  rt.ledger.importer('pair-', () => [{ seq: 1, id: 'mine', text: 'ours' }])

  // The foreign writer publishes the book exactly while this import links its own.
  const origLink = fsp.link
  let raced = false
  fsp.link = async (src, dst) => {
    if (!raced && String(dst) === target) {
      raced = true
      mkdirSync(dir, { recursive: true })
      writeFileSync(target, `${JSON.stringify({ seq: 1, id: 'foreign', text: 'theirs' })}\n`)
    }
    return origLink(src, dst)
  }
  syncBuiltinESMExports()
  cleanup.restore(() => {
    fsp.link = origLink
    syncBuiltinESMExports()
  })

  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })

  const entry = await rt.ledger.openAsync('pair-r1')
  assert.deepEqual(entry.records.map(row => row.id), ['foreign'], 'the import observes the foreign book, not its own payload')
  assert.equal(readFileSync(target, 'utf8').includes('mine'), false, 'the foreign publication is never overwritten')

  // The foreign publication was never confirmed by anyone: written() must not succeed
  // while the barrier it owes cannot be paid.
  rt.ledger.append('pair-r1', { seq: 2, id: 'ours-2', text: 'appended' })
  await assert.rejects(rt.ledger.written('pair-r1'), { code: 'EIO' }, 'written() must not succeed before the owed barrier is paid')

  failDirSync = false
  rt.ledger.append('pair-r1', { seq: 2, id: 'ours-2', text: 'appended' })
  rt.ledger.append('pair-r1', { seq: 3, id: 'ours-3', text: 'again' })
  await rt.ledger.written('pair-r1')
  assert.deepEqual(parseBook(readFileSync(target, 'utf8')).map(row => row.id), ['foreign', 'ours-2', 'ours-3'])
})

// A dedupe-only merge (every incoming record already on disk) reports success only
// after the owed barrier is paid; while it cannot be paid, it reports failure.
test('a dedupe short-circuit merge pays the owed directory barrier before returning true', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, dir } = host(t, cleanup)
  rt.ledger.append('pair-a-b', { seq: 1, id: 'c1', text: 'on disk' })
  await rt.ledger.flush('pair-a-b')

  // Owe a barrier: a first rewrite publishes its rename and then fails the directory fsync.
  let failDirSync = true
  await spyFs(cleanup, rt.home, {
    onSync: async ({ path, origSync }) => {
      if (failDirSync && path === dir) {
        throw Object.assign(new Error('simulated ledger dir sync EIO'), { code: 'EIO' })
      }
      return origSync()
    },
  })
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], record => ({ ...record, v: 1 })), false, 'the rewrite reports failure while its barrier is unpaid')

  // While the barrier is unpaid even a merge that publishes nothing cannot say true.
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [{ seq: 1, id: 'c1', text: 'on disk' }]), false, 'dedupe short-circuit must not report success while the barrier is owed')
  failDirSync = false
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [{ seq: 1, id: 'c1', text: 'on disk' }]), true, 'once the barrier is payable the dedupe confirms')
  assert.deepEqual(rt.ledger.records('pair-a-b').map(row => [row.id, row.v]), [['c1', 1]], 'the dedupe wrote nothing and kept the first rewrite')
})

// Very large books must survive the rewrite path: array construction uses loops,
// never spread argument lists, so 150k records do not throw RangeError.
test('a large merge rewrite builds its arrays without spread RangeError', { skip: process.platform === 'win32' ? 'directory fsync is a no-op on Windows' : false }, async (t) => {
  const cleanup = createCleanup(t)
  const { rt, file } = host(t, cleanup)
  const target = file('pair-a-b')

  const count = 150_000
  const legacy = []
  for (let i = 1; i <= count; i += 1) legacy.push({ seq: i, id: `c${i}`, text: 'x' })
  const merged = await rt.ledger.mergeRecords('pair-a-b', legacy)
  assert.equal(merged, true)
  await rt.ledger.flush('pair-a-b')
  assert.equal(rt.ledger.records('pair-a-b').length, count)
  assert.equal(parseBook(readFileSync(target, 'utf8')).length, count)

  // A second merge over the same large book exercises the positional commit walk.
  const scrub = record => (record.seq === count ? { ...record, text: 'last' } : record)
  assert.equal(await rt.ledger.mergeRecords('pair-a-b', [], scrub), true)
  assert.equal(rt.ledger.records('pair-a-b').length, count)
  assert.equal(rt.ledger.record('pair-a-b', count).text, 'last')
}, { timeout: 120_000 })
