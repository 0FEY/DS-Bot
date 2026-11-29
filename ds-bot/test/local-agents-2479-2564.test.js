import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AcpEngine, modelsFromProbe } from '../src/host/local-agents/acp.js'
import { probeSignIn } from '../src/host/local-agents/discover.js'
import { ENGINES } from '../src/host/local-agents/engines.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const FIXTURE_OPENCODE = fileURLToPath(new URL('./fixtures/fake-opencode-acp.mjs', import.meta.url))
const ROUTE = 'local-acp-opencodefake'

function makeOpencodeAdapter({ args = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-opencode-probe-'))
  return new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [{ id: 'opencodefake', name: 'OpenCode Fake', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => new AcpEngine(route, {
      ...spec,
      command: process.execPath,
      args: [FIXTURE_OPENCODE, ...args],
    }, { findExecutable: path => path }),
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    cwdFor: async () => dir,
    probeCwd: () => dir,
    toolsFor: () => [],
  })
}

test('Antigravity reads its file-backed ACP token on Windows, Linux, and file-backed macOS setups (#2479)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-2479-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const tokenFile = join(home, '.gemini', 'antigravity-acp', 'acp_token.json')
  mkdirSync(dirname(tokenFile), { recursive: true })
  writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'rt-antigravity', access_token: 'at-antigravity' }))

  const keychainMiss = (_file, _args, options) => spawn(process.execPath, ['-e', 'process.exit(44)'], options)
  const keychainHit = (_file, _args, options) => spawn(process.execPath, ['-e', 'process.exit(0)'], options)
  const { signedIn } = ENGINES['local-antigravity']
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'win32', spawnKeychain: keychainMiss }), true)
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'linux', spawnKeychain: keychainMiss }), true)
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'darwin', spawnKeychain: keychainMiss }), true)
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'darwin', spawnKeychain: keychainHit }), true)

  writeFileSync(tokenFile, JSON.stringify({ access_token: 'at-only' }))
  assert.equal(await probeSignIn('/bench/bin/agy', signedIn, { home, platform: 'win32', spawnKeychain: keychainMiss }), null)
})

test('an OpenCode-shaped cold probe discovers thought levels hidden behind the default model (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter()
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})


test("a cold probe does not flatten the default model's thought options onto every model (#2564)", async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--default-thoughts'] })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.deepEqual(byId['opencode/big-pickle']?.reasoning?.efforts?.map(effort => effort.id), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default'])
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test('cold-probe thought-level evidence is preserved in the engine catalog and live config evidence merges into it (#2564)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-engine-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  const probed = await engine.listModels({ cwd, mcp: undefined })
  assert.deepEqual(probed.find(model => model.id === 'opencode-go/deepseek-v4.1-flash')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])

  const remembered = modelsFromProbe({ configOptions: engine.listed.configOptions, models: { availableModels: engine.listed.models } })
  const rememberedById = Object.fromEntries(remembered.map(model => [model.id, model]))
  assert.deepEqual(rememberedById['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(rememberedById['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(rememberedById['opencode-go/no-thinking']?.reasoning, undefined)

  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'opencode-go/deepseek-v4.1-flash', options: [{ value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }, { value: 'max', name: 'max' }] },
      { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] },
    ],
  })
  const afterLiveEvidence = modelsFromProbe({ configOptions: engine.listed.configOptions, models: { availableModels: engine.listed.models } })
  assert.deepEqual(afterLiveEvidence.find(model => model.id === 'opencode-go/deepseek-v4.1-flash')?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
})
