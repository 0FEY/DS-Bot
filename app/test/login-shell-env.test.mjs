import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import {
  buildProbeEnv,
  extractSentinelValue,
  isSparseMacPath,
  mergeLoginShellPath,
  resolveLoginShellPath,
} from '../src/login-shell-env.mjs'

const parseMarkers = (commandText) => {
  const match = /__DSBOT_LOGIN_PATH_START_[0-9a-f]{24}__/u.exec(commandText)
  assert.ok(match, `expected unique start marker in probe command: ${commandText}`)
  const start = match[0]
  const end = start.replace('_START_', '_END_')
  assert.equal(commandText.includes(end), true, `expected matching end marker in probe command: ${commandText}`)
  return { start, end }
}

const fakeChild = (pid) => {
  const child = new EventEmitter()
  child.pid = pid
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stdinChunks = []
  child.stdin.on('data', (chunk) => { child.stdinChunks.push(Buffer.from(chunk)) })
  child.killed = []
  child.kill = (signal) => {
    child.killed.push(signal)
    queueMicrotask(() => {
      child.emit('exit', null, signal)
      child.emit('close', null, signal)
    })
    return true
  }
  return child
}

const answer = (child, output, { code = 0, signal = null, endStdout = true } = {}) => {
  setImmediate(() => {
    if (output !== undefined) {
      if (endStdout) child.stdout.end(output)
      else child.stdout.write(output)
    } else if (endStdout) {
      child.stdout.end()
    }
    setImmediate(() => {
      child.emit('exit', code, signal)
      if (endStdout) child.emit('close', code, signal)
    })
  })
}

const createKillRecorder = () => {
  const kills = []
  const killImpl = (pid, signal) => { kills.push([pid, signal]) }
  return { kills, killImpl }
}

const waitForProcessExit = async (pid, maxMs = 2000) => {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return true
      return false
    }
    await new Promise(resolve => { setTimeout(resolve, 10) })
  }
  return false
}

test('isSparseMacPath normalizes duplicate/trailing slashes without folding case or stripping spaces', () => {
  assert.equal(isSparseMacPath(undefined), true)
  assert.equal(isSparseMacPath(''), true)
  assert.equal(isSparseMacPath(':'), true)
  assert.equal(isSparseMacPath('/usr/bin:/bin:/usr/sbin:/sbin'), true)
  assert.equal(isSparseMacPath('/usr/bin:/bin:/usr/sbin:/sbin:/Library/Apple/usr/bin'), true)
  assert.equal(isSparseMacPath('/usr/bin/:/bin'), true)
  assert.equal(isSparseMacPath('/usr//bin///:/bin/:/Library//Apple/usr/bin/'), true)
  assert.equal(isSparseMacPath('/'), false)
  assert.equal(isSparseMacPath('///'), false)
  assert.equal(isSparseMacPath('/USR/BIN:/bin'), false)
  assert.equal(isSparseMacPath(' /usr/bin :/bin'), false)
  assert.equal(isSparseMacPath('/opt/homebrew/bin:/usr/bin'), false)
})

test('mergeLoginShellPath puts login entries first, deduplicates, and drops empties', () => {
  assert.equal(
    mergeLoginShellPath('/opt/homebrew/bin:/usr/bin:/opt/homebrew/bin', '/usr/bin:/bin::/opt/homebrew/sbin'),
    '/opt/homebrew/bin:/usr/bin:/bin:/opt/homebrew/sbin')
  assert.equal(mergeLoginShellPath(undefined, '/usr/bin::/bin'), '/usr/bin:/bin')
  assert.equal(mergeLoginShellPath('', ''), '')
})

test('extractSentinelValue reads the value through noise and rejects missing markers or NUL', () => {
  const start = '__START__'
  const end = '__END__'
  assert.equal(extractSentinelValue(`before\n${start}/one:/two${end}\nafter`, start, end), '/one:/two')
  assert.equal(extractSentinelValue(`${start}${end}`, start, end), '')
  assert.equal(extractSentinelValue(`before${start}/one`, start, end), undefined)
  assert.equal(extractSentinelValue(`before${end}/one`, start, end), undefined)
  assert.equal(extractSentinelValue(`${start}/one\u0000/two${end}`, start, end), undefined)
  assert.equal(extractSentinelValue('', start, end), undefined)
})

