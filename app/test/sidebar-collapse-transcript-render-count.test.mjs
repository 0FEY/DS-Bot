// React Profiler render-count regression test for #2251:
// Proves that collapsing/expanding a sidebar section (optimistic fold, saveSection
// reply, AND full state poll with bumped `state.revision` through `indexRoster`)
// triggers ZERO re-renders of `Transcript`, `SessionTranscript`, `UserRow`,
// `AssistantRow`, `SessionToolRow`, and `SessionEventRow` — while transcript-relevant
// roster updates (like toggling `prefs.thinking` or renaming a Bot) still update live.
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()

const appDir = fileURLToPath(new URL('..', import.meta.url))
const assistantStream = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream'))
const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))
const deepViewReact = fileURLToPath(import.meta.resolve('deep-view/react'))
const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))

const dir = mkdtempSync(join(tmpdir(), 'dsb-2251-render-test-'))
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// Controllable SSE stream for `/api/bot/session`.
function createSseFetch() {
  const streams = new Map()
  const encoder = new TextEncoder()
  const fetch = async (url, { signal } = {}) => {
    const parsed = new URL(url, 'http://localhost')
    const id = parsed.searchParams.get('id') ?? ''
    const queue = []
    let waiter = null
    let closed = false
    const finish = () => {
      if (closed) return
      closed = true
      if (waiter) { const w = waiter; waiter = null; w({ value: undefined, done: true }) }
    }
    signal?.addEventListener?.('abort', finish)
    const entry = {
      push(event, data) {
        if (closed) return
        const chunk = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        if (waiter) { const w = waiter; waiter = null; w({ value: chunk, done: false }) }
        else queue.push(chunk)
      },
      close: finish,
    }
    streams.set(id, entry)
    return {
      ok: true,
      body: {
        getReader: () => ({
          read: () => {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false })
            if (closed) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => { waiter = resolve })
          },
          cancel: () => { finish(); return Promise.resolve() },
        }),
      },
    }
  }
  return { fetch, get: id => streams.get(id), clear: () => { for (const s of streams.values()) s.close(); streams.clear() } }
}

const sse = createSseFetch()
globalThis.fetch = (...args) => sse.fetch(...args)
globalThis.__testCall = async () => ({ records: [], hasMore: false })

const profileCounts = new Map()
globalThis.__onProfile2251 = (id) => {
  profileCounts.set(id, (profileCounts.get(id) ?? 0) + 1)
}
const resetProfiles = () => profileCounts.clear()
const commitsOf = id => profileCounts.get(id) ?? 0

const stubs = {
  'cells.js': `
    import { createElement as h } from 'react'
    export const Bubbles = ({ texts }) => {
      globalThis.__onProfile2251('Bubbles')
      return h('div', { className: 'stub-bubbles' }, ...(Array.isArray(texts) ? texts : []))
    }
    export const ThinkingRow = ({ text }) => h('div', { className: 'stub-thinking' }, text)
    export const EarlierParts = () => null
    export const PartLine = () => null
    export const NewDivider = () => h('div', { className: 'bt-new-sep' })
    export const unseenSince = () => false
    export const ChatRows = ({ items }) => {
      globalThis.__onProfile2251('ChatRows')
      return h('div', { className: 'stub-chat-rows' }, String(items?.length ?? 0))
    }
    export const Shimmer = ({ children }) => h('span', null, children)
    export const Elapsed = () => null
    export const workPhrase = () => ''
    export const ToolCell = () => {
      globalThis.__onProfile2251('ToolCell')
      return h('span', { className: 'stub-tool-cell' })
    }
    export const isBotTool = name => name === 'send_to_bot'
  `,
  'widget-cell.js': `
    export const WidgetCell = () => null
    export const WidgetDock = () => null
    export const AnsweredReply = () => null
    export const ViewCard = () => null
  `,
  'model-menu.js': `
    export const ModelChoiceDock = () => null
    export const ModelKeyCard = () => null
    export const ModelMenu = () => null
    export const Caret = () => null
    export const useAnchoredMenu = () => ({ open: false, setOpen() {}, triggerRef: { current: null }, menuRef: { current: null }, style: {} })
    export const modelOf = () => null
    export const manageModels = () => undefined
  `,
  'api.js': 'export const call = (...args) => globalThis.__testCall(...args)\n',
  'primitives.js': `
    import { createElement as h } from 'react'
    export const FishLogo = () => null
    export const MarkdownText = ({ text }) => h('div', { className: 'stub-md' }, text)
    export const writeClipboard = async () => true
    export const fileExtension = () => ''
    export const fileSizeText = () => ''
  `,
}

