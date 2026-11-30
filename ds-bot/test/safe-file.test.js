import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { open as openFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { approvedRealDirectory, drainFileHandle, openFileWithinRoot, readFileWithinRoot } from '../src/host/safe-file.js'

const fixture = (t, name) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `dsb-safe-file-${name}-`)))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

test('readFileWithinRoot serves files whose name starts with two dots inside the workspace', async (t) => {
  const root = fixture(t, 'dotdot')
  writeFileSync(join(root, '..draft.png'), 'png bytes')
  writeFileSync(join(root, 'normal.txt'), 'normal')
  mkdirSync(join(root, '..configs'), { recursive: true })
  writeFileSync(join(root, '..configs', 'a.png'), 'nested')

  const draft = await readFileWithinRoot(root, join(root, '..draft.png'), 1024)
  assert.equal(draft.toString(), 'png bytes')
  const nested = await readFileWithinRoot(root, join(root, '..configs', 'a.png'), 1024)
  assert.equal(nested.toString(), 'nested')
  const normal = await readFileWithinRoot(root, join(root, 'normal.txt'), 1024)
  assert.equal(normal.toString(), 'normal')

  // Real parent traversal still fails: the escape fix must not reopen `../`.
  writeFileSync(join(root, '..', `outside-${Date.now()}.txt`), 'outside')
  await assert.rejects(
    () => readFileWithinRoot(join(root, '..configs'), join(root, 'normal.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
})

test('drainFileHandle rejects a truncated short read and a growing file, and serves the stable content', async (t) => {
  const root = fixture(t, 'drain')
  const target = join(root, 'drain.bin')
  const original = Buffer.alloc(64 * 1024, 'x')
  writeFileSync(target, original)
  const openTarget = async () => {
    const handle = await openFile(target, 'r')
    t.after(() => handle.close().catch(() => {}))
    return handle
  }

  // The handle's stat snapshot is the pre-truncation size while the file itself
  // is already shorter: exactly the mid-read truncation the fence must reject.
  const truncatedHandle = await openTarget()
  truncateSync(target, 3)
  await assert.rejects(
    () => drainFileHandle(truncatedHandle, { size: original.length }, 1024 * 1024),
    error => error?.safeFileReason === 'changed',
  )
  await truncatedHandle.close().catch(() => {})

  // A file that grows past the verified size is also a concurrent change.
  writeFileSync(target, original)
  const growingHandle = await openTarget()
  writeFileSync(target, Buffer.concat([original, Buffer.from('more')]))
  await assert.rejects(
    () => drainFileHandle(growingHandle, { size: original.length }, 1024 * 1024),
    error => error?.safeFileReason === 'changed',
  )
  await growingHandle.close().catch(() => {})

  // A stable file drains whole; a file already short at stat time serves the
  // truncated content legitimately, since no drift happened after verification.
  writeFileSync(target, original)
  const stableHandle = await openTarget()
  const stable = await drainFileHandle(stableHandle, { size: original.length }, 1024 * 1024)
  assert.equal(stable.length, original.length)
  assert.equal(stable.equals(original), true)
  await stableHandle.close().catch(() => {})

  writeFileSync(target, 'abc')
  const shortHandle = await openTarget()
  const short = await drainFileHandle(shortHandle, { size: 3 }, 1024 * 1024)
  assert.equal(short.toString(), 'abc')
  await shortHandle.close().catch(() => {})
})

test('readFileWithinRoot never serves a partial read of a concurrently truncated file', async (t) => {
  if (process.platform === 'win32') {
    t.skip('in-place truncate timing differs on Windows')
    return
  }
  const root = fixture(t, 'truncate')
  const target = join(root, 'shrinking.bin')
  const original = Buffer.alloc(8 * 1024 * 1024, 'x')

  // Truncate in place at staggered moments around the open/read window. Any
  // linearization is legitimate: the full content (truncation after the read),
  // exactly the truncated prefix (truncation before the open-time stat), or a
  // `changed` failure (truncation landed between the verified stat and the end
  // of the read). The regression being pinned down is a *partial* read of some
  // other length served as if it were the verified file. Rounds that hit the
  // window exercise the fix; rounds that miss it still assert the invariant.
  for (let round = 0; round < 40; round += 1) {
    writeFileSync(target, original)
    const truncated = original.subarray(0, 3).toString()
    const attempt = readFileWithinRoot(root, target, 16 * 1024 * 1024).then(
      bytes => bytes.toString(),
      error => error?.safeFileReason,
    )
    for (let beat = 0; beat < round % 4; beat += 1) await new Promise(resolve => setImmediate(resolve))
    truncateSync(target, 3)
    const outcome = await attempt
    if (outcome !== 'changed') {
      assert.ok(
        outcome === original.toString() || outcome === truncated,
        `partial read of ${outcome.length} bytes served for a concurrently truncated file`,
      )
    }
  }

  // A stable file is still served whole.
  writeFileSync(target, original)
  const stable = await readFileWithinRoot(root, target, 16 * 1024 * 1024)
  assert.equal(stable.length, original.length)
  assert.equal(stable.equals(original), true)
})

test('approvedRealDirectory and reads tolerate a case-only spelling of a real workspace', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    t.skip('case-insensitive filesystem behavior is a macOS/Windows concern')
    return
  }
  const root = fixture(t, 'casefold')
  const workspace = join(root, 'WorkSpace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, 'Plot.PNG'), 'png bytes')

  // APFS (default, case-insensitive) accepts the differently-cased spelling and
  // realpath reports the on-disk casing. The entry itself is verified by lstat
  // and inode, so a case-only difference must not be read as an escape.
  const disk = await realpath(workspace)
  const swapped = workspace.split('/').map((segment) => {
    if (segment !== 'WorkSpace') return segment
    return 'WORKSPACE'
  }).join('/')
  const spelledRoot = await realpath(swapped).catch(() => undefined)
  if (spelledRoot !== disk) {
    t.skip('this volume is case-sensitive')
    return
  }

  const approved = await approvedRealDirectory(swapped)
  assert.notEqual(approved, undefined)
  const bytes = await readFileWithinRoot(approved, join(approved, 'plot.png'), 1024)
  assert.equal(bytes.toString(), 'png bytes')

  // On a case-sensitive spelling where the entry truly does not exist the read fails.
  await assert.rejects(
    () => readFileWithinRoot(approved, join(approved, 'missing.png'), 1024),
    error => error?.safeFileReason === 'not-found',
  )
})

test('readFileWithinRoot still rejects symlink escapes and outside paths', async (t) => {
  const root = fixture(t, 'escape')
  const outside = join(root, '..', `dsb-safe-outside-${Date.now()}`)
  mkdirSync(outside, { recursive: true })
  t.after(() => rmSync(outside, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  try {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'), 'file')
  } catch (error) {
    t.skip(`symlink unavailable: ${error.message}`)
    return
  }
  await assert.rejects(
    () => readFileWithinRoot(root, join(root, 'link.txt'), 1024),
    error => error?.safeFileReason === 'not-found',
  )
  await assert.rejects(
    () => readFileWithinRoot(root, join(outside, 'secret.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
  await assert.rejects(
    () => readFileWithinRoot(root, join(root, '..', 'x.txt'), 1024),
    error => error?.safeFileReason === 'outside',
  )
})

test('openFileWithinRoot hands back a readable handle for a verified workspace file', async (t) => {
  const root = fixture(t, 'handle')
  writeFileSync(join(root, 'note.txt'), 'via handle')
  const { handle, stat } = await openFileWithinRoot(root, join(root, 'note.txt'))
  try {
    assert.equal(stat.isFile(), true)
    const buffer = Buffer.alloc(stat.size)
    await handle.read(buffer, 0, stat.size, 0)
    assert.equal(buffer.toString(), 'via handle')
  } finally {
    await handle.close()
  }
})
