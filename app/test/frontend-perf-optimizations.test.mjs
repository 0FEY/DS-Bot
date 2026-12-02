// Regression tests for the frontend performance optimization pass:
// 1. Immutable Cache-Control + stat-validated memory cache for Vite hashed assets in app/engine/index.js
// 2. Eager first-load bundle size/request budgets and lazy chunk separation in ui/dist
// 3. Structural sharing in indexRoster() & deepEqual() in ds-bot/src/client/sources.js
// 4. Cached Intl.DateTimeFormat helpers in ds-bot/src/client/text.js
// 5. Boot state + opening DM session prefetch handoff in app/ui/src/boot-prefetch.js
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createUiResource } from '../engine/index.js'
import { deepEqual, indexRoster } from '../../ds-bot/src/client/sources.js'
import { clockLabel, clockTime, messageClock, relativeShort } from '../../ds-bot/src/client/text.js'
import { claimPrefetchedSessionFollow, consumeInitialStatePrefetch } from '../ui/src/boot-prefetch.js'

const distDir = fileURLToPath(new URL('../ui/dist', import.meta.url))

test('createUiResource serves hashed Vite assets with immutable caching and invalidates memory cache on file change', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-engine-cache-'))
  try {
    mkdirSync(join(dir, 'assets'), { recursive: true })
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>')
    const hashedFile = join(dir, 'assets', 'index-AbCd1234.js')
    const unhashedFile = join(dir, 'assets', 'app.js')
    writeFileSync(hashedFile, 'console.log("v1")')
    writeFileSync(unhashedFile, 'console.log("plain")')

    const serve = createUiResource({ distDir: dir, authorizeIndex: () => undefined })
    const r1 = await serve(new Request('http://127.0.0.1/assets/index-AbCd1234.js'), { principal: { kind: 'owner' } })
    assert.equal(r1.status, 200)
    assert.equal(r1.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    const etag1 = r1.headers.get('etag')
    assert.ok(etag1)
    assert.equal(await r1.text(), 'console.log("v1")')

    // Conditional 304 on matching ETag
    const r304 = await serve(
      new Request('http://127.0.0.1/assets/index-AbCd1234.js', { headers: { 'if-none-match': etag1 } }),
      { principal: { kind: 'owner' } },
    )
    assert.equal(r304.status, 304)
    assert.equal(r304.headers.get('cache-control'), 'public, max-age=31536000, immutable')

    // Unhashed assets keep no-cache
    const rPlain = await serve(new Request('http://127.0.0.1/assets/app.js'), { principal: { kind: 'owner' } })
    assert.equal(rPlain.status, 200)
    assert.equal(rPlain.headers.get('cache-control'), 'no-cache')

    // Modifying file on disk invalidates the cached buffer immediately via lstat stamp
    writeFileSync(hashedFile, 'console.log("v2-updated-content")')
    const r2 = await serve(new Request('http://127.0.0.1/assets/index-AbCd1234.js'), { principal: { kind: 'owner' } })
    assert.equal(r2.status, 200)
    assert.equal(await r2.text(), 'console.log("v2-updated-content")')
    assert.notEqual(r2.headers.get('etag'), etag1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('built ui/dist stays within eager JS budget, extracts ds-bot CSS into static stylesheet, and splits optional lazy chunks', () => {
  const html = readFileSync(join(distDir, 'index.html'), 'utf8')
  const assetRefs = [...html.matchAll(/(?:src|href)="\.\/assets\/([^"]+)"/g)].map(m => m[1])
  const eagerJs = assetRefs.filter(name => name.endsWith('.js'))
  const eagerCss = assetRefs.filter(name => name.endsWith('.css'))

  assert.ok(eagerJs.length > 0 && eagerJs.length <= 12, `expected <= 12 eager JS files, got ${eagerJs.length}: ${eagerJs.join(', ')}`)
  assert.equal(eagerCss.length, 1, `expected 1 consolidated eager CSS file, got ${eagerCss.length}`)

  const totalEagerJsBytes = eagerJs.reduce((sum, file) => sum + statSync(join(distDir, 'assets', file)).size, 0)
  assert.ok(
    totalEagerJsBytes < 1_350_000,
    `eager JS budget regression: ${(totalEagerJsBytes / 1024).toFixed(1)} KB (must stay < 1350 KB)`,
  )

  const cssText = readFileSync(join(distDir, 'assets', eagerCss[0]), 'utf8')
  assert.match(cssText, /\.bt-leftcol/, 'build-time extracted ds-bot sidebar CSS must live in static index.css')
  assert.match(cssText, /\.bt-bubble/, 'build-time extracted ds-bot conversation CSS must live in static index.css')

  const allAssets = readdirSync(join(distDir, 'assets'))
  for (const prefix of ['settings-', 'right-panel-', 'browser-pane-', 'live-', 'model-menu-', 'secret-card-', 'connectors-', 'goal-', 'member-status-', 'widget-cell-', 'computer-', 'learning-card-', 'questions-', 'approval-dock-', 'agent-badge-', 'image-lightbox-', 'queue-dock-']) {
    assert.ok(
      allAssets.some(f => f.startsWith(prefix) && f.endsWith('.js')),
      `expected lazy chunk starting with "${prefix}" in ui/dist/assets/`,
    )
    assert.ok(
      !eagerJs.some(f => f.startsWith(prefix)),
      `lazy chunk "${prefix}" leaked into eager index.html preloads`,
    )
  }
})

test('indexRoster preserves object identity of unchanged bots, rooms, and prefs via structural sharing', () => {
  const base = indexRoster({
    revision: 1,
    bots: [
      { id: 'b1', sessionId: 's1', name: 'Alpha', parts: ['s0'], avatar: { shape: 'whale', color: 'blue' } },
      { id: 'b2', sessionId: 's2', name: 'Beta', parts: [], avatar: { shape: 'fox', color: 'amber' } },
    ],
    rooms: [
      { id: 'r1', sessionId: 'sr1', name: 'Team', members: ['b1', 'b2'], parts: [] },
    ],
    agents: [{ id: 'a1', name: 'Agent 1', sessions: ['as1'] }],
    prefs: { theme: 'deepseek', layout: 'bubble', effects: 'full' },
    ready: true,
  })

  const updated = indexRoster({
    revision: 2,
    bots: [
      { id: 'b1', sessionId: 's1', name: 'Alpha', parts: ['s0'], avatar: { shape: 'whale', color: 'blue' } },
      { id: 'b2', sessionId: 's2', name: 'Beta Renamed', parts: [], avatar: { shape: 'fox', color: 'amber' } },
    ],
    rooms: [
      { id: 'r1', sessionId: 'sr1', name: 'Team', members: ['b1', 'b2'], parts: [] },
    ],
    agents: [{ id: 'a1', name: 'Agent 1', sessions: ['as1'] }],
    prefs: { theme: 'deepseek', layout: 'bubble', effects: 'full' },
    ready: true,
  }, base)

  assert.equal(updated.bots[0], base.bots[0], 'unchanged bot b1 must retain exact object identity')
  assert.notEqual(updated.bots[1], base.bots[1], 'changed bot b2 must produce a new object')
  assert.equal(updated.rooms, base.rooms, 'unchanged rooms array must retain identity')
  assert.equal(updated.agents, base.agents, 'unchanged agents array must retain identity')
  assert.equal(updated.prefs, base.prefs, 'unchanged prefs object must retain identity')
  assert.equal(deepEqual({ a: [1, NaN], b: { c: true } }, { a: [1, NaN], b: { c: true } }), true)
  assert.equal(deepEqual({ a: 1 }, { a: 2 }), false)
})

test('cached Intl date formatters in text.js return consistent formatted strings', () => {
  const now = new Date(2026, 11, 2, 14, 30, 0).getTime()
  const sameDay = new Date(2026, 11, 2, 9, 5, 0).getTime()
  const olderDay = new Date(2025, 5, 15, 16, 45, 0).getTime()

  assert.equal(clockTime(sameDay), clockTime(sameDay))
  assert.equal(messageClock(sameDay, now), clockTime(sameDay))
  assert.ok(clockLabel(olderDay, now).includes('2025'))
  assert.ok(relativeShort(olderDay).length > 0)
})

test('boot-prefetch consumer handles empty/unmatched state safely', () => {
  assert.equal(consumeInitialStatePrefetch('en'), null)
  assert.equal(claimPrefetchedSessionFollow('s-none', { onEvent: () => {} }), null)
})
