// Regression tests for #2251:
//   1. Structural sharing in `indexRoster()` and `createSource` preserves unchanged
//      `bots`, `byId`, `rooms`, `roomsById`, `agents`, `agentsById`, `agentOf`, `prefs`,
//      `exchangeTurns`, `inbox`, `questions`, and unchanged section entries across
//      `state.revision` bumps (e.g. sidebar section collapse/expand).
//   2. Real React 19 `TeamSidebar` memoization: collapsing one section triggers 0
//      re-renders in sibling sections and ungrouped rows, defers unmounting collapsed
//      rows until after `SPRING_SHAPE.duration` so live store subscriptions stop burning,
//      re-expands cleanly, and avoids `useListGlide` forced reflow + WAAPI storms on fold.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { createSource, EMPTY_ROSTER, indexRoster } from '../src/client/sources.js'
import { SPRING_SHAPE } from '../src/client/motion.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(import.meta.url)
const React = require('react')
const ReactDOM = require('react-dom')
const ReactDOMClient = require('react-dom/client')
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, 'dev', 'harness'), 'package.json'))('jsdom')

function makeRawState({ revision = 1, sec1Collapsed = false, sec2Collapsed = false, botName = 'Alpha' } = {}) {
  return {
    revision,
    mainBotId: 'chief',
    mainBotIds: ['chief'],
    bots: [
      { id: 'chief', sessionId: 'chief', name: 'Chief', role: 'Lead', createdAt: 1, parts: ['chief'] },
      { id: 'u1', sessionId: 'u1', name: 'Ungrouped 1', createdAt: 2 },
      { id: 'u2', sessionId: 'u2', name: 'Ungrouped 2', createdAt: 3 },
      { id: 's1-a', sessionId: 's1-a', name: botName, sectionId: 'sec-1', createdAt: 10 },
      { id: 's1-b', sessionId: 's1-b', name: 'Beta', sectionId: 'sec-1', createdAt: 11 },
      { id: 's1-c', sessionId: 's1-c', name: 'Gamma', sectionId: 'sec-1', createdAt: 12 },
      { id: 's1-d', sessionId: 's1-d', name: 'Delta', sectionId: 'sec-1', createdAt: 13 },
      { id: 's2-a', sessionId: 's2-a', name: 'Epsilon', sectionId: 'sec-2', createdAt: 20 },
      { id: 's2-b', sessionId: 's2-b', name: 'Zeta', sectionId: 'sec-2', createdAt: 21 },
    ],
    rooms: [
      { id: 'r1', sessionId: 'r1', name: 'Design Room', members: ['chief', 's1-a'], sectionId: 'sec-2', createdAt: 30 },
    ],
    agents: [
      { id: 'agent-1', sessions: ['ag-s1'], createdAt: 40 },
    ],
    sections: [
      { id: 'sec-1', name: 'Research', collapsed: sec1Collapsed, color: 'blue' },
      { id: 'sec-2', name: 'Ops', collapsed: sec2Collapsed, color: 'green' },
    ],
    prefs: { theme: 'deepseek', layout: 'bubbles', thinking: true, enterToSend: true },
    exchangeTurns: { chief: [2], 's1-a': [] },
    questions: { 's2-a': { id: 'q1', prompt: 'ok?' } },
    inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] },
    closedCards: {},
    apiVia: {},
    imVia: {},
    api: { tokens: [{ keyId: 'k1', name: 'CLI' }] },
  }
}

