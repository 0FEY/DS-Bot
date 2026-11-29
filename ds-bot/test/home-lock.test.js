import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { homeLock, procStatStart, psLstart } from '../src/host/home-lock.js'
import { fakeContext } from './fake-ctx.js'

const tempHome = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-lock-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  return home
}

test('the first host takes the lock and a second live host only reads', (t) => {
  const path = join(tempHome(t), 'state.lock')
  const first = homeLock(path, { pid: 101, isAlive: () => true })
  const second = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => { first.release(); second.release() })
  assert.equal(first.claim(), undefined)
  assert.equal(first.owns(), true)
  assert.equal(second.claim().pid, 101)
  assert.equal(second.owns(), false)
  first.release()
  assert.equal(existsSync(path), false)
  assert.equal(second.claim(), undefined)
  assert.equal(second.owns(), true)
})

test('a lock whose same-host process has exited is taken over', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'gone' }))
  const dead = homeLock(path, { pid: 202, isAlive: () => false })
  t.after(() => dead.release())
  assert.equal(dead.claim(), undefined)
  assert.equal(dead.owns(), true)
  dead.release()
})

test('a same-host lock without a fresh heartbeat is taken over even while its pid lives', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'old' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  // A crashed holder's pid may be reused by an unrelated process; the stopped heartbeat,
  // not the pid, says the holder is gone.
  const late = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => late.release())
  assert.equal(late.claim(), undefined)
  assert.equal(late.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, 202)
})

test('a fresh same-host lock stays live while its process is alive', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'live' }))
  const late = homeLock(path, { pid: 202, isAlive: () => true })
  t.after(() => late.release())
  assert.equal(late.claim().token, 'live')
  assert.equal(late.owns(), false)
})

test('an old lock from another host is taken over', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: 'elsewhere', token: 'far' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const near = homeLock(path, { pid: 202, isAlive: () => false })
  t.after(() => near.release())
  assert.equal(near.claim(), undefined)
  assert.equal(near.owns(), true)
})

test('a stale-lock recheck does not delete a new owner token', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'stale' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const originalRead = fs.readFileSync
  let reads = 0
  fs.readFileSync = (file, ...args) => {
    const contents = originalRead(file, ...args)
    if (file === path && ++reads === 3) {
      writeFileSync(path, JSON.stringify({ pid: 303, host: hostname(), token: 'new-owner' }))
      return originalRead(file, ...args)
    }
    return contents
  }
  syncBuiltinESMExports()
  const late = homeLock(path, { pid: 202, isAlive: pid => pid === 303 })
  t.after(() => {
    late.release()
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  })
  assert.equal(late.claim().token, 'new-owner')
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'new-owner')
})

test('a holder that finds another token in the file knows it lost the lock', (t) => {
  const path = join(tempHome(t), 'state.lock')
  const lock = homeLock(path, { pid: 101 })
  t.after(() => lock.release())
  assert.equal(lock.claim(), undefined)
  writeFileSync(path, JSON.stringify({ pid: 303, host: hostname(), token: 'other' }))
  assert.equal(lock.owns(), false)
  lock.release()
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'other')
})

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 7,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', lab: 'deepseek', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

let rt
function start(t, home) {
  const ctx = fakeContext()
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  t.after(() => ctx.dispose())
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  call.ctx = ctx
  return call
}

test('while another dsh holds the team, the channel reads it, refuses changes, then takes over', async (t) => {
  const home = tempHome(t)
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  // The test runner's parent process: alive, on this host, and not this process.
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const call = start(t, home)

  const view = (await call('state', {})).value
  assert.deepEqual(view.bots.map(bot => bot.name), ['Chief'])
  assert.match(view.readOnly, new RegExp(`open in another dsh \\(Web or Desktop, pid ${process.ppid} on `))
  const refused = await call('set-prefs', { theme: 'dark' })
  assert.equal(refused.error.code, 'bot/read-only')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).prefs, undefined)

  // The other host saves a change: the reading host follows the file.
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, revision: 8, prefs: { theme: 'light' } }))
  const followed = (await call('state', {})).value
  assert.equal(followed.revision, 8)
  assert.equal(followed.prefs.theme, 'light')

  // The other host exits: the next request takes over and saves.
  rmSync(join(home, 'state.lock'))
  assert.equal((await call('set-prefs', { theme: 'dark' })).ok, true)
  const saved = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(saved.prefs.theme, 'dark')
  assert.equal(saved.revision, 9)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.lock'), 'utf8')).pid, process.pid)
  assert.equal((await call('state', {})).value.readOnly, null)
})

