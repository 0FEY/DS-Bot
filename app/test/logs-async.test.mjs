import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { flushBeforeQuit, LOG_BUFFER_LIMIT, LogFile, logNames, redactor } from '../src/logs.mjs'

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-logs-async-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  return dir
}
const at = () => new Date('2026-10-28T08:00:00.000Z')
const logsModulePath = fileURLToPath(new URL('../src/logs.mjs', import.meta.url))
const within = async (promise, ms, label) => {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} did not settle`)), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('normal write() performs zero synchronous fs calls on the calling tick and flushes asynchronously', async (t) => {
  const dir = folder(t)
  const spies = [
    t.mock.method(fs, 'writeSync'),
    t.mock.method(fs, 'openSync'),
    t.mock.method(fs, 'renameSync'),
    t.mock.method(fs, 'statSync'),
    t.mock.method(fs, 'fstatSync'),
    t.mock.method(fs, 'mkdirSync'),
    t.mock.method(fs, 'closeSync'),
  ]
  syncBuiltinESMExports()
  t.after(() => {
    for (const spy of spies) spy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, limit: 200, now: at, flushIntervalMs: 15 })
  t.after(() => { log.close() })

  for (let i = 0; i < 20; i += 1) {
    log.write('engine', `async line ${String(i).padStart(2, '0')}\n`)
  }
  for (const spy of spies) {
    assert.equal(spy.mock.callCount(), 0, 'write() must not invoke synchronous fs APIs')
  }

  // Wait for the coalescing timer to trigger an async flush naturally.
  await new Promise(resolve => setTimeout(resolve, 120))
  await log.flushAsync()

  for (const spy of spies) {
    assert.equal(spy.mock.callCount(), 0, 'async flush must not invoke synchronous fs APIs')
  }

  assert.deepEqual(readdirSync(dir).sort(), ['main.1.log', 'main.2.log', 'main.log'])
  const all = ['main.2.log', 'main.1.log', 'main.log']
    .map(name => readFileSync(join(dir, name), 'utf8'))
    .join('')
  assert.ok(all.includes('[engine] async line 19\n'))
})

test('rapid 5,000-line burst flushes cleanly in exact order with rotation intact and zero sync writes', async (t) => {
  const dir = folder(t)
  const writeSyncSpy = t.mock.method(fs, 'writeSync')
  const openSyncSpy = t.mock.method(fs, 'openSync')
  const renameSyncSpy = t.mock.method(fs, 'renameSync')
  syncBuiltinESMExports()
  t.after(() => {
    for (const spy of [writeSyncSpy, openSyncSpy, renameSyncSpy]) spy.mock.restore()
    syncBuiltinESMExports()
  })

  // Each line is 61 bytes (~305 KB total for 5,000 lines). A 110 KiB limit spans all 3 rotated
  // files (~330 KiB total capacity) so every single line is retained across 2 rotations.
  const limit = 110 * 1024
  const count = 5000
  const log = new LogFile({ dir, limit, now: at, flushIntervalMs: 25 })
  t.after(() => { log.close() })

  for (let i = 0; i < count; i += 1) {
    log.write('engine', `burst-seq=${String(i).padStart(5, '0')} payload=ok\n`)
  }
  assert.equal(writeSyncSpy.mock.callCount(), 0)
  assert.equal(openSyncSpy.mock.callCount(), 0)
  assert.equal(renameSyncSpy.mock.callCount(), 0)

  await log.flushAsync()

  assert.equal(writeSyncSpy.mock.callCount(), 0)
  assert.equal(openSyncSpy.mock.callCount(), 0)
  assert.equal(renameSyncSpy.mock.callCount(), 0)

  const files = readdirSync(dir).sort()
  assert.deepEqual(files, ['main.1.log', 'main.2.log', 'main.log'])
  for (const name of logNames()) {
    assert.ok(readFileSync(join(dir, name)).length <= limit, `${name} exceeded rotation limit`)
  }

  // Verify strict sequential order across all 5,000 lines in rotated files.
  const combined = ['main.2.log', 'main.1.log', 'main.log']
    .flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n'))
  assert.equal(combined.length, count)
  for (let i = 0; i < count; i += 1) {
    const expected = `2026-10-28T08:00:00.000Z [engine] burst-seq=${String(i).padStart(5, '0')} payload=ok`
    assert.equal(combined[i], expected, `line mismatch at offset ${i}`)
  }
})

test('tail() and close() flush queued and partial lines synchronously without data loss', (t) => {
  const dir = folder(t)
  const log = new LogFile({ dir, redact: redactor({ home: '/home/Alice', platform: 'linux' }), now: at, flushIntervalMs: 5000 })

  log.write('main', 'first sk-secret-123\nsecond /home/Alice/file\n')
  log.write('engine', 'partial-before-tail')

  // tail() must immediately see queued + partial lines without waiting for the 5s timer.
  assert.deepEqual(log.tail(3), [
    '2026-10-28T08:00:00.000Z [main] first sk-<hidden>',
    '2026-10-28T08:00:00.000Z [main] second ~/file',
    '2026-10-28T08:00:00.000Z [engine] partial-before-tail',
  ])

  log.write('main', 'third\n')
  log.write('engine', 'partial-before-close')
  log.close()

  const content = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  assert.deepEqual(content.slice(-2), [
    '2026-10-28T08:00:00.000Z [main] third',
    '2026-10-28T08:00:00.000Z [engine] partial-before-close',
  ])
})

test('flushSync() preempts an in-flight async open cleanly without duplication or reordering', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let releaseOpen
  let openEntered
  const entered = new Promise(resolve => { openEntered = resolve })
  const gate = new Promise(resolve => { releaseOpen = resolve })

  let intercepted = false
  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    if (!intercepted && String(args[0]).endsWith('main.log')) {
      intercepted = true
      openEntered()
      await gate
    }
    return realOpen(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseOpen?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 5 })
  t.after(() => { log.close() })

  log.write('main', 'line-1\n')
  await entered

  // While async open is paused, write a second line and call tail() (which runs flushSync()).
  log.write('main', 'line-2\n')
  assert.deepEqual(log.tail(5), [
    '2026-10-28T08:00:00.000Z [main] line-1',
    '2026-10-28T08:00:00.000Z [main] line-2',
  ])

  // Resume the paused async open; it must notice syncEpoch changed, close its handle and not rewrite.
  releaseOpen()
  await log.flushAsync()

  const lines = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  assert.deepEqual(lines, [
    '2026-10-28T08:00:00.000Z [main] line-1',
    '2026-10-28T08:00:00.000Z [main] line-2',
  ])
})

test('bounded buffer cap drops oldest queued lines and emits a single truncation marker', async (t) => {
  assert.equal(LOG_BUFFER_LIMIT, 2 * 1024 * 1024)
  const dir = folder(t)
  // Each formatted line is 43 bytes; 500 bytes holds at most 11 lines (473 bytes).
  const log = new LogFile({ dir, maxBufferBytes: 500, now: at, flushIntervalMs: 5000 })
  t.after(() => { log.close() })

  for (let i = 0; i < 100; i += 1) {
    log.write('engine', `item ${String(i).padStart(3, '0')}\n`)
  }
  await log.flushAsync()

  const lines = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  const markers = lines.filter(line => line.includes('dropped ') && line.includes('buffer limit reached'))
  assert.equal(markers.length, 1, 'should insert exactly one truncation marker')
  assert.match(markers[0], /dropped 89 log line\(s\) \(buffer limit reached\)$/)
  assert.equal(lines.length, 12)
  assert.equal(lines[1], '2026-10-28T08:00:00.000Z [engine] item 089')
  assert.equal(lines.at(-1), '2026-10-28T08:00:00.000Z [engine] item 099')
})

test('bounded buffer cap drops only a single line larger than maxBufferBytes', async (t) => {
  const dir = folder(t)
  const log = new LogFile({ dir, maxBufferBytes: 128, now: at, flushIntervalMs: 5000 })
  t.after(() => { log.close() })

  log.write('engine', 'small\n')
  log.write('engine', `${'x'.repeat(256)}\n`)
  log.write('engine', 'after\n')
  await log.flushAsync()

  const lines = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 3)
  assert.match(lines[0], /dropped 1 log line\(s\) \(buffer limit reached\)$/)
  assert.equal(lines[1], '2026-10-28T08:00:00.000Z [engine] small')
  assert.equal(lines[2], '2026-10-28T08:00:00.000Z [engine] after')
})

test('flushSync() during a paused async rotation does not overwrite main.1.log or lose main.log', async (t) => {
  const dir = folder(t)
  writeFileSync(join(dir, 'main.log'), `${'seed'.repeat(18)}\n`)
  writeFileSync(join(dir, 'main.1.log'), 'rotated-one\n')
  writeFileSync(join(dir, 'main.2.log'), 'rotated-two\n')

  const realRename = fsp.rename
  let renameCalls = 0
  let firstRenameDone
  let releaseFirstRename
  const firstRenameEntered = new Promise(resolve => { firstRenameDone = resolve })
  const firstRenameGate = new Promise(resolve => { releaseFirstRename = resolve })
  const renameSpy = t.mock.method(fsp, 'rename', async (...args) => {
    renameCalls += 1
    if (renameCalls === 1) {
      await realRename(...args)
      firstRenameDone()
      await firstRenameGate
      return
    }
    return realRename(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstRename?.()
    renameSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, limit: 90, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  log.write('main', 'rotation-preempted\n')
  await firstRenameEntered

  // main.1.log has already moved aside, but main.log must not move while sync output preempts.
  log.flushSync()
  releaseFirstRename()
  await log.flushAsync()

  assert.equal(renameCalls, 1, 'the second rotation step must observe the sync epoch and stop')
  const main = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.ok(main.includes('seed'.repeat(18)))
  assert.ok(main.includes('[main] rotation-preempted\n'))
  assert.equal(existsSync(join(dir, 'main.1.log')), false)
  assert.equal(readFileSync(join(dir, 'main.2.log'), 'utf8'), 'rotated-one\n')
})

test('flushSync() and tail() never duplicate bytes already written by an in-flight async write', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  const baseline = process.listenerCount('exit')
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        // Persist only a prefix before the promise is paused: those bytes are already
        // on disk even though JavaScript has not received the write completion yet.
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  const expected = '2026-10-28T08:00:00.000Z [main] in-flight-write-exactly-once'
  log.write('main', 'in-flight-write-exactly-once\n')
  assert.equal(process.listenerCount('exit'), baseline + 1)
  await firstWriteStarted

  assert.deepEqual(log.tail(1), [expected])
  log.flushSync()
  releaseFirstWrite()
  await log.flushAsync()

  const text = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.equal(text, `${expected}\n`)
  assert.equal(text.match(/2026-10-28T08:00:00\.000Z/gu)?.length, 1, 'timestamp prefix must not be duplicated or torn')
  assert.equal(process.listenerCount('exit'), baseline + 1, 'exit hook stays for the lifetime of an open log')
  log.close()
  assert.equal(process.listenerCount('exit'), baseline)
})

test('transient open errors retry without breaking logging; permanent errors still break immediately', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let transientCalls = 0
  let transientFailures = 0
  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    transientCalls += 1
    if (transientFailures < 2) {
      transientFailures += 1
      throw Object.assign(new Error('resource busy'), { code: transientFailures === 1 ? 'EBUSY' : 'EAGAIN' })
    }
    return realOpen(...args)
  })
  syncBuiltinESMExports()
  t.after(() => {
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const recovered = new LogFile({ dir, now: at, flushIntervalMs: 5000 })
  recovered.write('main', 'transient-recovered\n')
  await recovered.flushAsync()
  assert.equal(transientCalls, 3)
  assert.match(readFileSync(join(dir, 'main.log'), 'utf8'), /transient-recovered\n/)
  recovered.close()
  openSpy.mock.restore()
  syncBuiltinESMExports()

  const blockedDir = mkdtempSync(join(tmpdir(), 'ds-bot-logs-permanent-'))
  t.after(() => { rmSync(blockedDir, { recursive: true, force: true, maxRetries: 5 }) })
  let permanentCalls = 0
  const permanentSpy = t.mock.method(fsp, 'open', async () => {
    permanentCalls += 1
    throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' })
  })
  syncBuiltinESMExports()
  t.after(() => {
    permanentSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const broken = new LogFile({ dir: blockedDir, now: at, flushIntervalMs: 5000 })
  broken.write('main', 'permanent-fails\n')
  await broken.flushAsync()
  assert.equal(permanentCalls, 1, 'ENOTDIR must not be retried')
  permanentSpy.mock.restore()
  syncBuiltinESMExports()
  broken.write('main', 'after-broken\n')
  await broken.flushAsync()
  assert.equal(existsSync(join(blockedDir, 'main.log')), false)
  broken.close()
})

test('six consecutive transient write locks back off and later writes recover without breaking logging', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (...writeArgs) => {
      writeCalls += 1
      if (writeCalls <= 6) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      return realWrite(...writeArgs)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 5000 })
  t.after(() => { log.close() })
  log.write('main', 'survives-long-lock\n')
  await log.flushAsync()
  assert.equal(writeCalls, 7)

  log.write('main', 'after-lock-recovery\n')
  await log.flushAsync()
  const text = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.match(text, /\[main\] survives-long-lock\n/)
  assert.match(text, /\[main\] after-lock-recovery\n/)
})

test('no process exit listener leaks across repeated open/write/close and tail cycles', async (t) => {
  const dir = folder(t)
  const baseline = process.listenerCount('exit')

  for (let i = 0; i < 40; i += 1) {
    const log = new LogFile({ dir, now: at, flushIntervalMs: 100 })
    log.write('main', `cycle ${i}\n`)
    assert.equal(process.listenerCount('exit'), baseline + 1)
    log.close()
    assert.equal(process.listenerCount('exit'), baseline)
  }

  // Read-only tail instances never register an exit listener.
  for (let i = 0; i < 20; i += 1) {
    assert.ok(new LogFile({ dir, now: at }).tail(2).length > 0)
  }
  assert.equal(process.listenerCount('exit'), baseline)

  // Async drain does not release the exit listener; only close() does.
  const draining = new LogFile({ dir, now: at, flushIntervalMs: 10 })
  draining.write('main', 'drains cleanly\n')
  assert.equal(process.listenerCount('exit'), baseline + 1)
  await draining.flushAsync()
  assert.equal(process.listenerCount('exit'), baseline + 1)
  draining.close()
  assert.equal(process.listenerCount('exit'), baseline)
})

test('process exit flushes unflushed lines synchronously and unref timer does not keep Node alive', (t) => {
  const dir = folder(t)
  const script = `
    import { LogFile } from ${JSON.stringify(logsModulePath)};
    const log = new LogFile({ dir: ${JSON.stringify(dir)}, flushIntervalMs: 60000 });
    log.write('main', 'survives-exit\\n');
    log.write('engine', 'survives-partial');
  `
  const started = Date.now()
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  })
  const elapsedMs = Date.now() - started
  assert.equal(res.status, 0, res.stderr)
  assert.ok(elapsedMs < 3000, `unref'd 60s timer should not hold Node open (took ${elapsedMs}ms)`)
  const text = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.match(text, /\[main\] survives-exit\n/)
  assert.match(text, /\[engine\] survives-partial\n/)
})

