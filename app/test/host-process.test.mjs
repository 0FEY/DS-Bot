import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as host from '../src/host-process.mjs'

test('Linux uses the bundled plain Node, not Electron in Node mode', () => {
  const resources = join('application', 'resources')
  assert.equal(host.hostExecutable(resources, 'linux'), join(resources, 'primary-runtime', 'dependencies', 'node', 'bin', 'node'))
  for (const platform of ['darwin', 'win32']) {
    assert.equal(host.hostExecutable(resources, platform), process.execPath)
  }
})

test('the Linux Host loads sharp only in its plain Node child', { skip: process.platform === 'win32' }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-linux-image-'))
  const node = join(work, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
  mkdirSync(dirname(node), { recursive: true })
  symlinkSync(process.execPath, node)
  const app = dirname(dirname(fileURLToPath(import.meta.url)))
  const failures = []
  const child = new host.HostProcess({
    entry: join(app, 'test', 'fixtures', 'image-host.mjs'),
    cwd: work,
    env: { ...process.env, DS_BOT_RUNTIME_DIR: work },
    pnpm: join(app, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'),
    onFailure: error => failures.push(error),
  }, 'linux')
  try {
    const { injections } = await child.start()
    assert.deepEqual(injections, [{ executable: node, electron: null, width: 2, height: 2 }])
    assert.equal(Object.keys(createRequire(import.meta.url).cache).some(file => /[/\\]sharp[/\\]/u.test(file)), false)
    assert.deepEqual(failures, [])
  } finally {
    await child.stop()
    rmSync(work, { recursive: true, force: true })
  }
})

// The engine's own report of a failed start is on the Host's stderr; the
// error box gets its tail with the message (#516).
test('withLogTail attaches the stderr tail so the real cause reaches the box', () => {
  const stderr = 'dsh: warning: 7 entries did not activate\n'
    + '  workspace (@deepseek-ai/dsh-workspace): Error: corrupt session log "/data/sessions/_deleted/s1/session.v4.jsonl.zstd": header id "s1" and cwd identify "/data/sessions/ws/s1/session.v4.jsonl.zstd"\n'
    + '  session-controller: pending (waiting for service: workspaceRegistry)\n'
  const message = host.withLogTail('The profile in /data did not start sessionController, workspaceRegistry; the engine log has the cause', stderr)
  assert.match(message, /^The profile in \/data did not start sessionController, workspaceRegistry/)
  assert.match(message, /corrupt session log "\/data\/sessions\/_deleted\/s1\/session\.v4\.jsonl\.zstd"/)
})

test('withLogTail redacts launch tokens and skips an empty tail', () => {
  assert.equal(
    host.withLogTail('The DSH Host stopped (exit 1)', 'launch http://127.0.0.1:43117/?token=abc123 other'),
    'The DSH Host stopped (exit 1):\nlaunch http://127.0.0.1:43117/?token=<hidden> other')
  assert.equal(host.withLogTail('The DSH Host stopped (exit 0)', '   \n'), 'The DSH Host stopped (exit 0)')
})

test('hostStoppedMessage includes the termination signal when the Host is killed', () => {
  assert.equal(host.hostStoppedMessage(1, null), 'The DSH Host stopped (exit 1)')
  assert.equal(host.hostStoppedMessage(null, null), 'The DSH Host stopped (exit null)')
  assert.equal(host.hostStoppedMessage(null, 'SIGKILL'), 'The DSH Host stopped (exit null, signal SIGKILL)')
  assert.equal(host.hostStoppedMessage(null, 'SIGTERM'), 'The DSH Host stopped (exit null, signal SIGTERM)')
})

test('scrubHostEnv drops the inherited command-line Git config group, case-insensitively (#2291)', () => {
  const scrubbed = host.scrubHostEnv({
    GIT_CONFIG_COUNT: '2',
    git_config_count: '2',
    GIT_CONFIG_PARAMETERS: "'core.quotePath=true'",
    Git_Config_Parameters: "'core.quotePath=true'",
    GIT_CONFIG_KEY_0: 'core.quotePath',
    Git_Config_Key_10: 'core.quotePath',
    GIT_CONFIG_VALUE_0: 'true',
    git_config_value_3: 'false',
    PATH: '/usr/bin',
  })
  assert.deepEqual(scrubbed, { PATH: '/usr/bin' })
})

test('scrubHostEnv keeps real Git config files and unrelated entries without mutating its input', () => {
  const env = {
    GIT_CONFIG_GLOBAL: '/tmp/gitconfig',
    GIT_CONFIG_SYSTEM: '/etc/gitconfig',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    PATH: '/usr/bin',
    HOME: '/home/test',
  }
  const before = { ...env }
  const scrubbed = host.scrubHostEnv(env)
  assert.deepEqual(env, before)
  assert.notEqual(scrubbed, env)
  assert.deepEqual(scrubbed, {
    GIT_CONFIG_GLOBAL: '/tmp/gitconfig',
    GIT_CONFIG_SYSTEM: '/etc/gitconfig',
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: '/usr/bin',
    HOME: '/home/test',
  })
})

// The real failure chain end to end: a parent shell injects GIT_CONFIG_COUNT/KEY/VALUE,
// the Host child used to inherit them, and dsh-subprocess's scrubbedParentEnv() then drops
// only GIT_CONFIG_KEY_n — git exits 128 on the partial group (#2291). The Host entry below
// runs in the real HostProcess child, checks its own environment, and proves both the fixed
// path (git config --list exits 0) and the unfixed one (same command, partial group, 128).
test('the Host child starts free of inherited command-line Git config and its git works', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-git-env-'))
  t.after(() => { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
  const globalConfig = join(work, 'gitconfig')
  writeFileSync(globalConfig, '[user]\n\tname = DS Bot Host Test\n')
  const subprocessModuleUrl = pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-subprocess')).href
  const entry = join(work, 'git-env-host.mjs')
  writeFileSync(entry, `
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { scrubbedParentEnv } from ${JSON.stringify(subprocessModuleUrl)}

const run = promisify(execFile)
const inherited = Object.keys(process.env)
  .filter(key => key.toUpperCase().startsWith('GIT_CONFIG_'))
  .map(key => key.toUpperCase())
  .sort()
const runGit = async (extra) => {
  try {
    const { stdout } = await run('git', ['config', '--list'], { env: { ...scrubbedParentEnv(), ...extra } })
    return { code: 0, stdout }
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}
const fixed = await runGit({})
const unfixed = await runGit({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_VALUE_0: 'true' })
process.send({
  type: 'ready', url: 'http://127.0.0.1:0',
  injections: [{ inherited, global: process.env.GIT_CONFIG_GLOBAL ?? null, nosystem: process.env.GIT_CONFIG_NOSYSTEM ?? null, fixed, unfixed }],
})
process.on('message', message => { if (message?.type === 'shutdown') process.exit(0) })
`)
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_CONFIG_')))
  const failures = []
  const child = new host.HostProcess({
    entry,
    cwd: work,
    env: {
      ...baseEnv,
      DS_BOT_RUNTIME_DIR: work,
      GIT_CONFIG_COUNT: '1',
      Git_Config_Key_0: 'core.quotePath',
      GIT_CONFIG_VALUE_0: 'true',
      GIT_CONFIG_PARAMETERS: "'core.quotePath=true'",
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
    },
    pnpm: '',
    onFailure: error => failures.push(error),
    output: () => {},
  }, process.platform === 'linux' ? 'darwin' : process.platform)
  try {
    const { injections } = await child.start()
    const [{ inherited, global, nosystem, fixed, unfixed }] = injections
    assert.deepEqual(inherited, ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'])
    assert.equal(global, globalConfig)
    assert.equal(nosystem, '1')
    assert.equal(fixed.code, 0, `git config --list in the scrubbed child: ${String(fixed.stderr)}`)
    assert.match(fixed.stdout, /^user\.name=DS Bot Host Test\r?$/mu)
    assert.equal(unfixed.code, 128, 'the same command with the partial group must fail, or this test proves nothing')
  } finally {
    await child.stop()
  }
  assert.deepEqual(failures, [])
})

test('HostProcess reports a non-zero exit with stderr tail when a running Host exits', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-exit-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const entry = join(work, 'exit-after-ready-host.mjs')
  writeFileSync(entry, [
    'process.send({ type: "ready", url: "http://127.0.0.1:0", injections: [] })',
    'setTimeout(() => { process.stderr.write("fatal: engine crashed\\n"); process.exit(1) }, 20)',
  ].join('\n'))
  let failed
  const onFail = new Promise((resolve) => { failed = resolve })
  const child = new host.HostProcess({
    entry,
    cwd: work,
    env: { ...process.env, DS_BOT_RUNTIME_DIR: work },
    pnpm: '',
    onFailure: error => failed(error),
    output: () => {},
  }, process.platform === 'linux' ? 'darwin' : process.platform)
  try {
    await child.start()
    const error = await onFail
    assert.equal(error.message, 'The DSH Host stopped (exit 1):\nfatal: engine crashed')
  } finally {
    await child.stop({ now: true })
  }
})

test('HostProcess reports the termination signal when a running Host is killed', { skip: process.platform === 'win32' }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-signal-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const entry = join(work, 'stay-alive-host.mjs')
  writeFileSync(entry, [
    'process.send({ type: "ready", url: "http://127.0.0.1:0", injections: [{ pid: process.pid }] })',
    'setInterval(() => {}, 60_000)',
  ].join('\n'))
  let failed
  const onFail = new Promise((resolve) => { failed = resolve })
  const child = new host.HostProcess({
    entry,
    cwd: work,
    env: { ...process.env, DS_BOT_RUNTIME_DIR: work },
    pnpm: '',
    onFailure: error => failed(error),
    output: () => {},
  }, 'darwin')
  try {
    const { injections } = await child.start()
    const [{ pid }] = injections
    process.kill(pid, 'SIGKILL')
    const error = await onFail
    assert.equal(error.message, 'The DSH Host stopped (exit null, signal SIGKILL)')
  } finally {
    await child.stop({ now: true })
  }
})

const writePathHost = (work) => {
  const entry = join(work, 'path-host.mjs')
  writeFileSync(entry, [
    'process.send({ type: "ready", url: "http://127.0.0.1:0", injections: [{ path: process.env.PATH ?? null, httpProxy: process.env.HTTP_PROXY ?? null }] })',
    'process.on("message", message => { if (message?.type === "shutdown") process.exit(0) })',
  ].join('\n'))
  return entry
}

test('HostProcess merges a resolved login-shell PATH on macOS with an allow-listed probe env', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-login-path-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const sparse = '/usr/bin:/bin:/usr/sbin:/sbin:/Library/Apple/usr/bin'
  const proxyUrl = 'http://proxy-user:proxy-secret@127.0.0.1:18080'
  const failures = []
  let probes = 0
  const child = new host.HostProcess({
    entry: writePathHost(work),
    cwd: work,
    env: {
      ...process.env,
      PATH: sparse,
      DS_BOT_RUNTIME_DIR: work,
      DSH_HOME: work,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      ALL_PROXY: proxyUrl,
      NO_PROXY: 'localhost',
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      all_proxy: proxyUrl,
      no_proxy: 'localhost',
      DEEPSEEK_API_KEY: 'sk-test-secret',
    },
    pnpm: '',
    onFailure: error => failures.push(error),
    output: () => {},
    resolveLoginPath: async ({ env, signal }) => {
      probes += 1
      assert.equal(env.PATH, sparse)
      assert.equal(env.NO_COLOR, '1')
      for (const blocked of [
        'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
        'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
        'DS_BOT_RUNTIME_DIR', 'DSH_HOME', 'ELECTRON_RUN_AS_NODE', 'DEEPSEEK_API_KEY',
      ]) {
        assert.equal(blocked in env, false, `${blocked} must never leak into login-shell probe env`)
      }
      assert.equal(signal.aborted, false)
      return '/opt/homebrew/bin:/usr/bin:/opt/homebrew/bin:/opt/example/nvm/bin'
    },
  }, 'darwin')
  try {
    const { injections } = await child.start()
    assert.equal(injections[0].path, '/opt/homebrew/bin:/usr/bin:/opt/example/nvm/bin:/bin:/usr/sbin:/sbin:/Library/Apple/usr/bin')
    assert.equal(injections[0].httpProxy, proxyUrl, 'Host child must still keep its own proxy env')
    assert.equal(probes, 1)
  } finally {
    await child.stop()
  }
  assert.deepEqual(failures, [])
})