test('a reading host follows the other host\'s keys, never writes them, and keeps them after taking over', async (t) => {
  const home = tempHome(t)
  const secretsPath = join(home, 'secrets.json')
  const key = (name, value) => ({ name, value, purpose: '', scope: 'all', requestedBy: null, createdAt: 1, updatedAt: 1 })
  const writeKeys = (keys, revision) => {
    writeFileSync(secretsPath, JSON.stringify({ version: 1, secrets: keys }))
    writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, revision }))
  }
  writeKeys([key('FIRST_KEY', 'first-value-1')], 7)
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }))
  const call = start(t, home)
  const names = async () => (await call('state', {})).value.secrets.map(secret => secret.name)

  assert.deepEqual(await names(), ['FIRST_KEY'])
  assert.equal((await call('secret-set', { name: 'MINE', value: 'mine-value-1' })).error.code, 'bot/read-only')
  const asked = await rt.teamTools.find(d => d.name === 'request_secret').execute({ name: 'MINE', purpose: 'x' }, { agent: { id: 'm1' } })
  assert.match(asked, /^No card can be shown now\. The Bot team in .* is open in another dsh/)
  assert.deepEqual((await call('state', {})).value.secretRequests, {})

  // The other host saves a second key; this one follows instead of keeping its first copy.
  writeKeys([key('FIRST_KEY', 'first-value-1'), key('SECOND_KEY', 'second-value-2')], 8)
  assert.deepEqual(await names(), ['FIRST_KEY', 'SECOND_KEY'])

  // After taking over, a new key joins both instead of replacing the file with an old copy.
  writeKeys([key('FIRST_KEY', 'first-value-1'), key('SECOND_KEY', 'second-value-2'), key('THIRD_KEY', 'third-value-3')], 9)
  rmSync(join(home, 'state.lock'))
  assert.equal((await call('secret-set', { name: 'MINE', value: 'mine-value-1' })).ok, true)
  const saved = JSON.parse(readFileSync(secretsPath, 'utf8')).secrets.map(secret => secret.name).sort()
  assert.deepEqual(saved, ['FIRST_KEY', 'MINE', 'SECOND_KEY', 'THIRD_KEY'])
})

test('a claimed lock records the kernel identity of its process', (t) => {
  const home = tempHome(t)
  const path = join(home, 'state.lock')
  const lock = homeLock(path, { pid: 202, processStart: (platform, target) => target === 202 ? 'start-of-202' : undefined })
  t.after(() => lock.release())
  assert.equal(lock.claim(), undefined)
  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(written.pidStart, 'start-of-202')
  assert.equal(written.guard, undefined, 'no guard file off Windows')
  assert.equal(readdirSync(home).some(name => name.endsWith('.alive')), false)
})

test('a stalled same-host holder keeps its lock when the process identity matches', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'stalled', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => target === 101 ? 'start-of-101' : undefined })
  t.after(() => probe.release())
  const holder = probe.claim()
  assert.equal(holder?.token, 'stalled', 'the stalled but alive holder must keep the lock')
  assert.equal(probe.owns(), false)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'stalled')
})

test('a same-host lock whose pid was reused is taken over when the identity differs', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'crashed', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => target === 101 ? 'start-of-the-reuser' : undefined })
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined, 'pid reuse means the original holder is dead')
  assert.equal(probe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, 202)
})

test('a stale same-host lock falls back to the heartbeat rule when no identity can be read', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'opaque', pidStart: 'start-of-101' }))
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  // The pid is alive but nothing answers its identity (a dead-or-dying pid, a platform
  // without /proc or ps): the lock keeps the old rule instead of deadlocking.
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: () => undefined })
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined)
  assert.equal(probe.owns(), true)
})