test('buildProbeEnv uses a strict allow-list and drops proxies, host internals, and secrets', () => {
  const env = buildProbeEnv({
    HOME: '/tmp/probe-home',
    USER: 'tester',
    LOGNAME: 'tester',
    SHELL: '/bin/zsh',
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TMPDIR: '/tmp',
    TERM: 'xterm-256color',
    ZDOTDIR: '/tmp/zdot',
    XDG_CONFIG_HOME: '/tmp/xdg',
    HOMEBREW_PREFIX: '/opt/homebrew',
    HOMEBREW_GITHUB_API_TOKEN: 'ghp_secret',
    HOMEBREW_HTTP_PROXY: 'http://user:pass@127.0.0.1:8080',
    HOMEBREW_ARTIFACT_DOMAIN: 'https://user:pass@mirror.example.invalid/bottles',
    NVM_DIR: '/tmp/nvm',
    NVM_NODEJS_ORG_MIRROR: 'https://user:pass@mirror.example.invalid/node',
    FNM_DIR: '/tmp/fnm',
    VOLTA_HOME: '/tmp/volta',
    PNPM_HOME: '/tmp/pnpm',
    ASDF_DATA_DIR: '/tmp/asdf',
    MISE_DATA_DIR: '/tmp/mise',
    MISE_GITHUB_TOKEN: 'secret-token',
    CARGO_HOME: '/tmp/cargo',
    RUSTUP_HOME: '/tmp/rustup',
    GOPATH: '/tmp/go',
    GOROOT: '/tmp/goroot',
    PYENV_ROOT: '/tmp/pyenv',
    RBENV_ROOT: '/tmp/rbenv',
    SDKMAN_DIR: '/tmp/sdkman',
    BUN_INSTALL: '/tmp/bun',
    DENO_INSTALL: '/tmp/deno',
    HTTP_PROXY: 'http://user:pass@127.0.0.1:8080',
    HTTPS_PROXY: 'http://user:pass@127.0.0.1:8080',
    ALL_PROXY: 'socks5://user:pass@127.0.0.1:8080',
    NO_PROXY: 'localhost',
    http_proxy: 'http://user:pass@127.0.0.1:8080',
    https_proxy: 'http://user:pass@127.0.0.1:8080',
    all_proxy: 'socks5://user:pass@127.0.0.1:8080',
    no_proxy: 'localhost',
    DS_BOT_PORT: '1234',
    DSH_HOME: '/tmp/dsh',
    ELECTRON_RUN_AS_NODE: '1',
    GIT_CONFIG_COUNT: '1',
    git_config_key_0: 'core.quotePath',
    GIT_CONFIG_GLOBAL: '/tmp/gitconfig',
    DEEPSEEK_API_KEY: 'sk-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    NO_COLOR: '0',
  })
  assert.deepEqual(env, {
    HOME: '/tmp/probe-home',
    USER: 'tester',
    LOGNAME: 'tester',
    SHELL: '/bin/zsh',
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TMPDIR: '/tmp',
    TERM: 'xterm-256color',
    ZDOTDIR: '/tmp/zdot',
    XDG_CONFIG_HOME: '/tmp/xdg',
    HOMEBREW_PREFIX: '/opt/homebrew',
    NVM_DIR: '/tmp/nvm',
    FNM_DIR: '/tmp/fnm',
    VOLTA_HOME: '/tmp/volta',
    PNPM_HOME: '/tmp/pnpm',
    ASDF_DATA_DIR: '/tmp/asdf',
    MISE_DATA_DIR: '/tmp/mise',
    CARGO_HOME: '/tmp/cargo',
    RUSTUP_HOME: '/tmp/rustup',
    GOPATH: '/tmp/go',
    GOROOT: '/tmp/goroot',
    PYENV_ROOT: '/tmp/pyenv',
    RBENV_ROOT: '/tmp/rbenv',
    SDKMAN_DIR: '/tmp/sdkman',
    BUN_INSTALL: '/tmp/bun',
    DENO_INSTALL: '/tmp/deno',
    NO_COLOR: '1',
  })
})

