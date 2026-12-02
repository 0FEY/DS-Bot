import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

const nodeRequire = createRequire(import.meta.url)
const React = nodeRequire('react')
const ReactDOM = nodeRequire('react-dom')
const ReactDOMClient = nodeRequire('react-dom/client')
const reactJsxRuntime = nodeRequire('react/jsx-runtime')

const entryCode = `
  export { UserMessageText, splitUserMessageBlocks, copyableUserText } from './ui/src/user-text.js'
  export { Composer } from './ui/src/composer-area.js'
  export { TextSelectionOverlay } from './ui/src/chat.js'
`

const { outputFiles } = await build({
  stdin: {
    contents: entryCode,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [{
    name: 'quote-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({
        path: fileURLToPath(new URL('../ui/src/primitives.js', import.meta.url)),
      }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: 'assistant-stream.js', namespace: 'qt-stream' }))
      bundler.onLoad({ filter: /.*/, namespace: 'qt-stream' }, () => ({
        contents: 'export const assembleAssistantStream = () => null; export const createAssistantStreamAccumulator = () => ({ apply() {}, snapshot: () => null })',
        loader: 'js',
      }))
    },
  }],
})

const copiedValues = []
const dom = installMiniDom()
const { document, window } = dom

globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
window.requestAnimationFrame = cb => { cb(); return 1 }
window.cancelAnimationFrame = () => {}
window.innerWidth = 1280
window.innerHeight = 800
const nav = {
  platform: 'MacIntel',
  userAgent: 'Macintosh',
  clipboard: {
    writeText: async text => { copiedValues.push(text) },
  },
}
try { Object.defineProperty(window, 'navigator', { value: nav, configurable: true }) } catch {}

const sandbox = {
  module: { exports: {} },
  exports: {},
  require: (id) => {
    if (id === 'react') return React
    if (id === 'react/jsx-runtime') return reactJsxRuntime
    if (id === 'react-dom') return ReactDOM
    if (id === 'react-dom/client') return ReactDOMClient
    throw new Error(`unexpected require: ${id}`)
  },
  console,
  window,
  document,
  navigator: nav,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: window.requestAnimationFrame,
  cancelAnimationFrame: window.cancelAnimationFrame,
  URL,
  Blob,
  File: globalThis.File,
  localStorage: window.localStorage,
}
sandbox.globalThis = sandbox
sandbox.self = sandbox
sandbox.module.exports = sandbox.exports
runInNewContext(outputFiles[0].text, sandbox)

const { UserMessageText, splitUserMessageBlocks, copyableUserText, Composer, TextSelectionOverlay } = sandbox.module.exports

const plain = v => JSON.parse(JSON.stringify(v))
const reactProps = (el) => {
  const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))
  return key ? el[key] : {}
}
const clickEl = el => {
  assert.ok(el, 'expected element to click')
  reactProps(el).onClick?.({ preventDefault() {}, stopPropagation() {}, currentTarget: el, target: el })
}
const makeEvent = (type, patch = {}) => {
  const ev = new window.Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, patch)
  return ev
}

function mountDom(element) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  React.act(() => { root.render(element) })
  return {
    host,
    rerender(next) { React.act(() => { root.render(next) }) },
    unmount() { React.act(() => { root.unmount() }); host.remove() },
  }
}