test('the holder identity is probed only for stale locks, never on the fresh path', (t) => {
  const path = join(tempHome(t), 'state.lock')
  writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'fresh', pidStart: 'start-of-101' }))
  const probes = []
  const probe = homeLock(path, { pid: 202, isAlive: () => true, processStart: (platform, target) => { probes.push(target) } })
  t.after(() => probe.release())
  assert.equal(probe.claim().token, 'fresh')
  assert.deepEqual(probes.filter(target => target === 101), [], 'a fresh heartbeat must not pay for a process probe')
})

test('on Windows a holder keeps a guard file open and takes it away on release', (t) => {
  const home = tempHome(t)
  const path = join(home, 'state.lock')
  const lock = homeLock(path, { pid: 202, platform: 'win32' })
  t.after(() => lock.release())
  assert.equal(lock.claim(), undefined)
  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.match(written.guard ?? '', /^state\.lock\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.alive$/)
  assert.equal(written.pidStart, undefined, 'Windows has no /proc or ps identity')
  assert.equal(existsSync(join(home, written.guard)), true)
  lock.release()
  assert.equal(existsSync(join(home, written.guard)), false, 'release closes and removes the guard')
  assert.equal(readdirSync(home).some(name => name.endsWith('.alive')), false)
})

test('on Windows a guard the kernel still holds refuses the takeover, a released one allows it', (t) => {
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const [verdict, taken] of [[true, false], [false, true]]) {
    const home = tempHome(t)
    const path = join(home, 'state.lock')
    writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'stalled', guard: `state.lock.${uuid}.alive` }))
    const old = new Date(Date.now() - 120_000)
    utimesSync(path, old, old)
    const probed = []
    const probe = homeLock(path, {
      pid: 202, platform: 'win32', isAlive: () => true,
      guardAlive: (file) => { probed.push(file); return verdict },
    })
    t.after(() => probe.release())
    const result = probe.claim()
    assert.deepEqual(probed, [join(home, `state.lock.${uuid}.alive`)])
    if (taken) {
      assert.equal(result, undefined, 'the guard is gone, so the holder is dead')
      assert.equal(probe.owns(), true)
    } else {
      assert.equal(result?.token, 'stalled', 'a held guard means a stalled but alive holder')
      assert.equal(probe.owns(), false)
    }
    probe.release()
  }
})

test('a guard name that is not the lock exact companion is never probed', (t) => {
  const uuid = '12345678-1234-1234-1234-123456789abc'
  for (const guard of [
    '../../etc/passwd',
    `..state.lock.${uuid}.alive`,
    `state.lock.${uuid}.alive/extra`,
    `state.lock.${uuid}.ALIVE`,
    `state.lock.${uuid.slice(1)}.alive`,
    `state.lock.${uuid}.alive `,
    `other.lock.${uuid}.alive`,
    `STATE.LOCK.${uuid}.alive`,
    `state.lock.${uuid.toUpperCase()}.alive`,
    `state.lock.${uuid}.alive\\evil`,
  ]) {
    const home = tempHome(t)
    const path = join(home, 'state.lock')
    writeFileSync(path, JSON.stringify({ pid: 101, host: hostname(), token: 'hostile', guard }))
    const old = new Date(Date.now() - 120_000)
    utimesSync(path, old, old)
    const probed = []
    const probe = homeLock(path, {
      pid: 202, platform: 'win32', isAlive: () => true,
      guardAlive: (file) => { probed.push(file); return true },
    })
    t.after(() => probe.release())
    assert.equal(probe.claim(), undefined, `the hostile guard ${JSON.stringify(guard)} falls back to takeover`)
    assert.deepEqual(probed, [], `the guard ${JSON.stringify(guard)} must never reach the probe`)
    probe.release()
  }
})

test('procStatStart reads the start time around any command in parentheses', () => {
  // Fields after the last ')': state ppid pgrp session tty_nr tpgid flags minflt cminflt
  // majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
  const tail = ' S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 424242 19 20'
  assert.equal(procStatStart(`101 (node)${tail}`, 101), '424242')
  assert.equal(procStatStart(`101 (DS Bot (v2))${tail}`, 101), '424242', 'spaces and parentheses in comm')
  assert.equal(procStatStart(`101 ((weird) comm)${tail}`, 101), '424242')
  assert.equal(procStatStart(`101 (node)${tail}`, 102), undefined, 'a stat of another pid')
  assert.equal(procStatStart(`101 (node${tail}`, 101), undefined, 'no closing parenthesis at all')
  assert.equal(procStatStart('not a stat', 101), undefined)
  assert.equal(procStatStart(undefined, 101), undefined)
  const missing = ' S 1 2 3'
  assert.equal(procStatStart(`101 (node)${missing}`, 101), undefined, 'a truncated stat')
})

