import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { reviewApproval } from '../src/host/approval-review.js'
import { fakeContext } from './fake-ctx.js'

function fakeCatalogFetch(entries = [], killEntries = []) {
  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    plugins: entries,
    ...(killEntries.length > 0 ? {
      killList: {
        schemaVersion: 1,
        issuedAt: new Date().toISOString(),
        entries: killEntries,
      },
    } : {}),
  }
  return async () => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFakePluginManager(initialBundles = [], overrides = {}) {
  const bundles = initialBundles.map(b => ({
    official: false,
    availability: 'profile',
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
    ...b,
  }))
  const calls = []
  const pm = {
    calls,
    bundles,
    async listBundles() {
      return bundles.map(b => ({ ...b }))
    },
    async installBundle(spec, opts = {}) {
      calls.push({ op: 'installBundle', spec, opts })
      if (overrides.installBundle) return overrides.installBundle(spec, opts, bundles)
      const pkgName = spec.replace(/@[^/]+$/, '')
      const version = spec.includes('@') && !spec.startsWith('@') ? spec.split('@').pop() : '1.0.0'
      const existing = bundles.find(b => b.name === pkgName)
      if (existing) {
        existing.version = version
        existing.enabled = opts.enabled !== false
      } else {
        bundles.push({
          name: pkgName,
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version,
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
      }
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: pkgName }
    },
    async setBundleEnabled(name, enabled) {
      calls.push({ op: 'setBundleEnabled', name, enabled })
      if (overrides.setBundleEnabled) return overrides.setBundleEnabled(name, enabled, bundles)
      const b = bundles.find(item => item.name === name)
      if (!b) return { changed: false, application: 'failed', error: { code: 'unknown-plugin' } }
      b.enabled = Boolean(enabled)
      return { changed: true, application: 'applied', stage: 'enable', target: name }
    },
    async removeBundle(name) {
      calls.push({ op: 'removeBundle', name })
      if (overrides.removeBundle) return overrides.removeBundle(name, bundles)
      const at = bundles.findIndex(item => item.name === name)
      if (at !== -1) bundles.splice(at, 1)
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
    async updateBundle(name, version) {
      calls.push({ op: 'updateBundle', name, version })
      if (overrides.updateBundle) return overrides.updateBundle(name, version, bundles)
      const b = bundles.find(item => item.name === name)
      if (!b) return { changed: false, result: { application: 'failed', error: { code: 'unknown-plugin' } } }
      b.version = version || '2.0.0'
      return { changed: true, result: { application: 'applied', target: name } }
    },
    async listVersions() {
      return { status: 'ok', versions: [{ version: '2.0.0', bundle: true, incompatible: false }] }
    },
  }
  return pm
}

function startEnv({
  state,
  bundles = [],
  catalog = [],
  killList = [],
  pmOverrides = {},
  withoutPm = false,
  approvalOutcome = 'allowed-once',
  withoutApproval = false,
  readOnly,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-plugin-tools-'))
  const baseState = state ?? {
    version: 1,
    mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
      agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
    },
    rooms: {},
    plugins: { slots: {}, enabled: {}, offFor: {}, custom: {}, snapshots: {}, sources: [], knownPrefixes: {}, consent: {} },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(baseState))

  const pm = withoutPm ? null : makeFakePluginManager(bundles, pmOverrides)
  const approvalRequests = []
  const approvalService = withoutApproval ? undefined : {
    async request(req) {
      approvalRequests.push(req)
      if (typeof approvalOutcome === 'function') return approvalOutcome(req)
      return approvalOutcome
    },
  }
  const services = {
    ...(pm ? { pluginManager: pm } : {}),
    ...(approvalService ? { approval: approvalService } : {}),
  }
  const ctx = fakeContext({ services })
  if (withoutApproval) {
    const origGet = ctx.get.bind(ctx)
    ctx.get = key => (key === 'approval' ? undefined : origGet(key))
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: fakeCatalogFetch(catalog, killList),
  })
  if (readOnly) rt.readOnly = () => readOnly
  // Wire action approval through the fake approval service directly so unit tests
  // inspect both the request payload and the explicit evidence object.
  const recordedEvidence = []
  if (!withoutApproval) {
    rt.requestActionApproval = async (req, evidence) => {
      recordedEvidence.push(evidence)
      return approvalService.request(req)
    }
  }

  const toolOf = name => rt.teamTools.find(t => t.name === name)
  const execFor = (botId, sessionId) => {
    const sid = sessionId ?? baseState.bots[botId]?.sessionId ?? `sess-${botId}`
    return {
      name: 'manage_plugin',
      callId: 'call-1',
      agent: { id: sid, session: { id: sid } },
      signal: new AbortController().signal,
    }
  }
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, pm, toolOf, execFor, approvalRequests, recordedEvidence, stop, home }
}