test('writes from a later process exit listener flush synchronously', (t) => {
  const dir = folder(t)
  const script = `
    import { LogFile } from ${JSON.stringify(logsModulePath)};
    const log = new LogFile({ dir: ${JSON.stringify(dir)}, flushIntervalMs: 60000 });
    log.write('main', 'before-exit\\n');
    process.on('exit', () => {
      log.write('main', 'late-exit-line\\n');
      log.write('engine', 'late-exit-partial');
    });
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(res.status, 0, res.stderr)
  const text = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.match(text, /\[main\] before-exit\n/)
  assert.match(text, /\[main\] late-exit-line\n/)
  assert.match(text, /\[engine\] late-exit-partial\n/)
})

test('a line written from process exit after a fully drained async flush still reaches disk', (t) => {
  const dir = folder(t)
  const script = `
    import { LogFile } from ${JSON.stringify(logsModulePath)};
    const log = new LogFile({ dir: ${JSON.stringify(dir)}, flushIntervalMs: 60000 });
    log.write('main', 'drained-before-exit\\n');
    await log.flushAsync();
    process.on('exit', () => {
      log.write('main', 'written-after-drain-at-exit\\n');
    });
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(res.status, 0, res.stderr)
  const text = readFileSync(join(dir, 'main.log'), 'utf8')
  assert.match(text, /\[main\] drained-before-exit\n/)
  assert.match(text, /\[main\] written-after-drain-at-exit\n/)
})

