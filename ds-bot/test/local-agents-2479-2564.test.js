import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

function makeOpencodeAdapter({ args = [], t } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-opencode-probe-'))
  t?.after(() => rmSync(dir, { recursive: true, force: true }))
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
  const adapter = makeOpencodeAdapter({ t })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})


test("a cold probe does not flatten the default model's thought options onto every model (#2564)", async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--default-thoughts'], t })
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

test('a peer that dies mid-probe settles fast instead of hanging for the probe budget (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--exit-on-set-config'], t })
  t.after(() => adapter.dispose())

  const started = Date.now()
  await adapter.probeModels(ROUTE).catch(() => [])
  assert.ok(Date.now() - started < 2_000, `probe settled in ${Date.now() - started}ms`)
})

test('disposing the adapter mid-probe settles fast instead of hanging for the probe budget (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--slow-set-config'], t })

  const started = Date.now()
  const probing = adapter.probeModels(ROUTE).catch(() => [])
  await new Promise(resolve => setTimeout(resolve, 300))
  await adapter.dispose()
  await probing
  assert.ok(Date.now() - started < 2_000, `probe settled in ${Date.now() - started}ms`)
})

test('a probe stops after one request when set_config_option is not implemented or answers bare (#2564)', async (t) => {
  for (const flag of ['--refuse-set-config', '--bare-set-config']) {
    const countFile = join(mkdtempSync(join(tmpdir(), 'dsb-probe-count-')), 'count')
    const adapter = makeOpencodeAdapter({ args: [flag, '--count-file', countFile], t })
    await adapter.probeModels(ROUTE).catch(() => [])
    await adapter.dispose()
    const requests = readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(requests.length, 1, `${flag} probe sent ${requests.length} requests`)
    rmSync(dirname(countFile), { recursive: true, force: true })
  }
})

test('an OpenCode catalog with foreign variant entries still runs the model walk (#2564)', async (t) => {
  const adapter = makeOpencodeAdapter({ args: ['--variants'], t })
  t.after(() => adapter.dispose())

  const catalog = await adapter.probeModels(ROUTE)
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test("live thought_level evidence never clobbers the CLI's own per-model efforts and never synthesizes entries on a variant catalog (#2564)", () => {
  // Grok: availableModels carry authoritative per-model reasoningEfforts.
  const grok = new AcpEngine('local-grokfake', { name: 'Grok Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  grok.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
    models: { availableModels: [{ modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } }] },
  })
  // A config_option_update-shaped remember carries no models, only config.
  grok.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }, { value: 'max', name: 'max' }] },
    ],
  })
  const small = grok.listed.models.find(entry => entry.modelId === 'fake-small')
  assert.deepEqual(small?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // Antigravity: the catalog speaks in <base>-<tier> variants; live evidence must
  // not add a synthetic bare base entry next to them.
  const agy = new AcpEngine('local-agyfake', { name: 'Agy Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  agy.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  agy.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
  })
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), false)
})

test('discoveredModels keeps per-model efforts after open and a model switch (#2564)', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-open-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  await engine.listModels({ cwd, mcp: undefined })
  const session = await engine.open('dsh-test-session', { cwd, mcp: undefined })
  await engine.setOption(session, 'model', 'opencode-go/deepseek-v4.1-flash')
  const discovered = engine.discoveredModels(session)
  const byId = Object.fromEntries(discovered.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test("a bare switch late in the probe walk still counts the default model's empty levels as variation (#2564)", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsb-opencode-barewalk-'))
  const engine = new AcpEngine(ROUTE, {
    name: 'OpenCode Fake', kind: 'acp', command: process.execPath, args: [FIXTURE_OPENCODE, '--bare-after-first'],
  }, { findExecutable: path => path })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(cwd, { recursive: true, force: true })
  })

  await engine.listModels({ cwd, mcp: undefined })

  // The live session then switches to the reasoning model: its config carries
  // thought_level, which models without their own evidence would wrongly share.
  engine.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'opencode-go/deepseek-v4.1-flash', options: MODEL_OPTIONS },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'high', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }, { value: 'max', name: 'max' }] },
      { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] },
    ],
  })
  const catalog = modelsFromProbe({ configOptions: engine.listed.configOptions, models: { availableModels: engine.listed.models } })
  const byId = Object.fromEntries(catalog.map(model => [model.id, model]))
  assert.deepEqual(byId['opencode-go/deepseek-v4.1-flash']?.reasoning?.efforts?.map(effort => effort.id), ['low', 'high', 'max'])
  // The default model (empty observed levels) and the model the walk never
  // reached (marked [] by the confirmed per-model variation) must not flatten
  // the reasoning model's tiers through the shared fallback.
  assert.equal(byId['opencode/big-pickle']?.reasoning, undefined)
  assert.equal(byId['opencode-go/no-thinking']?.reasoning, undefined)
})

