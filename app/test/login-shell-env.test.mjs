import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import {
  extractSentinelValue,
  isSparseMacPath,
  mergeLoginShellPath,
  resolveLoginShellPath,
} from '../src/login-shell-env.mjs'

const START = '__DSBOT_LOGIN_PATH_START__'
const END = '__DSBOT_LOGIN_PATH_END__'

const fakeChild = (pid) => {
  const child = new EventEmitter()
  child.pid = pid
  child.stdout = new PassThrough()
  child.killed = []
  child.kill = (signal) => {
    child.killed.push(signal)
    queueMicrotask(() => { child.emit('close', null, signal) })
    return true
  }
  return child
}

const answer = (child, output) => {
  setImmediate(() => {
    child.stdout.end(output)
    setImmediate(() => { child.emit('close', 0, null) })
  })
}

test('isSparseMacPath recognizes only launchd default PATHs as sparse', () => {
  assert.equal(isSparseMacPath(undefined), true)
  assert.equal(isSparseMacPath(''), true)
  assert.equal(isSparseMacPath(':'), true)
  assert.equal(isSparseMacPath('/usr/bin:/bin:/usr/sbin:/sbin'), true)
  assert.equal(isSparseMacPath('/usr/bin:/bin:/usr/sbin:/sbin:/Library/Apple/usr/bin'), true)
  assert.equal(isSparseMacPath('/opt/homebrew/bin:/usr/bin'), false)
  assert.equal(isSparseMacPath('/usr/bin/:/bin'), false)
})

test('mergeLoginShellPath puts login entries first, deduplicates, and drops empties', () => {
  assert.equal(
    mergeLoginShellPath('/opt/homebrew/bin:/usr/bin:/opt/homebrew/bin', '/usr/bin:/bin::/opt/homebrew/sbin'),
    '/opt/homebrew/bin:/usr/bin:/bin:/opt/homebrew/sbin')
  assert.equal(mergeLoginShellPath(undefined, '/usr/bin::/bin'), '/usr/bin:/bin')
  assert.equal(mergeLoginShellPath('', ''), '')
})

test('extractSentinelValue reads the value through noise and reports missing markers', () => {
  assert.equal(extractSentinelValue(`before\n${START}/one:/two${END}\nafter`, START, END), '/one:/two')
  assert.equal(extractSentinelValue(`${START}${END}`, START, END), '')
  assert.equal(extractSentinelValue(`before${START}/one`, START, END), undefined)
  assert.equal(extractSentinelValue(`before${END}/one`, START, END), undefined)
  assert.equal(extractSentinelValue('', START, END), undefined)
})

test('resolveLoginShellPath strips noisy output and scrubs probe-only environment entries', async () => {
  const calls = []
  const child = fakeChild(31_001)
  const spawnImpl = (shell, args, options) => {
    calls.push({ shell, args, options })
    answer(child, `noise\n${START}/opt/homebrew/bin:/usr/bin${END}\ntrailing`)
    return child
  }
  const resolved = await resolveLoginShellPath({
    env: {
      SHELL: '/custom-shell',
      HOME: '/tmp/probe-home',
      PATH: '/usr/bin',
      GIT_CONFIG_COUNT: '1',
      git_config_key_0: 'core.quotePath',
      GIT_CONFIG_GLOBAL: '/tmp/gitconfig',
      ELECTRON_RUN_AS_NODE: '1',
    },
    useCache: false,
    spawnImpl,
  })
  assert.equal(resolved, '/opt/homebrew/bin:/usr/bin')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].shell, '/custom-shell')
  assert.deepEqual(calls[0].args, ['-ilc', `printf "${START}%s${END}" "$PATH"`])
  assert.equal(calls[0].options.detached, true)
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'ignore'])
  assert.equal(Object.keys(calls[0].options.env).some(key => key.toUpperCase().startsWith('GIT_CONFIG_')), false)
  assert.equal(Object.keys(calls[0].options.env).some(key => key.toUpperCase() === 'ELECTRON_RUN_AS_NODE'), false)
})