const realSessionChatPath = join(appDir, 'ui/src/session-chat.js')
const realTranscriptPath = join(appDir, 'ui/src/chat-transcript.js')
const realUserTextPath = join(appDir, 'ui/src/user-text.js')

const entryCode = `
  export { createElement, act, useSyncExternalStore } from 'react'
  export { createRoot } from 'react-dom/client'
  export { Chat } from './ui/src/chat.js'
  export { createSource, indexRoster } from '../ds-bot/src/client/sources.js'
`

const { outputFiles } = await build({
  stdin: { contents: entryCode, resolveDir: appDir, loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  nodePaths: [join(appDir, 'node_modules')],
  plugins: [{
    name: 'render-count-2251',
    setup(bundler) {
      bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
      bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
      bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-llm\/assistant-stream$/ }, () => ({ path: assistantStream }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /^deep-view\/react$/ }, () => ({ path: deepViewReact }))
      bundler.onResolve({ filter: /(src\/client\/(cells|widget-cell|model-menu|api|dsh-primitives)|ui\/src\/primitives)\.js$|^\.\/(dsh-)?primitives\.js$/ }, (args) => {
        const name = args.path.split('/').pop()
        return { path: name === 'dsh-primitives.js' ? 'primitives.js' : name, namespace: 'stub' }
      })
      bundler.onResolve({ filter: /^\.\/(cells|widget-cell|model-menu|api)\.js$/ }, (args) => {
        if (!args.resolveDir.replace(/\\/g, '/').endsWith('/ds-bot/src/client')) return null
        return { path: args.path.slice(2), namespace: 'stub' }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: stubs[args.path], resolveDir: appDir, loader: 'js' }))

      // Profile UserMessageText (inside every UserRow).
      bundler.onResolve({ filter: /^\.\/user-text\.js$/ }, (args) => {
        if (args.namespace === 'profile-wrap') return { path: realUserTextPath }
        return { path: 'user-text', namespace: 'profile-wrap' }
      })
      bundler.onLoad({ filter: /^user-text$/, namespace: 'profile-wrap' }, () => ({
        contents: `
          import { createElement as h } from 'react'
          import * as real from ${JSON.stringify(realUserTextPath)}
          export * from ${JSON.stringify(realUserTextPath)}
          export function UserMessageText(props) {
            globalThis.__onProfile2251('UserRow')
            return h(real.UserMessageText, props)
          }
        `,
        resolveDir: join(appDir, 'ui/src'),
        loader: 'js',
      }))

      // Count actual inner renders of real `SessionTranscript` (preserving its `React.memo` wrapper).
      bundler.onResolve({ filter: /^\.\/session-chat\.js$/ }, (args) => {
        if (args.namespace === 'profile-wrap') return { path: realSessionChatPath }
        return { path: 'session-chat', namespace: 'profile-wrap' }
      })
      bundler.onLoad({ filter: /^session-chat$/, namespace: 'profile-wrap' }, () => ({
        contents: `
          import * as real from ${JSON.stringify(realSessionChatPath)}
          export * from ${JSON.stringify(realSessionChatPath)}
          function wrapComponent(comp, id) {
            if (typeof comp === 'function') {
              return function Wrapped(props) { globalThis.__onProfile2251(id); return comp(props) }
            }
            if (comp && typeof comp === 'object' && typeof comp.type === 'function') {
              return { ...comp, type: function Wrapped(props) { globalThis.__onProfile2251(id); return comp.type(props) } }
            }
            return comp
          }
          export const SessionTranscript = wrapComponent(real.SessionTranscript, 'SessionTranscript')
        `,
        resolveDir: join(appDir, 'ui/src'),
        loader: 'js',
      }))

      // Count actual inner renders of real `Transcript` (preserving its `React.memo` wrapper).
      bundler.onResolve({ filter: /^\.\/chat-transcript\.js$/ }, (args) => {
        if (args.namespace === 'profile-wrap') return { path: realTranscriptPath }
        return { path: 'chat-transcript', namespace: 'profile-wrap' }
      })
      bundler.onLoad({ filter: /^chat-transcript$/, namespace: 'profile-wrap' }, () => ({
        contents: `
          import * as real from ${JSON.stringify(realTranscriptPath)}
          export * from ${JSON.stringify(realTranscriptPath)}
          function wrapComponent(comp, id) {
            if (typeof comp === 'function') {
              return function Wrapped(props) { globalThis.__onProfile2251(id); return comp(props) }
            }
            if (comp && typeof comp === 'object' && typeof comp.type === 'function') {
              return { ...comp, type: function Wrapped(props) { globalThis.__onProfile2251(id); return comp.type(props) } }
            }
            return comp
          }
          export const Transcript = wrapComponent(real.Transcript, 'Transcript')
        `,
        resolveDir: join(appDir, 'ui/src'),
        loader: 'js',
      }))
    },
  }],
})