test('resolveLoginShellPath uses per-probe unique markers, allow-listed env, and ignores trailing noise past caps', async () => {
  const { kills, killImpl } = createKillRecorder()
  const markersSeen = []
  const calls = []
  const spawnImpl = (shell, args, options) => {
    calls.push({ shell, args, options })
    const markers = parseMarkers(args[1])
    markersSeen.push(markers)
    const child = fakeChild(31_001 + calls.length)
    setImmediate(() => {
      // Split markers across chunks and emit trailing noise far beyond search/value caps.
      const frame = `noise\n${markers.start}/opt/homebrew/bin:/usr/bin${markers.end}`
      child.stdout.write(frame.slice(0, 20))
      child.stdout.write(frame.slice(20, 60))
      child.stdout.write(frame.slice(60))
      child.stdout.end('z'.repeat(2048))
      setImmediate(() => {
        child.emit('exit', 0, null)
        child.emit('close', 0, null)
      })
    })
    return child
  }
  const baseOptions = {
    env: {
      SHELL: '/custom-shell',
      HOME: '/tmp/probe-home',
      PATH: '/usr/bin',
      HTTP_PROXY: 'http://user:secret@127.0.0.1:9000',
      DS_BOT_APP: '1',
      DSH_HOME: '/tmp/dsh',
      GIT_CONFIG_COUNT: '1',
      ELECTRON_RUN_AS_NODE: '1',
      CUSTOM_TOKEN: 'secret',
    },
    useCache: false,
    maxSearchBytes: 64,
    maxValueBytes: 64,
    spawnImpl,
    killImpl,
  }
  const first = await resolveLoginShellPath(baseOptions)
  const second = await resolveLoginShellPath(baseOptions)
  assert.equal(first, '/opt/homebrew/bin:/usr/bin')
  assert.equal(second, '/opt/homebrew/bin:/usr/bin')
  assert.equal(calls.length, 2)
  assert.notEqual(markersSeen[0].start, markersSeen[1].start)
  assert.equal(calls[0].shell, '/custom-shell')
  assert.equal(calls[0].args[0], '-ilc')
  assert.equal(calls[0].options.detached, true)
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'ignore'])
  assert.deepEqual(calls[0].options.env, {
    SHELL: '/custom-shell',
    HOME: '/tmp/probe-home',
    PATH: '/usr/bin',
    NO_COLOR: '1',
  })
  assert.deepEqual(kills, [])
})

test('resolveLoginShellPath caps pre-frame search bytes and captured value bytes separately', async () => {
  const { kills, killImpl } = createKillRecorder()

  const searchOverflow = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-search-cap' },
    useCache: false,
    maxSearchBytes: 16,
    maxValueBytes: 128,
    killImpl,
    spawnImpl: (_shell, args) => {
      const { start, end } = parseMarkers(args[1])
      const child = fakeChild(31_010)
      answer(child, `${'x'.repeat(32)}${start}/late${end}`)
      return child
    },
  })
  assert.equal(searchOverflow, undefined)
  assert.deepEqual(kills, [[-31_010, 'SIGKILL']])

  const valueKills = createKillRecorder()
  const valueOverflow = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-value-cap' },
    useCache: false,
    maxSearchBytes: 128,
    maxValueBytes: 16,
    killImpl: valueKills.killImpl,
    spawnImpl: (_shell, args) => {
      const { start, end } = parseMarkers(args[1])
      const child = fakeChild(31_011)
      answer(child, `${start}${'/path'.repeat(10)}${end}`)
      return child
    },
  })
  assert.equal(valueOverflow, undefined)
  assert.deepEqual(valueKills.kills, [[-31_011, 'SIGKILL']])
})

test('resolveLoginShellPath rejects non-zero exits and NUL bytes in captured PATH', async () => {
  const { kills, killImpl } = createKillRecorder()

  const nulResult = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-nul' },
    useCache: false,
    killImpl,
    spawnImpl: (_shell, args) => {
      const { start, end } = parseMarkers(args[1])
      const child = fakeChild(31_020)
      answer(child, Buffer.from(`${start}/good\u0000/bad${end}`, 'utf8'))
      return child
    },
  })
  assert.equal(nulResult, undefined)

  const attemptedShells = []
  const nonZeroResult = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-nonzero' },
    useCache: false,
    killImpl,
    userInfoImpl: () => ({ shell: '/bin/zsh' }),
    spawnImpl: (shell, args) => {
      attemptedShells.push(shell)
      const { start, end } = parseMarkers(args[1])
      const child = fakeChild(31_021 + attemptedShells.length)
      answer(child, `${start}/should-reject${end}`, { code: 1 })
      return child
    },
  })
  assert.equal(nonZeroResult, undefined)
  assert.deepEqual(attemptedShells, ['/custom-shell', '/bin/zsh', '/bin/sh'])
  assert.deepEqual(kills, [])
})

