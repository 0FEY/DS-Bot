import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LOG_BUFFER_LIMIT, LogFile, logNames, redactor } from '../src/logs.mjs'

const folder = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-logs-async-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  return dir
}
const at = () => new Date('2026-10-28T08:00:00.000Z')
const logsModulePath = fileURLToPath(new URL('../src/logs.mjs', import.meta.url))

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

test('bounded buffer cap handles a single line larger than maxBufferBytes without exceeding cap', async (t) => {
  const dir = folder(t)
  const log = new LogFile({ dir, maxBufferBytes: 128, now: at, flushIntervalMs: 5000 })
  t.after(() => { log.close() })

  log.write('engine', 'small\n')
  log.write('engine', `${'x'.repeat(256)}\n`)
  log.write('engine', 'after\n')
  await log.flushAsync()

  const lines = readFileSync(join(dir, 'main.log'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /dropped 2 log line\(s\) \(buffer limit reached\)$/)
  assert.equal(lines[1], '2026-10-28T08:00:00.000Z [engine] after')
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

  // Async drain without close also releases the exit listener once buffer is empty.
  const draining = new LogFile({ dir, now: at, flushIntervalMs: 10 })
  draining.write('main', 'drains cleanly\n')
  assert.equal(process.listenerCount('exit'), baseline + 1)
  await draining.flushAsync()
  assert.equal(process.listenerCount('exit'), baseline)
  draining.close()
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

