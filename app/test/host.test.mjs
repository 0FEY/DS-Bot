// The Host lifecycle in app/src/host.mjs: the exit code is the Host's only report of how it
// ended, and DSH's createProcessShutdown coalesces every shutdown call to the first code it
// sees. These tests pin down, in-process and in real forked children, that a post-boot fatal
// error exits 1, a graceful stop exits 0, and a closed channel never leaks a rejection.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { serve } from '../src/host.mjs'

// An exact behavioral port of @deepseek-ai/dsh/src/process-shutdown.ts: the package does not
// export it (and Node strips no types under node_modules), so the unit tests drive the same
// coalescing controller through this file. The forked end-to-end tests below exercise the
// real one inside a real boot.
const SHUTDOWN_DOUBLE_SOURCE = `// Exact behavioral port of @deepseek-ai/dsh/src/process-shutdown.ts for the Host tests.
export function createProcessShutdown(dispose, forceExit = (code) => { process.exit(code) }, complete = (code) => { process.exitCode = code }, timeoutMs = 5000) {
  let pending
  let timeout
  let completed = false
  let forceExited = false
  const clearExitTimeout = () => {
    if (timeout !== undefined) clearTimeout(timeout)
  }
  const forceExitOnce = (code) => {
    if (forceExited) return
    forceExited = true
    clearExitTimeout()
    forceExit(code)
  }
  const completeOnce = (code) => {
    if (completed || forceExited) return
    completed = true
    clearExitTimeout()
    complete(code)
  }
  const start = (code, forceAfterDispose) => {
    if (pending !== undefined) return pending
    timeout = setTimeout(() => { forceExitOnce(code) }, timeoutMs)
    pending = Promise.resolve().then(dispose).then(
      () => {
        if (forceAfterDispose) forceExitOnce(code)
        else completeOnce(code)
      },
      () => { forceExitOnce(code) },
    )
    return pending
  }
  return {
    shutdown(code) {
      return start(code, false)
    },
    interrupt(code) {
      if (pending !== undefined) {
        forceExitOnce(code)
        return
      }
      void start(code, true)
    },
  }
}
`

const root = mkdtempSync(join(tmpdir(), 'ds-bot-app-host-'))
after(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })

// An unhandled rejection anywhere in this file means the lifecycle leaked one.
const leakedRejections = []
process.on('unhandledRejection', (error) => { leakedRejections.push(error) })
after(() => { assert.deepEqual(leakedRejections, [], 'the Host lifecycle must never leak an unhandled rejection') })

const tick = async (times = 10) => {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => { setImmediate(resolve) })
}