test('resolveLoginShellPath discovers account shell and falls back on spawn error or non-zero exit', async () => {
  const { kills, killImpl } = createKillRecorder()
  const calls = []
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/nonexistent/shell', HOME: '/tmp/probe-fallback' },
    useCache: false,
    killImpl,
    userInfoImpl: () => ({ shell: '/opt/account/zsh' }),
    spawnImpl: (shell, args) => {
      calls.push(shell)
      const child = fakeChild(31_030 + calls.length)
      if (shell === '/nonexistent/shell') {
        setImmediate(() => {
          const error = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })
          child.emit('error', error)
        })
        return child
      }
      if (shell === '/opt/account/zsh') {
        answer(child, 'failed rc', { code: 2 })
        return child
      }
      const { start, end } = parseMarkers(args[1])
      answer(child, `${start}/opt/homebrew/bin:/usr/bin${end}`)
      return child
    },
  })
  assert.equal(resolved, '/opt/homebrew/bin:/usr/bin')
  assert.deepEqual(calls, ['/nonexistent/shell', '/opt/account/zsh', '/bin/zsh'])
  assert.deepEqual(kills, [])
})

test('resolveLoginShellPath uses os.userInfo().shell when env.SHELL is absent or invalid', async () => {
  const { killImpl } = createKillRecorder()
  const calls = []
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/bad shell', HOME: '/tmp/probe-userinfo' },
    useCache: false,
    killImpl,
    userInfoImpl: () => ({ shell: '/opt/custom/bash' }),
    spawnImpl: (shell, args) => {
      calls.push(shell)
      const { start, end } = parseMarkers(args[1])
      const child = fakeChild(31_040)
      answer(child, `${start}/opt/custom/bin${end}`)
      return child
    },
  })
  assert.equal(resolved, '/opt/custom/bin')
  assert.deepEqual(calls, ['/opt/custom/bash'])
})

test('resolveLoginShellPath invokes csh and tcsh with -l and stdin script', async () => {
  const { killImpl } = createKillRecorder()
  for (const shellPath of ['/bin/csh', '/bin/tcsh']) {
    const calls = []
    const resolved = await resolveLoginShellPath({
      env: { SHELL: shellPath, HOME: '/tmp/probe-csh-unit' },
      useCache: false,
      killImpl,
      spawnImpl: (shell, args, options) => {
        const child = fakeChild(31_050)
        calls.push({ shell, args, options, child })
        child.stdin.once('finish', () => {
          const script = Buffer.concat(child.stdinChunks).toString('utf8')
          const { start, end } = parseMarkers(script)
          assert.equal(script.includes('if ($?PATH) then'), true)
          assert.equal(script.includes('\nexit\n'), true)
          answer(child, `Warning: no access to tty.\n${start}/opt/csh/bin:/usr/bin${end}`)
        })
        return child
      },
    })
    assert.equal(resolved, '/opt/csh/bin:/usr/bin')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].shell, shellPath)
    assert.deepEqual(calls[0].args, ['-l'])
    assert.deepEqual(calls[0].options.stdio, ['pipe', 'pipe', 'ignore'])
  }
})

test('resolveLoginShellPath resolves real macOS /bin/csh and /bin/tcsh login PATH', {
  skip: process.platform !== 'darwin' || !existsSync('/bin/csh') || !existsSync('/bin/tcsh'),
}, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-csh-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  writeFileSync(join(work, '.login'), 'setenv PATH "/opt/csh-login-test/bin:$PATH"\n')
  for (const shellPath of ['/bin/csh', '/bin/tcsh']) {
    const resolved = await resolveLoginShellPath({
      env: { SHELL: shellPath, HOME: work, PATH: '/usr/bin:/bin' },
      useCache: false,
      timeoutMs: 5000,
    })
    assert.equal(typeof resolved, 'string', `${shellPath} must resolve PATH`)
    assert.equal(resolved.split(':').includes('/opt/csh-login-test/bin'), true, `${shellPath} must load ~/.login PATH`)
  }
})

