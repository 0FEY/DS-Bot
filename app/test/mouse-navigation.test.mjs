import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { BotViews } from '../src/bot-views.mjs'
import { appCommandHistoryDirection } from '../src/shortcut-match.mjs'

const BOT = 'session-11111111-1111-4111-8111-111111111111'
const tick = () => new Promise(resolve => setImmediate(resolve))

class FakeWebContents extends EventEmitter {
  #url = 'about:blank'
  #focused = false
  debugger = {
    attached: false,
    on() {},
    attach() { this.attached = true },
    detach() { this.attached = false },
    async sendCommand() { return {} },
  }
  isDestroyed() { return false }
  isLoading() { return false }
  isFocused() { return this.#focused }
  setFocused(value) { this.#focused = value }
  canGoBackFlag = false
  canGoForwardFlag = false
  navigated = []
  canGoBack() { return this.canGoBackFlag }
  canGoForward() { return this.canGoForwardFlag }
  goBack() { this.navigated.push('back') }
  goForward() { this.navigated.push('forward') }
  getURL() { return this.#url }
  getTitle() { return '' }
  setAudioMuted() {}
  setWindowOpenHandler() {}
  focus() { this.#focused = true }
  loadURL(url) { this.#url = url; return Promise.resolve() }
  close() {}
  destroy() {}
}

class FakeWebContentsView {
  constructor() {
    this.webContents = new FakeWebContents()
    this.visible = false
    this.bounds = null
  }
  setBounds(bounds) { this.bounds = bounds }
  setVisible(visible) { this.visible = visible }
}

test('appCommandHistoryDirection maps browser-backward and browser-forward only', () => {
  assert.equal(appCommandHistoryDirection('browser-backward'), 'back')
  assert.equal(appCommandHistoryDirection('browser-forward'), 'forward')
  assert.equal(appCommandHistoryDirection('browser-refresh'), null)
  assert.equal(appCommandHistoryDirection(''), null)
  assert.equal(appCommandHistoryDirection(undefined), null)
})

test('BotViews tracks focused and visible-at-point state accurately for mouse side-button isolation', async (t) => {
  const children = []
  const fakeWindow = {
    contentView: {
      addChildView(view) { children.push(view) },
      removeChildView(view) {
        const i = children.indexOf(view)
        if (i >= 0) children.splice(i, 1)
      },
    },
    webContents: {
      getZoomFactor: () => 1,
      isDestroyed: () => false,
      focus() {},
    },
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
  }
  const views = new BotViews({
    window: () => fakeWindow,
    WebContentsView: FakeWebContentsView,
    guests: { storageFor: () => ({ partition: 'persist:test' }), setDownloadHandler() {} },
    origin: () => 'http://127.0.0.1:9999',
    idleMs: 0,
  })
  t.after(() => views.dispose())

  const entry = views.create(BOT, { url: 'https://example.com', tabId: 'tab-1' })
  // Hidden view is neither focused nor hit-tested.
  entry.view.webContents.setFocused(true)
  assert.equal(views.hasFocusedView(), false)
  assert.equal(views.hasVisibleViewAt({ x: 500, y: 200 }), false)

  // Placed and visible: both focused and point-inside checks report true.
  views.place('tab-1', { left: 400, top: 80, width: 420, height: 600 }, true)
  assert.equal(views.hasFocusedView(), true)
  assert.equal(views.hasVisibleViewAt({ x: 500, y: 200 }), true)
  assert.equal(views.hasVisibleViewAt({ x: 100, y: 200 }), false)

  // Covering the window with a native card/picker hides the view and releases both flags.
  views.cover(true)
  assert.equal(views.hasFocusedView(), false)
  assert.equal(views.hasVisibleViewAt({ x: 500, y: 200 }), false)

  views.cover(false)
  entry.view.webContents.setFocused(false)
  assert.equal(views.hasFocusedView(), false)
  assert.equal(views.hasVisibleViewAt({ x: 500, y: 200 }), true)

  // navigateActiveView routes back/forward into the visible/focused Bot browser view
  // and returns false when the click is outside and unfocused.
  entry.view.webContents.canGoBackFlag = true
  entry.view.webContents.canGoForwardFlag = true
  assert.equal(views.navigateActiveView('back', { x: 500, y: 200 }), true)
  assert.equal(views.navigateActiveView('forward', { x: 500, y: 200 }), true)
  assert.deepEqual(entry.view.webContents.navigated, ['back', 'forward'])
  assert.equal(views.navigateActiveView('back', { x: 100, y: 200 }), false)
  entry.view.webContents.setFocused(true)
  assert.equal(views.navigateActiveView('back', { x: 100, y: 200 }), true)
  assert.deepEqual(entry.view.webContents.navigated, ['back', 'forward', 'back'])
})

test('createTeam session history navigates across Bots, rooms, Inbox, Classic mode, part rollovers, and deleted chats', async () => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../ui/src/team.js', import.meta.url))],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'team-nav-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /src\/client\/api\.js$/ }, () => ({ path: 'api-stub', namespace: 'team-stub' }))
        bundler.onLoad({ filter: /^api-stub$/, namespace: 'team-stub' }, () => ({ contents: 'export const call = (...args) => globalThis.__call(...args)', loader: 'js' }))
        bundler.onResolve({ filter: /src\/client\/cells\.js$/ }, () => ({ path: 'cells-stub', namespace: 'team-stub' }))
        bundler.onLoad({ filter: /^cells-stub$/, namespace: 'team-stub' }, () => ({ contents: 'export const workPhrase = () => "working"', loader: 'js' }))
        bundler.onResolve({ filter: /^\.\/api\.js$/ }, () => ({ path: 'feed-stub', namespace: 'team-stub' }))
        bundler.onLoad({ filter: /^feed-stub$/, namespace: 'team-stub' }, () => ({
          contents: [
            'export function openFeed(cb) { globalThis.__feedCb = cb; return () => {} }',
            'export const call = (...args) => globalThis.__call(...args)',
          ].join('\n'),
          loader: 'js',
        }))
      },
    }],
  })

  let rosterValue = {
    revision: 1,
    modelsKey: 'm1',
    mainBotId: 'bot-a',
    mainBotIds: ['bot-a'],
    bots: [
      { id: 'bot-a', sessionId: 'bot-a-p1', parts: ['bot-a', 'bot-a-p1'], name: 'Alpha' },
      { id: 'bot-b', sessionId: 'bot-b', parts: ['bot-b'], name: 'Beta' },
    ],
    rooms: [
      { id: 'room-1', sessionId: 'room-1', parts: ['room-1'], name: 'Council', members: ['bot-a', 'bot-b'] },
    ],
    agents: [
      { id: 'agent-1', sessions: ['classic-1', 'classic-2'] },
    ],
    sections: [],
    prefs: {},
    browser: false,
  }

  const storageMap = new Map()
  const storage = {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, val) => { storageMap.set(key, String(val)) },
    removeItem: key => { storageMap.delete(key) },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    queueMicrotask,
    localStorage: storage,
    sessionStorage: storage,
    window: {
      innerWidth: 1280,
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
    },
    navigator: { platform: 'MacIntel', userAgent: 'Mac OS X', language: 'en-US' },
    __call: async (endpoint, body) => {
      if (endpoint === 'state') {
        if (body?.since === rosterValue.revision) return { revision: rosterValue.revision, unchanged: true }
        return rosterValue
      }
      if (endpoint === 'engine-classic-sessions') {
        return {
          sessions: [
            { id: 'classic-1', title: 'First Classic', updatedAt: 200 },
            { id: 'classic-2', title: 'Second Classic', updatedAt: 100 },
          ],
        }
      }
      return {}
    },
    module: { exports: {} },
    exports: {},
    require: () => ({}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  const team = sandbox.module.exports.createTeam()
  const stop = team.start()
  try {
    await tick()
    await tick()

    // Initial landing on Main Bot (bot-a-p1 -> canonical bot-a).
    assert.equal(team.snapshots.shown(), 'bot-a-p1')
    assert.equal(team.actions.canGoBack(), false)

    // Visit room-1 -> Inbox -> bot-b.
    team.actions.openSession('room-1')
    assert.equal(team.snapshots.shown(), 'room-1')
    team.actions.openInbox()
    assert.equal(team.snapshots.ui().inbox, true)
    team.actions.openSession('bot-b')
    assert.equal(team.snapshots.ui().inbox, false)
    assert.equal(team.snapshots.shown(), 'bot-b')

    // Back: bot-b -> Inbox -> room-1 -> bot-a (lands on current part).
    assert.equal(team.actions.navigateHistory('back'), true)
    assert.equal(team.snapshots.ui().inbox, true)
    assert.equal(team.actions.navigateHistory('back'), true)
    assert.equal(team.snapshots.ui().inbox, false)
    assert.equal(team.snapshots.shown(), 'room-1')

    // Part rollover happens on bot-a before we go back to it: must land on bot-a-p2!
    rosterValue = {
      ...rosterValue,
      revision: 2,
      bots: [
        { id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a', 'bot-a-p1', 'bot-a-p2'], name: 'Alpha' },
        { id: 'bot-b', sessionId: 'bot-b', parts: ['bot-b'], name: 'Beta' },
      ],
    }
    await team.actions.refreshLocale()
    assert.equal(team.actions.navigateHistory('back'), true)
    assert.equal(team.snapshots.shown(), 'bot-a-p2')
    assert.equal(team.actions.navigateHistory('back'), false)

    // Part rollover while actively viewing bot-a must NOT duplicate or clear forward stack.
    rosterValue = {
      ...rosterValue,
      revision: 3,
      bots: [
        { id: 'bot-a', sessionId: 'bot-a-p3', parts: ['bot-a', 'bot-a-p1', 'bot-a-p2', 'bot-a-p3'], name: 'Alpha' },
        { id: 'bot-b', sessionId: 'bot-b', parts: ['bot-b'], name: 'Beta' },
      ],
    }
    await team.actions.refreshLocale()
    assert.equal(team.snapshots.shown(), 'bot-a-p3')
    assert.equal(team.actions.canGoForward(), true)

    // Delete room-1: Forward from bot-a skips dead room-1 and lands on Inbox, then bot-b.
    rosterValue = {
      ...rosterValue,
      revision: 4,
      rooms: [],
    }
    await team.actions.refreshLocale()
    assert.equal(team.actions.navigateHistory('forward'), true)
    assert.equal(team.snapshots.ui().inbox, true)
    assert.equal(team.actions.navigateHistory('forward'), true)
    assert.equal(team.snapshots.shown(), 'bot-b')

    // Switch to Classic mode, visit classic-1 -> classic-2, then navigate Back across the mode boundary.
    await team.actions.setSurface('agent')
    assert.equal(team.snapshots.surface().mode, 'agent')
    assert.equal(team.snapshots.shown(), 'classic-1')
    team.actions.openAgentSession('classic-2')
    assert.equal(team.snapshots.shown(), 'classic-2')

    assert.equal(team.actions.navigateHistory('back'), true)
    assert.equal(team.snapshots.surface().mode, 'agent')
    assert.equal(team.snapshots.shown(), 'classic-1')

    assert.equal(team.actions.navigateHistory('back'), true)
    assert.equal(team.snapshots.surface().mode, 'bot')
    assert.equal(team.snapshots.shown(), 'bot-b')

    assert.equal(team.actions.navigateHistory('forward'), true)
    assert.equal(team.snapshots.surface().mode, 'agent')
    assert.equal(team.snapshots.shown(), 'classic-1')
  } finally {
    stop()
  }
})