const waitFor = async (check, what) => {
  const until = Date.now() + 10_000
  for (;;) {
    if (check()) return
    if (Date.now() > until) throw new Error(`the Host did not ${what}`)
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
}

let createProcessShutdown
let shutdownDoubleUrl
before(async () => {
  const file = join(root, 'shutdown-double.mjs')
  writeFileSync(file, SHUTDOWN_DOUBLE_SOURCE)
  shutdownDoubleUrl = pathToFileURL(file).href
  ;({ createProcessShutdown } = await import(shutdownDoubleUrl))
})

// A process double with the surface serve() uses: the message/disconnect events, the
// connected flag, disconnect() and a writable exitCode.
const fakeProc = ({ connected = true } = {}) => {
  const proc = new EventEmitter()
  proc.connected = connected
  proc.exitCode = undefined
  proc.disconnects = 0
  proc.disconnect = () => {
    proc.disconnects += 1
    proc.connected = false
    proc.emit('disconnect')
  }
  return proc
}

/**
 * The lifecycle around a controlled engine: the boot, the disposal and the shutdown
 * controller are the test's, everything between them — ordering, coalescing, IPC — is the
 * real serve() from src/host.mjs.
 */
const makeHost = ({ finishError, bootError, dispose, sendMessage, connected = true } = {}) => {
  const proc = fakeProc({ connected })
  const sent = []
  const calls = []
  const disposal = { started: 0, finished: 0 }
  const shutdown = createProcessShutdown(
    async () => {
      disposal.started += 1
      await dispose?.()
      disposal.finished += 1
    },
    (code) => { calls.push(['exit', code]) },
    (code) => { proc.exitCode = code; calls.push(['complete', code]) },
  )
  const boot = async () => {
    if (bootError !== undefined) throw bootError
    return {
      application: Promise.resolve({ shutdown }),
      finish: async () => { if (finishError !== undefined) throw finishError },
    }
  }
  const sender = sendMessage ?? (async (message) => { sent.push(message) })
  const lifecycle = serve(boot, { proc, sendMessage: sender })
  return { proc, sent, calls, disposal, lifecycle }
}

describe('serve lifecycle with the shutdown controller semantics of DSH', () => {
  test('a post-boot fatal error keeps exit code 1 and sends fatal before any shutdown-complete', async () => {
    const { proc, sent, calls, disposal, lifecycle } = makeHost({ finishError: new Error('engine broke after boot') })
    await waitFor(() => proc.exitCode !== undefined, 'finish')
    await tick()
    assert.equal(proc.exitCode, 1, 'a post-boot fatal error must exit 1')
    assert.equal(disposal.started, 1, 'the fatal stop must dispose the engine')
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 1]])
    const types = sent.map(message => message?.type)
    assert.ok(types.includes('fatal'), 'the shell must learn the fatal error')
    assert.equal(types.includes('shutdown-complete'), false, 'no shutdown-complete may follow a fatal report')
    assert.ok(proc.disconnects >= 1, 'the Host releases its IPC channel')
    await lifecycle.fatal(new Error('repeated')).catch(() => undefined)
  })

  test('a graceful shutdown during boot ends 0, and a fatal error re-arms exit 1 over the coalesced complete(0)', async () => {
    let releaseDispose
    const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
    const { proc, sent, calls, disposal } = makeHost({
      finishError: new Error('fatal while the graceful stop disposes'),
      dispose: () => disposeGate,
    })
    // The shell's shutdown arrives first, before the boot failure surfaces.
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => disposal.started === 1, 'start disposal')
    await waitFor(() => sent.some(message => message?.type === 'fatal'), 'report the fatal error')
    releaseDispose()
    await waitFor(() => proc.disconnects >= 1 && proc.exitCode === 1, 'finish the fatal stop')
    await tick()
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 0]],
      'the first shutdown call coalesces the controller to code 0, as the real createProcessShutdown does')
    assert.equal(proc.exitCode, 1, 'the fatal error re-arms exit 1 after the coalesced complete(0)')
    const types = sent.map(message => message?.type)
    assert.deepEqual(types, ['fatal', 'shutdown-complete'],
      'fatal reaches the shell first; the graceful stop owns its own shutdown-complete')
  })

  test('a fatal error before any shutdown message wins the exit code and sends no shutdown-complete after it', async () => {
    const { proc, sent, calls, disposal } = makeHost({ finishError: new Error('fatal first') })
    await waitFor(() => proc.exitCode === 1 && disposal.finished === 1, 'finish the fatal stop')
    // A late shutdown request joins the fatal stop and must not downgrade it.
    proc.emit('message', { type: 'shutdown' })
    await tick()
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 1]])
    const types = sent.map(message => message?.type)
    assert.deepEqual(types, ['fatal'], 'only the fatal report goes out; no misleading shutdown-complete after it')
  })

  test('the entrypoint guard does not boot an engine when the file is imported', () => {
    // This test file imported src/host.mjs at its top: had the guard failed, a real engine
    // boot would have started against the ambient (reset) environment and thrown in the
    // test process. Reaching this assertion at all proves the import booted nothing.
    assert.equal(typeof serve, 'function')
  })

  test('a graceful shutdown of a healthy Host exits 0 with one shutdown-complete', async () => {
    const { proc, sent, calls, disposal } = makeHost()
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => proc.disconnects >= 1, 'finish the graceful stop')
    assert.equal(proc.exitCode, 0)
    assert.equal(disposal.started, 1)
    assert.deepEqual(calls.filter(([kind]) => kind === 'complete'), [['complete', 0]])
    assert.deepEqual(sent.map(message => message?.type), ['shutdown-complete'])
  })

  test('a disconnect without a fatal error stops gracefully with exit 0', async () => {
    const { proc, sent, disposal } = makeHost()
    await tick()
    proc.disconnect()
    await waitFor(() => disposal.finished === 1, 'finish the disconnect stop')
    await tick()
    assert.equal(proc.exitCode, 0)
    assert.deepEqual(sent.map(message => message?.type), ['shutdown-complete'])
  })

  test('a boot failure before the engine exists still reports fatal and exits 1', async () => {
    const { proc, sent, disposal } = makeHost({ bootError: new Error('profile will not load') })
    await waitFor(() => proc.exitCode === 1, 'finish the fatal stop')
    await tick()
    assert.equal(disposal.started, 0, 'a boot that failed has nothing to shut down')
    assert.deepEqual(sent.map(message => message?.type), ['fatal'])
    const [fatal] = sent
    assert.equal(fatal.message, 'profile will not load')
    assert.ok(typeof fatal.diagnostic === 'string' && fatal.diagnostic.length > 0)
  })

  test('a Host without IPC still disposes its engine on a fatal error instead of hanging', async () => {
    const { proc, sent, disposal } = makeHost({ connected: false, finishError: new Error('fatal without a channel') })
    await waitFor(() => disposal.finished === 1, 'dispose without IPC')
    await tick()
    assert.equal(proc.exitCode, 1)
    assert.equal(disposal.started, 1, 'the engine is shut down even though no disconnect can arrive')
    assert.deepEqual(sent.map(message => message?.type), ['fatal'], 'the fatal report is attempted on the dead channel')
    assert.equal(proc.disconnects, 0, 'disconnect() is never called on a closed channel')
  })

  test('a failing shutdown-complete send leaks no rejection and the stop still finishes', async () => {
    const sendMessage = async (message) => {
      if (message?.type === 'shutdown-complete') {
        throw Object.assign(new Error('channel is closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
      }
    }
    const { proc, disposal, lifecycle } = makeHost({ sendMessage })
    await tick()
    proc.emit('message', { type: 'shutdown' })
    await waitFor(() => disposal.finished === 1, 'finish the stop')
    await tick(20)
    assert.equal(proc.exitCode, 0, 'a send failure must not change the graceful end')
    await lifecycle.stop().then(() => tick(5))
    assert.deepEqual(leakedRejections, [])
  })

  test('a failing fatal send still exits 1 and disposes the engine', async () => {
    const sendMessage = async (message) => {
      if (message?.type === 'fatal') throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' })
    }
    const { proc, disposal } = makeHost({ sendMessage, finishError: new Error('fatal with a dead parent') })
    await waitFor(() => disposal.finished === 1, 'finish the fatal stop')
    await tick(20)
    assert.equal(proc.exitCode, 1)
    assert.deepEqual(leakedRejections, [])
  })
})