test('async flush failure fails safely without unhandled rejections or leaked listeners', async (t) => {
  const dir = folder(t)
  const blocked = join(dir, 'file')
  writeFileSync(blocked, '')
  const baseline = process.listenerCount('exit')
  const rejections = []
  const onRejection = (reason) => { rejections.push(reason) }
  process.on('unhandledRejection', onRejection)
  t.after(() => { process.off('unhandledRejection', onRejection) })

  const log = new LogFile({ dir: join(blocked, 'logs'), now: at, flushIntervalMs: 5 })
  log.write('main', 'cannot write\n')
  await new Promise(resolve => setTimeout(resolve, 60))
  await log.flushAsync()

  assert.deepEqual(rejections, [])
  assert.equal(existsSync(join(blocked, 'logs')), false)
  log.close()
  assert.equal(process.listenerCount('exit'), baseline)
})

test('async flush handles short writes and locked rotation gracefully without losing lines', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let shortWriteCalls = 0
  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      shortWriteCalls += 1
      return realWrite(buffer, offset, Math.min(length, 11))
    }
    return fh
  })
  const renameSpy = t.mock.method(fsp, 'rename', async () => {
    throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
  })
  syncBuiltinESMExports()
  t.after(() => {
    openSpy.mock.restore()
    renameSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, limit: 80, now: at, flushIntervalMs: 5 })
  t.after(() => { log.close() })

  for (let i = 0; i < 6; i += 1) {
    log.write('engine', `short-and-locked-${i}\n`)
  }
  await log.flushAsync()

  assert.ok(shortWriteCalls > 6, 'short-write loop should iterate until full buffer is written')
  const lines = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 6)
  for (let i = 0; i < 6; i += 1) {
    assert.equal(lines[i], `2026-10-28T08:00:00.000Z [engine] short-and-locked-${i}`)
  }
})


