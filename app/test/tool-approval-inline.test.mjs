import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// A tool call waiting for approval draws the approval card under itself in the
// transcript, like every other request card, instead of only above the composer.
const { outputFiles } = await build({
  stdin: {
    contents: "export { ToolCallCard } from './app/ui/src/tool-card.js'\nexport { InlineToolApproval } from './app/ui/src/lazy-client/approval-dock-lazy.js'\nexport { SessionToolRow } from './app/ui/src/session-chat.js'",
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    loader: 'js',
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'tool-approval-inline-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /(dsh-primitives|primitives)\.js$/ }, () => ({ path: 'primitives.js', namespace: 'tai-stub' }))
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-/ }, args => ({ path: args.path, namespace: 'tai-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'tai-stub' }, () => ({
        contents: 'export const MarkdownText = ({ text }) => text; export const writeClipboard = async () => true; export const fileExtension = () => ""; export const fileSizeText = () => ""; export default {}',
        loader: 'js',
      }))
    },
  }],
})

const react = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.flat(Infinity) } }),
  Fragment: 'fragment',
  Suspense: ({ children }) => children,
  Component: class { constructor(props) { this.props = props; this.state = {} } },
  lazy: () => () => null,
  memo: fn => fn,
  createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
  useContext: ctx => ctx?._currentValue,
  useState: init => [typeof init === 'function' ? init() : init, () => {}],
  useRef: init => ({ current: init }),
  useMemo: fn => fn(),
  useCallback: fn => fn,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useSyncExternalStore: (_s, get) => get(),
  useId: () => 'id',
}
const mod = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module: mod, exports: mod.exports, console, setTimeout, clearTimeout, queueMicrotask,
  window: { addEventListener() {}, removeEventListener() {}, location: { href: 'http://x/' } },
  document: { addEventListener() {}, removeEventListener() {}, querySelector: () => null },
  require: id => (id === 'react' ? react : {}),
})
const { ToolCallCard, InlineToolApproval, SessionToolRow } = mod.exports

const all = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) all(child, pred, out); return out }
  if (pred(node)) out.push(node)
  all(node.props?.children, pred, out)
  return out
}

test('a tool call renders its pending approval inline, matched by call id in its own Session', () => {
  const block = { kind: 'tool', callId: 'call-7', name: 'bash', call: { name: 'bash', arguments: { command: 'echo ok' } } }
  const work = { approvals: [{ id: 'ap-1', callId: 'call-7', sessionId: 's1', tool: 'bash', answerable: true }] }
  const branch = ToolCallCard({ block, sessionId: 's1', hooks: { useWork: pick => pick(work) }, actions: {} })
  const tree = branch.type(branch.props)
  const inline = all(tree, n => n.type === InlineToolApproval)
  assert.equal(inline.length, 1, 'the call carries an inline approval slot')
  assert.equal(inline[0].props.callId, 'call-7')
  assert.equal(inline[0].props.sessionId, 's1')

  // The slot draws only for this call's approval in this Session.
  assert.ok(InlineToolApproval({ sessionId: 's1', callId: 'call-7', useWork: pick => pick(work), actions: {} }))
  assert.equal(InlineToolApproval({ sessionId: 's2', callId: 'call-7', useWork: pick => pick(work), actions: {} }), null)
  assert.equal(InlineToolApproval({ sessionId: 's1', callId: 'call-8', useWork: pick => pick(work), actions: {} }), null)
  const group = { approvals: [{ ...work.approvals[0], roomId: 'r1' }] }
  assert.equal(InlineToolApproval({ sessionId: 's1', callId: 'call-7', useWork: pick => pick(group), actions: {} }), null)
})

test('the Agent-mode transcript row hands useWork to the tool card, so the inline approval is wired for real', () => {
  const useWork = pick => pick({ approvals: [] })
  const row = { kind: 'tool', key: 'r1', turn: 1, block: { kind: 'tool', callId: 'call-7', name: 'bash' } }
  const out = SessionToolRow({ row, classic: true, sessionId: 's1', actions: {}, useWork, useRoster: pick => pick({}), useUi: pick => pick({}) })
  assert.equal(out.type, ToolCallCard)
  assert.equal(out.props.hooks.useWork, useWork)
})