// The same lifecycle in real forked children: actual process exit codes, actual IPC channels,
// and the real wiring of process.exitCode that no in-process double can prove.
const appDir = dirname(dirname(fileURLToPath(import.meta.url)))
const hostUrl = pathToFileURL(join(appDir, 'src', 'host.mjs')).href

const fixtureSource = () => `// The Host fixture: a controlled engine behind the real serve() of src/host.mjs,
// in a real child process with a real IPC channel.
import { writeSync } from 'node:fs'
import { serve } from ${JSON.stringify(hostUrl)}
import { createProcessShutdown } from ${JSON.stringify(shutdownDoubleUrl)}

const mode = process.env.HOST_FIXTURE_MODE
let unhandled = 0
process.on('unhandledRejection', (error) => {
  unhandled += 1
  process.stderr.write('UNHANDLED ' + String(error && error.stack || error) + '\\n')
})
process.on('beforeExit', () => {
  try {
    writeSync(1, JSON.stringify({ unhandled }) + '\\n')
  } catch {}
})

const realSend = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => { if (error === null) resolve(); else reject(error) })
})
// The channel can close concurrently with a write; sendMessage here fails the
// shutdown-complete report exactly the way process.send then does.
const sendMessage = mode === 'epipe'
  ? async (message) => {
      if (message?.type === 'shutdown-complete') {
        throw Object.assign(new Error('write after end'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
      }
      return realSend(message)
    }
  : realSend

let fail
const failing = new Promise((resolve, reject) => { fail = reject })
process.on('message', (message) => {
  if (message?.type === 'fail-now') fail(new Error('simulated post-boot fatal'))
})

const shutdown = createProcessShutdown(async () => {
  await new Promise(resolve => { setTimeout(resolve, Number(process.env.HOST_FIXTURE_DISPOSE_MS || '30')) })
})
const boot = async () => ({
  application: Promise.resolve({ shutdown }),
  finish: async () => {
    if (mode === 'fatal') throw new Error('simulated post-boot fatal')
    await failing
  },
})
serve(boot, { sendMessage })
process.send?.({ type: 'fixture-up' })
`