test('resolveLoginShellPath destroys stdout on timeout, validates PGID, and skips kill after exit', async () => {
  // 1. Valid PID > 1: timeout kills process group once and destroys stdout.
  const validKills = createKillRecorder()
  const hangingChild = fakeChild(41_001)
  const timedOut = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-timeout-valid' },
    useCache: false,
    timeoutMs: 25,
    killImpl: validKills.killImpl,
    spawnImpl: () => hangingChild,
  })
  assert.equal(timedOut, undefined)
  assert.deepEqual(validKills.kills, [[-41_001, 'SIGKILL']])
  assert.equal(hangingChild.stdout.destroyed, true)

  // 2. Invalid PID (<= 1 or undefined): never sends killImpl(-pid), falls back to child.kill.
  for (const badPid of [undefined, 0, 1, -5, 1.5]) {
    const badKills = createKillRecorder()
    const child = fakeChild(badPid)
    const controller = new AbortController()
    const probing = resolveLoginShellPath({
      env: { SHELL: '/custom-shell', HOME: '/tmp/probe-bad-pid' },
      useCache: false,
      signal: controller.signal,
      killImpl: badKills.killImpl,
      spawnImpl: () => child,
    })
    controller.abort()
    assert.equal(await probing, undefined)
    assert.deepEqual(badKills.kills, [])
    assert.deepEqual(child.killed, ['SIGKILL'])
    assert.equal(child.stdout.destroyed, true)
  }

  // 3. Shell exits 0 after capturing frame while stdout stays open (descendant holding FD): resolves immediately & destroys stdout.
  const leakedSuccessKills = createKillRecorder()
  const leakedSuccessChild = fakeChild(41_002)
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-leaked-fd-ok' },
    useCache: false,
    timeoutMs: 5000,
    killImpl: leakedSuccessKills.killImpl,
    spawnImpl: (_shell, args) => {
      const { start, end } = parseMarkers(args[1])
      answer(leakedSuccessChild, `${start}/opt/leaked-fd/bin${end}`, { code: 0, endStdout: false })
      return leakedSuccessChild
    },
  })
  assert.equal(resolved, '/opt/leaked-fd/bin')
  assert.equal(leakedSuccessChild.stdout.destroyed, true)
  assert.deepEqual(leakedSuccessKills.kills, [])

  // 4. Shell exits 0 without frame while stdout stays open: timeout destroys stdout WITHOUT signaling exited PGID.
  const exitedKills = createKillRecorder()
  const exitedChild = fakeChild(41_003)
  const exitedTimeout = await resolveLoginShellPath({
    env: { SHELL: '/custom-shell', HOME: '/tmp/probe-exited-open-stdout' },
    useCache: false,
    timeoutMs: 25,
    killImpl: exitedKills.killImpl,
    spawnImpl: () => {
      answer(exitedChild, 'noise only', { code: 0, endStdout: false })
      return exitedChild
    },
  })
  assert.equal(exitedTimeout, undefined)
  assert.equal(exitedChild.stdout.destroyed, true)
  assert.deepEqual(exitedKills.kills, [], 'must never SIGKILL a PGID after the shell has already exited')
  assert.deepEqual(exitedChild.killed, [])
})

test('resolveLoginShellPath kills the entire real shell process group on abort after pipe handshake', {
  skip: process.platform === 'win32' || !existsSync('/bin/zsh'),
}, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-pgid-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  writeFileSync(join(work, '.zshrc'), 'sleep 60 &\nprintf "CHILD_PID=%d\\n" "$!"\nwait\n')

  const controller = new AbortController()
  let resolveSleepPid
  const sleepPidReady = new Promise((resolve) => { resolveSleepPid = resolve })
  const spawnImpl = (file, args, options) => {
    const child = spawn(file, args, options)
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const match = /CHILD_PID=(\d+)\n/u.exec(buf)
      if (match) resolveSleepPid(Number(match[1]))
    })
    return child
  }

  const probing = resolveLoginShellPath({
    env: { SHELL: '/bin/zsh', HOME: work, ZDOTDIR: work, PATH: '/usr/bin:/bin' },
    timeoutMs: 10_000,
    signal: controller.signal,
    useCache: false,
    spawnImpl,
  })

  const sleepPid = await sleepPidReady
  assert.equal(Number.isSafeInteger(sleepPid) && sleepPid > 1, true)
  controller.abort()
  assert.equal(await probing, undefined)
  assert.equal(await waitForProcessExit(sleepPid), true, 'the background sleep child must not survive probe abort')
})

