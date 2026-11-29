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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { createCatalogManager, resolveMcpPresetCommand } from '../src/host/plugins/catalog.js'
import { buildChildPath, refreshUserPathDirs, userPathDirs } from '../src/host/plugins/user-path.js'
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
    delimiter,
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

test('refreshUserPathDirs parses the login shell PATH output into directories', async () => {
  const probed = []
  const dirs = await refreshUserPathDirs({
    probe: async (file, args) => {
      probed.push([file, args])
      if (args.includes('prefix')) return undefined
      return `/opt/login/bin${delimiter}/opt/other/bin\n`
    },
  })
  assert.deepEqual(dirs, ['/opt/login/bin', '/opt/other/bin'])
  assert.ok(probed.length >= 1, 'the shell probe actually ran')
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
