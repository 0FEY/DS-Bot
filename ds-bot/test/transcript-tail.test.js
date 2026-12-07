import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// The plugin form can only mount around the composer, so its cards are moved out: to the
// end of the transcript, or onto the empty page of a blank Session.
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/plugin-tail.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'cards',
    setup(bundler) {
      const cards = /^\.\/(approval-card|btw|computer|connectors|error-boundary|handoff-card|learning-card|model-menu|queue-card|questions|secret-card|widget-cell|work-pause-card|memo)\.js$/
      bundler.onResolve({ filter: cards }, args => ({ path: args.path.slice(2), namespace: 'card' }))
      bundler.onLoad({ filter: /.*/, namespace: 'card' }, () => ({
        contents: `const none = () => null
          export const memo = fn => fn, wrapCellBoundary = node => node
          export const BtwTail = none, AppAccessTail = none, ComputerHandoffTail = none, ConnectorTail = none, MailTail = none
          export const HandoffTail = none, LearningTail = none, ModelChoiceTail = none, QuestionTail = none, SecretTail = none
          export const WidgetTail = none, WorkPauseTail = none
          export const SessionQueueTail = none, QuestionCard = none, ToolApprovalCard = 'approval-card'`,
        loader: 'js',
      }))
    },
  }],
})

// One composer seat with its siblings in order, and as many mounted tails as asked for.
function world() {
  const seat = { className: 'seat' }
  const nodes = [seat]
  let moves = 0
  const link = node => Object.defineProperty(node, 'nextSibling', { get: () => nodes[nodes.indexOf(node) + 1] ?? null, configurable: true })
  const drop = node => { const at = nodes.indexOf(node); if (at !== -1) nodes.splice(at, 1) }
  const parentNode = {
    insertBefore(node, ref) {
      moves += 1
      drop(node)
      link(node)
      node.parentNode = parentNode
      node.remove = () => drop(node)
      nodes.splice(nodes.indexOf(ref), 0, node)
    },
  }
  seat.parentNode = parentNode
  const anchor = { closest: selector => (selector === '[data-composer-seat]' ? seat : null) }
  const state = { flow: null }
  const observers = []
  let current = null
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.length > 1 ? children : children[0] } }),
    Fragment: 'fragment',
    useRef: () => ({ current: anchor }),
    useState: () => { const tail = current; return [tail.host, (next) => { tail.host = next }] },
    useLayoutEffect: (effect) => { current.stop = effect() },
    useCallback: fn => fn,
  }
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => (name === 'react' ? react : { createPortal: (node, target) => ({ portal: node, target }) }),
    document: { body: {}, querySelector: () => state.flow, createElement: () => ({}) },
    MutationObserver: class { constructor(fn) { observers.push(fn) } observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { fn(); return 0 }, cancelAnimationFrame() {},
  })
  return {
    ...module.exports,
    seat, state,
    pages: () => nodes.filter(node => node !== seat),
    moves: () => moves,
    mutate: () => observers.forEach(fn => fn()),
    // Mounts an element whose type is IntoTranscript, as React would.
    mount(element) {
      current = { host: null, stop: () => {} }
      const tail = current
      element.type(element.props)
      return tail
    },
  }
}

test('a blank Session draws its cards on the page, ahead of the composer seat', () => {
  const view = world()
  const tail = view.mount(view.PluginTail({}))
  assert.equal(view.pages().length, 1)
  assert.equal(tail.host, view.pages()[0])
  assert.equal(view.pages()[0].nextSibling, view.seat)
  view.mutate()
  assert.equal(view.moves(), 1, 'later changes leave it where it is')
})

test('two tails waiting on a blank Session do not keep moving each other', () => {
  const view = world()
  view.mount(view.PluginTail({}))
  view.mount(view.TranscriptQuestion({}).props.children)
  for (let round = 0; round < 5; round += 1) view.mutate()
  assert.equal(view.pages().length, 2)
  assert.equal(view.moves(), 2, 'one insert each')
})

test('once the transcript appears the cards move to its end', () => {
  const view = world()
  const tail = view.mount(view.PluginTail({}))
  const flow = { isConnected: true }
  view.state.flow = flow
  view.mutate()
  assert.equal(tail.host, flow)
  assert.equal(view.pages().length, 0)
})

test('leaving the chat removes the place made for a blank Session', () => {
  const view = world()
  view.mount(view.PluginTail({})).stop()
  assert.equal(view.pages().length, 0)
})

test('an approval takeover leaves the card under its call, else draws one that answers DSH', () => {
  const view = world()
  const answers = []
  const matched = { key: 'ask-1', callId: 'call-1', toolName: 'bash', reason: 'writes outside', answerable: true, answer: choice => answers.push(choice) }
  const shown = cards => read => read({ s1: cards })
  const drawn = view.TranscriptApproval({ matched, sessionId: 's1', useCards: shown({ 'approval-call:call-1': 1 }) })
  assert.equal(drawn.props.className, 'bt-takeover')
  assert.equal(drawn.props.children, null, 'nothing is drawn a second time')

  // Another call's card, or an ask without a call, never hides this one
  for (const ask of [matched, { ...matched, callId: undefined }]) {
    const other = view.TranscriptApproval({ matched: ask, sessionId: 's1', useCards: shown({ 'approval:a': 1, 'approval-call:call-2': 1, 'approval-call:undefined': 1 }) })
    assert.notEqual(other.props.children, null)
  }

  const alone = view.TranscriptApproval({ matched, sessionId: 's1', useCards: shown({ 'approval-call:call-1': 0 }) })
  const card = alone.props.children.props.children.props.children
  assert.equal(card.type, 'approval-card')
  card.props.actions.answerApproval('ask-1', 'allow')
  card.props.actions.answerApproval('ask-1', 'reject')
  assert.deepEqual(answers, ['allowed-once', 'rejected'])
})