test('resolveLoginShellPath times out a real hanging login shell with SIGKILL', {
  skip: process.platform === 'win32' || !existsSync('/bin/zsh'),
}, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-timeout-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  writeFileSync(join(work, '.zshrc'), 'exec sleep 60\n')

  let exitSignal
  let resolveExited
  const exited = new Promise((resolve) => { resolveExited = resolve })
  const spawnImpl = (file, args, options) => {
    const child = spawn(file, args, options)
    child.once('exit', (_code, sig) => { exitSignal = sig; resolveExited() })
    return child
  }

  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/bin/zsh', HOME: work, ZDOTDIR: work, PATH: '/usr/bin:/bin' },
    timeoutMs: 150,
    useCache: false,
    spawnImpl,
  })
  assert.equal(resolved, undefined)
  await exited
  assert.equal(exitSignal, 'SIGKILL')
})

test('resolveLoginShellPath reference-counts AbortSignals across coalesced in-flight probes', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-refcount-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })

  // Case 1: Caller A aborts while Caller B succeeds.
  {
    const { kills, killImpl } = createKillRecorder()
    const spawned = []
    const spawnImpl = (_shell, args) => {
      const child = fakeChild(42_001 + spawned.length)
      spawned.push({ child, markers: parseMarkers(args[1]) })
      return child
    }
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const env = { SHELL: '/refcount-shell', HOME: join(work, 'case1') }
    const promiseA = resolveLoginShellPath({ env, signal: controllerA.signal, spawnImpl, killImpl })
    const promiseB = resolveLoginShellPath({ env, signal: controllerB.signal, spawnImpl, killImpl })
    assert.equal(spawned.length, 1)

    controllerA.abort()
    assert.equal(await promiseA, undefined)
    assert.deepEqual(kills, [], 'aborting Caller A must not kill probe while Caller B is still waiting')

    const { child, markers } = spawned[0]
    answer(child, `${markers.start}/case1/bin${markers.end}`)
    assert.equal(await promiseB, '/case1/bin')
    assert.equal(spawned.length, 1)
  }

  // Case 2: Caller B aborts immediately while Caller A succeeds.
  {
    const { kills, killImpl } = createKillRecorder()
    const spawned = []
    const spawnImpl = (_shell, args) => {
      const child = fakeChild(42_101 + spawned.length)
      spawned.push({ child, markers: parseMarkers(args[1]) })
      return child
    }
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const env = { SHELL: '/refcount-shell', HOME: join(work, 'case2') }
    const promiseA = resolveLoginShellPath({ env, signal: controllerA.signal, spawnImpl, killImpl })
    const promiseB = resolveLoginShellPath({ env, signal: controllerB.signal, spawnImpl, killImpl })
    assert.equal(spawned.length, 1)

    controllerB.abort()
    assert.equal(await promiseB, undefined)
    assert.deepEqual(kills, [], 'aborting Caller B must not kill probe while Caller A is still waiting')

    const { child, markers } = spawned[0]
    answer(child, `${markers.start}/case2/bin${markers.end}`)
    assert.equal(await promiseA, '/case2/bin')
    assert.equal(spawned.length, 1)
  }

  // Case 3: Both callers abort -> underlying probe is killed, and a subsequent Caller C starts fresh.
  {
    const { kills, killImpl } = createKillRecorder()
    const spawned = []
    const spawnImpl = (_shell, args) => {
      const child = fakeChild(42_201 + spawned.length)
      spawned.push({ child, markers: parseMarkers(args[1]) })
      return child
    }
    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const env = { SHELL: '/refcount-shell', HOME: join(work, 'case3') }
    const promiseA = resolveLoginShellPath({ env, signal: controllerA.signal, spawnImpl, killImpl })
    const promiseB = resolveLoginShellPath({ env, signal: controllerB.signal, spawnImpl, killImpl })
    assert.equal(spawned.length, 1)

    controllerA.abort()
    assert.deepEqual(kills, [])
    controllerB.abort()
    assert.equal(await promiseA, undefined)
    assert.equal(await promiseB, undefined)
    assert.deepEqual(kills, [[-42_201, 'SIGKILL']])
    assert.equal(spawned[0].child.stdout.destroyed, true)

    const promiseC = resolveLoginShellPath({ env, spawnImpl, killImpl })
    assert.equal(spawned.length, 2, 'a new caller after full abort must start a fresh probe')
    answer(spawned[1].child, `${spawned[1].markers.start}/case3/bin${spawned[1].markers.end}`)
    assert.equal(await promiseC, '/case3/bin')
  }
})