test('HostProcess skips the login-shell probe on macOS when PATH is already rich', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-rich-path-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const rich = '/opt/homebrew/bin:/usr/bin:/bin'
  let probes = 0
  const child = new host.HostProcess({
    entry: writePathHost(work),
    cwd: work,
    env: { ...process.env, PATH: rich, DS_BOT_RUNTIME_DIR: work },
    pnpm: '',
    onFailure: () => {},
    output: () => {},
    resolveLoginPath: async () => { probes += 1; return '/unused/bin' },
  }, 'darwin')
  try {
    const { injections } = await child.start()
    assert.equal(injections[0].path, rich)
    assert.equal(probes, 0)
  } finally {
    await child.stop()
  }
})

test('HostProcess skips the login-shell probe on Windows even when PATH is sparse', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-windows-path-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const sparse = '/usr/bin:/bin'
  let probes = 0
  const child = new host.HostProcess({
    entry: writePathHost(work),
    cwd: work,
    env: { ...process.env, PATH: sparse, DS_BOT_RUNTIME_DIR: work },
    pnpm: '',
    onFailure: () => {},
    output: () => {},
    resolveLoginPath: async () => { probes += 1; return '/unused/bin' },
  }, 'win32')
  try {
    const { injections } = await child.start()
    assert.equal(injections[0].path, sparse)
    assert.equal(probes, 0)
  } finally {
    await child.stop()
  }
})