test('list_plugins lists installed plugins, browser slot, and catalog entries without approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
    ],
    catalog: [
      {
        id: 'dsh:acme-notes',
        name: 'Acme Notes',
        description: 'Note taking plugin',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'acme-notes@1.2.0', packageName: 'acme-notes' },
      },
    ],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const listTool = env.toolOf('list_plugins')
  assert.ok(listTool, 'list_plugins is registered on rt.teamTools')

  const installedOut = await listTool.execute({ filter: 'installed' }, env.execFor('agy1'))
  assert.match(installedOut, /Plugin manager: available/)
  assert.match(installedOut, /dsh:dsh-ego-browser/)
  assert.match(installedOut, /removable/)
  assert.equal(env.approvalRequests.length, 0, 'listing requires no approval')

  const catalogOut = await listTool.execute({ filter: 'catalog', query: 'notes' }, env.execFor('agy1'))
  assert.match(catalogOut, /dsh:acme-notes/)
  assert.match(catalogOut, /not installed/)
  assert.doesNotMatch(catalogOut, /- dsh:dsh-ego-browser/)
})

test('manage_plugin removes dsh-ego-browser by bare package name, resets browser slot, and requires approval', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
    ],
    state: {
      version: 1,
      mainBotIds: ['chief'],
      bots: {
        chief: { id: 'chief', name: 'Chief', sessionId: 'sess-chief', createdAt: 1 },
        agy1: { id: 'agy1', name: 'agy1', sessionId: 'sess-agy1', createdAt: 2 },
      },
      rooms: {},
      plugins: {
        slots: { browser: 'dsh:dsh-ego-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const manageTool = env.toolOf('manage_plugin')
  assert.ok(manageTool, 'manage_plugin is registered on rt.teamTools')

  // Pass bare package name without "dsh:" prefix — should still resolve cleanly.
  const out = await manageTool.execute({ action: 'remove', id: 'dsh-ego-browser' }, env.execFor('agy1'))
  assert.match(out, /Removed .*dsh:dsh-ego-browser/)
  assert.match(out, /"browser" slot is now builtin:readonly/)
  assert.equal(env.pm.calls.some(c => c.op === 'removeBundle' && c.name === 'dsh-ego-browser'), true)
  assert.equal(env.rt.state.plugins.slots.browser, 'builtin:readonly')
  assert.equal(env.approvalRequests.length, 1)
  assert.equal(env.recordedEvidence[0].kind, 'plugin')
  assert.equal(env.recordedEvidence[0].persistent, true)
  assert.equal(env.recordedEvidence[0].action, 'remove')
  assert.match(env.approvalRequests[0].displayReason.zh, /卸载插件/)
})

test('manage_plugin reports restart-required cleanly when removeBundle needs restart', async (t) => {
  const env = startEnv({
    bundles: [
      { name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true },
    ],
    pmOverrides: {
      removeBundle: (name, bundles) => {
        const at = bundles.findIndex(b => b.name === name)
        if (at !== -1) bundles.splice(at, 1)
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'remove', target: name }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const out = await env.toolOf('manage_plugin').execute(
    { action: 'remove', id: 'dsh:dsh-ego-browser' },
    env.execFor('agy1'),
  )
  assert.match(out, /Removed .*dsh:dsh-ego-browser/)
  assert.match(out, /Restart DS Bot to finish unloading it \(no-hmr\)/)
})

test('manage_plugin installs catalog DSH plugin, surfaces pendingBuilds, and succeeds with approvedBuilds', async (t) => {
  let requireBuildApproval = true
  const env = startEnv({
    catalog: [
      {
        id: 'dsh:acme-native',
        name: 'Acme Native',
        description: 'Plugin with native build step',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'acme-native@1.0.0', packageName: 'acme-native' },
      },
    ],
    pmOverrides: {
      installBundle: (spec, opts, bundles) => {
        if (requireBuildApproval && !(opts.approvedBuilds ?? []).includes('acme-native')) {
          return {
            changed: false,
            application: 'failed',
            error: { code: 'operation-error', diagnostic: 'build scripts blocked' },
            pendingBuilds: ['acme-native'],
          }
        }
        bundles.push({
          name: 'acme-native',
          official: false,
          availability: 'profile',
          installed: true,
          optional: false,
          version: '1.0.0',
          enabled: opts.enabled !== false,
          removable: true,
          updatable: true,
          rows: [],
          overrides: [],
        })
        return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: 'acme-native' }
      },
    },
  })
  t.after(env.stop)
  await env.rt.load()

  const manageTool = env.toolOf('manage_plugin')
  const first = await manageTool.execute({ action: 'install', id: 'dsh:acme-native' }, env.execFor('chief'))
  assert.match(first, /pendingBuilds|build-script approval/)
  assert.match(first, /acme-native/)

  requireBuildApproval = false
  const second = await manageTool.execute(
    { action: 'install', id: 'dsh:acme-native', approvedBuilds: ['acme-native'] },
    env.execFor('chief'),
  )
  assert.match(second, /Installed .*dsh:acme-native/)
  assert.deepEqual(env.recordedEvidence[1].approvedBuilds, ['acme-native'])
})

test('manage_plugin refuses killed plugin BEFORE asking for user approval', async (t) => {
  const env = startEnv({
    catalog: [
      {
        id: 'dsh:bad-plugin',
        name: 'Bad Plugin',
        category: 'tools',
        kind: 'dsh',
        install: { spec: 'bad-plugin@1.0.0', packageName: 'bad-plugin' },
      },
    ],
    killList: [
      { id: 'dsh:bad-plugin', reason: 'Malicious release' },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  const out = await env.toolOf('manage_plugin').execute(
    { action: 'install', id: 'dsh:bad-plugin' },
    env.execFor('chief'),
  )
  assert.match(out, /kill list|Malicious release/i)
  assert.equal(env.approvalRequests.length, 0, 'killed plugin must fail before bothering the user')
  assert.equal(env.pm.calls.length, 0)
})

test('manage_plugin fails closed when user rejects, cancels, or approval service is absent', async (t) => {
  const rejected = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true }],
    approvalOutcome: 'rejected',
  })
  t.after(rejected.stop)
  await rejected.rt.load()

  const rejOut = await rejected.toolOf('manage_plugin').execute(
    { action: 'remove', id: 'dsh:dsh-ego-browser' },
    rejected.execFor('agy1'),
  )
  assert.match(rejOut, /did not approve/)
  assert.equal(rejected.pm.calls.length, 0)

  const noApproval = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true }],
    withoutApproval: true,
  })
  t.after(noApproval.stop)
  await noApproval.rt.load()

  const noOut = await noApproval.toolOf('manage_plugin').execute(
    { action: 'remove', id: 'dsh:dsh-ego-browser' },
    noApproval.execFor('agy1'),
  )
  assert.match(noOut, /needs the user's approval/)
  assert.equal(noApproval.pm.calls.length, 0)
})

