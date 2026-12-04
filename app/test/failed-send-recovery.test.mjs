// End-to-end client send-failure tests for Issue #2299:
// Verifies unary RPC transport failures (host restart / network drop / HTTP 503 / truncated
// response) classify delivery phase (`not-delivered` vs `delivered-unknown`), land in the
// persistent in-conversation `FailedSendBar`, survive chat switches, show reconnect status,
// support Retry (preserving mode & re-staging after `bot/stale`) / Restore / Dismiss, and
// auto-reconcile `delivered-unknown` entries when SSE reconnect confirms the message arrived.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))
const deepViewReact = fileURLToPath(import.meta.resolve('deep-view/react'))

const stubs = {
  'cells.js': 'export const Bubbles = () => null\nexport const ThinkingRow = () => null\nexport const AgentActivityRow = () => null\nexport const EarlierParts = () => null\nexport const PartLine = () => null\nexport const NewDivider = () => null\nexport const unseenSince = () => false\nexport const ChatRows = (props) => ({ type: "chat-rows", props: { ...props, children: [] } })\nexport const Shimmer = () => null\nexport const Elapsed = () => null\nexport const workPhrase = () => ""\nexport const ToolCell = () => null\nexport const isBotTool = () => false\n',
  'widget-cell.js': 'export const WidgetCell = () => null\nexport const WidgetDock = () => null\nexport const AnsweredReply = () => null\nexport const ViewCard = () => null\n',
  'model-menu.js': 'export const ModelChoiceDock = () => null\nexport const ModelKeyCard = () => null\nexport const ModelMenu = () => null\nexport const Caret = () => null\nexport const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })\nexport const modelOf = () => null\nexport const manageModels = () => undefined\n',
  'primitives.js': 'export const FishLogo = () => null\nexport const MarkdownText = ({ text }) => ({ type: "markdown", props: { text, children: [text] } })\nexport const JsonBlock = () => null\nexport const writeClipboard = async () => true\nexport const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ""))?.[1] ?? ""\nexport const fileSizeText = bytes => (Number.isFinite(bytes) ? `${bytes} B` : "")\n',
}

// Keep REAL `ds-bot/src/client/api.js` in the bundle so tests exercise the real `call()` error classification!
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Chat, clearFailedSends, pruneFailedSends } from './ui/src/chat.js'
      export { pendingFailedByChat, heldFailedUrls } from './ui/src/failed-send-bar.js'
      export { call } from '../ds-bot/src/client/api.js'
      export { forgetKeptFiles } from '../ds-bot/src/client/draft-keep.js'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'failed-send-recovery-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /^deep-view\/react$/ }, () => ({ path: deepViewReact }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], loader: 'js' }))
    },
  }],
})

let current
const slot = (make) => {
  const bucket = current.fiber
  const index = bucket.index++
  return bucket.slots[index] ??= make()
}
const effect = (make, deps) => {
  const cell = slot(() => ({}))
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps[index])) {
    current.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps })
  }
}
const field = {
  style: { height: '' },
  scrollHeight: 22,
  selectionStart: 0,
  selectionEnd: 0,
  focus() {},
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end },
  closest() { return null },
}
const React = {
  Fragment: Symbol('Fragment'),
  Component: class { constructor(props) { this.props = props } },
  memo: fn => fn,
  startTransition: fn => fn(),
  createContext: defaultValue => ({ _currentValue: defaultValue, Provider: ({ children }) => children }),
  useContext: ctx => ctx?._currentValue,
  useId: () => slot(() => `id-${Math.random().toString(36).slice(2)}`),
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false && x !== true) } }
  },
  useState(init) {
    const cell = slot(() => ({ value: typeof init === 'function' ? init() : init }))
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef(init) { return slot(() => ({ current: init })) },
  useMemo(make, deps) {
    const cell = slot(() => ({}))
    if (!cell.deps || deps.some((value, index) => value !== cell.deps[index])) {
      cell.value = make()
      cell.deps = deps
    }
    return cell.value
  },
  useCallback(fn, deps) { return React.useMemo(() => fn, deps) },
  useEffect: effect,
  useLayoutEffect: effect,
  useSyncExternalStore(subscribe, getSnapshot) {
    const cell = slot(() => ({ stop: null, sub: null }))
    if (cell.sub !== subscribe) {
      cell.stop?.()
      cell.sub = subscribe
      cell.stop = subscribe(() => {})
    }
    return getSnapshot()
  },
}