test('flushSync() during a short async write does not jump ahead of the incomplete line', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  const firstLine = '2026-10-28T08:00:00.000Z [main] short-write-first-line'
  const secondLine = '2026-10-28T08:00:00.000Z [main] short-write-second-line'
  log.write('main', 'short-write-first-line\n')
  await firstWriteStarted

  log.write('main', 'short-write-second-line\n')
  assert.deepEqual(log.tail(2), [firstLine, secondLine])
  log.flushSync()
  releaseFirstWrite()
  await log.flushAsync()

  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8'), `${firstLine}\n${secondLine}\n`)
  assert.ok(writeCalls >= 3, 'the short write must be resumed before the later line')
})

test('flushSync() during a multi-chunk async write does not write later chunks ahead of it', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const count = 1800
  const bodies = Array.from({ length: count }, (_, index) =>
    `multi-seq=${String(index).padStart(5, '0')} payload=${'x'.repeat(70)}`)
  const expected = bodies.map(body => `2026-10-28T08:00:00.000Z [main] ${body}`)
  const afterLine = '2026-10-28T08:00:00.000Z [main] multi-after-flush-sync'
  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })

  for (const body of bodies) log.write('main', `${body}\n`)
  await firstWriteStarted
  assert.ok(writeCalls === 1, 'the large batch must be inside its first async chunk')

  log.write('main', 'multi-after-flush-sync\n')
  assert.deepEqual(log.tail(2), [expected.at(-1), afterLine])
  log.flushSync()
  releaseFirstWrite()
  await log.flushAsync()

  const lines = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  assert.equal(lines.length, count + 1)
  assert.deepEqual(lines.slice(0, count), expected)
  assert.equal(lines.at(-1), afterLine)
})