test('#2251 indexRoster(next, prev) and createSource preserve unchanged references across section fold & revision bumps', () => {
  const prev = indexRoster(makeRawState({ revision: 1, sec1Collapsed: false }))
  const next = indexRoster(makeRawState({ revision: 2, sec1Collapsed: true }), prev)

  assert.notStrictEqual(next, prev, 'root roster updates when revision & section change')
  assert.strictEqual(next.revision, 2)
  assert.strictEqual(next.sections[0].collapsed, true)

  // Unchanged collections & derived indexes keep exact object identity.
  assert.strictEqual(next.bots, prev.bots, 'bots array reference preserved')
  assert.strictEqual(next.byId, prev.byId, 'byId map reference preserved')
  assert.strictEqual(next.rooms, prev.rooms, 'rooms array reference preserved')
  assert.strictEqual(next.roomsById, prev.roomsById, 'roomsById map reference preserved')
  assert.strictEqual(next.agents, prev.agents, 'agents array reference preserved')
  assert.strictEqual(next.agentsById, prev.agentsById, 'agentsById map reference preserved')
  assert.strictEqual(next.agentOf, prev.agentOf, 'agentOf map reference preserved')
  assert.strictEqual(next.prefs, prev.prefs, 'prefs reference preserved')
  assert.strictEqual(next.exchangeTurns, prev.exchangeTurns, 'exchangeTurns reference preserved')
  assert.strictEqual(next.inbox, prev.inbox, 'inbox reference preserved')
  assert.strictEqual(next.questions, prev.questions, 'questions reference preserved')
  assert.strictEqual(next.mainBotIds, prev.mainBotIds, 'mainBotIds reference preserved')
  assert.strictEqual(next.api, prev.api, 'api reference preserved')

  // Only the toggled section gets a new object; sibling sections keep exact identity.
  assert.notStrictEqual(next.sections, prev.sections)
  assert.notStrictEqual(next.sections[0], prev.sections[0])
  assert.strictEqual(next.sections[1], prev.sections[1], 'unchanged sibling section preserved')

  // When one bot changes, only that bot and bots/byId update; other bots and rooms stay shared.
  const renamed = indexRoster(makeRawState({ revision: 3, sec1Collapsed: true, botName: 'Alpha Renamed' }), next)
  assert.notStrictEqual(renamed.bots, next.bots)
  assert.notStrictEqual(renamed.byId, next.byId)
  assert.strictEqual(renamed.byId['s1-a'].name, 'Alpha Renamed')
  assert.strictEqual(renamed.byId['s1-b'], next.byId['s1-b'], 'unchanged bot object preserved')
  assert.strictEqual(renamed.rooms, next.rooms, 'rooms stay preserved when only a bot changed')
  assert.strictEqual(renamed.roomsById, next.roomsById, 'roomsById stays preserved when only a bot changed')
  assert.strictEqual(renamed.sections, next.sections, 'sections stay preserved when only a bot changed')

  // Single-arg `indexRoster(raw)` passed into `roster.set(...)` (the `pull.js` path) also shares automatically.
  const source = createSource({ ...EMPTY_ROSTER })
  source.set(indexRoster(makeRawState({ revision: 10, sec1Collapsed: false })))
  const snap1 = source.getSnapshot()
  source.set(indexRoster(makeRawState({ revision: 11, sec1Collapsed: true })))
  const snap2 = source.getSnapshot()
  assert.strictEqual(snap2.revision, 11)
  assert.strictEqual(snap2.sections[0].collapsed, true)
  assert.strictEqual(snap2.bots, snap1.bots, 'createSource auto-shares bots on single-arg indexRoster')
  assert.strictEqual(snap2.byId, snap1.byId, 'createSource auto-shares byId on single-arg indexRoster')
  assert.strictEqual(snap2.roomsById, snap1.roomsById, 'createSource auto-shares roomsById on single-arg indexRoster')
  assert.strictEqual(snap2.prefs, snap1.prefs, 'createSource auto-shares prefs on single-arg indexRoster')
  assert.strictEqual(snap2.exchangeTurns, snap1.exchangeTurns, 'createSource auto-shares exchangeTurns on single-arg indexRoster')
  assert.strictEqual(snap2.sections[1], snap1.sections[1], 'createSource auto-shares unchanged sibling sections')
})

