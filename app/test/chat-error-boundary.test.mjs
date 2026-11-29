// Regression tests for Issue #2552: Windows card / chat white-screen crash due to
// missing React ErrorBoundary around Chat, docks, and individual tool/interactive cards.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import React from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const appDir = fileURLToPath(new URL('..', import.meta.url))

function clickEl(el) {
  el.dispatchEvent({
    type: 'click',
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() {},
  })
}

async function loadBundledUi(entryContents) {
  const { outputFiles } = await build({
    stdin: {
      contents: entryContents,
      resolveDir: repoDir,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [`${appDir}/node_modules`],
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'chat-eb-primitives-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'primitives.js', namespace: 'ceb-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'ceb-stub' }, () => ({
          contents: `
            import { createElement as h } from 'react'
            export const MarkdownText = ({ text }) => h('div', { className: 'md_markdown' }, text)
            export const writeClipboard = async () => true
            export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
            export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
          `,
          loader: 'js',
        }))
      },
    }],
  })
  const mod = { exports: {} }
  const sandbox = {
    module: mod,
    exports: mod.exports,
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    localStorage: globalThis.localStorage,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: cb => setTimeout(cb, 0),
    cancelAnimationFrame: clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? ReactDOM : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)
  return mod.exports
}

test('ChatErrorBoundary catches throwing chat child, logs diagnostics, recovers on Retry, offers Reload on repeat failure, and resets on resetKey change', async () => {
  const { ChatErrorBoundary } = await import('../ui/src/error-boundary.js')
  const { clientErrors, clearClientErrors } = await import('../../ds-bot/src/client/diagnostics.js')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const logged = []
  const telemetry = []
  const origErr = console.error
  console.error = (...args) => logged.push(args)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let shouldThrow = true
    let renders = 0
    function FlakyChat({ label }) {
      renders += 1
      if (shouldThrow) throw new Error(`card crash in ${label}`)
      return React.createElement('div', { className: 'chat-ok' }, `Healthy ${label}`)
    }
    const actions = {
      telemetryClientError: payload => telemetry.push(payload),
    }

    // 1. Throwing child renders fallback pane instead of unmounting the app.
    await React.act(async () => {
      root.render(React.createElement('div', { className: 'shell-frame' },
        React.createElement('aside', { className: 'shell-side' }, 'Sidebar intact'),
        React.createElement(ChatErrorBoundary, {
          name: 'chat',
          resetKey: 'bot:session-1',
          variant: 'pane',
          actions,
        }, React.createElement(FlakyChat, { label: 'session-1' }))))
    })

    assert.equal(container.querySelector('.shell-side')?.textContent, 'Sidebar intact', 'sibling sidebar stays mounted')
    const errBox = container.querySelector('.dsb-chat-error')
    assert.ok(errBox, 'ChatErrorBoundary must render calm recovery pane')
    assert.match(errBox.textContent, /Couldn’t load this conversation/)
    assert.ok(clientErrors().some(e => e.text.includes('ui:chat: card crash in session-1')))
    assert.equal(telemetry.length, 1)
    assert.equal(telemetry[0].where, 'ui.chat')
    assert.ok(logged.length >= 1)

    // 2. Clicking Retry when error clears recovers the chat view.
    shouldThrow = false
    const retryBtn = [...errBox.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(retryBtn, 'fallback must expose Retry button')
    await React.act(async () => { clickEl(retryBtn) })

    assert.equal(container.querySelector('.dsb-chat-error'), null, 'fallback clears after Retry succeeds')
    assert.equal(container.querySelector('.chat-ok')?.textContent, 'Healthy session-1')

    // 3. Persistent failure after Retry also offers Reload window.
    shouldThrow = true
    let reloads = 0
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, {
        name: 'chat',
        resetKey: 'bot:session-2',
        variant: 'pane',
        actions,
        onReload: () => { reloads += 1 },
      }, React.createElement(FlakyChat, { label: 'session-2' })))
    })
    const firstRetry = [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry')
    assert.ok(firstRetry)
    await React.act(async () => { clickEl(firstRetry) })
    const reloadBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'Reload window')
    assert.ok(reloadBtn, 'persistent failure after Retry must offer Reload window')
    await React.act(async () => { clickEl(reloadBtn) })
    assert.equal(reloads, 1)

    // 4. Switching conversations (`resetKey` change) automatically resets the boundary without clicking Retry.
    shouldThrow = false
    const rendersBeforeSwitch = renders
    await React.act(async () => {
      root.render(React.createElement(ChatErrorBoundary, {
        name: 'chat',
        resetKey: 'bot:session-3',
        variant: 'pane',
        actions,
      }, React.createElement(FlakyChat, { label: 'session-3' })))
    })
    assert.equal(container.querySelector('.dsb-chat-error'), null, 'switching resetKey must clear failed state')
    assert.equal(container.querySelector('.chat-ok')?.textContent, 'Healthy session-3')
    assert.ok(renders > rendersBeforeSwitch)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('CardErrorBoundary and ToolCallCard isolate a single throwing card while sibling cards keep rendering', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { CardErrorBoundary, ToolCallCard, createSlotRegistry } = await loadBundledUi(`
    export { CardErrorBoundary } from './app/ui/src/error-boundary.js'
    export { ToolCallCard } from './app/ui/src/tool-card.js'
    export { createSlotRegistry } from './app/ui/src/slots.js'
  `)

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let crashFirst = true
    function BadCard() {
      if (crashFirst) throw new Error('broken card payload')
      return React.createElement('div', { className: 'card-1-ok' }, 'Card 1 recovered')
    }
    function GoodCard() {
      return React.createElement('div', { className: 'card-2-ok' }, 'Card 2 healthy')
    }

    // 1. Per-card CardErrorBoundary isolates BadCard while GoodCard renders normally.
    await React.act(async () => {
      root.render(React.createElement('div', { className: 'cards-list' },
        React.createElement(CardErrorBoundary, { name: 'dock:question', resetKey: 's1' },
          React.createElement(BadCard)),
        React.createElement(CardErrorBoundary, { name: 'dock:widget', resetKey: 's1' },
          React.createElement(GoodCard))))
    })
    assert.ok(container.querySelector('.dsb-card-error'), 'throwing card shows compact fallback')
    assert.equal(container.querySelector('.card-2-ok')?.textContent, 'Card 2 healthy', 'sibling card keeps rendering')

    // Retry recovers BadCard without unmounting GoodCard.
    crashFirst = false
    const retryBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.ok(retryBtn, 'card fallback renders a Retry button')
    await React.act(async () => { clickEl(retryBtn) })
    assert.equal(container.querySelector('.dsb-card-error'), null)
    assert.equal(container.querySelector('.card-1-ok')?.textContent, 'Card 1 recovered')
    assert.equal(container.querySelector('.card-2-ok')?.textContent, 'Card 2 healthy')

    // 2. ToolCallCard isolates throwing fallback views (both named unregistered tools via SlotOutlet
    // and orphan unnamed tool calls via CardErrorBoundary) while sibling ToolCallCards render cleanly.
    const registry = createSlotRegistry()
    const badBlock = { kind: 'tool-result', phase: 'result', callId: 'c-bad', name: 'ask_user', content: [] }
    const orphanBadBlock = { kind: 'tool-result', phase: 'result', callId: 'c-orphan', name: '', content: [] }
    const goodBlock = { kind: 'tool-result', phase: 'result', callId: 'c-good', name: 'read_file', argsRaw: '{"path":"a.txt"}', content: [{ type: 'text', text: 'ok' }] }

    await React.act(async () => {
      root.render(React.createElement('div', { className: 'transcript-tools' },
        React.createElement(ToolCallCard, {
          block: badBlock,
          registry,
          fallback: () => { throw new Error('card render threw') },
        }),
        React.createElement(ToolCallCard, {
          block: orphanBadBlock,
          registry,
          fallback: () => { throw new Error('orphan card render threw') },
        }),
        React.createElement(ToolCallCard, {
          block: goodBlock,
          registry,
        })))
    })

    assert.equal(container.querySelectorAll('.dsb-slot-error').length, 1, 'unregistered named tool fallback is isolated by SlotErrorBoundary')
    assert.equal(container.querySelectorAll('.dsb-card-error').length, 1, 'orphan unnamed tool fallback is isolated by CardErrorBoundary')
    assert.match(container.textContent, /read_file/, 'healthy sibling tool card still renders')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('ClassicQuestionDock tolerates malformed/null options without crashing', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { ClassicQuestionDock } = await loadBundledUi(`
    export { ClassicQuestionDock } from './app/ui/src/classic-questions.js'
  `)

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const entry = {
      id: 'q-malformed',
      callId: 'c-q',
      sessionId: 's-win',
      mode: 'blocking',
      questions: [
        null,
        {
          id: 'q1',
          question: 'Pick a path',
          options: [null, 'Plain string option', { label: 'Object option' }, { description: 'missing label' }],
        },
      ],
    }
    await React.act(async () => {
      root.render(React.createElement(ClassicQuestionDock, {
        sessionId: 's-win',
        useUserQuestions: sel => sel([entry]),
        useRoster: sel => sel({ prefs: {} }),
        actions: { answerUserQuestion: async () => {}, dismissUserQuestion: async () => {} },
      }))
    })
    assert.match(container.textContent, /Pick a path/)
    assert.match(container.textContent, /Plain string option/)
    assert.match(container.textContent, /Object option/)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
  }
})