test('resolveLoginShellPath keys cache by shell, HOME, ZDOTDIR, and XDG_CONFIG_HOME and caches only successes', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-cache-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const { killImpl } = createKillRecorder()

  const spawned = []
  const spawnImpl = (_shell, args, options) => {
    const child = fakeChild(43_001 + spawned.length)
    const { start, end } = parseMarkers(args[1])
    spawned.push({ child, options })
    const tag = options.env.ZDOTDIR ?? options.env.XDG_CONFIG_HOME ?? 'default'
    answer(child, `${start}/cached/${tag}${end}`)
    return child
  }

  const baseEnv = { SHELL: '/cache-test-shell', HOME: work, ZDOTDIR: join(work, 'z1'), XDG_CONFIG_HOME: join(work, 'x1') }
  const first = await resolveLoginShellPath({ env: baseEnv, spawnImpl, killImpl })
  const second = await resolveLoginShellPath({ env: baseEnv, spawnImpl, killImpl })
  assert.equal(first, `/cached/${join(work, 'z1')}`)
  assert.equal(second, first)
  assert.equal(spawned.length, 1, 'identical cache context must reuse cached result')

  const diffZdot = await resolveLoginShellPath({
    env: { ...baseEnv, ZDOTDIR: join(work, 'z2') },
    spawnImpl,
    killImpl,
  })
  assert.equal(diffZdot, `/cached/${join(work, 'z2')}`)
  assert.equal(spawned.length, 2, 'different ZDOTDIR must not collide in cache')

  const diffXdg = await resolveLoginShellPath({
    env: { SHELL: '/cache-test-shell', HOME: work, XDG_CONFIG_HOME: join(work, 'x2') },
    spawnImpl,
    killImpl,
  })
  assert.equal(diffXdg, `/cached/${join(work, 'x2')}`)
  assert.equal(spawned.length, 3, 'different XDG_CONFIG_HOME must not collide in cache')

  let failures = 0
  const failingSpawn = () => {
    failures += 1
    const child = fakeChild(43_100 + failures)
    answer(child, 'noise without markers')
    return child
  }
  const failedOptions = {
    env: { SHELL: '/cache-test-shell', HOME: join(work, 'failure') },
    userInfoImpl: () => ({ shell: undefined }),
    spawnImpl: failingSpawn,
    killImpl,
  }
  assert.equal(await resolveLoginShellPath(failedOptions), undefined)
  const afterFirst = failures
  assert.equal(afterFirst, 3, 'exit 0 without markers must try every fallback candidate')
  assert.equal(await resolveLoginShellPath(failedOptions), undefined)
  assert.equal(failures, 6, 'failed probes must not be cached')
})

test('resolveLoginShellPath uses /usr/bin/printf so rc files replacing PATH without /usr/bin still succeed', {
  skip: process.platform !== 'darwin' || !existsSync('/bin/zsh'),
}, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-noustbin-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  writeFileSync(join(work, '.zshrc'), 'export PATH="/opt/probe-only"\n')
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/bin/zsh', HOME: work, ZDOTDIR: work, PATH: '/usr/bin:/bin' },
    useCache: false,
    timeoutMs: 5000,
  })
  assert.equal(resolved, '/opt/probe-only')
})