test('psLstart keeps the start time of a live process and drops an empty answer', () => {
  assert.equal(psLstart('Wed Dec  3 10:20:30 2025    \n'), 'Wed Dec  3 10:20:30 2025')
  assert.equal(psLstart('\n'), undefined, 'a dead pid prints nothing')
  assert.equal(psLstart('   '), undefined)
})

// A quit can end the process without the plugin's cleanup (a shutdown timeout, a
// handler that calls exit). The lock must still go with this process — and only
// while the file is still this host's.
const lockModule = new URL('../src/host/home-lock.js', import.meta.url).href
const runChild = code => new Promise((resolve, reject) => {
  execFile(process.execPath, ['--input-type=module', '-e', code], (error, stdout, stderr) => {
    if (error === null) resolve({ stdout, stderr })
    else reject(Object.assign(error, { stderr }))
  })
})

// #2549: a real child process takes the lock, then stops its event loop the way heavy load or
// a sleeping machine does, and the lock's mtime is set back two minutes. A second homeLock must
// refuse the takeover — the child is alive, only stalled — and once the child is killed, the same
// second homeLock must take over immediately, without waiting out the stale window. Windows has
// no /proc or ps identity, so there the refusal rests on the guard file.
test('a live but stalled holder keeps the lock against a real probe, and its death frees it', { skip: process.platform === 'win32' }, async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.stdout.write('held')
    // Stop the event loop the way an overloaded or freshly woken machine does: the
    // heartbeat timer never fires again, but the process is alive.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { child.kill('SIGKILL') })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve)
    child.once('exit', () => reject(new Error(`the child exited before claiming: ${stderr}`)))
  })
  const written = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(written.pid, child.pid)
  assert.equal(typeof written.pidStart, 'string', 'the real claim records the process identity')

  // Two minutes without a heartbeat: the heartbeat-only rule would take over here.
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  const probe = homeLock(path)
  t.after(() => probe.release())
  const holder = probe.claim()
  assert.equal(holder?.pid, child.pid, 'a stalled but alive holder must keep the lock')
  assert.equal(probe.owns(), false)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, child.pid, 'the lock file is untouched')

  // SIGKILL skips every exit handler: the lock file stays, as after a real crash.
  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  assert.equal(probe.claim(), undefined, 'the dead holder frees the lock at once')
  assert.equal(probe.owns(), true)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).pid, process.pid)
})

// Same takeover half on its own, so Windows keeps coverage of the path it can support.
test('a killed holder frees the lock at once, without waiting out the stale window', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.stdout.write('held')
    setInterval(() => {}, 1000)
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { child.kill('SIGKILL') })
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve)
    child.once('exit', () => reject(new Error('the child exited before claiming')))
  })
  const old = new Date(Date.now() - 120_000)
  utimesSync(path, old, old)
  child.kill('SIGKILL')
  await new Promise(resolve => child.once('exit', resolve))
  const probe = homeLock(path)
  t.after(() => probe.release())
  assert.equal(probe.claim(), undefined, 'a dead pid must not hold the lock for the whole stale window')
  assert.equal(probe.owns(), true)
})

test('a host that exits without its cleanup leaves no lock behind', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  await runChild(`
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    process.exit(0)
  `)
  assert.equal(existsSync(path), false)
})

test('a host that lost the lock does not delete the new holder\'s file on exit', async (t) => {
  const path = join(tempHome(t), 'state.lock')
  const theirs = JSON.stringify({ pid: 4242, host: 'other-host', token: 'theirs', since: Date.now() })
  await runChild(`
    import { writeFileSync } from 'node:fs'
    import { homeLock } from ${JSON.stringify(lockModule)}
    const lock = homeLock(${JSON.stringify(path)})
    if (lock.claim() !== undefined) { console.error('the lock was not free'); process.exit(3) }
    writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(theirs)})
    process.exit(0)
  `)
  assert.equal(readFileSync(path, 'utf8'), theirs)
})