test('observed or probed effort evidence never overwrites the CLI-native per-model efforts, in either merge order (#2564)', () => {
  const observed = modelId => ({ modelId, name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } })
  const native = modelId => ({ modelId, name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } })

  // A reply that omits availableModels, then probed evidence merging over the
  // cached native entry: the native list must survive.
  const nativeThenObserved = new AcpEngine('local-mergefake', { name: 'Merge Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  nativeThenObserved.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }] },
    ],
    models: { availableModels: [native('fake-small')] },
  })
  nativeThenObserved.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
    ],
    models: { availableModels: [observed('fake-small')] },
  })
  assert.deepEqual(nativeThenObserved.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // Reverse order: probed evidence first, then the CLI's own listing refreshes
  // the same entry with its native per-model list.
  const observedThenNative = new AcpEngine('local-mergefake2', { name: 'Merge Fake 2', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  observedThenNative.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
    ],
    models: { availableModels: [observed('fake-small')] },
  })
  observedThenNative.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake Small' }] },
    ],
    models: { availableModels: [native('fake-small')] },
  })
  assert.deepEqual(observedThenNative.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])
})

test('a late variant catalog prunes the synthetic observed base entry a live update added earlier (#2564)', () => {
  const agy = new AcpEngine('local-agyprune', { name: 'Agy Prune Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  // The live config update arrives before the variant catalog: the synthetic
  // bare base entry is the only evidence for the model and must be kept.
  agy.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'claude-sonnet', options: [{ value: 'claude-sonnet', name: 'Claude Sonnet' }] },
      { id: 'thought_level', category: 'thought_level', name: 'Thinking Level', currentValue: 'low', options: [{ value: 'low', name: 'low' }, { value: 'high', name: 'high' }] },
    ],
  })
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), true)

  // Once `agy models` lists the <base>-<tier> variants, the synthetic bare base
  // entry is dropped: the variants themselves carry the tiers.
  agy.remember({
    models: { availableModels: [{ modelId: 'claude-sonnet-low', name: 'Claude Sonnet Low' }, { modelId: 'claude-sonnet-high', name: 'Claude Sonnet High' }] },
  })
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet'), false)
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet-low'), true)
  assert.equal(agy.listed.models.some(entry => catalogIdOf(entry) === 'claude-sonnet-high'), true)
})

test('a complete live config snapshot without thought_level clears stale observed efforts, but never native ones (#2564)', () => {
  const completeConfig = currentValue => [
    { id: 'model', category: 'model', name: 'Model', currentValue, options: [{ value: currentValue, name: 'Fake' }] },
    { id: 'mode', category: 'mode', name: 'Mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }] },
  ]
  const observedEntry = { modelId: 'fake-small', name: 'Fake Small', _meta: { reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], reasoningEffortsObserved: true } }
  const nativeEntry = { modelId: 'fake-native', name: 'Fake Native', _meta: { reasoningEfforts: [{ id: 'low', name: 'Low' }] } }

  // Complete snapshot (model + mode, no thought_level): the observed evidence
  // is stale and clears to an explicit empty list, which still blocks sharing.
  const engine = new AcpEngine('local-clearfake', { name: 'Clear Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  engine.remember({ models: { availableModels: [observedEntry, nativeEntry] } })
  engine.remember({ configOptions: completeConfig('fake-small') })
  const cleared = engine.listed.models.find(entry => entry.modelId === 'fake-small')
  assert.deepEqual(cleared?._meta?.reasoningEfforts, [])
  assert.equal(cleared?._meta?.reasoningEffortsObserved, true)
  // The same complete snapshot for the native entry's model leaves it untouched.
  engine.remember({ configOptions: completeConfig('fake-native') })
  assert.deepEqual(engine.listed.models.find(entry => entry.modelId === 'fake-native')?._meta?.reasoningEfforts, [{ id: 'low', name: 'Low' }])

  // A partial update — model without mode — proves nothing and clears nothing.
  const partial = new AcpEngine('local-partialfake', { name: 'Partial Fake', kind: 'acp', command: 'x', args: [] }, { findExecutable: path => path })
  partial.remember({ models: { availableModels: [observedEntry] } })
  partial.remember({
    configOptions: [
      { id: 'model', category: 'model', name: 'Model', currentValue: 'fake-small', options: [{ value: 'fake-small', name: 'Fake' }] },
    ],
  })
  assert.deepEqual(partial.listed.models.find(entry => entry.modelId === 'fake-small')?._meta?.reasoningEfforts, [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }])
})

const MODEL_OPTIONS = [
  { value: 'opencode/big-pickle', name: 'Big Pickle' },
  { value: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash' },
  { value: 'opencode-go/no-thinking', name: 'No Thinking' },
]

const catalogIdOf = entry => String(entry?.modelId ?? entry?.id ?? '')
