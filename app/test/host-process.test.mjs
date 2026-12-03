import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