let fixtureDir
before(() => {
  fixtureDir = join(root, 'fixture')
  mkdirSync(fixtureDir, { recursive: true })
  writeFileSync(join(fixtureDir, 'host-fixture.mjs'), fixtureSource())
})

/**
 * Run the fixture child to its real exit.
 * @param {(child: import('node:child_process').ChildProcess) => Promise<void> | void} act what the parent does once the fixture is up
 */
const runFixture = async (t, { mode, act, env = {} }) => {
  const child = spawn(process.execPath, [join(fixtureDir, 'host-fixture.mjs')], {
    env: { ...process.env, HOST_FIXTURE_MODE: mode, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const messages = []
  child.on('message', message => { messages.push(message) })
  const up = waitFor(() => messages.some(message => message?.type === 'fixture-up'), 'start')
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`the fixture child did not exit within 20s; stderr: ${stderr}`))
    }, 20_000)
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]) })
  })
  await up
  await act?.(child)
  const [code, signal] = await exited
  await tick()
  const reportLine = stdout.trim().split('\n').filter(Boolean).pop() ?? ''
  let report = {}
  try { report = JSON.parse(reportLine) } catch {}
  return { code, signal, messages, report, stderr, stdout }
}

describe('the Host lifecycle in real forked children', () => {
  test('a post-boot fatal error exits the process with code 1 and reports fatal', async (t) => {
    const { code, messages, report, stderr } = await runFixture(t, { mode: 'fatal' })
    assert.equal(code, 1, `a post-boot fatal error must exit 1 (stderr: ${stderr.slice(-500)})`)
    assert.equal(messages.some(message => message?.type === 'fatal'), true, 'the shell receives the fatal report')
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), false,
      'no shutdown-complete may follow a fatal report')
    assert.equal(report.unhandled, 0, `no unhandled rejection (stderr: ${stderr.slice(-500)})`)
  })

  test('a graceful shutdown message exits the process with code 0', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'graceful',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.send({ type: 'shutdown' })
      },
    })
    assert.equal(code, 0, `a graceful stop must exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0)
  })

  test('a fatal error racing a graceful shutdown still exits the process with code 1', async (t) => {
    const { code, messages, report, stderr } = await runFixture(t, {
      mode: 'race',
      env: { HOST_FIXTURE_DISPOSE_MS: '150' },
      act: async (child) => {
        child.send({ type: 'shutdown' })
        await new Promise(resolve => { setTimeout(resolve, 40) })
        child.send({ type: 'fail-now' })
      },
    })
    assert.equal(code, 1, `a fatal error during a graceful stop must exit 1 (stderr: ${stderr.slice(-500)})`)
    assert.ok(messages.some(message => message?.type === 'fatal'), 'the shell receives the fatal report')
    assert.equal(report.unhandled, 0)
  })

  test('a parent disconnect without a fatal error exits the process with code 0', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'graceful',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.disconnect()
      },
    })
    assert.equal(code, 0, `a bare disconnect must exit 0 (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0)
  })

  test('a shutdown-complete send failing with ERR_IPC_CHANNEL_CLOSED leaks no unhandled rejection', async (t) => {
    const { code, report, stderr } = await runFixture(t, {
      mode: 'epipe',
      act: async (child) => {
        await new Promise(resolve => { setTimeout(resolve, 50) })
        child.send({ type: 'shutdown' })
      },
    })
    assert.equal(code, 0, `a failed shutdown-complete send must not change the graceful end (stderr: ${stderr.slice(-500)})`)
    assert.equal(report.unhandled, 0, `the child reported ${String(report.unhandled)} unhandled rejections; stderr: ${stderr.slice(-500)}`)
    assert.equal(stderr.includes('UNHANDLED'), false)
  })
})