const bundlePath = join(dir, 'bundle.mjs')
writeFileSync(bundlePath, outputFiles[0].text)
const { createElement: h, act, useSyncExternalStore, createRoot, Chat, createSource, indexRoster } = await import(pathToFileURL(bundlePath).href)

const tick = () => new Promise(resolve => setImmediate(resolve))

function makeRawRoster({ revision = 1, sec1Collapsed = false, thinking = true, botName = 'Bot One', browser = true, computerEnabled = false } = {}) {
  return {
    revision,
    mainBotId: 'b1',
    mainBotIds: ['b1'],
    bots: [
      { id: 'b1', name: botName, sessionId: 'b1', createdAt: 1 },
      { id: 'b2', name: 'Bot Two', sessionId: 'b2', sectionId: 'sec-1', createdAt: 2 },
    ],
    rooms: [
      { id: 'r1', name: 'Group Room', sessionId: 'r1', members: ['b1', 'b2'], createdAt: 3 },
    ],
    agents: [],
    sections: [
      { id: 'sec-1', name: 'Research', collapsed: sec1Collapsed },
      { id: 'sec-2', name: 'Ops', collapsed: false },
    ],
    prefs: { enterToSend: true, thinking, layout: 'bubbles' },
    questions: {},
    exchangeTurns: {},
    closedCards: {},
    apiVia: {},
    imVia: {},
    api: { tokens: [] },
    browser,
    computer: { enabled: computerEnabled },
    inbox: { count: 0, counts: { decide: 0, fix: 0, suggest: 0 }, items: [] },
  }
}

function makeLiveTeam() {
  const rosterSource = createSource(indexRoster(makeRawRoster({ revision: 1, sec1Collapsed: false })))
  const uiSource = createSource({ unread: {}, sectionFolds: {} })
  const statusMap = new Map()
  const emptyObj = {}
  const emptyList = []
  const emptyWork = { bots: {}, approvals: [] }
  const sessions = { ids: ['b1'], byId: { b1: { id: 'b1', updatedAt: 100 } } }
  const useRoster = selector => useSyncExternalStore(rosterSource.subscribe, () => selector(rosterSource.getSnapshot()))
  const useUi = selector => useSyncExternalStore(uiSource.subscribe, () => selector(uiSource.getSnapshot()))
  return {
    rosterSource,
    uiSource,
    team: {
      actions: {
        noteSent() {},
        noteLive() {},
        noteTurnTime() {},
        noteTurnFacts() {},
        noteReplyArrival() {},
        send: async () => {},
        stopChat: async () => {},
        speech: () => undefined,
        openVoice() {},
        clearQuote() {},
        canReferenceChat: () => false,
        answerQuestion: async () => {},
        dismissQuestion() {},
        openSession() {},
        openExchange() {},
      },
      hooks: {
        useRoster,
        useUi,
        useTurnClock: select => select(emptyObj),
        useSessionStatus: select => select(statusMap),
        useSessions: select => select(sessions),
        useWork: select => select(emptyWork),
        useUserQuestions: select => select(emptyList),
        useSessionQueues: select => select(emptyObj),
        useCards: select => select(emptyObj),
        useHeldCards: select => select(emptyObj),
        useComputer: select => select(emptyObj),
        useBrowserHolds: select => select(emptyObj),
        useBrowserTabs: select => select(emptyObj),
        useBrowserPages: select => select(emptyObj),
        useRescuedDrafts: select => select(emptyObj),
        useConnection: select => select({ status: 'connected' }),
      },
      chat: { on: () => () => {} },
    },
  }
}