test('splitUserMessageBlocks and UserMessageText render quote blocks cleanly while preserving secrets, mentions, files, and clamp toggle', async () => {
  const normal = splitUserMessageBlocks('Normal message without quotes')
  assert.equal(normal.length, 1)
  assert.equal(normal[0].kind, 'body')

  const sk = `sk-${'a1b2c3d4e5f6g7h8i9j0k1l2'}`
  const multi = [
    '> 日系大眼高光',
    '> 改成扁平色块、简单五官、纸感颗粒',
    '',
    '感觉不太好，去掉高光',
    '',
    `> Line 1 with @Chief and @README.md:12 and ${sk}`,
    '> Line 2',
    '> Line 3',
    '> Line 4 makes it clamp',
    '',
    '这段也改一下',
  ].join('\n')

  const blocks = splitUserMessageBlocks(multi)
  assert.deepEqual(plain(blocks.map(b => b.kind)), ['quote', 'body', 'quote', 'body'])
  assert.deepEqual(plain(blocks[0].lines.map(l => l.text)), ['日系大眼高光', '改成扁平色块、简单五官、纸感颗粒'])
  assert.equal(blocks[1].text, '感觉不太好，去掉高光')

  const openedBots = []
  const openedFiles = []
  const toggled = []
  const view = mountDom(React.createElement(UserMessageText, {
    text: multi,
    fullText: multi,
    bots: [{ id: 'b1', name: 'Chief' }],
    onOpenBot: id => openedBots.push(id),
    onOpenFile: target => openedFiles.push(target),
    onToggleSecret: key => toggled.push(key),
  }))
  try {
    const quotes = Array.from(view.host.querySelectorAll('.dsb-uquote'))
    assert.equal(quotes.length, 2, 'renders two distinct structured quote blocks')
    assert.equal(view.host.textContent.includes('> 日系大眼高光'), false, 'raw Markdown > prefix is hidden from rendered bubble')
    assert.equal(view.host.textContent.includes(sk), false, 'credential inside quote stays masked by default')
    assert.equal(copyableUserText(multi, new Set()).includes(sk), false, 'copy keeps unrevealed credential masked')

    // Second quote has 4 lines and starts clamped with an Expand toggle.
    assert.equal(quotes[0].hasAttribute('data-clamped'), false)
    assert.equal(quotes[1].hasAttribute('data-clamped'), true)
    const toggleBtn = quotes[1].querySelector('.dsb-uquote-toggle')
    assert.ok(toggleBtn, 'long quote exposes expand toggle')
    await React.act(async () => { clickEl(toggleBtn) })
    assert.equal(quotes[1].hasAttribute('data-clamped'), false, 'clicking toggle expands quote')

    // Bot mention, file chip, and secret toggle still work inside quotes.
    const mentionBtn = quotes[1].querySelector('.bt-umention')
    const fileBtn = quotes[1].querySelector('.dsb-file-ref')
    const secretToggle = quotes[1].querySelector('.dsb-secret-toggle')
    assert.ok(mentionBtn)
    assert.ok(fileBtn)
    assert.ok(secretToggle)
    await React.act(async () => {
      clickEl(mentionBtn)
      clickEl(fileBtn)
      clickEl(secretToggle)
    })
    assert.deepEqual(plain(openedBots), ['b1'])
    assert.deepEqual(plain(openedFiles), [{ path: 'README.md', line: 12 }])
    assert.equal(toggled.length, 1)
  } finally {
    view.unmount()
  }
})

test('Composer stages AGY-style quote/annotation chips without dumping raw > into textarea, supports edit/remove/send/restore', async () => {
  const sent = []
  let failNext = false
  const insertQuoteRef = { current: undefined }
  const roster = {
    ready: true,
    bots: [{ id: 'bot-1', name: 'Kai', parts: ['s1'] }],
    byId: { 'bot-1': { id: 'bot-1', name: 'Kai', parts: ['s1'] }, s1: { id: 'bot-1', name: 'Kai', parts: ['s1'] } },
    roomsById: {},
    agentOf: {},
    prefs: {},
  }
  const useRoster = sel => sel(roster)
  const useUi = sel => sel({ menu: null, voice: null })
  const useWork = sel => sel({ bots: {}, approvals: [] })
  const useSessions = sel => sel({ ids: [], byId: {} })
  const useSessionQueues = sel => sel({})
  const actions = {
    speech: () => undefined,
    openVoice() {},
    clearQuote() {},
    canReferenceChat: () => false,
  }

  const view = mountDom(React.createElement(Composer, {
    sessionId: 's1',
    placeholder: 'Message Kai',
    disabled: false,
    running: false,
    onSend: async (text) => {
      if (failNext) { failNext = false; throw new Error('network down') }
      sent.push(text)
    },
    insertQuoteRef,
    actions,
    useUi,
    useRoster,
    useWork,
    useSessions,
    useSessionQueues,
  }))
  try {
    assert.equal(typeof insertQuoteRef.current, 'function')
    const textarea = view.host.querySelector('textarea')
    assert.ok(textarea)

    // 1. Quick Quote stages a compact AGY-style chip and keeps textarea clean.
    await React.act(async () => {
      assert.equal(insertQuoteRef.current('日系大眼高光\n改成扁平色块'), true)
    })
    assert.equal(textarea.value, '', 'textarea stays clean without raw > prefixes')
    assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 1)
    assert.equal(view.host.querySelector('.dsb-quote-mark')?.textContent, '“')

    // 2. Annotate stages a structured row with pill + editable note.
    await React.act(async () => {
      assert.equal(insertQuoteRef.current('纸飞机只放在远处当彩蛋', '稍微放大一点'), true)
    })
    const rows = view.host.querySelectorAll('.dsb-quote-row')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].querySelector('.dsb-quote-note')?.textContent, '稍微放大一点')

    // 3. Remove first chip via remove button.
    const firstChip = view.host.querySelector('.dsb-quote-chip')
    const firstRemove = firstChip?.querySelector('.dsb-quote-x')
    await React.act(async () => { clickEl(firstRemove) })
    assert.equal(view.host.querySelectorAll('.dsb-quote-chip').length, 0)
    assert.equal(view.host.querySelectorAll('.dsb-quote-row').length, 1)

    // 4. Send failure restores staged quote row so nothing is lost.
    failNext = true
    const sendBtn = view.host.querySelector('.dsb-send')
    assert.equal(sendBtn.disabled, false, 'staged quote enables send button even with empty textarea')
    await React.act(async () => { clickEl(sendBtn) })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(sent.length, 0)
    assert.equal(view.host.querySelectorAll('.dsb-quote-row').length, 1, 'failed send restores staged quote row')

    // 5. Successful send serializes clean Markdown quote + unquoted annotation and clears rail.
    await React.act(async () => { clickEl(view.host.querySelector('.dsb-send')) })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(plain(sent), ['> 纸飞机只放在远处当彩蛋\n\n稍微放大一点'])
    assert.equal(view.host.querySelectorAll('.dsb-quote-row').length, 0)
  } finally {
    view.unmount()
  }
})

