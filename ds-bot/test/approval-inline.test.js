import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { approvalCardKey, matchCallApprovals } from '../src/client/approval-match.js'
import { approvalQuestionTitle } from '../src/client/approval-card.js'

const { outputFiles } = await build({
  stdin: {
    contents: `export { ToolCell } from './src/client/cells.js'`,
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
    name: 'cells-test-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'c-stub' }))
      bundler.onLoad({ filter: /.*/, namespace: 'c-stub' }, () => ({
        contents: `
          export const MarkdownText = ({ text }) => text ?? null
          export const writeClipboard = async () => true
          export const fileExtension = () => ''
          export const fileSizeText = () => ''
        `,
        loader: 'js',
      }))
    },
  }],
})

function loadToolCellHarness() {
  let active = null
  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.flat(Infinity) },
  })
  const reactStub = {
    createElement,
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
      render() { return this.props.children ?? null }
    },
    createContext: value => ({ Provider: ({ children }) => children, _currentValue: value }),
    useContext: ctx => ctx?._currentValue,
    memo: fn => fn,
    Fragment: ({ children }) => ({ type: 'fragment', props: { children } }),
    useState(init) {
      const i = active.i++
      const slots = active.s
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    useRef(init) {
      const i = active.i++
      if (!(i in active.s)) active.s[i] = { current: init }
      return active.s[i]
    },
    useMemo(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.s[i] = { deps, val: fn() }
      }
      return active.s[i].val
    },
    useCallback: fn => fn,
    useId: () => 'cell-ap-id',
    useEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
    useLayoutEffect(fn, deps) {
      const i = active.i++
      const prev = active.s[i]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        active.e.push({ i, fn, deps, prev })
      }
    },
  }
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: { activeElement: null, querySelector: () => null },
    module: { exports: {} },
    exports: {},
    require: id => (id === 'react' ? reactStub : id === 'react-dom' ? { createPortal: n => n } : {}),
  }
  sandbox.globalThis = sandbox
  runInNewContext(outputFiles[0].text, sandbox)

  function mount(Comp, initialProps) {
    let props = initialProps
    const state = new Map()
    const renderNode = (node, path) => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((c, idx) => renderNode(c, `${path}.${idx}`))
      if (typeof node.type === 'function') {
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          const inst = new node.type(node.props ?? {})
          return renderNode(inst.render(), `${path}:cls`)
        }
        const key = `${path}:${node.type.name || 'fn'}`
        const st = state.get(key) ?? { s: [] }
        state.set(key, st)
        const prev = active
        active = { i: 0, s: st.s, e: [] }
        const out = node.type(node.props ?? {})
        const queued = active.e
        active = prev
        for (const item of queued) {
          if (typeof item.prev?.cleanup === 'function') item.prev.cleanup()
          const cleanup = item.fn()
          st.s[item.i] = { deps: item.deps, cleanup }
        }
        return renderNode(out, `${key}:r`)
      }
      return { ...node, props: { ...(node.props ?? {}), children: renderNode(node.props?.children ?? [], `${path}:c`) } }
    }
    return {
      render(nextProps = props) {
        props = nextProps
        return renderNode(createElement(Comp, props), 'root')
      },
      unmount() {
        for (const st of state.values()) {
          for (const slot of st.s) if (typeof slot?.cleanup === 'function') slot.cleanup()
        }
      },
    }
  }
  const all = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) all(child, pred, out); return out }
    if (pred(node)) out.push(node)
    all(node.props?.children, pred, out)
    return out
  }
  const textOf = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join(' ')
    return textOf(node.props?.children)
  }
  return { ToolCell: sandbox.module.exports.ToolCell, mount, all, textOf }
}