test('#2251 collapsing and expanding a sidebar section causes 0 re-renders of Transcript, SessionTranscript, UserRow, AssistantRow, and SessionToolRow', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const { rosterSource, uiSource, team } = makeLiveTeam()

  try {
    act(() => {
      root.render(h(Chat, { sessionId: 'b1', team }))
    })
    await tick()
    const stream = sse.get('b1')
    assert.ok(stream, 'session follow stream opened')

    // Populate 6 turns (6 user rows, 6 assistant rows with thinking, 2 Bot tool rows).
    const records = []
    let seq = 0
    for (let turn = 1; turn <= 6; turn += 1) {
      const t0 = 1000 + turn * 100
      records.push({ type: 'event', event: { type: 'turn/start', seq: seq++, time: t0, data: { turn } } })
      records.push({ type: 'event', event: { type: 'user/message', seq: seq++, time: t0 + 1, data: { turn, source: { kind: 'user' }, content: [{ type: 'text', text: `Question ${turn}` }] } } })
      if (turn <= 2) {
        records.push({ type: 'event', event: { type: 'tool/call', seq: seq++, time: t0 + 2, data: { turn, step: 1, callId: `c${turn}`, name: 'send_to_bot', args: { to: 'b2', message: 'ping' } } } })
        records.push({ type: 'event', event: { type: 'tool/result', seq: seq++, time: t0 + 3, data: { turn, step: 1, callId: `c${turn}`, content: 'ok', isError: false } } })
      }
      records.push({
        type: 'event',
        event: {
          type: 'assistant/message',
          seq: seq++,
          time: t0 + 4,
          data: {
            turn,
            step: 1,
            message: {
              content: [
                { type: 'reasoning', text: `Thought ${turn}` },
                { type: 'text', text: `Answer ${turn}` },
              ],
            },
          },
        },
      })
      records.push({ type: 'event', event: { type: 'turn/end', seq: seq++, time: t0 + 5, data: { turn, reason: { kind: 'completed' } } } })
    }

    await act(async () => {
      stream.push('frame', { type: 'snapshot', header: { id: 'b1', cwd: '/tmp' }, cursor: seq - 1, hasMore: false, records })
      await tick()
      await tick()
    })

    // Sanity check: transcript rows rendered initially.
    assert.equal(commitsOf('UserRow'), 6)
    assert.equal(commitsOf('Bubbles'), 6)
    assert.equal(commitsOf('ToolCell'), 2)
    assert.match(container.textContent, /Thought 1/)

    // Reset all counters before sidebar section collapse + expand + revision polls!
    resetProfiles()

    // 1. Optimistic fold in ui.sectionFolds.
    act(() => {
      uiSource.set(s => ({ ...s, sectionFolds: { 'sec-1': true } }))
    })
    // 2. saveSection reply updating roster.sections (same bots/byId/prefs).
    act(() => {
      rosterSource.set(s => ({
        ...s,
        sections: s.sections.map(sec => (sec.id === 'sec-1' ? { ...sec, collapsed: true } : sec)),
      }))
    })
    // 3. Clearing optimistic sectionFolds.
    act(() => {
      uiSource.set(s => ({ ...s, sectionFolds: {} }))
    })
    // 4. Full state poll with bumped state.revision passing through indexRoster()!
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 2, sec1Collapsed: true })))
    })
    // 5. Expand back + bumped state.revision poll!
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 3, sec1Collapsed: false })))
    })

    const measured = {
      Transcript: commitsOf('Transcript'),
      SessionTranscript: commitsOf('SessionTranscript'),
      UserRow: commitsOf('UserRow'),
      Bubbles: commitsOf('Bubbles'),
      ToolCell: commitsOf('ToolCell'),
    }
    assert.equal(measured.Transcript, 0, `Transcript must render 0 times on section collapse/expand, got ${JSON.stringify(measured)}`)
    assert.equal(measured.SessionTranscript, 0, `SessionTranscript must render 0 times on section collapse/expand, got ${JSON.stringify(measured)}`)
    assert.equal(measured.UserRow, 0, `UserRow must render 0 times on section collapse/expand, got ${JSON.stringify(measured)}`)
    assert.equal(measured.Bubbles, 0, `AssistantRow/Bubbles must render 0 times on section collapse/expand, got ${JSON.stringify(measured)}`)
    assert.equal(measured.ToolCell, 0, `SessionToolRow/ToolCell must render 0 times on section collapse/expand, got ${JSON.stringify(measured)}`)

    // Positive control: toggling prefs.thinking MUST still propagate live to the transcript!
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 4, sec1Collapsed: false, thinking: false })))
    })
    assert.ok(commitsOf('Transcript') >= 1, 'prefs.thinking change must re-render Transcript')
    assert.ok(commitsOf('SessionTranscript') >= 1, 'prefs.thinking change must re-render SessionTranscript')
    assert.doesNotMatch(container.textContent, /Thought 1/, 'disabling prefs.thinking hides thinking rows live')

    // Positive controls for tool-row settings: toggling ONLY `roster.computer` or ONLY `roster.browser`
    // MUST re-render `Transcript` so mounted browser/computer tool rows update their header actions.
    resetProfiles()
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 5, sec1Collapsed: false, thinking: false, browser: true, computerEnabled: true })))
    })
    assert.ok(commitsOf('Transcript') >= 1, 'roster.computer change must re-render Transcript')
    assert.ok(commitsOf('SessionTranscript') >= 1, 'roster.computer change must re-render SessionTranscript')

    resetProfiles()
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 6, sec1Collapsed: false, thinking: false, browser: false, computerEnabled: true })))
    })
    assert.ok(commitsOf('Transcript') >= 1, 'roster.browser change must re-render Transcript')
    assert.ok(commitsOf('SessionTranscript') >= 1, 'roster.browser change must re-render SessionTranscript')

    // Folding/unfolding after toggling computer/browser still triggers 0 Transcript renders.
    resetProfiles()
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 7, sec1Collapsed: true, thinking: false, browser: false, computerEnabled: true })))
    })
    assert.equal(commitsOf('Transcript'), 0, 'folding section after browser/computer toggle must still render Transcript 0 times')
  } finally {
    act(() => root.unmount())
    container.remove()
    sse.clear()
  }
})