test('app.js, main.js, chat.js, and composer-area.js wire ErrorBoundaries across Chat, Transcript, ComposerArea, and docks', () => {
  const appSrc = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
  const mainSrc = readFileSync(new URL('../ui/src/main.js', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../ui/src/chat.js', import.meta.url), 'utf8')
  const composerSrc = readFileSync(new URL('../ui/src/composer-area.js', import.meta.url), 'utf8')

  assert.match(mainSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'app'/, 'main.js wraps root App in ChatErrorBoundary')
  assert.match(appSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'chat'/, 'app.js wraps Chat in ChatErrorBoundary with resetKey')
  assert.match(appSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'header'/, 'app.js wraps HeaderPill/ClassicHeader in ChatErrorBoundary')
  assert.match(chatSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'transcript'/, 'chat.js wraps Transcript in ChatErrorBoundary')
  assert.match(chatSrc, /h\(ChatErrorBoundary,\s*\{\s*name:\s*'composer'/, 'chat.js wraps ComposerArea in ChatErrorBoundary')
  assert.match(composerSrc, /h\(CardErrorBoundary,/, 'composer-area.js wraps interactive docks in CardErrorBoundary')
  assert.match(composerSrc, /dock\('queue',\s*h\(MemoDesktopQueueDock,/, 'composer-area.js wraps MemoDesktopQueueDock in dock("queue", ...)')

  const cssSrc = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
  const cardErrorRule = cssSrc.match(/^\.dsb-card-error\{[^}]*\}/m)?.[0] ?? ''
  assert.match(cardErrorRule, /pointer-events:\s*auto/, '.dsb-card-error must set pointer-events: auto so Retry stays clickable inside .dsb-head')
})

test('CardErrorBoundary resets retryCount after clean recovery so a second independent crash still offers Retry without double-remounting', async () => {
  const { CardErrorBoundary } = await import('../ui/src/error-boundary.js')
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    let shouldThrow = true
    let mounts = 0
    function RecoverableDock({ tick }) {
      React.useEffect(() => {
        mounts += 1
      }, [])
      if (shouldThrow) throw new Error(`transient dock error ${tick}`)
      return React.createElement('div', { className: 'dock-ok' }, `Dock healthy ${tick}`)
    }

    // 1. First crash shows Retry.
    await React.act(async () => {
      root.render(React.createElement(CardErrorBoundary, { name: 'dock:question', resetKey: 's1' },
        React.createElement(RecoverableDock, { tick: 1 })))
    })
    const firstBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(firstBtn?.textContent, 'Retry')

    // 2. Retry succeeds -> child mounts once and retryCount resets cleanly without remounting child again.
    shouldThrow = false
    await React.act(async () => { clickEl(firstBtn) })
    assert.equal(container.querySelector('.dsb-card-error'), null)
    assert.equal(container.querySelector('.dock-ok')?.textContent, 'Dock healthy 1')
    assert.equal(mounts, 1, 'resetting retryCount after recovery must not remount the recovered child')

    // 3. Later independent crash on the SAME resetKey must still offer Retry (not Reload window).
    shouldThrow = true
    await React.act(async () => {
      root.render(React.createElement(CardErrorBoundary, { name: 'dock:question', resetKey: 's1' },
        React.createElement(RecoverableDock, { tick: 2 })))
    })
    const secondBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(secondBtn?.textContent, 'Retry', 'second independent crash after clean recovery must still offer Retry')

    // 4. If Retry immediately fails again, escalate to Reload window.
    await React.act(async () => { clickEl(secondBtn) })
    const reloadBtn = container.querySelector('.dsb-card-error')?.querySelector('button')
    assert.equal(reloadBtn?.textContent, 'Reload window', 'persistent failure on Retry must escalate to Reload window')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})

test('ComposerArea isolates a crashing MemoDesktopQueueDock in dock:queue without taking down the Composer', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { ComposerArea } = await loadBundledUi(`
    export { ComposerArea } from './app/ui/src/composer-area.js'
  `)

  const origErr = console.error
  console.error = () => {}

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const emptyRoster = { bots: [], byId: {}, rooms: [], roomsById: {}, prefs: {}, ready: true }
    const hooks = {
      useRoster: sel => sel(emptyRoster),
      useSessionStatus: sel => sel(new Map()),
      useSessions: sel => sel({ ids: [], byId: {} }),
      useUi: sel => sel({}),
      // Malformed file block (`attachment: null`) crashes QueueDockPresenter/QueueFile while Composer stays healthy.
      useSessionQueues: sel => sel({
        's-q': [{ id: 'q1', source: { kind: 'user' }, content: [{ type: 'file', attachment: null }] }],
      }),
    }
    await React.act(async () => {
      root.render(React.createElement(ComposerArea, {
        activeSessionId: 's-q',
        botId: 'b1',
        isRoom: false,
        isClassic: false,
        name: 'Chief',
        locked: false,
        waitingForModel: false,
        readOnly: false,
        viewingSubagent: false,
        dmWriting: false,
        pendingQueue: [],
        onSend: async () => {},
        onStop: async () => {},
        actions: { speech: () => ({}) },
        hooks,
      }))
    })
    const queueErr = [...container.querySelectorAll('.dsb-card-error')]
      .find(el => el.getAttribute('data-boundary') === 'dock:queue')
    assert.ok(queueErr, 'crashing MemoDesktopQueueDock must render isolated dock:queue fallback')
    assert.ok(container.querySelector('.dsb-composer'), 'Composer must stay mounted when queue dock crashes')
    assert.ok(container.querySelector('textarea'), 'Composer textarea must stay interactive when queue dock crashes')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    console.error = origErr
  }
})