// End to end against the real engine: the REAL createProcessShutdown of the booted profile is
// the controller under test, and the child process exit code is read off the real process.
describe('the real Host end to end', () => {
  const bootHost = async (t, { listContent }) => {
    const home = mkdtempSync(join(root, 'end-to-end-'))
    t.after(() => { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
    const list = join(home, 'check.json')
    writeFileSync(list, listContent)
    const cwd = join(home, 'profiles', 'import-check')
    mkdirSync(cwd, { recursive: true })
    const child = spawn(process.execPath, ['--expose-internals', join(appDir, 'src', 'host.mjs'), join(appDir, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')], {
      cwd,
      env: { ...process.env, DSH_HOME: home, DS_BOT_CHECK: list, DS_BOT_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') })
    child.stderr.setEncoding('utf8')
    let stderr = ''
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
    child.stdout.on('data', () => {})
    const messages = []
    child.on('message', message => { messages.push(message) })
    const exited = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`the Host child did not exit within 30s; stderr: ${stderr}`))
      }, 30_000)
      child.on('exit', (code, signal) => { clearTimeout(timer); resolve([code, signal]) })
    })
    return { child, messages, exited, stderrRef: () => stderr }
  }

  test('a post-boot fatal error in the real Host exits 1, not the clobbered 0', async (t) => {
    // The malformed JSON list throws in JSON.parse after runProfile() succeeded — the exact
    // post-boot fatal path that used to exit 0 because shutdown(0) clobbered the exit code.
    const { messages, exited, stderrRef } = await bootHost(t, { listContent: 'this is not json' })
    const [code] = await exited
    assert.equal(code, 1, `the fatal Host must exit 1, the shell reads 0 as a clean end (stderr: ${stderrRef().slice(-500)})`)
    const fatal = messages.find(message => message?.type === 'fatal')
    assert.ok(fatal, 'the shell receives the fatal report')
    assert.match(fatal.message, /JSON/u)
    assert.equal(messages.some(message => message?.type === 'shutdown-complete'), false)
  }, { timeout: 120_000 })

  test('the first-run check Host exits 0 on a graceful shutdown after reporting', async (t) => {
    const { child, messages, exited, stderrRef } = await bootHost(t, { listContent: '[]' })
    await waitFor(() => messages.some(message => message?.type === 'checked'), 'report the check')
    child.send({ type: 'shutdown' })
    const [code] = await exited
    assert.equal(code, 0, `a gracefully stopped Host must exit 0 (stderr: ${stderrRef().slice(-500)})`)
  }, { timeout: 120_000 })
})