test('manage_plugin refuses builtin removal, non-removable bundle, read-only host, and background tasks before approval', async (t) => {
  const env = startEnv({
    bundles: [{ name: 'locked-bundle', version: '1.0.0', enabled: true, removable: false }],
  })
  t.after(env.stop)
  await env.rt.load()

  const manageTool = env.toolOf('manage_plugin')
  const builtinOut = await manageTool.execute({ action: 'remove', id: 'builtin:readonly' }, env.execFor('chief'))
  assert.match(builtinOut, /built-in plugin and cannot be removed/)

  const lockedOut = await manageTool.execute({ action: 'remove', id: 'dsh:locked-bundle' }, env.execFor('chief'))
  assert.match(lockedOut, /cannot be removed/)

  env.rt.taskOwners.set('task-sess', { botId: 'chief', taskId: 't1' })
  env.rt.chatOwners.set('task-sess', 'chief')
  const taskOut = await manageTool.execute({ action: 'disable', id: 'dsh:locked-bundle' }, env.execFor('chief', 'task-sess'))
  assert.match(taskOut, /Background tasks cannot/)

  assert.equal(env.approvalRequests.length, 0, 'all pre-checks fail without opening an approval card')

  const roEnv = startEnv({
    bundles: [{ name: 'dsh-ego-browser', version: '0.5.1', enabled: true, removable: true }],
    readOnly: 'Another DS Bot window is open.',
  })
  t.after(roEnv.stop)
  await roEnv.rt.load()
  const roOut = await roEnv.toolOf('manage_plugin').execute({ action: 'remove', id: 'dsh:dsh-ego-browser' }, roEnv.execFor('chief'))
  assert.match(roOut, /Cannot manage plugins right now/)
  assert.equal(roEnv.approvalRequests.length, 0)
})