const storageMap = new Map()
const createdUrls = []
const revokedUrls = []
const navigatorState = { onLine: true, platform: 'MacIntel', userAgent: 'Mozilla/5.0' }

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  AbortController,
  AbortSignal,
  TextDecoder,
  TextEncoder,
  URLSearchParams,
  Response,
  Headers,
  fetch: async () => { throw new TypeError('Failed to fetch') },
  navigator: navigatorState,
  window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 },
  document: {
    hidden: false,
    body: { dataset: {}, style: {} },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null },
  },
  localStorage: {
    getItem: key => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: key => { storageMap.delete(key) },
    clear: () => { storageMap.clear() },
  },
  URL: {
    createObjectURL: (file) => {
      const url = `blob:test/${createdUrls.length + 1}/${file.name}`
      createdUrls.push(url)
      return url
    },
    revokeObjectURL: (url) => { revokedUrls.push(url) },
  },
  require(id) {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require: ${id}`)
  },
  module: { exports: {} },
}
sandbox.globalThis = sandbox
runInNewContext(outputFiles[0].text, sandbox)
const mod = sandbox.module.exports

function renderTree(node, fibers, path, effects) {
  if (Array.isArray(node)) return node.map((child, idx) => renderTree(child, fibers, `${path}[${child?.props?.key ?? idx}]`, effects))
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const key = `${path}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`
    const prev = fibers.get(key)
    const fiber = prev && prev.type === node.type ? prev : { type: node.type, slots: [] }
    if (prev && prev.type !== node.type) {
      for (const s of prev.slots) s?.stop?.()
    }
    fiber.index = 0
    fibers.set(key, fiber)
    const prevCurrent = current
    current = { fiber, effects }
    let out
    try {
      if (node.type.prototype?.render) {
        const inst = new node.type(node.props)
        out = inst.render()
      } else {
        out = node.type(node.props)
      }
    } finally {
      current = prevCurrent
    }
    return renderTree(out, fibers, `${key}/out`, effects)
  }
  if (node.type === 'textarea' && node.props?.ref) node.props.ref.current = field
  const children = (node.props?.children ?? []).flatMap((child, idx) => {
    const out = renderTree(child, fibers, `${path}/${idx}`, effects)
    return Array.isArray(out) ? out : [out]
  })
  return { ...node, props: { ...(node.props ?? {}), children } }
}

function mountChat(initialProps) {
  let props = initialProps
  const fibers = new Map()
  const render = (nextProps) => {
    if (nextProps) props = nextProps
    const effects = []
    const tree = renderTree(React.createElement(mod.Chat, props), fibers, 'root', effects)
    for (const run of effects) run()
    return tree
  }
  const unmount = () => {
    for (const fiber of fibers.values()) {
      for (const s of fiber.slots) s?.stop?.()
    }
    fibers.clear()
  }
  return { render, unmount }
}

function all(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (predicate(tree)) out.push(tree)
  for (const child of tree.props?.children ?? []) all(child, predicate, out)
  return out
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.props?.children ?? []).map(textOf).join(' ')
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function sseStream(events) {
  const enc = new TextEncoder()
  const chunks = events.map(([ev, data]) => enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`))
  let index = 0
  return new ReadableStream({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      }
    },
  })
}

function makeTeam({ sendImpl, connection = { status: 'connected' }, running = false } = {}) {
  const statusMap = new Map([['b1', { running }], ['b2', { running: false }]])
  const roster = {
    ready: true,
    readOnly: null,
    prefs: { enterToSend: true },
    bots: [
      { id: 'b1', name: 'Alpha', color: 'blue', sessionId: 'b1', parts: ['b1'] },
      { id: 'b2', name: 'Beta', color: 'green', sessionId: 'b2', parts: ['b2'] },
    ],
    byId: {
      b1: { id: 'b1', name: 'Alpha', color: 'blue', sessionId: 'b1', parts: ['b1'] },
      b2: { id: 'b2', name: 'Beta', color: 'green', sessionId: 'b2', parts: ['b2'] },
    },
    rooms: [],
    roomsById: {},
    questions: {},
    views: {},
    exchangeTurns: {},
  }
  return {
    connection,
    actions: {
      noteSent() { return () => {} },
      noteLive() {},
      send: sendImpl ?? ((sessionId, text, opts = {}) => mod.call('send', { sessionId, text, ...opts })),
      stageImage: async () => ({ id: `img-${Date.now()}` }),
      stageFile: async () => ({ id: `file-${Date.now()}` }),
      speech: () => undefined,
      openVoice() {},
      clearQuote() {},
      canReferenceChat: () => false,
    },
    hooks: {
      useRoster: select => select(roster),
      useUi: select => select({}),
      useSessionStatus: select => select(statusMap),
      useConnection: select => select(connection),
    },
    chat: { on: () => () => {} },
  }
}