test('resolveLoginShellPath does not cache a stale result after the last caller aborts before publication', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-cancel-pub-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const { killImpl } = createKillRecorder()
  const spawned = []
  const spawnImpl = (_shell, args) => {
    const child = fakeChild(44_001 + spawned.length)
    spawned.push({ child, markers: parseMarkers(args[1]) })
    return child
  }
  const env = { SHELL: '/cancel-pub-shell', HOME: work }
  const controllerA = new AbortController()
  const promiseA = resolveLoginShellPath({ env, signal: controllerA.signal, spawnImpl, killImpl })
  assert.equal(spawned.length, 1)

  // Emit complete frame + exit 0 synchronously (queueing entry.promise's .then microtask),
  // then immediately cancel the last caller and start a brand-new probe before microtasks drain.
  const first = spawned[0]
  first.child.stdout.write(`${first.markers.start}/old/bin${first.markers.end}`)
  first.child.emit('exit', 0, null)
  controllerA.abort()

  const promiseB = resolveLoginShellPath({ env, spawnImpl, killImpl })
  assert.equal(spawned.length, 2, 'new caller after cancel must start a fresh probe')
  assert.equal(await promiseA, undefined)

  // Flush microtasks so old entry.promise's .then has definitely run.
  await new Promise(resolve => setImmediate(resolve))

  // A third caller must join the still-running second probe, NOT get /old/bin from cache.
  const promiseC = resolveLoginShellPath({ env, spawnImpl, killImpl })
  assert.equal(spawned.length, 2)

  answer(spawned[1].child, `${spawned[1].markers.start}/new/bin${spawned[1].markers.end}`)
  assert.equal(await promiseB, '/new/bin')
  assert.equal(await promiseC, '/new/bin')
})

test('resolveLoginShellPath falls back when primary shell exits 0 with no frame (e.g. tcsh stdin EPIPE)', async () => {
  const { killImpl } = createKillRecorder()
  const calls = []
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/bin/tcsh', HOME: '/tmp/probe-epipe-fallback' },
    useCache: false,
    userInfoImpl: () => ({ shell: undefined }),
    killImpl,
    spawnImpl: (shell, args) => {
      calls.push(shell)
      const child = fakeChild(44_100 + calls.length)
      if (shell === '/bin/tcsh') {
        queueMicrotask(() => {
          child.stdin.emit('error', Object.assign(new Error('EPIPE'), { code: 'EPIPE' }))
          child.stdout.end()
          child.emit('exit', 0, null)
          child.emit('close', 0, null)
        })
        return child
      }
      const { start, end } = parseMarkers(args[1])
      answer(child, `${start}/opt/fallback/bin${end}`)
      return child
    },
  })
  assert.equal(resolved, '/opt/fallback/bin')
  assert.deepEqual(calls, ['/bin/tcsh', '/bin/zsh'])
})

test('resolveLoginShellPath formats fish invocation with string join and /usr/bin/printf', async () => {
  const { killImpl } = createKillRecorder()
  const calls = []
  const resolved = await resolveLoginShellPath({
    env: { SHELL: '/opt/homebrew/bin/fish', HOME: '/tmp/probe-fish-unit' },
    useCache: false,
    killImpl,
    spawnImpl: (shell, args) => {
      calls.push({ shell, args })
      const child = fakeChild(44_200)
      const { start, end } = parseMarkers(args[1])
      assert.equal(args[1].includes('/usr/bin/printf'), true)
      assert.equal(args[1].includes('(string join : -- $PATH)'), true)
      assert.equal(args[1].includes('${PATH-}'), false)
      answer(child, `${start}/opt/fish/bin:/usr/bin${end}`)
      return child
    },
  })
  assert.equal(resolved, '/opt/fish/bin:/usr/bin')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0], '-ilc')
})

test('resolveLoginShellPath cache key distinguishes unset ZDOTDIR from empty string', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-login-probe-zdot-empty-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const { killImpl } = createKillRecorder()
  let count = 0
  const spawnImpl = (_shell, args, options) => {
    count += 1
    const child = fakeChild(44_300 + count)
    const { start, end } = parseMarkers(args[1])
    const label = options.env.ZDOTDIR === undefined ? 'unset' : `set:${options.env.ZDOTDIR}`
    answer(child, `${start}/zdot/${label}${end}`)
    return child
  }
  const unsetResult = await resolveLoginShellPath({
    env: { SHELL: '/zdot-distinct-shell', HOME: work },
    spawnImpl,
    killImpl,
  })
  const emptyResult = await resolveLoginShellPath({
    env: { SHELL: '/zdot-distinct-shell', HOME: work, ZDOTDIR: '' },
    spawnImpl,
    killImpl,
  })
  assert.equal(unsetResult, '/zdot/unset')
  assert.equal(emptyResult, '/zdot/set:')
  assert.equal(count, 2, 'unset ZDOTDIR and empty ZDOTDIR must not share a cache entry')
})