test('#2251 TeamSidebar: collapsing a section keeps siblings memoized, unmounts collapsed rows after transition, stops live subscriptions, re-expands cleanly, and avoids glide reflow storm', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { TeamSidebar } from './src/client/sidebar.js'",
      resolveDir: PLUGIN,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  const { window } = dom
  const { document } = window
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }

  // Track offsetTop reads and animate() calls on rows/sections inside .bt-list.
  const glideOps = []
  const origOffsetTop = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetTop')
  const fakeTops = new Map()
  let readCount = 0
  let animateCount = 0
  Object.defineProperty(window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get() {
      if (this.dataset?.botId || this.dataset?.roomId || this.dataset?.agentId || this.dataset?.secId) {
        readCount += 1
        glideOps.push('read')
        const key = this.dataset.secId ? `sec:${this.dataset.secId}` : (this.dataset.botId ?? this.dataset.roomId ?? this.dataset.agentId)
        return fakeTops.get(key) ?? 0
      }
      return origOffsetTop?.get ? origOffsetTop.get.call(this) : 0
    },
  })
  window.HTMLElement.prototype.animate = function animate() {
    animateCount += 1
    glideOps.push('animate')
    return { finished: Promise.resolve(), cancel() {} }
  }

  // Controllable timers so we can verify both mid-transition and post-transition unmount.
  const pendingTimers = new Map()
  let nextTimerId = 1
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = nextTimerId++
    pendingTimers.set(id, { fn, ms })
    return id
  }
  const fakeClearTimeout = (id) => { pendingTimers.delete(id) }
  const flushTimers = (minMs = 0) => {
    const ready = [...pendingTimers.entries()].filter(([, entry]) => entry.ms >= minMs)
    for (const [id] of ready) pendingTimers.delete(id)
    React.act(() => {
      for (const [, entry] of ready) entry.fn()
    })
  }

  globalThis.window = window
  globalThis.document = document
  globalThis.Element = window.Element
  globalThis.HTMLElement = window.HTMLElement
  globalThis.Node = window.Node
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const mod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { FishLogo: () => null, MarkdownText: () => null }
      return {}
    },
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    CSS: { escape: value => value },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    performance: { now: () => 0 },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    console,
  })
  const { TeamSidebar } = mod.exports

  // Track live subscriber counts and selector invocations on sessionStatus and work stores.
  function createTrackedSource(initial) {
    const src = createSource(initial)
    let subscribers = 0
    let selectorCalls = 0
    const useHook = (selector) => React.useSyncExternalStore(
      (cb) => {
        subscribers += 1
        const unsub = src.subscribe(cb)
        return () => { subscribers -= 1; unsub() }
      },
      () => {
        selectorCalls += 1
        return selector(src.getSnapshot())
      },
    )
    return {
      source: src,
      useHook,
      get subscribers() { return subscribers },
      get selectorCalls() { return selectorCalls },
      resetSelectorCalls() { selectorCalls = 0 },
    }
  }

  const rosterSrc = createTrackedSource(indexRoster(makeRawState({ revision: 1, sec1Collapsed: false, sec2Collapsed: false })))
  const uiSrc = createTrackedSource({ unread: {}, sectionFolds: {} })
  const sessionsSrc = createTrackedSource({
    ids: ['chief', 'u1', 'u2', 's1-a', 's1-b', 's1-c', 's1-d', 's2-a', 's2-b', 'r1'],
    byId: {
      chief: { id: 'chief', updatedAt: 100, retainedBy: { mainView: 1 } },
      u1: { id: 'u1', updatedAt: 90 },
      u2: { id: 'u2', updatedAt: 80 },
      's1-a': { id: 's1-a', updatedAt: 70 },
      's1-b': { id: 's1-b', updatedAt: 60 },
      's1-c': { id: 's1-c', updatedAt: 50 },
      's1-d': { id: 's1-d', updatedAt: 40 },
      's2-a': { id: 's2-a', updatedAt: 30 },
      's2-b': { id: 's2-b', updatedAt: 20 },
      r1: { id: 'r1', updatedAt: 10 },
    },
  })
  const statusSrc = createTrackedSource(new Map())
  const completionsSrc = createTrackedSource({})
  const activitySrc = createTrackedSource({})
  const workSrc = createTrackedSource({ waiting: {}, rooms: {}, approvals: [] })
  const registrySrc = createTrackedSource({})
  const updateSrc = createTrackedSource({})
  const sidebarPrefSrc = createTrackedSource('open')
  const frameSrc = createTrackedSource({ viewport: 1280, sidebarWidth: 280, collapsedWidth: 0, collapsed: true })

  let retainSubscribers = 0
  const rowRenderCounts = new Map()
  const useSessionRetainInfo = (id, selector) => {
    rowRenderCounts.set(id, (rowRenderCounts.get(id) ?? 0) + 1)
    return React.useSyncExternalStore(
      (cb) => {
        retainSubscribers += 1
        const unsub = sessionsSrc.source.subscribe(cb)
        return () => { retainSubscribers -= 1; unsub() }
      },
      () => selector(sessionsSrc.source.getSnapshot().byId[id]),
    )
  }

  const actions = {
    openSession() {},
    openAgent() {},
    openAgentSession() {},
    newAgentSession() {},
    openMenu() {},
    openPalette() {},
    openNewChat() {},
    openInbox() {},
    closeInbox() {},
    clearUnread() {},
    toggleSidebar() {},
    toggleLeftHidden() {},
    setLeftDrawer() {},
    setPanelYield() {},
    setSidebarWidth() {},
    setSidebarPref() {},
    openTaskDeck() {},
    saveSection() {},
    beginSectionRename() {},
    endSectionRename() {},
    setFlags() {},
    reportError() {},
    landOn() {},
    seatAccount() {},
  }

  // Seed initial row positions so any unintended glide on collapse would fire animate().
  for (const [key, top] of [
    ['chief', 0], ['u1', 60], ['u2', 110],
    ['sec:sec-1', 160], ['s1-a', 190], ['s1-b', 240], ['s1-c', 290], ['s1-d', 340],
    ['sec:sec-2', 400], ['s2-a', 430], ['s2-b', 480], ['r1', 530],
  ]) fakeTops.set(key, top)

  const rootEl = document.getElementById('root')
  const root = ReactDOMClient.createRoot(rootEl)
  try {
    React.act(() => {
      root.render(React.createElement(TeamSidebar, {
        wide: true,
        actions,
        useRoster: rosterSrc.useHook,
        useUi: uiSrc.useHook,
        useSessions: sessionsSrc.useHook,
        useBotCompletions: completionsSrc.useHook,
        useSessionStatus: statusSrc.useHook,
        useSessionRetainInfo,
        useActivity: activitySrc.useHook,
        useWork: workSrc.useHook,
        useRegistry: registrySrc.useHook,
        useUpdate: updateSrc.useHook,
        useSidebarPref: sidebarPrefSrc.useHook,
        useFrame: frameSrc.useHook,
      }))
    })

    const sec1El = () => document.querySelector('[data-sec-id="sec-1"]')
    const sec1BodyRows = () => sec1El().querySelectorAll('.bt-sec-body [data-bot-id]').length
    assert.equal(sec1BodyRows(), 4, 'all 4 bots in sec-1 mount while expanded')

    const statusSubsExpanded = statusSrc.subscribers
    const retainSubsExpanded = retainSubscribers
    const workSubsExpanded = workSrc.subscribers

    // Reset glide & row-render telemetry right before collapsing sec-1.
    readCount = 0
    animateCount = 0
    glideOps.length = 0
    rowRenderCounts.clear()
    // Shift sec-2 position as layout would after sec-1 shrinks.
    fakeTops.set('sec:sec-2', 200)
    fakeTops.set('s2-a', 230)
    fakeTops.set('s2-b', 280)
    fakeTops.set('r1', 330)

    // Collapse sec-1 (simulating both optimistic fold AND revision-bumped poll).
    React.act(() => {
      rosterSrc.source.set(indexRoster(makeRawState({ revision: 2, sec1Collapsed: true, sec2Collapsed: false })))
    })

    assert.equal(sec1El().getAttribute('data-collapsed'), 'true')
    assert.equal(sec1El().querySelector('.bt-sec-body').getAttribute('aria-hidden'), 'true')
    assert.equal(rowRenderCounts.get('chief') ?? 0, 0, 'Main Bot row must not re-render on section collapse')
    assert.equal(rowRenderCounts.get('u1') ?? 0, 0, 'ungrouped BotRow u1 must not re-render on section collapse')
    assert.equal(rowRenderCounts.get('u2') ?? 0, 0, 'ungrouped BotRow u2 must not re-render on section collapse')
    assert.equal(rowRenderCounts.get('s2-a') ?? 0, 0, 'sibling section BotRow s2-a must not re-render on section collapse')
    assert.equal(rowRenderCounts.get('s2-b') ?? 0, 0, 'sibling section BotRow s2-b must not re-render on section collapse')
    assert.equal(rowRenderCounts.get('r1') ?? 0, 0, 'sibling section RoomRow r1 must not re-render on section collapse')
    assert.equal(animateCount, 0, `section collapse must spawn 0 WAAPI row animations, got ${animateCount}`)
    assert.equal(readCount, 0, `section collapse must perform 0 synchronous offsetTop reads, got ${readCount}`)
    assert.equal(sec1BodyRows(), 4, 'rows linger during collapse transition so CSS grid-template-rows animates smoothly')

    // After collapse transition finishes (SPRING_SHAPE.duration), rows unmount and release live subscriptions!
    flushTimers(SPRING_SHAPE.duration)
    assert.equal(sec1BodyRows(), 0, 'collapsed section rows must unmount after collapse transition finishes')
    assert.ok(statusSrc.subscribers < statusSubsExpanded, `sessionStatus subscribers must drop after collapse (${statusSrc.subscribers} < ${statusSubsExpanded})`)
    assert.ok(retainSubscribers < retainSubsExpanded, `retainInfo subscribers must drop after collapse (${retainSubscribers} < ${retainSubsExpanded})`)
    assert.ok(workSrc.subscribers < workSubsExpanded, `work subscribers must drop after collapse (${workSrc.subscribers} < ${workSubsExpanded})`)

    // Collapsed section header still surfaces live working status when a collapsed bot starts running!
    React.act(() => {
      statusSrc.source.set(new Map([['s1-a', { running: true }]]))
    })
    const statusDot = sec1El().querySelector('.bt-sec-status')
    assert.equal(statusDot?.getAttribute('data-kind'), 'working', 'collapsed section header still shows live working status')

    // Re-expanding mounts all 4 rows back synchronously with zero glide storm.
    readCount = 0
    animateCount = 0
    React.act(() => {
      rosterSrc.source.set(indexRoster(makeRawState({ revision: 3, sec1Collapsed: false, sec2Collapsed: false })))
    })
    assert.equal(sec1El().getAttribute('data-collapsed'), 'false')
    assert.equal(sec1BodyRows(), 4, 'expanding section re-mounts all 4 bot rows cleanly')
    assert.equal(animateCount, 0, `section expand must spawn 0 WAAPI row animations, got ${animateCount}`)
    assert.equal(readCount, 0, `section expand must perform 0 synchronous offsetTop reads, got ${readCount}`)

    // Reorder INSIDE the fold transition window (before the post-expand passive re-seed fires)
    // must still glide moved rows using preserved pre-fold coordinates WITHOUT animating
    // stationary rows whose offsetTop shifted solely due to the collapse/expand transition.
    glideOps.length = 0
    animateCount = 0
    fakeTops.set('u2', 60)
    fakeTops.set('u1', 110)
    fakeTops.set('sec:sec-2', 490)
    React.act(() => {
      const cur = sessionsSrc.source.getSnapshot()
      sessionsSrc.source.set({
        ...cur,
        byId: { ...cur.byId, u2: { ...cur.byId.u2, updatedAt: 95 } },
      })
    })
    assert.equal(animateCount, 2, `reorder inside fold window must glide only the 2 swapped rows, not stationary shifted rows (got ${animateCount})`)
    assert.ok(glideOps.indexOf('animate') > glideOps.lastIndexOf('read'), `in-window reorder must batch reads before animate() writes (ops: ${glideOps.join(',')})`)

    // Moving a whole section up/down must NOT change foldKey so section reorder still glides.
    flushTimers(SPRING_SHAPE.duration)
    glideOps.length = 0
    animateCount = 0
    const swappedSectionsRaw = makeRawState({ revision: 4, sec1Collapsed: false, sec2Collapsed: false })
    swappedSectionsRaw.sections = [swappedSectionsRaw.sections[1], swappedSectionsRaw.sections[0]]
    fakeTops.set('sec:sec-1', 500)
    fakeTops.set('sec:sec-2', 200)
    React.act(() => {
      rosterSrc.source.set(indexRoster(swappedSectionsRaw))
    })
    assert.ok(animateCount >= 2, `reordering sections without changing collapsed flags must keep glide animations (got ${animateCount})`)

    // Restore original section order and flush before final row-reorder batching check.
    flushTimers(SPRING_SHAPE.duration)
    fakeTops.set('sec:sec-1', 200)
    fakeTops.set('sec:sec-2', 500)
    React.act(() => {
      rosterSrc.source.set(indexRoster(makeRawState({ revision: 5, sec1Collapsed: false, sec2Collapsed: false })))
    })
    flushTimers(SPRING_SHAPE.duration)
    glideOps.length = 0
    animateCount = 0
    fakeTops.set('u1', 60)
    fakeTops.set('u2', 110)
    React.act(() => {
      const cur = sessionsSrc.source.getSnapshot()
      sessionsSrc.source.set({
        ...cur,
        byId: { ...cur.byId, u1: { ...cur.byId.u1, updatedAt: 96 } },
      })
    })
    assert.ok(animateCount >= 2, `genuine reorder must still glide moved rows (got ${animateCount})`)
    const firstAnimate = glideOps.indexOf('animate')
    const lastRead = glideOps.lastIndexOf('read')
    assert.ok(firstAnimate > lastRead, `useListGlide must batch all offsetTop reads before any animate() write (ops: ${glideOps.join(',')})`)
  } finally {
    React.act(() => root.unmount())
    Object.assign(globalThis, prevGlobals)
    dom.window.close()
  }
})
