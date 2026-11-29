// Contract tests for two real plugin bugs:
//   1. The catalog disk cache must actually persist (atomic temp-file + rename),
//      survive an offline restart in a fresh manager instance, and never leave
//      temp files behind — success or failure.
//   2. stdio MCP launch resolution (issue #2406) must probe `npx`/`pnpm` and build
//      the child process PATH against the user's real PATH — login-shell entries,
//      Homebrew, version managers, the running Node's bin directory — because a
//      macOS Dock launch hands the host a sparse launchd PATH that breaks the
//      `#!/usr/bin/env node` shims of npm-delivered MCP servers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { createCatalogManager, resolveMcpPresetCommand } from '../src/host/plugins/catalog.js'
import {
  buildChildPath,
  childPathEntry,
  extractLoginPathSlice,
  LOGIN_PATH_END,
  LOGIN_PATH_START,
  parseLoginPathOutput,
  pluginProbeEnv,
  refreshUserPathDirs,
  userPathDirs,
} from '../src/host/plugins/user-path.js'
import { SENSITIVE_ENV_PATTERN } from '../src/host/plugins/env.js'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const registryDoc = (plugins) => JSON.stringify({ schemaVersion: 1, plugins })

// --- 1. Catalog disk cache persistence ---

test('catalog disk cache is written atomically, survives offline restart, and leaves no temp files', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-catpersist-'))
  try {
    const cachePath = join(home, 'plugin-catalog-cache.json')
    const onlineDoc = registryDoc([{
      id: 'mcp:persisted-tool',
      name: 'Persisted Tool',
      kind: 'mcp',
      install: { mcp: { transport: 'stdio', packageSpec: 'persisted-tool@1.0.0' } },
    }])
    const manager = createCatalogManager({
      cachePath,
      fetchImpl: async () => new Response(onlineDoc, { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    const snap = await manager.load({ force: true })
    assert.equal(snap.entries.some(e => e.id === 'mcp:persisted-tool'), true)

    // The cache file must exist on disk — before the fix `replaceFile` was called with
    // (destPath, jsonString) instead of (tempPath, destPath) and the write silently died.
    assert.equal(existsSync(cachePath), true, 'disk cache file must exist after a successful online load')

    // No temp-file debris after a successful write.
    const leftovers = readdirSync(home).filter(name => name !== 'plugin-catalog-cache.json')
    assert.deepEqual(leftovers, [], 'no temp files remain after a successful cache write')

    // A fresh catalog manager over the same home — the offline-restart scenario —
    // must hydrate from the disk cache without any network at all.
    const restarted = createCatalogManager({
      cachePath,
      fetchImpl: async () => { throw new Error('offline') },
    })
    const disk = await restarted.load()
    assert.equal(disk.entries.some(e => e.id === 'mcp:persisted-tool'), true,
      'fresh instance must serve the persisted catalog while offline')

    // hydrate() (the offline-first startup path) must see it too.
    const hydrated = createCatalogManager({
      cachePath,
      fetchImpl: async () => { throw new Error('offline') },
    })
    const warm = await hydrated.hydrate()
    assert.equal(warm.entries.some(e => e.id === 'mcp:persisted-tool'), true,
      'hydrate() must read the persisted catalog without network')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('catalog disk cache write failure cleans up temp files and never breaks the load', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-catfail-'))
  try {
    // Arrange a destination that rename() can never move a file onto: a non-empty
    // directory occupying the cache file's name.
    const blockedPath = join(home, 'plugin-catalog-cache.json')
    mkdirSync(join(blockedPath, 'inner'), { recursive: true })
    const manager = createCatalogManager({
      cachePath: blockedPath,
      fetchImpl: async () => new Response(registryDoc([]), { status: 200 }),
    })
    const snap = await manager.load({ force: true })
    assert.ok(snap, 'cache write failure is best-effort and never rejects the load')

    // Whatever the platform's exact rename-onto-directory semantics, no temp file may linger.
    const debris = readdirSync(home).filter(name => /\.tmp$/.test(name))
    assert.deepEqual(debris, [], 'a failed cache write must clean up its temp file')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// --- 2. #2406: user PATH resolution for stdio MCP launch ---

test('buildChildPath keeps the parent PATH prefix and appends login, node-runtime, and well-known dirs once', () => {
  const parentPath = ['/usr/bin', '/bin'].join(delimiter)
  const child = buildChildPath(parentPath, {
    extraDirs: ['/opt/homebrew/bin', '/usr/bin', '/opt/homebrew/bin'],
    delim: delimiter,
  })
  const dirs = child.split(delimiter)
  assert.deepEqual(dirs.slice(0, 2), ['/usr/bin', '/bin'], 'parent PATH order comes first')
  assert.equal(dirs.includes('/opt/homebrew/bin'), true)
  assert.equal(dirs.filter(d => d === '/opt/homebrew/bin').length, 1, 'extras are deduplicated')
  assert.equal(dirs.filter(d => d === '/usr/bin').length, 1, 'parent dirs are never duplicated')
})

test('userPathDirs includes the running Node runtime bin dir and standard Homebrew dirs that exist', () => {
  const dirs = userPathDirs({ loginDirs: [] })
  if (existsSync(join(process.execPath, '..', 'node')) || existsSync(join(process.execPath, '..', 'node.exe'))) {
    assert.ok(dirs.some(d => join(d, 'node') === join(process.execPath, '..', 'node')),
      'the directory containing the running node binary is a search dir')
  }
  // Given login dirs flow through verbatim and dedupe.
  const withLogin = userPathDirs({ loginDirs: ['/opt/login-shell/bin', '/opt/login-shell/bin'] })
  assert.equal(withLogin.filter(d => d === '/opt/login-shell/bin').length, 1)
})

test('refreshUserPathDirs parses sentinel-bracketed login shell output into directories', async () => {
  const probed = []
  const fakeNpm = mkdtempSync(join(tmpdir(), 'ds-bot-fakenpm-'))
  try {
    writeFileSync(join(fakeNpm, 'npm'), '#!/bin/sh\n')
    const dirs = await refreshUserPathDirs({
      env: { PATH: fakeNpm },
      probe: async (file, args) => {
        probed.push([file, args])
        if (args.includes('prefix')) return undefined
        return `${LOGIN_PATH_START}\n/opt/login/bin${delimiter}/opt/other/bin\n${LOGIN_PATH_END}\n`
      },
    })
    assert.deepEqual(dirs, ['/opt/login/bin', '/opt/other/bin'])
    assert.ok(probed.length >= 1, 'the shell probe actually ran')
  } finally {
    rmSync(fakeNpm, { recursive: true, force: true })
  }
})

test('#2406: npx is probed against the augmented PATH, not just the sparse launchd PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-npxprobe-'))
  try {
    const homebrewBin = join(dir, 'homebrew-bin')
    mkdirSync(homebrewBin)
    writeFileSync(join(homebrewBin, 'npx'), '#!/bin/sh\n')
    chmodSync(join(homebrewBin, 'npx'), 0o755)
    writeFileSync(join(homebrewBin, 'npx.cmd'), '@echo off\r\n')

    const sparsePath = ['/usr/bin', '/bin'].join(delimiter)
    const resolved = resolveMcpPresetCommand(
      { transport: 'stdio', packageSpec: 'chrome-devtools-mcp@latest', args: [] },
      { env: { PATH: sparsePath }, extraPathDirs: [homebrewBin] },
    )
    assert.equal(resolved.command, process.platform === 'win32' ? 'npx.cmd' : 'npx',
      'npx living in the augmented dirs resolves even when the sparse parent PATH misses it')

    // Without the augmented dirs the very same probe must honestly fail, proving
    // the resolution above came from the extra dirs rather than ambient machine state.
    assert.throws(() => resolveMcpPresetCommand(
      { transport: 'stdio', packageSpec: 'chrome-devtools-mcp@latest', args: [] },
      { env: { PATH: sparsePath }, extraPathDirs: [] },
    ), /Neither npx nor pnpm/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#2406: the child env always carries the augmented PATH for every runner shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-childpath-'))
  try {
    const nodeBin = join(dir, 'node-bin')
    mkdirSync(nodeBin)
    writeFileSync(join(nodeBin, 'npx'), '#!/bin/sh\n')
    chmodSync(join(nodeBin, 'npx'), 0o755)
    writeFileSync(join(nodeBin, 'npx.cmd'), '@echo off\r\n')
    const sparsePath = ['/usr/bin', '/bin'].join(delimiter)
    const env = { PATH: sparsePath }
    const extras = [nodeBin]

    // npx runner
    const viaNpx = resolveMcpPresetCommand(
      { transport: 'stdio', packageSpec: 'chrome-devtools-mcp@latest', args: [] },
      { env, extraPathDirs: extras },
    )
    const npxPathEntry = Object.entries(viaNpx.env ?? {}).find(([k]) => k.toUpperCase() === 'PATH')
    assert.ok(npxPathEntry, 'npx runner env carries PATH')
    assert.ok(npxPathEntry[1].split(delimiter).includes(nodeBin), 'child PATH includes the node bin dir')
    assert.equal(npxPathEntry[1].split(delimiter)[0], '/usr/bin', 'parent PATH order is preserved first')

    // explicit custom command (the user's workaround shape) also receives the augmented PATH
    const viaCommand = resolveMcpPresetCommand(
      { transport: 'stdio', command: '/opt/homebrew/bin/npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
      { env, extraPathDirs: extras },
    )
    const cmdPathEntry = Object.entries(viaCommand.env ?? {}).find(([k]) => k.toUpperCase() === 'PATH')
    assert.ok(cmdPathEntry?.[1].split(delimiter).includes(nodeBin),
      'custom-command launches also receive the augmented PATH so `#!/usr/bin/env node` shims resolve')

    // bundled package-manager runner: its own env is preserved and still gains PATH,
    // while an explicit runner PATH wins over the computed one.
    const pm = { command: '/app/runner', args: [], env: { ELECTRON_RUN_AS_NODE: '1' } }
    const viaPm = resolveMcpPresetCommand(
      { transport: 'stdio', packageSpec: 'x@1.0.0', args: [] },
      {
        env, extraPathDirs: extras,
        probe: (bin) => bin === '/app/runner',
        pnpmPath: undefined,
        packageManager: pm,
      },
    )
    assert.equal(viaPm.env.ELECTRON_RUN_AS_NODE, '1')
    const pmPath = Object.entries(viaPm.env).find(([k]) => k.toUpperCase() === 'PATH')
    assert.ok(pmPath?.[1].split(delimiter).includes(nodeBin))

    const pmWithPath = { command: '/app/runner', args: [], env: { PATH: '/runner/explicit' } }
    const viaPmPath = resolveMcpPresetCommand(
      { transport: 'stdio', packageSpec: 'x@1.0.0', args: [] },
      { env, extraPathDirs: extras, probe: (bin) => bin === '/app/runner', packageManager: pmWithPath },
    )
    assert.equal(viaPmPath.env.PATH, '/runner/explicit', 'an explicit runner PATH beats the computed one')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('#2406: MCP runtime config gives the child a PATH with the parent prefix plus user dirs', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-path-'))
  try {
    const ctx = fakeContext({ services: { loader: { async import() { return { apply() {} } } } } })
    let route
    const register = ctx.connection.fetch.register
    ctx.connection.fetch.register = (options) => {
      route = options
      return register(options)
    }
    const rt = createRuntime(ctx, {
      home,
      pluginFetch: async () => { throw new Error('offline in test') },
      mcpCommandProbe: () => true,
    })
    const mountedConfigs = []
    ctx.plugin = (_plugin, cfg) => {
      mountedConfigs.push(cfg)
      return { async await() {}, async dispose() {} }
    }
    await rt.load()
    const call = (endpoint, payload) => route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    })).then(r => r.json())

    const saved = await call('plugins-custom-save', {
      kind: 'mcp',
      name: 'Path MCP',
      transport: 'stdio',
      packageSpec: 'path-mcp@1.0.0',
      args: [],
    })
    assert.equal(saved.ok, true)
    await call('plugins-retry', {})
    assert.ok(mountedConfigs.length > 0, 'the MCP plugin mounted')
    const env = mountedConfigs.at(-1).env
    const runtimePathKeys = Object.keys(env).filter(k => k.toUpperCase() === 'PATH')
    assert.deepEqual(runtimePathKeys, ['PATH'], 'the final runtime config uses canonical uppercase PATH')
    const pathEntry = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')
    assert.ok(pathEntry, 'the stdio MCP child config carries a PATH')
    const childDirs = pathEntry[1].split(delimiter)
    // The parent's own PATH dirs lead; augmented user dirs follow.
    const parentFirst = String(process.env.PATH ?? '').split(delimiter).filter(Boolean)[0]
    if (parentFirst) assert.equal(childDirs[0], parentFirst)
    const execDir = join(process.execPath, '..')
    if (existsSync(join(execDir, 'node'))) {
      assert.ok(childDirs.includes(execDir), 'child PATH includes the running node bin dir')
    }
    await ctx.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

// --- 3. Review round 1 regressions ---

test('sentinel extraction discards profile noise and output without brackets yields nothing', () => {
  // A noisy zshrc printing greetings (or even echoing the probe command itself)
  // must never leak garbage lines into the resolved PATH directories.
  const noisy = [
    'Welcome to zsh! fortune of the day...',
    `${LOGIN_PATH_START}`, // an early spurious start marker (profile echoed the command)
    `noise-before-last-start`,
    `${LOGIN_PATH_START}`,
    `/opt/real/bin${delimiter}/opt/second/bin`,
    `${LOGIN_PATH_END}`,
    'trailing junk after end',
  ].join('\n')
  assert.deepEqual(parseLoginPathOutput(noisy), ['/opt/real/bin', '/opt/second/bin'],
    'only the slice after the LAST start marker counts')
  assert.equal(extractLoginPathSlice('no markers at all'), null, 'unbracketed output is never parsed')
  assert.deepEqual(parseLoginPathOutput(`/usr/bin${delimiter}/bin\n`), [],
    'raw POSIX output without sentinels contributes nothing — concatenated-noise parsing is worse than none')
})

test('entries containing control characters are rejected inside the bracket', () => {
  const dirty = `${LOGIN_PATH_START}\n/opt/good/bin${delimiter}/opt/evil\nline${delimiter}/opt/nul\0bad\n${LOGIN_PATH_END}`
  assert.deepEqual(parseLoginPathOutput(dirty), ['/opt/good/bin'],
    'entries carrying \\r/\\n/\\0 never survive')
  const carriage = `${LOGIN_PATH_START}\n/opt/ok${delimiter}/bad\rentry\n${LOGIN_PATH_END}`
  assert.deepEqual(parseLoginPathOutput(carriage), ['/opt/ok'])
})

test('fish login shells get a list-aware join command while POSIX shells use printenv', async () => {
  const commands = []
  const probe = async (file, args) => {
    commands.push([file, args[2]])
    if (args.includes('prefix')) return undefined
    return `${LOGIN_PATH_START}\n/opt/fish/bin\n${LOGIN_PATH_END}\n`
  }
  const dirs = await refreshUserPathDirs({
    probe,
    shell: '/opt/homebrew/bin/fish',
    env: { PATH: '/nonexistent-no-npm-here' },
  })
  assert.ok(commands[0]?.[1].includes('string join : -- $PATH'),
    'fish expands $PATH element-wise, so the probe must join it list-aware')
  assert.equal(commands[0]?.[1].includes('/usr/bin/printenv'), false)
  assert.deepEqual(dirs, ['/opt/fish/bin'])

  commands.length = 0
  await refreshUserPathDirs({ probe, shell: '/bin/zsh', env: { PATH: '/nonexistent-no-npm-here' } })
  assert.ok(commands[0]?.[1].includes('/usr/bin/printenv PATH'),
    'POSIX shells print the exported (already colon-delimited) PATH through printenv')
  assert.ok(commands[0]?.[1].includes(LOGIN_PATH_START) && commands[0]?.[1].includes(LOGIN_PATH_END),
    'the probe command brackets its output with sentinels')
})

test('npm prefix -g probes strictly after the login shell, against the composed candidate PATH', async () => {
  const fakeBin = mkdtempSync(join(tmpdir(), 'ds-bot-npmorder-'))
  try {
    writeFileSync(join(fakeBin, 'npm'), '#!/bin/sh\n')
    const order = []
    const envs = []
    const dirs = await refreshUserPathDirs({
      env: { PATH: fakeBin },
      probe: async (file, args, opts) => {
        order.push(args.includes('prefix') ? 'npm-prefix' : 'login-shell')
        envs.push(opts?.env ?? null)
        if (args.includes('prefix')) return `noise line\n/opt/npm-prefix\n`
        return `${LOGIN_PATH_START}\n/opt/login/bin\n${LOGIN_PATH_END}\n`
      },
    })
    assert.deepEqual(order, ['login-shell', 'npm-prefix'],
      'npm prefix -g must run after the login-shell probe, never concurrently')
    const npmEnv = envs[1]
    assert.ok(npmEnv && typeof npmEnv.PATH === 'string', 'the npm probe receives an explicit composed PATH')
    assert.ok(npmEnv.PATH.split(':').includes('/opt/login/bin'),
      'the composed PATH fed to npm already includes the login-shell entries')
    assert.ok(npmEnv.PATH.split(':')[0] === fakeBin, 'the parent PATH leads the composition')
    assert.ok(dirs.includes(join('/opt/npm-prefix', 'bin')), 'the npm global bin dir joins the result')
  } finally {
    rmSync(fakeBin, { recursive: true, force: true })
  }
})

test('the npm prefix probe is skipped when npm is absent from the candidate PATH', async () => {
  const calls = []
  await refreshUserPathDirs({
    env: { PATH: '/nonexistent-sparse' },
    exists: () => false,
    probe: async (file, args) => {
      calls.push(args.includes('prefix') ? 'npm-prefix' : 'login-shell')
      if (args.includes('prefix')) return '/opt/npm-prefix\n'
      return `${LOGIN_PATH_START}\n/opt/login/bin\n${LOGIN_PATH_END}\n`
    },
  })
  assert.deepEqual(calls, ['login-shell'],
    'no useless npm child is spawned when the composed PATH cannot resolve npm')
})

test('probe env is plugin-sanitized: raw parent PATH, no agent search dirs, no credential-shaped variables', () => {
  const base = {
    PATH: '/usr/bin:/bin',
    GITHUB_TOKEN: 'ghp_secret',
    NPM_TOKEN: 'npm_secret',
    AWS_SECRET_ACCESS_KEY: 'aws_secret',
    AWS_REGION: 'us-east-1',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    LD_PRELOAD: '/tmp/evil.so',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DEEPSEEK_API_KEY: 'sk-secret',
    HOME: '/Users/test',
  }
  const env = pluginProbeEnv({ baseEnv: base })
  assert.equal(env.PATH, '/usr/bin:/bin', 'the raw parent PATH is preserved verbatim, not replaced by agent search dirs')
  for (const blocked of ['GITHUB_TOKEN', 'NPM_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'SSH_AUTH_SOCK', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'DEEPSEEK_API_KEY']) {
    assert.equal(env[blocked], undefined, `${blocked} must never reach probe children`)
  }
  assert.equal(env.HOME, '/Users/test', 'benign runtime variables survive the allowlist')
  for (const key of Object.keys(env)) {
    assert.equal(SENSITIVE_ENV_PATTERN.test(key), false, `no credential-shaped name survives: ${key}`)
  }
  // A PATH override replaces every inherited spelling case-insensitively.
  const overridden = pluginProbeEnv({ baseEnv: { PATH: '/usr/bin', HOME: '/h' }, pathOverride: '/a:/b' })
  assert.deepEqual(Object.keys(overridden).filter(k => k.toUpperCase() === 'PATH'), ['PATH'])
  assert.equal(overridden.PATH, '/a:/b')
})

test('childPathEntry follows the target platform delimiter and canonical uppercase PATH', () => {
  const entry = childPathEntry(
    { Path: 'C:\\Windows' },
    { platform: 'win32', extraDirs: ['C:\\Users\\x\\bin'] },
  )
  assert.equal(entry.key, 'PATH', 'the final key is canonical even when the parent spells it Path')
  assert.equal(entry.value, 'C:\\Windows;C:\\Users\\x\\bin', 'win32 children are ;-joined even when composed off-platform')
  const posix = childPathEntry({ PATH: '/usr/bin' }, { platform: 'linux', extraDirs: ['/opt/homebrew/bin'] })
  assert.equal(posix.key, 'PATH')
  assert.equal(posix.value, '/usr/bin:/opt/homebrew/bin')
})

test('an explicit runner PATH wins case-insensitively over the computed child PATH', () => {
  const resolved = resolveMcpPresetCommand(
    { transport: 'stdio', packageSpec: 'x@1.0.0', args: [] },
    {
      env: { PATH: '/usr/bin' },
      platform: 'win32',
      extraPathDirs: [],
      probe: (bin) => bin === 'C:\\runner.exe',
      packageManager: { command: 'C:\\runner.exe', args: [], env: { PATH: 'C:\\runner-dir' } },
    },
  )
  const pathKeys = Object.keys(resolved.env).filter(k => k.toUpperCase() === 'PATH')
  assert.equal(pathKeys.length, 1, 'exactly one PATH spelling survives — a second one would shadow unpredictably on Windows')
  assert.equal(resolved.env[pathKeys[0]], 'C:\\runner-dir', 'the explicit runner PATH wins over the computed one')
})

test('the child env never carries duplicate PATH keys even when the parent spells it Path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-winpath-'))
  try {
    const resolved = resolveMcpPresetCommand(
      { transport: 'stdio', command: 'C:\\tools\\server.exe', args: [] },
      {
        env: { Path: 'C:\\Windows' },
        platform: 'win32',
        extraPathDirs: ['C:\\Extras'],
      },
    )
    const pathKeys = Object.keys(resolved.env).filter(k => k.toUpperCase() === 'PATH')
    assert.equal(pathKeys.length, 1)
    assert.equal(pathKeys[0], 'PATH', 'the final spelling cleanly overrides the MCP SDK default PATH')
    assert.equal(resolved.env.PATH, 'C:\\Windows;C:\\Extras')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('read-only catalog managers never write the disk cache', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-rocat-'))
  try {
    const cachePath = join(home, 'plugin-catalog-cache.json')
    const doc = registryDoc([{ id: 'mcp:x', name: 'X', kind: 'mcp', install: { mcp: { transport: 'stdio', packageSpec: 'x@1.0.0' } } }])
    for (const writable of [false, () => false]) {
      const manager = createCatalogManager({
        cachePath,
        writable,
        fetchImpl: async () => new Response(doc, { status: 200 }),
      })
      const snap = await manager.load({ force: true })
      assert.equal(snap.entries.some(e => e.id === 'mcp:x'), true, 'the load itself still succeeds in memory')
      assert.equal(existsSync(cachePath), false, `writable=${typeof writable} must not touch the disk cache`)
    }
    // A writable manager over the same path still writes — proving the gate is what blocked it.
    const rw = createCatalogManager({ cachePath, fetchImpl: async () => new Response(doc, { status: 200 }) })
    await rw.load({ force: true })
    assert.equal(existsSync(cachePath), true)
    assert.equal(readdirSync(home).filter(name => name.endsWith('.tmp')).length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an offline snapshot never clobbers a good persisted remote catalog', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-offcat-'))
  try {
    const cachePath = join(home, 'plugin-catalog-cache.json')
    const remoteEntry = { id: 'mcp:remote-only', name: 'Remote', kind: 'mcp', install: { mcp: { transport: 'stdio', packageSpec: 'remote@1.0.0' } } }
    const online = createCatalogManager({
      cachePath,
      fetchImpl: async () => new Response(registryDoc([remoteEntry]), { status: 200 }),
    })
    await online.load({ force: true })
    const goodCache = readFileSync(cachePath, 'utf8')
    assert.ok(goodCache.includes('mcp:remote-only'), 'the online catalog persisted')

    // Same manager instance now goes offline: entries fall back to the bundled-only
    // snapshot, which must NOT overwrite the richer persisted cache on disk.
    const flakyFetch = async () => { throw new Error('network down') }
    const offline = createCatalogManager({ cachePath, fetchImpl: flakyFetch })
    const snap = await offline.load({ force: true })
    assert.equal(snap.offline, true, 'with no source reachable the snapshot is honestly offline')
    assert.equal(snap.entries.some(e => e.id === 'mcp:remote-only'), false,
      'the offline snapshot only holds bundled entries')
    assert.equal(readFileSync(cachePath, 'utf8'), goodCache,
      'the offline snapshot never overwrote the last good remote catalog')

    // And a subsequent offline restart still hydrates the remote entries from disk.
    const restarted = createCatalogManager({ cachePath, fetchImpl: flakyFetch })
    const hydrated = await restarted.hydrate()
    assert.equal(hydrated.entries.some(e => e.id === 'mcp:remote-only'), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('streamable-http MCP mounts never spawn the login-shell probe; stdio mounts do', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-httpnoprobe-'))
  try {
    const ctx = fakeContext({ services: { loader: { async import() { return { apply() {} } } } } })
    let route
    const register = ctx.connection.fetch.register
    ctx.connection.fetch.register = (options) => {
      route = options
      return register(options)
    }
    const probeCalls = []
    const rt = createRuntime(ctx, {
      home,
      pluginFetch: async () => { throw new Error('offline in test') },
      mcpCommandProbe: () => true,
      mcpLoginShellProbe: async (file, args) => {
        probeCalls.push(file)
        if (args.includes('prefix')) return undefined
        return `${LOGIN_PATH_START}\n/opt/probe/bin\n${LOGIN_PATH_END}\n`
      },
    })
    const mountedConfigs = []
    ctx.plugin = (_plugin, cfg) => {
      mountedConfigs.push(cfg)
      return { async await() {}, async dispose() {} }
    }
    await rt.load()
    const call = (endpoint, payload) => route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    })).then(r => r.json())

    const saved = await call('plugins-custom-save', {
      kind: 'mcp',
      name: 'Remote MCP',
      transport: 'streamable-http',
      url: 'https://remote-mcp.example.com/mcp',
    })
    assert.equal(saved.ok, true)
    await call('plugins-retry', {})
    assert.equal(mountedConfigs.some(c => c.transport === 'streamable-http'), true, 'the remote MCP mounted')
    assert.deepEqual(probeCalls, [], 'streamable-http resolution never touches the login-shell probe')

    const savedStdio = await call('plugins-custom-save', {
      kind: 'mcp',
      name: 'Stdio MCP',
      transport: 'stdio',
      packageSpec: 'probe-mcp@1.0.0',
      args: [],
    })
    assert.equal(savedStdio.ok, true)
    await call('plugins-retry', {})
    assert.ok(probeCalls.length >= 1, 'stdio resolution drives the login-shell probe lazily')
    await ctx.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

// --- 4. Review round 2 regressions ---

test('PATH parsing strips only protocol newlines and preserves directory whitespace', () => {
  const spaced = `/opt/space bin ${delimiter}/opt/trailing-space `
  const parsed = parseLoginPathOutput(`${LOGIN_PATH_START}\n${spaced}\n${LOGIN_PATH_END}`)
  assert.deepEqual(parsed, ['/opt/space bin ', '/opt/trailing-space '],
    'spaces inside or at the end of a real directory name survive; only protocol CR/LF is stripped')
})

test('npm prefix -g output must be one absolute PATH-safe directory', async () => {
  const fakeNpm = mkdtempSync(join(tmpdir(), 'ds-bot-npmvalidate-'))
  try {
    writeFileSync(join(fakeNpm, 'npm'), '#!/bin/sh\n')
    const runWithPrefix = async (prefix) => refreshUserPathDirs({
      env: { PATH: fakeNpm },
      platform: 'linux',
      probe: async (_file, args) => {
        if (args.includes('prefix')) return `noise\n${prefix}\n`
        return `${LOGIN_PATH_START}\n/opt/login/bin\n${LOGIN_PATH_END}\n`
      },
    })
    for (const bad of ['relative/prefix', '/opt/one:/opt/two', '/opt/control\rbad']) {
      const dirs = await runWithPrefix(bad)
      assert.equal(dirs.some(dir => dir.includes('relative') || dir.includes('/opt/one') || dir.includes('control')),
        false, `invalid npm prefix is ignored: ${JSON.stringify(bad)}`)
    }
    const valid = '/opt/npm prefix '
    const dirs = await runWithPrefix(valid)
    assert.ok(dirs.includes(join(valid, 'bin')), 'an absolute prefix with valid whitespace is preserved verbatim')
  } finally {
    rmSync(fakeNpm, { recursive: true, force: true })
  }
})

test('childPathEntry computes default extra dirs without a parameter TDZ failure', () => {
  const entry = childPathEntry({ PATH: '/usr/bin' })
  assert.equal(entry.key, 'PATH')
  assert.equal(entry.value.split(delimiter)[0], '/usr/bin')
})

test('userPathDirs uses the newest installed nvm Node only when the login shell has none', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-nvm-'))
  try {
    const home = join(root, 'home')
    for (const version of ['v20.9.0', 'v22.11.0']) {
      mkdirSync(join(home, '.nvm', 'versions', 'node', version, 'bin'), { recursive: true })
      writeFileSync(join(home, '.nvm', 'versions', 'node', version, 'bin', 'node'), '')
    }
    const missingLogin = join(root, 'login-without-node')
    mkdirSync(missingLogin)
    const execPath = join(root, 'Electron')
    const dirs = userPathDirs({ loginDirs: [missingLogin], home, execPath, env: {}, platform: 'linux' })
    assert.ok(dirs.includes(join(home, '.nvm', 'versions', 'node', 'v22.11.0', 'bin')),
      'the newest installed nvm Node bin is a POSIX fallback')
    assert.equal(dirs.includes(join(home, '.nvm', 'versions', 'node', 'v20.9.0', 'bin')), false,
      'older nvm installations do not shadow the newest one')

    const loginWithNode = join(root, 'login-with-node')
    mkdirSync(loginWithNode)
    writeFileSync(join(loginWithNode, 'node'), '')
    const withLoginNode = userPathDirs({ loginDirs: [loginWithNode], home, execPath, env: {}, platform: 'linux' })
    assert.equal(withLoginNode.includes(join(home, '.nvm', 'versions', 'node', 'v22.11.0', 'bin')), false,
      'an nvm fallback is not needed when the login shell already resolves node')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('packaged runtime Node is a PATH fallback and a real env-node shim executes with sparse PATH', () => {
  if (process.platform === 'win32') return
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-shimpath-'))
  try {
    const runtime = join(root, 'runtime')
    const nodeBin = join(runtime, 'primary-runtime', 'dependencies', 'node', 'bin')
    mkdirSync(nodeBin, { recursive: true })
    symlinkSync(process.execPath, join(nodeBin, 'node'))
    const home = join(root, 'home')
    mkdirSync(home)
    const fakeElectron = join(root, 'DS Bot.app', 'Contents', 'MacOS', 'DS Bot')
    const dirs = userPathDirs({
      loginDirs: [],
      env: { PATH: '/usr/bin:/bin', DS_BOT_RUNTIME_DIR: runtime },
      execPath: fakeElectron,
      home,
    })
    assert.ok(dirs.includes(nodeBin), 'the packaged primary-runtime Node bin is exposed as a fallback')

    const shim = join(root, 'shim')
    writeFileSync(shim, '#!/usr/bin/env node\nprocess.stdout.write("env-node-shim-ok")\n')
    chmodSync(shim, 0o755)
    const childPath = buildChildPath('/usr/bin:/bin', { extraDirs: dirs, delim: delimiter })
    const result = spawnSync(shim, [], { env: { PATH: childPath }, encoding: 'utf8' })
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'env-node-shim-ok')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('standalone Node hints reject the packaged Electron app executable', () => {
  const electron = '/Applications/DS Bot.app/Contents/MacOS/DS Bot'
  const dirs = userPathDirs({
    loginDirs: [],
    platform: 'darwin',
    env: { DS_BOT_OFFICE_NODE: electron },
    exists: (file) => file === electron,
    execPath: electron,
    home: '/nonexistent-home',
  })
  assert.equal(dirs.includes('/Applications/DS Bot.app/Contents/MacOS'), false,
    'the Electron shell executable is never treated as Node')
})

test('Windows bundled package manager outranks npx.cmd discovered on the augmented PATH', () => {
  const probes = []
  const resolved = resolveMcpPresetCommand(
    { transport: 'stdio', packageSpec: 'x@1.0.0', args: [] },
    {
      env: { Path: 'C:\\Windows' },
      platform: 'win32',
      extraPathDirs: ['C:\\Users\\x\\bin'],
      probe: (bin) => {
        probes.push(bin)
        return bin === 'C:\\runner.exe' || bin === 'npx.cmd'
      },
      packageManager: { command: 'C:\\runner.exe', args: ['--expose-internals', 'C:\\pnpm.cjs'], env: { ELECTRON_RUN_AS_NODE: '1' } },
    },
  )
  assert.equal(resolved.command, 'C:\\runner.exe', 'the directly executable bundled runner wins')
  assert.deepEqual(resolved.args.slice(0, 3), ['--expose-internals', 'C:\\pnpm.cjs', 'dlx'])
  assert.equal(probes.includes('npx.cmd'), false, 'npx.cmd is not even probed once the bundled runner resolves')
})

test('the resolved env cannot be shadowed by the MCP SDK default uppercase PATH', () => {
  const resolved = resolveMcpPresetCommand(
    { transport: 'stdio', command: 'C:\\tools\\server.exe', args: [] },
    { env: { Path: 'C:\\Windows' }, platform: 'win32', extraPathDirs: ['C:\\Extras'] },
  )
  assert.deepEqual(Object.keys(resolved.env).filter(k => k.toUpperCase() === 'PATH'), ['PATH'])
  const sdkMerged = { PATH: 'C:\\SparseDefault', ...resolved.env }
  assert.equal(sdkMerged.PATH, 'C:\\Windows;C:\\Extras',
    'because the explicit key is uppercase too, the SDK merge cannot keep the sparse default')
  assert.equal(Object.hasOwn(sdkMerged, 'Path'), false)
})

test('a window that becomes read-only mid-write aborts before replacing the cache', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-midwrite-ro-'))
  try {
    const cachePath = join(home, 'plugin-catalog-cache.json')
    let calls = 0
    const manager = createCatalogManager({
      cachePath,
      writable: () => {
        calls += 1
        return calls === 1
      },
      fetchImpl: async () => new Response(registryDoc([{ id: 'mcp:x', name: 'X', kind: 'mcp', install: { mcp: { transport: 'stdio', packageSpec: 'x@1.0.0' } } }]), { status: 200 }),
    })
    const snap = await manager.load({ force: true })
    assert.ok(snap.entries.some(e => e.id === 'mcp:x'), 'the in-memory load still succeeds')
    assert.equal(existsSync(cachePath), false, 'the read-only window never commits the shared cache')
    assert.equal(readdirSync(home).filter(name => name.endsWith('.tmp')).length, 0, 'the aborted temp file is removed')
    assert.ok(calls >= 2, 'writability is checked again at the commit boundary')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a partially failed remote refresh never overwrites the last complete disk cache', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-partialcat-'))
  try {
    const cachePath = join(home, 'plugin-catalog-cache.json')
    const custom = { id: 'custom', name: 'Custom', url: 'https://custom.example.com/catalog.json', enabled: true }
    const entry = { id: 'mcp:complete', name: 'Complete', kind: 'mcp', install: { mcp: { transport: 'stdio', packageSpec: 'complete@1.0.0' } } }
    let failCustom = false
    let failOfficial = false
    const fetchImpl = async (url) => {
      if (String(url).includes('custom.example.com')) {
        if (failCustom) throw new Error('custom source down')
        return new Response(registryDoc([]), { status: 200 })
      }
      if (failOfficial) throw new Error('official source down')
      return new Response(registryDoc([entry]), { status: 200 })
    }
    const manager = createCatalogManager({ cachePath, fetchImpl })
    const first = await manager.load({ sources: [custom], force: true })
    assert.equal(first.errors.length, 0)
    const completeCache = readFileSync(cachePath, 'utf8')
    assert.ok(completeCache.includes('mcp:complete'))

    failCustom = true
    const partialCustom = await manager.load({ sources: [custom], force: true })
    assert.equal(partialCustom.errors.length, 1)
    assert.equal(partialCustom.offline, false, 'the official source still succeeded')
    assert.equal(readFileSync(cachePath, 'utf8'), completeCache,
      'a custom-source failure must not replace the complete cache with a partial catalog')

    failCustom = false
    failOfficial = true
    const partialOfficial = await manager.load({ sources: [custom], force: true })
    assert.equal(partialOfficial.errors.length, 1)
    assert.equal(partialOfficial.offline, false, 'the custom source still succeeded')
    assert.equal(readFileSync(cachePath, 'utf8'), completeCache,
      'an official-source failure must not replace the complete cache with a partial catalog')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