test('resolveLoginShellPath falls back to a platform shell when SHELL is invalid', async () => {
  const calls = []
  const spawnImpl = (shell) => {
    calls.push(shell)
    const child = fakeChild(31_002)
    answer(child, `${START}/bin${END}`)
    return child
  }
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/bad shell', HOME: '/tmp/probe-invalid-shell' },
    useCache: false,
    spawnImpl,
  })
  assert.equal(resolved, '/bin')
  assert.equal(calls.length, 1)
  assert.notEqual(calls[0], '/bad shell')
  assert.equal(['/bin/zsh', '/bin/sh'].includes(calls[0]), true)
})

test('resolveLoginShellPath times out a hanging login shell and kills its process group', { skip: process.platform === 'win32' || !existsSync('/bin/zsh') }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-timeout-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const sleepPidFile = join(work, 'sleep.pid')
  writeFileSync(join(work, '.zshrc'), 'sleep 60 &\necho $! > "$PROBE_SLEEP_PID_FILE"\nwait\n')
  const spawnImpl = (file, args, options) => spawn(file, args, options)
  const started = Date.now()
  const probing = resolveLoginShellPath({
    env: { SHELL: '/bin/zsh', HOME: work, PATH: '/usr/bin:/bin', PROBE_SLEEP_PID_FILE: sleepPidFile },
    timeoutMs: 300,
    useCache: false,
    spawnImpl,
  })
  let sleepPidText = ''
  for (let waited = 0; waited < 280 && sleepPidText === ''; waited += 5) {
    await new Promise(resolve => { setTimeout(resolve, 5) })
    if (existsSync(sleepPidFile)) sleepPidText = readFileSync(sleepPidFile, 'utf8').trim()
  }
  const sleepPid = Number(sleepPidText)
  assert.equal(Number.isInteger(sleepPid) && sleepPid > 0, true, 'the fixture shell must start its child before the timeout')
  assert.equal(await probing, undefined)
  assert.equal(Date.now() - started < 2000, true)
  await new Promise(resolve => { setTimeout(resolve, 100) })
  let alive = true
  try {
    process.kill(sleepPid, 0)
  } catch (error) {
    alive = error.code === 'EPERM'
  }
  assert.equal(alive, false, 'the hanging shell child must not survive the probe timeout')
})

test('resolveLoginShellPath aborts without surfacing an error', async () => {
  const child = fakeChild(undefined)
  const controller = new AbortController()
  const probing = resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-abort' },
    useCache: false,
    signal: controller.signal,
    spawnImpl: () => child,
  })
  controller.abort()
  assert.equal(await probing, undefined)
  assert.deepEqual(child.killed, ['SIGKILL'])
})

test('resolveLoginShellPath caps stdout instead of buffering unbounded noise', async () => {
  const child = fakeChild(undefined)
  const spawnImpl = () => {
    answer(child, `${'x'.repeat(32)}${START}/late${END}`)
    return child
  }
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-cap' },
    useCache: false,
    maxStdoutBytes: 16,
    spawnImpl,
  })
  assert.equal(resolved, undefined)
  assert.deepEqual(child.killed, ['SIGKILL'])
})

test('resolveLoginShellPath coalesces in-flight probes and caches only successes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-cache-'))
  const children = []
  const spawnImpl = () => {
    const child = fakeChild(31_100 + children.length)
    children.push(child)
    return child
  }
  const options = { env: { SHELL: '/cache-test-shell', HOME: home }, spawnImpl }
  const first = resolveLoginShellPath(options)
  const second = resolveLoginShellPath(options)
  assert.strictEqual(first, second)
  assert.equal(children.length, 1)
  answer(children[0], `${START}/cached/bin${END}`)
  assert.equal(await first, '/cached/bin')
  assert.equal(await second, '/cached/bin')
  assert.equal(await resolveLoginShellPath(options), '/cached/bin')
  assert.equal(children.length, 1, 'a successful probe must be cached')

  let failures = 0
  const failingSpawn = () => {
    failures += 1
    const child = fakeChild(31_200 + failures)
    answer(child, 'noise without markers')
    return child
  }
  const failedOptions = { env: { SHELL: '/cache-test-shell', HOME: join(home, 'failure') }, spawnImpl: failingSpawn }
  assert.equal(await resolveLoginShellPath(failedOptions), undefined)
  assert.equal(await resolveLoginShellPath(failedOptions), undefined)
  assert.equal(failures, 2, 'failed probes must not be cached')
  rmSync(home, { recursive: true, force: true })
})