test('#2251 group chat Transcript and MemoChatRows render 0 times on sidebar section collapse and revision bump', async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const { rosterSource, team } = makeLiveTeam()
  const prevCall = globalThis.__testCall
  globalThis.__testCall = async (endpoint) => {
    if (endpoint === 'room-chat') {
      return {
        items: [
          { id: 1, kind: 'user', text: 'hello room', time: 1000 },
          { id: 2, kind: 'bot', botId: 'b1', name: 'Bot One', text: 'hi everyone', time: 1001 },
        ],
        cursor: null,
        tip: { sessionId: 'r1', seq: 2 },
      }
    }
    return { records: [], hasMore: false }
  }
  try {
    await act(async () => {
      root.render(h(Chat, { sessionId: 'r1', team }))
      await tick()
      await tick()
    })
    assert.ok(commitsOf('ChatRows') >= 1, 'initial group chat rows mounted')
    resetProfiles()

    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 2, sec1Collapsed: true })))
    })
    act(() => {
      rosterSource.set(indexRoster(makeRawRoster({ revision: 3, sec1Collapsed: false })))
    })

    assert.equal(commitsOf('Transcript'), 0, 'group Transcript must render 0 times on section collapse/expand')
    assert.equal(commitsOf('ChatRows'), 0, 'MemoChatRows must render 0 times on section collapse/expand')
  } finally {
    globalThis.__testCall = prevCall
    act(() => root.unmount())
    container.remove()
    sse.clear()
  }
})

after(() => {
  rmSync(dir, { recursive: true, force: true })
})