function makeQuitApp() {
  const app = new EventEmitter()
  const stats = {
    quits: 0,
    willQuits: 0,
    willQuitPrevented: 0,
    allowedExits: 0,
    exitCodes: [],
  }
  let finish
  const finished = new Promise((resolve) => { finish = resolve })
  app.quit = () => {
    stats.quits += 1
    const beforeQuit = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
    }
    app.emit('before-quit', beforeQuit)
    if (beforeQuit.defaultPrevented) return
    const willQuit = {
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true },
    }
    stats.willQuits += 1
    app.emit('will-quit', willQuit)
    if (willQuit.defaultPrevented) {
      stats.willQuitPrevented += 1
      return
    }
    stats.allowedExits += 1
    app.emit('quit', { defaultPrevented: false, preventDefault() {} }, 0)
    stats.exitCodes.push(0)
    finish()
  }
  return { app, stats, finished }
}

test('controlled quit waits for an in-flight short write and then quits exactly once more', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  const { app, stats, finished } = makeQuitApp()
  flushBeforeQuit(app, log, { timeoutMs: 1000 })

  const expected = '2026-10-28T08:00:00.000Z [main] controlled-quit-short-write'
  log.write('main', 'controlled-quit-short-write\n')
  await firstWriteStarted
  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8'), expected.slice(0, 10))

  app.quit()
  assert.equal(stats.quits, 1)
  assert.equal(stats.willQuits, 0, 'will-quit must not fire while before-quit is draining logs')
  releaseFirstWrite()
  await within(finished, 1000, 'controlled quit')
  assert.equal(stats.quits, 2, 'the re-entrant quit must pass through instead of preventing itself again')
  assert.equal(stats.willQuits, 1, 'will-quit must fire exactly once at real exit')
  assert.equal(stats.willQuitPrevented, 0, 'will-quit must never be default-prevented')
  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8'), `${expected}\n`)
  assert.ok(writeCalls >= 2, 'the remainder of the short write must be written asynchronously')
})