test('approvalQuestionTitle produces natural question copy for shell, file, and generic tools', () => {
  assert.equal(approvalQuestionTitle({ tool: 'bash' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalQuestionTitle({ tool: 'pwsh' }, 'Chief'), 'Allow Chief to run this command?')
  assert.equal(approvalQuestionTitle({ tool: 'bash' }, ''), 'Allow running this command?')
  assert.equal(approvalQuestionTitle({ tool: 'write' }, 'Chief'), 'Allow Chief to edit this file?')
  assert.equal(approvalQuestionTitle({ tool: 'edit' }, ''), 'Allow editing this file?')
  assert.equal(approvalQuestionTitle({ tool: 'apply_patch' }, 'Writer'), 'Allow Writer to edit this file?')
  assert.equal(approvalQuestionTitle({ tool: 'browser' }, 'Chief'), 'Allow Chief to use browser?')
  assert.equal(approvalQuestionTitle({ tool: 'browser' }, ''), 'Allow using browser?')
  assert.equal(approvalQuestionTitle({}, 'Chief'), 'Allow Chief to continue?')
  assert.equal(approvalQuestionTitle({}, ''), 'Waiting for approval')
})

test('matchCallApprovals requires exact sessionId and scopes by callId, ownership, and callTurn', () => {
  const approvals = [
    { id: 'ap-1', botId: 'b1', sessionId: 'b1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-2', botId: 'b1', sessionId: 'b1', callId: 'call_0', callTurn: 5, tool: 'write', answerable: true },
    { id: 'ap-sub', botId: 'b1', sessionId: 'sub-b1', ownerSessionId: 'b1', callId: 'call_0', tool: 'bash', answerable: true },
    { id: 'ap-group', botId: 'b1', sessionId: 'g1', roomId: 'r1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-task', botId: 'b1', sessionId: 't1', taskId: 'k1', callId: 'call_0', callTurn: 5, tool: 'bash', answerable: true },
    { id: 'ap-classic', sessionId: 'c1', callId: 'call_c1', callTurn: 2, tool: 'bash', answerable: true },
    { id: 'ap-classic-sub', sessionId: 'c1-sub', ownerSessionId: 'c1', callId: 'call_c1', tool: 'bash', answerable: true },
    { id: 'ap-noturn', botId: 'b1', sessionId: 'b1', callId: 'call_legacy', tool: 'bash', answerable: true },
  ]

  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0', turn: 5 }).map(e => e.id),
    ['ap-1', 'ap-2'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_0', turn: 2 }),
    [],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'sub-b1', botId: 'b1', callId: 'call_0' }).map(e => e.id),
    ['ap-sub'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'c1', callId: 'call_c1', turn: 2 }).map(e => e.id),
    ['ap-classic'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'c1-sub', callId: 'call_c1' }).map(e => e.id),
    ['ap-classic-sub'],
  )
  assert.deepEqual(
    matchCallApprovals(approvals, { sessionId: 'b1', botId: 'b1', callId: 'call_legacy', turn: 3 }).map(e => e.id),
    ['ap-noturn'],
  )
  assert.equal(approvalCardKey('ap-1'), 'approval:ap-1')
})

test('ToolCell renders inline approval for non-DRAWN running call, toggles noteCards on mount/unmount, and skips settled/hidden turns', () => {
  const { ToolCell, mount, all, textOf } = loadToolCellHarness()
  const cards = {}
  const roster = {
    byId: { b1: { id: 'b1', name: 'Chief', color: 'blue' } },
    bots: [{ id: 'b1', name: 'Chief', color: 'blue' }],
    exchangeTurns: { b1: [9] },
    closedCards: {},
  }
  const approval = {
    id: 'ap-dm-1',
    botId: 'b1',
    sessionId: 'b1',
    callId: 'call-bash-1',
    callTurn: 4,
    tool: 'bash',
    detail: { code: 'echo ok', text: 'Write outside workspace' },
    answerable: true,
  }
  const actions = {
    noteCards(sessionId, ids, delta) {
      const bucket = cards[sessionId] ?? (cards[sessionId] = {})
      for (const id of ids) bucket[id] = (bucket[id] ?? 0) + delta
    },
    noteLive() {},
    answerApproval() {},
  }
  const baseProps = {
    sessionId: 'b1',
    useRoster: sel => sel(roster),
    useUi: sel => sel({}),
    useWork: sel => sel({ approvals: [approval] }),
    useHeldCards: () => undefined,
    actions,
  }

  // Running bash call in turn 4 renders the unified inline approval card and notes it.
  const runningInst = mount(ToolCell, {
    ...baseProps,
    node: { key: 'k1', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-call', phase: 'start', turn: 4 } }, location: { turn: { turn: 4 } } },
  })
  const runningTree = runningInst.render()
  assert.equal(all(runningTree, n => n.props?.['data-approval-card'] === '').length, 1)
  assert.match(textOf(runningTree), /Allow Chief to run this command\?/)
  assert.match(textOf(runningTree), /echo ok/)
  assert.equal(cards.b1['approval:ap-dm-1'], 1)
  runningInst.unmount()
  assert.equal(cards.b1['approval:ap-dm-1'], 0)

  // Settled bash call (kind: 'tool-result') MUST NOT render a live approval card.
  const settledInst = mount(ToolCell, {
    ...baseProps,
    node: { key: 'k2', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-result', phase: 'result', turn: 4 } }, location: { turn: { turn: 4 } } },
  })
  assert.equal(all(settledInst.render(), n => n.props?.['data-approval-card'] === '').length, 0)
  settledInst.unmount()

  // Hidden Bot-to-Bot turn (turn 9) MUST NOT render inline approval.
  const hiddenApproval = { ...approval, id: 'ap-hid', callTurn: 9 }
  const hiddenInst = mount(ToolCell, {
    ...baseProps,
    useWork: sel => sel({ approvals: [hiddenApproval] }),
    node: { key: 'k3', data: { root: { callId: 'call-bash-1', name: 'bash', kind: 'tool-call', phase: 'start', turn: 9 } }, location: { turn: { turn: 9 } } },
  })
  assert.equal(all(hiddenInst.render(), n => n.props?.['data-approval-card'] === '').length, 0)
  hiddenInst.unmount()
})
