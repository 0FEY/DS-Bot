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
      const cards = /^\.\/(btw|computer|connectors|error-boundary|handoff-card|learning-card|model-menu|queue-card|questions|secret-card|widget-cell|work-pause-card|memo)\.js$/
      bundler.onResolve({ filter: cards }, args => ({ path: args.path.slice(2), namespace: 'card' }))
      bundler.onLoad({ filter: /.*/, namespace: 'card' }, () => ({
        contents: `const none = () => null
          export const memo = fn => fn, wrapCellBoundary = node => node
          export const BtwTail = none, AppAccessTail = none, ComputerHandoffTail = none, ConnectorTail = none, MailTail = none
          export const HandoffTail = none, LearningTail = none, ModelChoiceTail = none, QuestionTail = none, SecretTail = none
          export const WidgetTail = none, WorkPauseTail = none
          export const SessionQueueTail = none, QuestionCard = none`,
        loader: 'js',
      }))
    },
  }],
})

function page({ flow = null } = {}) {
  const nodes = []
  const parentNode = {
    insertBefore(node, ref) {
      node.parentNode = parentNode
      node.nextSibling = ref
      node.remove = () => { nodes.splice(nodes.indexOf(node), 1) }
      nodes.push(node)
    },
  }
  const seat = { parentNode }
  const anchor = { closest: selector => (selector === '[data-composer-seat]' ? seat : null) }
  const state = { flow }
  let observe = () => {}
  let host = null
  let stop = () => {}
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: 'fragment',
    useRef: () => ({ current: anchor }),
    useState: () => [host, (next) => { host = next }],
    useLayoutEffect: (effect) => { stop = effect() },
  }
  const module = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module, exports: module.exports,
    require: name => (name === 'react' ? react : { createPortal: (node, target) => ({ portal: node, target }) }),
    document: { body: {}, querySelector: () => state.flow, createElement: () => ({}) },
    MutationObserver: class { constructor(fn) { observe = fn } observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { fn(); return 0 }, cancelAnimationFrame() {},
  })
  const mount = module.exports.PluginTail({})
  mount.type(mount.props)
  return { nodes, seat, state, mutate: () => observe(), host: () => host, stop: () => stop() }
}

test('a blank Session draws its cards on the page, ahead of the composer seat', () => {
  const view = page()
  assert.equal(view.nodes.length, 1)
  assert.equal(view.host(), view.nodes[0])
  assert.equal(view.nodes[0].nextSibling, view.seat)
  view.mutate()
  assert.equal(view.nodes.length, 1, 'later changes reuse the same place')
})

test('once the transcript appears the cards move to its end', () => {
  const view = page()
  const flow = { isConnected: true }
  view.state.flow = flow
  view.mutate()
  assert.equal(view.host(), flow)
  assert.equal(view.nodes.length, 0)
})

test('leaving the chat removes the place made for a blank Session', () => {
  const view = page()
  view.stop()
  assert.equal(view.nodes.length, 0)
})