test('controlled quit is bounded when an in-flight write never completes', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    let writeCalls = 0
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  const { app, stats, finished } = makeQuitApp()
  flushBeforeQuit(app, log, { timeoutMs: 25 })

  log.write('main', 'quit-outlives-stalled-write\n')
  await firstWriteStarted
  app.quit()
  await within(finished, 1000, 'bounded controlled quit')
  assert.equal(stats.quits, 2)
  assert.equal(stats.willQuits, 1)
  assert.equal(stats.willQuitPrevented, 0)
  releaseFirstWrite()
  await log.flushAsync()
})

test('close() during a short write resumes the drain when transient EBUSY clears', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      if (writeCalls === 2) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  const expected = '2026-10-28T08:00:00.000Z [main] close-ebusy-recovers'
  log.write('main', 'close-ebusy-recovers\n')
  await firstWriteStarted
  log.close()
  const drained = log.flushAsync()
  releaseFirstWrite()
  await within(drained, 2000, 'closed log drain')

  assert.ok(writeCalls >= 3, 'the failed continuation must be retried after close')
  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8'), `${expected}\n`)
})

test('close() during a short write terminates instead of busy-spinning when EBUSY persists', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  log.write('main', 'close-ebusy-terminal\n')
  await firstWriteStarted
  log.close()
  const drained = log.flushAsync()
  releaseFirstWrite()
  await within(drained, 2500, 'terminally locked closed log drain')

  assert.ok(writeCalls > 1, 'the lock must be retried before the drain gives up')
  assert.ok(writeCalls <= 10, 'the retry budget must stay bounded')
  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8').length, 10)
})

test('flushBeforeQuit holds duplicate before-quit events until an in-flight short write finishes draining', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let writeCalls = 0
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      writeCalls += 1
      if (writeCalls === 1) {
        const first = await realWrite(buffer, offset, Math.min(length, 10))
        firstWriteEntered()
        await firstWriteGate
        return { bytesWritten: first.bytesWritten, buffer }
      }
      return realWrite(buffer, offset, length)
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  const { app, stats, finished } = makeQuitApp()
  flushBeforeQuit(app, log, { timeoutMs: 2000 })

  const expected = '2026-10-28T08:00:00.000Z [main] duplicate-quit-waits-for-drain'
  log.write('main', 'duplicate-quit-waits-for-drain\n')
  await firstWriteStarted

  // First quit starts draining; a duplicate quit while draining must ALSO be prevented.
  app.quit()
  app.quit()
  assert.equal(stats.allowedExits, 0, 'duplicate before-quit must not bypass an active drain')
  assert.equal(stats.willQuits, 0, 'will-quit must not fire while draining')

  releaseFirstWrite()
  await within(finished, 2000, 'controlled quit after duplicate before-quit')
  assert.equal(stats.allowedExits, 1)
  assert.equal(stats.willQuits, 1)
  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8'), `${expected}\n`)
})

test('flushBeforeQuit timeout disarms process exit sync flush so stalled disks cannot block exit', async (t) => {
  const dir = folder(t)
  const realOpen = fsp.open
  let firstWriteEntered
  let releaseFirstWrite
  const firstWriteStarted = new Promise(resolve => { firstWriteEntered = resolve })
  const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve })

  const openSpy = t.mock.method(fsp, 'open', async (...args) => {
    const fh = await realOpen(...args)
    const realWrite = fh.write.bind(fh)
    fh.write = async (buffer, offset, length) => {
      const first = await realWrite(buffer, offset, Math.min(length, 10))
      firstWriteEntered()
      await firstWriteGate
      return { bytesWritten: first.bytesWritten, buffer }
    }
    return fh
  })
  syncBuiltinESMExports()
  t.after(() => {
    releaseFirstWrite?.()
    openSpy.mock.restore()
    syncBuiltinESMExports()
  })

  const baselineExitListeners = process.listenerCount('exit')
  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })
  const { app, stats, finished } = makeQuitApp()
  flushBeforeQuit(app, log, { timeoutMs: 25 })

  log.write('main', 'stalled-disk-no-sync-fallback\n')
  await firstWriteStarted
  assert.equal(process.listenerCount('exit'), baselineExitListeners + 1)

  app.quit()
  await within(finished, 1000, 'timed-out quit')
  assert.equal(stats.willQuits, 1)
  assert.equal(stats.willQuitPrevented, 0)
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'exit sync flush hook must be removed on timeout')

  // Writing again during shutdown after timeout must not re-arm the exit sync flush hook.
  log.write('main', 'late-write-after-timeout\n')
  assert.equal(process.listenerCount('exit'), baselineExitListeners, 'exit sync flush hook must stay disarmed after timeout')

  releaseFirstWrite()
  await log.flushAsync()
})