test('Issue #2299: host restart Failed to fetch lands in FailedSendBar with delivered-unknown phase, persists across switches, and retries cleanly', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  const sentPayloads = []
  let hostDown = true
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sentPayloads.push(body.payload)
      if (hostDown) throw new TypeError('Failed to fetch')
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const connection = { status: 'reconnecting' }
  const team = makeTeam({ connection, running: true })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'check production logs', selectionStart: 21 } })
    tree = inst.render()

    // Trigger Cmd+Enter (steer mode while running) during host outage.
    ta().props.onKeyDown({ key: 'Enter', metaKey: true, shiftKey: false, altKey: false, ctrlKey: false, preventDefault() {} })
    await tick()
    await tick()
    tree = inst.render()

    // Optimistic pending bubble is gone; FailedSendBar surfaces visibly in the conversation!
    assert.equal(all(tree, n => n.props?.className === 'dsb-pending').length, 0)
    const failedRegion = all(tree, n => n.props?.['data-failed-sends'] === '')[0]
    assert.ok(failedRegion, 'transport failure must immediately render FailedSendBar even when composer is empty')
    const row = all(failedRegion, n => n.props?.className === 'dsb-failed-row')[0]
    assert.equal(row.props['data-phase'], 'delivered-unknown')
    assert.equal(row.props['data-reconnecting'], true)
    assert.ok(textOf(row).includes('check production logs'))
    assert.ok(textOf(row).includes('Could not reach DSH'))
    assert.ok(textOf(row).includes('Reconnecting…'))

    // Host reconnects: reconnecting banner switches to delivery-unconfirmed guidance.
    connection.status = 'connected'
    tree = inst.render()
    const rowAfterReconnect = all(tree, n => n.props?.className === 'dsb-failed-row')[0]
    assert.equal(rowAfterReconnect.props['data-reconnecting'], undefined)
    assert.ok(textOf(rowAfterReconnect).includes('Delivery unconfirmed'))

    // Switching to Bot B and returning to Bot A keeps the failed-send bar intact.
    inst.render({ sessionId: 'b2', team })
    tree = inst.render({ sessionId: 'b2', team })
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
    inst.render({ sessionId: 'b1', team })
    tree = inst.render({ sessionId: 'b1', team })
    const rowBack = all(tree, n => n.props?.className === 'dsb-failed-row')[0]
    assert.ok(rowBack, 'FailedSendBar persists across chat switches')

    // Host is back: clicking Retry resends preserving steer mode and clears FailedSendBar.
    hostDown = false
    const retryBtn = all(rowBack, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0]
    retryBtn.props.onClick()
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(sentPayloads.length, 2)
    assert.equal(sentPayloads[0].mode, 'steer')
    assert.equal(sentPayloads[1].mode, 'steer')
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: transport failure while switched away still lands in FailedSendBar instead of silently downgrading to a draft', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let resolveFetch
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      return await new Promise(resolve => { resolveFetch = resolve })
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'do not lose this message', selectionStart: 24 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()

    // User switches to b2 while send is still in flight.
    inst.render({ sessionId: 'b2', team })
    tree = inst.render({ sessionId: 'b2', team })

    // Host returns HTTP 503 during restart window.
    resolveFetch({ ok: false, status: 503 })
    await tick()
    await tick()

    // Switch back to b1: FailedSendBar must surface the failed send visibly.
    inst.render({ sessionId: 'b1', team })
    tree = inst.render({ sessionId: 'b1', team })
    const row = all(tree, n => n.props?.className === 'dsb-failed-row')[0]
    assert.ok(row, 'switching back to b1 must show FailedSendBar, not silent draft')
    assert.equal(row.props['data-phase'], 'delivered-unknown')
    assert.ok(textOf(row).includes('do not lose this message'))
    assert.ok(textOf(row).includes('HTTP 503'))
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: offline failure marks not-delivered and Restore to input moves text back cleanly', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = false

  sandbox.fetch = async (url) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    throw new TypeError('Failed to fetch')
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'offline message', selectionStart: 15 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const row = all(tree, n => n.props?.className === 'dsb-failed-row')[0]
    assert.ok(row)
    assert.equal(row.props['data-phase'], 'not-delivered')
    assert.equal(textOf(row).includes('Delivery unconfirmed'), false)

    // Restore to input returns text to composer and clears the failed bar.
    all(row, n => n.type === 'button' && n.props?.['aria-label'] === 'Restore failed message to input')[0].props.onClick()
    await tick()
    tree = inst.render()
    assert.equal(ta().props.value, 'offline message')
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    navigatorState.onLine = true
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: delivered-unknown entry auto-clears when SSE reconnect confirms the user message arrived', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  navigatorState.onLine = true

  let sseController
  const enc = new TextEncoder()
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            sseController = controller
            controller.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({ type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false })}\n\n`))
          },
        }),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      // Simulate host dying mid-response body after accepting the prompt.
      return {
        ok: true,
        status: 200,
        json: async () => { throw new SyntaxError('Unexpected end of JSON input') },
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    await tick()
    const ta = () => all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0]
    ta().props.onChange({ target: { value: 'arrived before crash', selectionStart: 20 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const row = all(tree, n => n.props?.className === 'dsb-failed-row')[0]
    assert.ok(row, 'broken response.json() must land in FailedSendBar')
    assert.equal(row.props['data-phase'], 'delivered-unknown')
    assert.ok(textOf(row).includes('Lost connection while waiting for a response.'))

    // Host restarts and SSE stream delivers the durable user/message confirming it landed!
    sseController.enqueue(enc.encode(`event: frame\ndata: ${JSON.stringify({
      type: 'event',
      event: {
        seq: 1,
        type: 'user/message',
        time: Date.now(),
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'arrived before crash' }] },
      },
    })}\n\n`))
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0, 'confirmed arrival auto-clears delivered-unknown FailedSendBar')
  } finally {
    try { sseController?.close() } catch { /* already closed */ }
    inst.unmount()
    mod.clearFailedSends()
  }
})

test('Issue #2299: Retry with attachment after host restart survives bot/stale by re-uploading cleanly', async () => {
  storageMap.clear()
  mod.forgetKeptFiles()
  mod.clearFailedSends()
  createdUrls.length = 0
  revokedUrls.length = 0
  navigatorState.onLine = true

  let stageCount = 0
  let sendAttempt = 0
  sandbox.fetch = async (url, init) => {
    if (String(url).startsWith('api/bot/session')) {
      return {
        ok: true,
        status: 200,
        body: sseStream([['frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: 0, records: [], hasMore: false }]]),
      }
    }
    const body = JSON.parse(init.body)
    if (body.endpoint === 'send') {
      sendAttempt += 1
      if (sendAttempt === 1) throw new TypeError('Failed to fetch')
      if (sendAttempt === 2) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: false, error: { code: 'bot/stale', message: 'A photo did not arrive. Send it again.' } }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, value: true }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, value: {} }) }
  }

  const team = makeTeam()
  team.actions.stageImage = async () => ({ id: `img-${++stageCount}` })
  const inst = mountChat({ sessionId: 'b1', team })
  try {
    let tree = inst.render()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const img = { name: 'shot.png', type: 'image/png', size: pngBytes.length, arrayBuffer: async () => pngBytes.buffer }
    all(tree, n => n.type === 'input' && n.props?.type === 'file')[0].props.onChange({ target: { files: [img], value: '' } })
    await tick()
    await tick()
    tree = inst.render()
    assert.equal(stageCount, 1)
    assert.equal(createdUrls.length, 1)

    all(tree, n => n.type === 'textarea' && n.props?.['data-bt-composer-input'] === '')[0].props.onChange({ target: { value: 'see screenshot', selectionStart: 14 } })
    tree = inst.render()
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-send')[0].props.onClick()
    await tick()
    await tick()
    tree = inst.render()

    const row = all(tree, n => n.props?.className === 'dsb-failed-row')[0]
    assert.ok(row)
    assert.equal(revokedUrls.length, 0, 'failed send keeps attachment preview URL alive')
    assert.equal(mod.heldFailedUrls.has(createdUrls[0]), true)

    // Retry hits bot/stale (in-memory host staging lost on restart), automatically re-uploads, and succeeds!
    all(row, n => n.type === 'button' && n.props?.['aria-label'] === 'Retry send')[0].props.onClick()
    await tick()
    await tick()
    await tick()
    tree = inst.render()

    assert.equal(sendAttempt, 3)
    assert.equal(stageCount, 2, 'bot/stale after host restart triggers automatic re-upload on retry')
    assert.equal(all(tree, n => n.props?.['data-failed-sends'] === '').length, 0)
  } finally {
    inst.unmount()
    mod.clearFailedSends()
  }
})