test('manage_plugin supports enable, disable, update, set_slot, and per-Bot authority checks', async (t) => {
  const env = startEnv({
    bundles: [{ name: 'acme-helper', version: '1.0.0', enabled: true, removable: true, updatable: true }],
    catalog: [
      {
        id: 'dsh:acme-helper',
        name: 'Acme Helper',
        category: 'tools',
        kind: 'dsh',
        toolPrefixes: ['acme_'],
        install: { spec: 'acme-helper@1.0.0', packageName: 'acme-helper' },
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  const manageTool = env.toolOf('manage_plugin')

  // Worker Bot cannot toggle another Bot's per-Bot plugin setting.
  const deniedOther = await manageTool.execute(
    { action: 'set_bot_enabled', id: 'dsh:acme-helper', bot: 'Chief', enabled: false },
    env.execFor('agy1'),
  )
  assert.match(deniedOther, /Only a Main Bot/)
  assert.equal(env.approvalRequests.length, 0)

  // Worker Bot can toggle for itself (with user approval).
  const selfToggle = await manageTool.execute(
    { action: 'set_bot_enabled', id: 'dsh:acme-helper', enabled: false },
    env.execFor('agy1'),
  )
  assert.match(selfToggle, /Disabled Acme Helper .* for agy1/)
  assert.deepEqual(env.rt.state.plugins.offFor['dsh:acme-helper'], ['agy1'])

  // Main Bot can toggle for another Bot.
  const mainToggle = await manageTool.execute(
    { action: 'set_bot_enabled', id: 'dsh:acme-helper', bot: 'agy1', enabled: true },
    env.execFor('chief'),
  )
  assert.match(mainToggle, /Enabled Acme Helper .* for agy1/)
  assert.equal(env.rt.state.plugins.offFor['dsh:acme-helper'], undefined)

  // Disable, re-enable, and update DSH bundle.
  const disOut = await manageTool.execute({ action: 'disable', id: 'dsh:acme-helper' }, env.execFor('chief'))
  assert.match(disOut, /Disabled Acme Helper/)
  const enOut = await manageTool.execute({ action: 'enable', id: 'dsh:acme-helper' }, env.execFor('chief'))
  assert.match(enOut, /Enabled Acme Helper/)
  const updOut = await manageTool.execute({ action: 'update', id: 'dsh:acme-helper' }, env.execFor('chief'))
  assert.match(updOut, /Updated Acme Helper .* to v2\.0\.0/)

  // Slot switching for browser slot.
  const slotOut = await manageTool.execute({ action: 'set_slot', slot: 'browser', id: 'builtin:readonly' }, env.execFor('chief'))
  assert.match(slotOut, /Switched the "browser" slot to/)
})

test('automatic approval review always keeps plugin changes manual (policy-manual)', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  await assert.rejects(
    () => reviewApproval(env.rt, {
      request: { toolName: 'manage_plugin', reason: 'Allow agy1 to uninstall plugin dsh:dsh-ego-browser?' },
      owner: { botId: 'agy1', sessionId: 'sess-agy1', ownerSessionId: 'sess-agy1' },
      evidence: { kind: 'plugin', persistent: true, action: 'remove', target: 'dsh:dsh-ego-browser' },
      signal: new AbortController().signal,
    }),
    err => err?.code === 'policy-manual',
  )
})

test('manage_plugin installs custom DSH package by spec and installs/removes catalog MCP plugins', async (t) => {
  const env = startEnv({
    catalog: [
      {
        id: 'mcp:acme-search',
        name: 'Acme Search MCP',
        description: 'Search MCP plugin',
        category: 'tools',
        kind: 'mcp',
        install: {
          mcp: {
            transport: 'streamable-http',
            url: 'https://example.com/mcp',
          },
        },
      },
    ],
  })
  t.after(env.stop)
  await env.rt.load()

  const manageTool = env.toolOf('manage_plugin')

  // Direct DSH package spec install (not in catalog).
  const customOut = await manageTool.execute(
    { action: 'install', spec: 'custom-tool@1.2.3' },
    env.execFor('chief'),
  )
  assert.match(customOut, /Installed custom-tool \(dsh:custom-tool\)/)
  assert.equal(env.pm.calls.some(c => c.op === 'installBundle' && c.spec === 'custom-tool@1.2.3'), true)

  // Catalog MCP install then remove.
  const mcpInstall = await manageTool.execute({ action: 'install', id: 'mcp:acme-search' }, env.execFor('chief'))
  assert.match(mcpInstall, /Installed Acme Search MCP \(mcp:acme-search\)/)
  assert.equal(env.rt.state.plugins.enabled['mcp:acme-search'], true)

  const mcpRemove = await manageTool.execute({ action: 'remove', id: 'mcp:acme-search' }, env.execFor('chief'))
  assert.match(mcpRemove, /Removed Acme Search MCP \(mcp:acme-search\)/)
  assert.equal(env.rt.state.plugins.enabled['mcp:acme-search'], undefined)
})

test('manage_plugin approve_consent records consent for an installed plugin after user approval', async (t) => {
  const env = startEnv({
    bundles: [{ name: 'acme-helper', version: '1.0.0', enabled: false, removable: true, updatable: true }],
  })
  t.after(env.stop)
  await env.rt.load()

  const out = await env.toolOf('manage_plugin').execute(
    { action: 'approve_consent', id: 'dsh:acme-helper' },
    env.execFor('chief'),
  )
  assert.match(out, /Approved acme-helper \(dsh:acme-helper\)/)
  assert.ok(env.rt.state.plugins.consent['dsh:acme-helper']?.fingerprint)
  assert.equal(env.recordedEvidence[0].action, 'approve_consent')
})

test('raw DSH plugin_manager is hidden & guarded on Bot sessions while list_plugins and manage_plugin are in teamTools (bridged to local agents)', async (t) => {
  const env = startEnv()
  t.after(env.stop)
  await env.rt.load()

  assert.ok(env.rt.teamTools.some(tool => tool.name === 'list_plugins'))
  assert.ok(env.rt.teamTools.some(tool => tool.name === 'manage_plugin'))

  // Verify hideBotUnusedTools restricts raw plugin_manager on a Bot Agent scope.
  env.ctx.tools.schemas = () => [{ name: 'plugin_manager' }, { name: 'ask_user_question' }]
  const denied = []
  const fakeAgent = {
    id: 'sess-chief',
    session: { id: 'sess-chief' },
    ctx: {
      tools: {
        register: () => () => {},
        restrict: (filter) => {
          denied.push(...(filter.deny ?? []))
          return () => {}
        },
      },
      systemPrompt: { addSection: () => () => {}, addContext: () => () => {} },
    },
  }
  env.rt.hideBotUnusedTools(fakeAgent)
  assert.ok(denied.includes('plugin_manager'), `expected plugin_manager in denied tools, got ${JSON.stringify(denied)}`)

  // Verify the tools guard refuses raw DSH plugin_manager on Bot sessions.
  const guardReason = env.ctx.guards
    .map(fn => fn({ name: 'plugin_manager', agent: { id: 'sess-chief' }, arguments: { action: 'remove_bundle', target: 'dsh-ego-browser' } }))
    .find(Boolean)
  assert.match(String(guardReason ?? ''), /Use list_plugins and manage_plugin instead of plugin_manager/)
})