test('HostProcess skips the login-shell probe on Linux even when PATH is sparse', { skip: process.platform === 'win32' }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-linux-path-'))
  t.after(() => { rmSync(work, { recursive: true, force: true }) })
  const node = join(work, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
  mkdirSync(dirname(node), { recursive: true })
  symlinkSync(process.execPath, node)
  const sparse = '/usr/bin:/bin'
  let probes = 0
  const child = new host.HostProcess({
    entry: writePathHost(work),
    cwd: work,
    env: { ...process.env, PATH: sparse, DS_BOT_RUNTIME_DIR: work },
    pnpm: '',
    onFailure: () => {},
    output: () => {},
    resolveLoginPath: async () => { probes += 1; return '/unused/bin' },
  }, 'linux')
  try {
    const { injections } = await child.start()
    assert.equal(injections[0].path, sparse)
    assert.equal(probes, 0)
  } finally {
    await child.stop()
  }
})

test('HostProcess stop during a login-shell probe aborts before the Host can spawn', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-host-probe-stop-'))
  t.after(() => { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })
  const marker = join(work, 'host-spawned')
  const entry = join(work, 'late-host.mjs')
  writeFileSync(entry, `
import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(marker)}, 'spawned')
process.send({ type: 'ready', url: 'http://127.0.0.1:0', injections: [] })
process.on('message', message => { if (message?.type === 'shutdown') process.exit(0) })
`)
  let releaseProbe
  let probeSignal
  let spawns = 0
  const probe = new Promise((resolve) => { releaseProbe = resolve })
  const failures = []
  const child = new host.HostProcess({
    entry,
    cwd: work,
    env: { ...process.env, PATH: '/usr/bin:/bin', DS_BOT_RUNTIME_DIR: work },
    pnpm: '',
    onFailure: error => failures.push(error),
    output: () => {},
    spawnImpl: (...args) => {
      spawns += 1
      return spawn(...args)
    },
    resolveLoginPath: ({ signal }) => {
      probeSignal = signal
      return probe
    },
  }, 'darwin')
  const started = child.start()
  const rejection = started.then(
    () => { throw new Error('the stopped Host start unexpectedly resolved') },
    error => error)
  assert.equal(typeof releaseProbe, 'function')
  await child.stop()
  assert.equal(probeSignal.aborted, true)
  const error = await rejection
  assert.equal(error.message, 'The DSH Host start was stopped')
  releaseProbe('/late/bin')
  await probe
  await new Promise(resolve => { setImmediate(resolve) })
  assert.equal(spawns, 0, 'a Host child must not spawn after stop during the probe')
  assert.equal(existsSync(marker), false, 'a Host child must not spawn after stop during the probe')
  assert.deepEqual(failures, [])
  await child.stop()
})

test('HostProcess does not invoke onFailure on synchronous spawn errors', async () => {
  const failures = []
  const nonProbe = new host.HostProcess({
    entry: '/unused/entry.mjs',
    cwd: 123,
    env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
    pnpm: '',
    onFailure: error => failures.push(error),
    output: () => {},
  }, 'darwin')
  await assert.rejects(() => nonProbe.start(), { code: 'ERR_INVALID_ARG_TYPE' })
  assert.deepEqual(failures, [], 'synchronous spawn argument errors must only reject start(), not call onFailure')

  const injectedFailures = []
  const injectedSyncThrow = new host.HostProcess({
    entry: '/unused/entry.mjs',
    cwd: tmpdir(),
    env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
    pnpm: '',
    onFailure: error => injectedFailures.push(error),
    output: () => {},
    spawnImpl: () => { throw new TypeError('simulated sync spawn throw') },
  }, 'darwin')
  await assert.rejects(() => injectedSyncThrow.start(), /simulated sync spawn throw/u)
  assert.deepEqual(injectedFailures, [])
})
