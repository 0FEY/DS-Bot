import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
function findAll(nodes, match) {
  if (Array.isArray(nodes)) return nodes.flatMap(node => findAll(node, match))
  if (!nodes || typeof nodes !== 'object' || nodes.props.hidden) return []
  return [...(match(nodes) ? [nodes] : []), ...findAll(nodes.children, match)]
}

test('detected agents and profiles auto-fetch clean quota bars, skip signed-out rows, and keep last good on error', async () => {
  const code = await loadClientBundle("export { LocalAgentsPage } from './src/client/local-agents-page.js'")
  const harness = makeStatefulReact()
  const module = { exports: {} }
  const requests = []
  const resolvers = new Map()
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })
  runInNewContext(code, {
    module, exports: module.exports, btoa,
    require: name => name === 'react' ? harness.React : {},
    fetch: async (_url, init) => {
      const request = JSON.parse(init.body)
      requests.push(request)
      if (request.endpoint === 'local-agents' || request.endpoint === 'local-agent-refresh') {
        return ok({
          detected: [
            { route: 'local-antigravity', name: 'Antigravity', signedIn: true, supportsQuota: true },
            { route: 'local-codex-cli', name: 'Codex CLI', signedIn: false, supportsQuota: true },
            { route: 'local-goose', name: 'Goose', signedIn: null, supportsQuota: false },
          ],
          profiles: [
            { route: 'local-codex-cli@work', baseRoute: 'local-codex-cli', id: 'work', name: 'Work', displayName: 'Codex CLI (Work)', available: true, signedIn: true, supportsQuota: true },
          ],
          custom: [],
        })
      }
      return new Promise(resolve => {
        const list = resolvers.get(request.payload.route) ?? []
        list.push(result => resolve(ok(result)))
        resolvers.set(request.payload.route, list)
      })
    },
  })
  const draw = () => harness.render(harness.React.createElement(module.exports.LocalAgentsPage, { run: promise => promise }))
  const answer = (route, result) => {
    const fn = resolvers.get(route)?.shift()
    assert.ok(fn, `expected pending quota call for ${route}`)
    fn(result)
  }
  const hasText = (tree, label) => findAll(tree, node => text(node) === label).length > 0
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const quotaCalls = () => requests.filter(request => request.endpoint === 'local-agent-quota').map(request => request.payload)

  draw()
  await settle()
  let tree = draw()
  await settle()
  tree = draw()

  // Auto-fetched only signed-in quota-capable routes (base + profile), never signed-out Codex or unsupported Goose.
  assert.deepEqual(quotaCalls().map(c => c.route).sort(), ['local-antigravity', 'local-codex-cli@work'])
  assert.equal(findAll(tree, node => node.type === 'button' && text(node) === 'View quota').length, 0)
  assert.ok(hasText(tree, 'Checking quota…'))

  const now = Date.now()
  const resetAt = now + (3 * 60 + 20) * 60_000
  answer('local-antigravity', {
    status: 'ok',
    fetchedAt: now,
    groups: [
      {
        label: 'Gemini Models',
        description: 'Gemini family',
        windows: [
          { window: '5h', remainingFraction: 0.84, resetAt, disabled: false },
          { window: 'weekly', remainingFraction: 0, resetAt: null, disabled: false },
        ],
      },
      {
        label: 'Claude and GPT models',
        description: null,
        windows: [
          { window: '5h', remainingFraction: null, resetAt: null, disabled: true },
        ],
      },
    ],
  })
  answer('local-codex-cli@work', {
    status: 'ok',
    fetchedAt: now,
    planType: 'team',
    groups: [{
      label: null,
      description: null,
      windows: [{ window: '5h', remainingFraction: 0.72, resetAt, disabled: false }],
    }],
  })
  await settle()
  tree = draw()

  const bars = findAll(tree, node => node.props.role === 'progressbar')
  assert.equal(bars.length, 4)
  assert.ok(hasText(tree, 'Gemini Models'))
  assert.ok(hasText(tree, '84%'))
  assert.ok(hasText(tree, '0%'))
  assert.ok(hasText(tree, 'Paused'))
  assert.ok(hasText(tree, 'Team'))
  assert.ok(hasText(tree, '72%'))

  // Refreshing a single route keeps last good bars visible if the refresh returns stale.
  const refreshBtns = findAll(tree, node => node.type === 'button' && node.props['aria-label'] === 'Refresh quota')
  assert.equal(refreshBtns.length, 2)
  refreshBtns[0].props.onClick()
  await settle()
  answer('local-antigravity', {
    status: 'ok',
    fetchedAt: now,
    stale: true,
    staleError: 'timeout',
    groups: [{ label: 'Gemini Models', description: null, windows: [{ window: '5h', remainingFraction: 0.84, resetAt, disabled: false }] }],
  })
  await settle()
  tree = draw()
  assert.ok(hasText(tree, 'Cached'))
  assert.ok(hasText(tree, '84%'))
})

test('UsageQuotasCard auto-loads quotas and stays hidden when no eligible local agents exist', async () => {
  const code = await loadClientBundle("export { UsageQuotasCard } from './src/client/quota-strip.js'")
  const ok = value => ({ ok: true, json: async () => ({ ok: true, value }) })

  // Empty case: renders nothing.
  {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    runInNewContext(code, {
      module: mod, exports: mod.exports, btoa,
      require: name => name === 'react' ? harness.React : {},
      fetch: async () => ok({ detected: [], profiles: [], custom: [] }),
    })
    const draw = () => harness.render(harness.React.createElement(mod.exports.UsageQuotasCard))
    draw()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(draw(), null)
  }

  // Populated case: renders compact Quotas card automatically.
  {
    const harness = makeStatefulReact()
    const mod = { exports: {} }
    runInNewContext(code, {
      module: mod, exports: mod.exports, btoa,
      require: name => name === 'react' ? harness.React : {},
      fetch: async (_url, init) => {
        const req = JSON.parse(init.body)
        if (req.endpoint === 'local-agents') {
          return ok({ detected: [{ route: 'local-codex-cli', name: 'Codex CLI', signedIn: true, supportsQuota: true }], profiles: [], custom: [] })
        }
        return ok({ status: 'ok', fetchedAt: Date.now(), groups: [{ label: null, description: null, windows: [{ window: '5h', remainingFraction: 0.9, resetAt: null, disabled: false }] }] })
      },
    })
    const draw = () => harness.render(harness.React.createElement(mod.exports.UsageQuotasCard))
    draw()
    await new Promise(resolve => setImmediate(resolve))
    draw()
    await new Promise(resolve => setImmediate(resolve))
    const tree = draw()
    assert.ok(findAll(tree, node => text(node) === 'Quotas').length > 0)
    assert.ok(findAll(tree, node => text(node) === '90%').length > 0)
  }
})