test('flushBeforeQuit leaves idle quit unprevented and preserves one-shot will-quit and quit hooks', async (t) => {
  const dir = folder(t)
  const log = new LogFile({ dir, now: at, flushIntervalMs: 1 })
  t.after(() => { log.close() })

  const { app, stats, finished } = makeQuitApp()
  const events = []
  app.once('will-quit', (event) => {
    events.push({ kind: 'early-will-quit', prevented: event.defaultPrevented })
  })
  flushBeforeQuit(app, log, { timeoutMs: 1000 })
  app.once('will-quit', (event) => {
    if (event.defaultPrevented) {
      events.push({ kind: 'updater-will-quit-skipped' })
      return
    }
    events.push({ kind: 'updater-will-quit-ran' })
  })
  app.once('quit', (_event, exitCode) => {
    events.push({ kind: 'updater-quit', exitCode })
  })

  // Case 1: Idle log (nothing pending) does not prevent before-quit or will-quit at all.
  app.quit()
  await within(finished, 500, 'idle quit')
  assert.equal(stats.quits, 1, 'idle quit must not require a second app.quit()')
  assert.equal(stats.willQuits, 1)
  assert.equal(stats.willQuitPrevented, 0)
  assert.deepEqual(events, [
    { kind: 'early-will-quit', prevented: false },
    { kind: 'updater-will-quit-ran' },
    { kind: 'updater-quit', exitCode: 0 },
  ])

  // Case 2: Earlier before-quit preventDefault (e.g. copy abort / Host stop) defers log drain.
  const dir2 = folder(t)
  const log2 = new LogFile({ dir: dir2, now: at, flushIntervalMs: 5000 })
  t.after(() => { log2.close() })
  const second = makeQuitApp()
  let hostStopping = true
  second.app.on('before-quit', (event) => {
    if (!hostStopping) return
    event.preventDefault()
    setTimeout(() => {
      hostStopping = false
      log2.write('engine', 'host-stopped-line\n')
      second.app.quit()
    }, 10)
  })
  flushBeforeQuit(second.app, log2, { timeoutMs: 1000 })
  const events2 = []
  second.app.once('will-quit', (event) => {
    events2.push({ kind: 'will-quit', prevented: event.defaultPrevented })
  })
  second.app.once('quit', (_event, exitCode) => {
    events2.push({ kind: 'quit', exitCode })
  })

  log2.write('main', 'before-host-stop\n')
  second.app.quit()
  await within(second.finished, 1000, 'quit after host stop')
  assert.deepEqual(events2, [
    { kind: 'will-quit', prevented: false },
    { kind: 'quit', exitCode: 0 },
  ])
  const content = readFileSync(join(dir2, 'main.log'), 'utf8')
  assert.match(content, /\[main\] before-host-stop\n/)
  assert.match(content, /\[engine\] host-stopped-line\n/)
})