test('TextSelectionOverlay shows floating Copy/Quote/Annotate bar and supports right-click context menu', async () => {
  copiedValues.length = 0
  const inserted = []
  const container = document.createElement('div')
  const bubble = document.createElement('div')
  bubble.setAttribute('data-text-interaction-source', '')
  bubble.textContent = '去掉粗描边、渐变和日系大眼高光'
  container.appendChild(bubble)
  document.body.appendChild(container)

  let selected = '日系大眼高光'
  window.getSelection = () => ({
    isCollapsed: selected === '',
    rangeCount: selected === '' ? 0 : 1,
    toString: () => selected,
    getRangeAt: () => ({
      startContainer: bubble.firstChild,
      endContainer: bubble.firstChild,
      getBoundingClientRect: () => ({ left: 120, right: 260, top: 180, bottom: 202, width: 140, height: 22 }),
    }),
    removeAllRanges: () => { selected = '' },
  })

  const roster = { byId: { s1: { id: 'bot-1', name: 'Kai' } }, roomsById: {} }
  const useRoster = sel => sel(roster)
  const insertQuoteRef = { current: (raw, note) => { inserted.push([raw, note ?? '']); return true } }
  const actions = { send: async () => {}, reportError() {} }

  const view = mountDom(React.createElement(TextSelectionOverlay, {
    sessionId: 's1',
    containerRef: { current: container },
    insertQuoteRef,
    canQuote: true,
    actions,
    useRoster,
  }))
  try {
    // 1. Selecting text auto-displays floating toolbar with Copy, Quote, Annotate.
    await React.act(async () => {
      document.dispatchEvent(makeEvent('mouseup', { button: 0 }))
    })
    const toolbarBtns = Array.from(document.body.querySelectorAll('.bt-selection-action'))
    assert.equal(toolbarBtns.length, 3, 'floating bar exposes Copy, Quote, and Annotate')
    assert.deepEqual(plain(toolbarBtns.map(b => b.getAttribute('aria-label'))), ['Copy', 'Quote', 'Annotate'])

    // 2. Right-clicking selected text opens DS Bot context menu with Copy, Quote, Annotate.
    const ctxEvent = makeEvent('contextmenu', { clientX: 160, clientY: 190 })
    await React.act(async () => {
      bubble.dispatchEvent(ctxEvent)
    })
    assert.equal(ctxEvent.defaultPrevented, true, 'contextmenu prevents native menu when text is selected')
    const menuEl = document.body.querySelector('.dsb-selection-menu')
    assert.ok(menuEl, 'renders selection context menu')
    const menuItems = Array.from(menuEl.querySelectorAll('button'))
    assert.equal(menuItems.length, 3)

    // Clicking Copy in context menu writes to clipboard and dismisses menu.
    await React.act(async () => { clickEl(menuItems[0]) })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(plain(copiedValues), ['日系大眼高光'])
    assert.equal(document.body.querySelector('.dsb-selection-menu'), null)

    // Re-select and open right-click menu -> Annotate opens inline annotation editor directly.
    selected = '日系大眼高光'
    await React.act(async () => {
      bubble.dispatchEvent(makeEvent('contextmenu', { clientX: 160, clientY: 190 }))
    })
    const menu2 = document.body.querySelector('.dsb-selection-menu')
    const menuItems2 = Array.from(menu2.querySelectorAll('button'))
    await React.act(async () => { clickEl(menuItems2[2]) })
    const annotCard = document.body.querySelector('.bt-annotation')
    assert.ok(annotCard?.querySelector('textarea'), 'clicking Annotate in context menu opens annotation editor')

    // Re-select and open right-click menu -> Quote stages into composer.
    await React.act(async () => {
      bubble.dispatchEvent(makeEvent('contextmenu', { clientX: 160, clientY: 190 }))
    })
    const menu3 = document.body.querySelector('.dsb-selection-menu')
    const menuItems3 = Array.from(menu3.querySelectorAll('button'))
    await React.act(async () => { clickEl(menuItems3[1]) })
    assert.deepEqual(plain(inserted), [['日系大眼高光', '']])
  } finally {
    view.unmount()
    container.remove()
  }
})

test.after(() => {
  dom.restore?.()
})