test('process exit during an unresolved in-flight write flushes remaining in-flight bytes and queued crash stack', (t) => {
  for (const persistedPrefix of [0, 10]) {
    const dir = folder(t)
    const script = `
      import fsp from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { LogFile } from ${JSON.stringify(logsModulePath)};

      const realOpen = fsp.open;
      let writeStarted;
      const started = new Promise((resolve) => { writeStarted = resolve; });
      fsp.open = async (...args) => {
        const fh = await realOpen(...args);
        const realWrite = fh.write.bind(fh);
        fh.write = async (buffer, offset, length) => {
          if (${persistedPrefix} > 0) {
            await realWrite(buffer, offset, Math.min(length, ${persistedPrefix}));
          }
          writeStarted();
          // Never resolves before process.exit(1): simulates an in-flight write at crash time.
          await new Promise(() => {});
        };
        return fh;
      };
      syncBuiltinESMExports();

      const log = new LogFile({ dir: ${JSON.stringify(dir)}, flushIntervalMs: 1 });
      const keepAlive = setTimeout(() => {}, 5000);
      log.write('main', 'in-flight-before-crash-line\\n');
      void log.flushAsync();
      await started;
      clearTimeout(keepAlive);
      log.write('main', 'Error: fatal crash stack\\n    at crashSite (app.mjs:42:1)\\n');
      process.exit(1);
    `
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(res.status, 1, res.stderr)
    const text = readFileSync(join(dir, 'main.log'), 'utf8')
    const lines = text.trim().split('\n')
    assert.equal(lines.length, 3, `prefix=${persistedPrefix}: expected 3 intact lines, got:\n${text}`)
    assert.match(lines[0], /\[main\] in-flight-before-crash-line$/)
    assert.match(lines[1], /\[main\] Error: fatal crash stack$/)
    assert.match(lines[2], /\[main\]     at crashSite \(app\.mjs:42:1\)$/)
  }
})

test('flushSync partial write followed by transient EBUSY does not tear a line across rotation or insert a drop marker mid-line', async (t) => {
  const dir = folder(t)
  const realWriteSync = fs.writeSync
  let call = 0
  const writeSpy = t.mock.method(fs, 'writeSync', (fd, buffer, offset, length) => {
    call += 1
    // Call 1: partial write of the oversized line (20 bytes written, mid-line).
    if (call === 1) return realWriteSync(fd, buffer, offset, Math.min(length, 20))
    // Calls 2..7: fail with transient EBUSY past the 5 inner sync retries so flushSync requeues
    // the half-written line at the front of the queue.
    if (call <= 7) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    // Calls 8..13: fail at byte 0 on the next sync attempt too to ensure continuation flag persists.
    if (call <= 13) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    return realWriteSync(fd, buffer, offset, length)
  })
  syncBuiltinESMExports()
  t.after(() => {
    writeSpy.mock.restore()
    syncBuiltinESMExports()
  })

  // Limit is smaller than the single oversized line (165 bytes) so rotating before its remainder
  // would tear the line across main.1.log and main.log. Keep total post-overflow output within
  // 2 additional files so the completed oversized line remains in main.2.log or main.1.log.
  const log = new LogFile({ dir, limit: 140, maxBufferBytes: 260, now: at, flushIntervalMs: 5000 })
  t.after(() => { log.close() })

  const hugeBody = `oversized-${'A'.repeat(120)}`
  log.write('main', `${hugeBody}\n`)
  // Attempt 1 writes 20 bytes then hits EBUSY and requeues the remainder as a continuation.
  log.flushSync()
  assert.equal(readFileSync(join(dir, 'main.log'), 'utf8').length, 20)

  // Attempt 2 hits EBUSY at byte 0; continuation must still be preserved.
  log.flushSync()

  // Enqueue enough lines while retrying to trigger buffer overflow (droppedLines > 0) while
  // keeping the surviving lines compact enough to fit inside the 3-file rotation ring.
  for (let i = 0; i < 6; i += 1) {
    log.write('main', `after-overflow-${String(i).padStart(2, '0')}\n`)
  }

  // Final flush succeeds: the half-written line must finish intact in its original file,
  // never split across files and never interrupted mid-line by the drop marker.
  log.flushSync()

  const files = ['main.2.log', 'main.1.log', 'main.log']
    .filter(name => existsSync(join(dir, name)))
    .map(name => ({ name, text: readFileSync(join(dir, name), 'utf8') }))
  const expectedHugeLine = `2026-10-28T08:00:00.000Z [main] ${hugeBody}`
  const containingHuge = files.filter(f => f.text.includes('oversized-'))
  assert.equal(containingHuge.length, 1, `oversized line was torn across files: ${JSON.stringify(files)}`)
  assert.ok(containingHuge[0].text.split('\n').includes(expectedHugeLine), `oversized line corrupted: ${containingHuge[0].text}`)
  const allText = files.map(f => f.text).join('')
  assert.match(allText, /\[logs\] \.\.\. dropped \d+ log line\(s\) \(buffer limit reached\)\n/)
  assert.ok(allText.includes('after-overflow-05\n'))
})
