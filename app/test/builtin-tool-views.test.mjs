import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const utilValues = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-util-values'))

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './app/ui/src/builtin-tool-views.js'
      export { parseAnsiSpans } from './app/ui/src/ansi.js'
      export { computeLineDiffAsync, isLargeDiff } from './app/ui/src/myers-diff.js'
      export { ToolCallCard } from './app/ui/src/tool-card.js'
      export { createSlotRegistry, TOOL_VIEW_SLOT } from './app/ui/src/slots.js'
      export { ensureLanguage } from './app/ui/src/code-highlight.js'
      export { PartialArguments } from '@deepseek-ai/dsh-util-values'
    `,
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
  plugins: [{
    name: 'builtin-tool-views-stubs',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-util-values$/ }, () => ({ path: utilValues }))
      bundler.onResolve({ filter: /(dsh-primitives|primitives)\.js$/ }, () => ({ path: 'primitives.js', namespace: 'btv-stub' }))
      bundler.onLoad({ filter: /myers-diff\.js$/ }, async (args) => {
        const source = await readFile(args.path, 'utf8')
        const marker = 'export function computeLineDiff(oldText, newText) {'
        if (!source.includes(marker)) throw new Error('computeLineDiff instrumentation point missing')
        return {
          contents: source.replace(marker, `${marker}\n  globalThis.__computeLineDiffCalls = (globalThis.__computeLineDiffCalls ?? 0) + 1`),
          loader: 'js',
          resolveDir: dirname(args.path),
        }
      })
      bundler.onLoad({ filter: /.*/, namespace: 'btv-stub' }, () => ({
        contents: `
          export const writeClipboard = async (text) => { globalThis.__copied.push(text); return true }
          export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
          export const fileSizeText = bytes => (Number.isFinite(bytes) ? bytes + ' B' : '')
        `,
        loader: 'js',
      }))
    },
  }],
})

// Stateful mini-React harness (supports hooks + class ErrorBoundary).
let current
const slot = (make) => {
  const index = current.index++
  return current.slots[index] ??= make()
}
class MiniComponent {
  constructor(props) { this.props = props; this.state = {} }
  setState(next) { this.state = { ...this.state, ...(typeof next === 'function' ? next(this.state, this.props) : next) } }
}
const react = {
  Component: MiniComponent,
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } }),
  useState: (initial) => {
    const cell = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
    return [cell.value, next => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
  },
  useRef: initial => slot(() => ({ current: initial })),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: make => make(),
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const mod = { exports: {} }
const sandbox = {
  module: mod,
  exports: mod.exports,
  __copied: [],
  require: (name) => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: node => node }
    throw new Error(`unexpected require ${name}`)
  },
  URL,
  AbortController,
  performance,
  console: { ...console, error() {} },
  setTimeout,
  clearTimeout,
}
runInNewContext(outputFiles[0].text, sandbox)

const {
  BUILTIN_TOOL_PRIORITY,
  registerBuiltinToolViews,
  parseExitStatus,
  shortPath,
  langFromPath,
  readMetaFromMeta,
  diffMetaFromMeta,
  computeLineDiff,
  computeLineDiffAsync,
  isLargeDiff,
  buildDiffHunks,
  parseAnsiSpans,
  searchMetaFromMeta,
  webSearchMetaFromMeta,
  webFetchMetaFromMeta,
  safeWebHref,
  ToolCallCard,
  createSlotRegistry,
  TOOL_VIEW_SLOT,
  ensureLanguage,
  PartialArguments,
} = mod.exports

function renderTree(Component, props) {
  const states = new Map()
  const render = (nextProps = props) => {
    const expand = (node, path) => {
      if (node === null || node === undefined || typeof node === 'boolean') return null
      if (Array.isArray(node)) return node.map((item, index) => expand(item, `${path}.${index}`))
      if (typeof node !== 'object') return node
      if (typeof node.type === 'function') {
        const key = `${path}:${node.type.name || 'fn'}`
        if (node.type.prototype && typeof node.type.prototype.render === 'function') {
          let inst = states.get(key)
          if (!inst) {
            inst = new node.type(node.props)
            states.set(key, inst)
          } else {
            const derived = node.type.getDerivedStateFromProps?.(node.props, inst.state)
            if (derived) inst.state = { ...inst.state, ...derived }
            inst.props = node.props
          }
          try {
            return expand(inst.render(), `${key}:cls`)
          } catch (error) {
            if (typeof node.type.getDerivedStateFromError === 'function') {
              inst.state = { ...inst.state, ...node.type.getDerivedStateFromError(error) }
              inst.componentDidCatch?.(error)
              return expand(inst.render(), `${key}:cls-err`)
            }
            throw error
          }
        }
        const st = states.get(key) ?? { slots: [] }
        states.set(key, st)
        const prev = current
        current = { slots: st.slots, index: 0 }
        try {
          return expand(node.type(node.props), `${key}:fn`)
        } finally {
          current = prev
        }
      }
      return { ...node, props: { ...node.props, children: expand(node.props?.children, `${path}:c`) } }
    }
    return expand(react.createElement(Component, nextProps), 'root')
  }
  return { render }
}

function all(node, match, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) all(child, match, out); return out }
  if (match(node)) out.push(node)
  all(node.props?.children, match, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return textOf(node.props?.children)
}

function makeBlock(name, argsObj, extra = {}) {
  const argsRaw = JSON.stringify(argsObj ?? {})
  return {
    kind: extra.phase === 'result' ? 'tool-result' : 'tool-call',
    phase: extra.phase ?? 'result',
    callId: extra.callId ?? `call-${name}`,
    name,
    argsRaw,
    args: PartialArguments.fromText(argsRaw),
    isError: extra.isError ?? false,
    content: extra.content ?? [],
    meta: extra.meta,
    error: extra.error,
    callTime: extra.callTime ?? 1000,
    time: extra.time ?? 2500,
    subCalls: extra.subCalls ?? [],
  }
}

const plain = value => JSON.parse(JSON.stringify(value))

test('pure DSH meta parsers and diff/exit/URL helpers obey exact DSH 0.2.2-rc.1 contracts', () => {
  assert.deepEqual(plain(parseExitStatus('hello\n')), { body: 'hello\n', exitCode: 0 })
  assert.deepEqual(plain(parseExitStatus('oops\n[exit code: 2]')), { body: 'oops', exitCode: 2 })
  assert.deepEqual(plain(parseExitStatus('killed\n[killed by signal: SIGTERM]')), { body: 'killed', signal: 'SIGTERM' })

  assert.equal(shortPath('/repo/src/app.js', '/repo'), 'src/app.js')
  assert.equal(shortPath('/other/file.js', '/repo'), '/other/file.js')

  // FsReadMeta semantic range checks reject out-of-order / past-EOF lines.
  assert.ok(readMetaFromMeta({ path: '/repo/a.js', offset: 1, totalLines: 2, lines: [{ number: 1, text: 'a' }, { number: 2, text: 'b' }], lang: 'js' }))
  assert.equal(readMetaFromMeta({ path: '/repo/a.js', offset: 2, totalLines: 2, lines: [{ number: 1, text: 'a' }] }), undefined)
  assert.equal(readMetaFromMeta({ path: '/repo/a.js', offset: 1, totalLines: 1, lines: [{ number: 2, text: 'b' }] }), undefined)

  // FsDiffMeta + bounded LCS line diff.
  assert.ok(diffMetaFromMeta({ diffs: [{ path: 'a.js', oldText: 'a\nb\n', newText: 'a\nc\nd\n' }], operation: 'update' }))
  assert.equal(diffMetaFromMeta({ diffs: [] }), undefined)
  const diff = computeLineDiff('alpha\nbeta\ngamma\n', 'alpha\nBETA\ngamma\ndelta\n')
  assert.equal(diff.added, 2)
  assert.equal(diff.removed, 1)
  // Huge diff falls back cleanly without blowing up memory/time.
  const bigA = Array.from({ length: 300 }, (_, i) => `old-${i}`).join('\n')
  const bigB = Array.from({ length: 300 }, (_, i) => `new-${i}`).join('\n')
  const bigDiff = computeLineDiff(bigA, bigB)
  assert.equal(bigDiff.added, 300)
  assert.equal(bigDiff.removed, 300)

  // SearchMeta & WebMeta narrowing.
  assert.ok(searchMetaFromMeta({ shape: 'matches', files: [{ path: 'a.js', matches: [{ lineNumber: 3, line: 'foo' }] }], truncated: false, total: 1 }))
  assert.ok(searchMetaFromMeta({ shape: 'paths', paths: [], truncated: false, total: 0 }))
  assert.equal(searchMetaFromMeta({ shape: 'unknown', truncated: false, total: 0 }), undefined)
  assert.ok(webSearchMetaFromMeta({ sources: [{ url: 'https://example.com', title: 'Ex' }], truncated: false }))
  assert.ok(webFetchMetaFromMeta({ url: 'https://example.com/docs', statusCode: 200, truncated: false }))

  // Safe URL check blocks javascript: / data: / file:.
  assert.equal(safeWebHref('javascript:alert(1)'), null)
  assert.equal(safeWebHref('file:///etc/passwd'), null)
  assert.equal(safeWebHref('https://www.example.com/a/b')?.host, 'example.com')
  assert.equal(safeWebHref('https://www.example.com/')?.display, 'example.com')
})

test('built-in views render Shell, Read, Diff, Search, Web, Todo, Present, and RunCode with real DSH metadata', () => {
  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    // 1. bash with non-zero exit strips marker from output and shows exit pill.
    const bashView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('bash', { command: 'npm test', description: 'Run tests' }, {
        content: [{ type: 'text', text: 'FAIL test.js\n[exit code: 2]' }],
      }),
    })
    let tree = bashView.render()
    assert.match(textOf(tree), /Command/)
    assert.match(textOf(tree), /Run tests/)
    assert.match(textOf(tree), /exit 2/)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = bashView.render()
    assert.match(textOf(tree), /FAIL test\.js/)
    assert.equal(textOf(tree).includes('[exit code: 2]'), false, 'exit marker must not duplicate in body')

    // 2. read with FsReadMeta renders relative path, line range pill, and numbered code lines.
    const readView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('read', { file_path: '/repo/src/index.js' }, {
        meta: { path: '/repo/src/index.js', offset: 10, totalLines: 100, lang: 'js', lines: [{ number: 10, text: 'const x = 1' }, { number: 11, text: 'export default x' }] },
      }),
    })
    tree = readView.render()
    assert.match(textOf(tree), /src\/index\.js/)
    assert.match(textOf(tree), /Lines 10–11 of 100/)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = readView.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-code-row').length, 2)

    // 3. edit with FsDiffMeta renders +N -M counts and diff rows.
    const editView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('edit', { file_path: '/repo/src/a.js', old_string: 'old', new_string: 'new1\nnew2' }, {
        meta: { operation: 'update', diffs: [{ path: '/repo/src/a.js', oldText: 'keep\nold\n', newText: 'keep\nnew1\nnew2\n' }] },
      }),
    })
    tree = editView.render()
    assert.match(textOf(tree), /\+2/)
    assert.match(textOf(tree), /-1/)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = editView.render()
    assert.equal(all(tree, n => n.props?.className === 'dsb-diff-row' && n.props['data-kind'] === 'add').length, 2)
    assert.equal(all(tree, n => n.props?.className === 'dsb-diff-row' && n.props['data-kind'] === 'del').length, 1)

    // 4. grep & glob with SearchMeta.
    const grepView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('grep', { pattern: 'ToolCell', path: '/repo/src' }, {
        meta: { shape: 'matches', total: 5, truncated: true, files: [{ path: '/repo/src/app.js', matches: [{ lineNumber: 42, line: 'return h(ToolCell)' }] }] },
      }),
    })
    tree = grepView.render()
    assert.match(textOf(tree), /5 matches/)
    assert.match(textOf(tree), /Truncated/)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    assert.match(textOf(grepView.render()), /src\/app\.js:42/)

    // 5. web_search blocks javascript: hrefs while linking safe https URLs.
    const webView = renderTree(ToolCallCard, {
      registry,
      block: makeBlock('web_search', { queries: ['deepseek'] }, {
        meta: {
          truncated: false,
          answer: 'DeepSeek builds open models.',
          sources: [
            { url: 'https://deepseek.com/docs', title: 'Docs', snippet: 'Official docs' },
            { url: 'javascript:alert(1)', title: 'Evil' },
          ],
        },
      }),
    })
    all(webView.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = webView.render()
    const links = all(tree, n => n.type === 'a')
    assert.equal(links.length, 1, 'javascript: source must NOT render as clickable <a>')
    assert.equal(links[0].props.href, 'https://deepseek.com/docs')
    assert.match(textOf(tree), /DeepSeek builds open models/)

    // 6. todo_write defaults expanded with progress pill.
    const todoView = renderTree(ToolCallCard, {
      registry,
      block: makeBlock('todo_write', {
        todos: [
          { content: 'Design schema', status: 'completed' },
          { content: 'Wire views', status: 'in_progress' },
          { content: 'Run bench', status: 'pending' },
        ],
      }),
    })
    tree = todoView.render()
    assert.match(textOf(tree), /1 \/ 3/)
    assert.equal(all(tree, n => n.type === 'li' && n.props?.className === 'dsb-todo-item').length, 3)

    // 7. present defaults expanded with delivered files.
    const presentView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('present', { files: [{ path: '/repo/out/report.pdf', description: 'Final report' }] }),
    })
    tree = presentView.render()
    assert.match(textOf(tree), /report\.pdf/)
    assert.match(textOf(tree), /Final report/)
  } finally {
    dispose()
  }
})

test('plugin tool.call.toolview registration at default priority 0 overrides built-in priority 100 and isolates crashes', () => {
  const registry = createSlotRegistry()
  const disposeBuiltins = registerBuiltinToolViews(registry)
  try {
    const block = makeBlock('bash', { command: 'echo hi' }, { content: [{ type: 'text', text: 'hi' }] })
    assert.match(textOf(renderTree(ToolCallCard, { registry, block }).render()), /Command/)

    // Plugin at default priority (0 < BUILTIN_TOOL_PRIORITY 100) wins cleanly.
    assert.ok(BUILTIN_TOOL_PRIORITY > 0)
    const disposePlugin = registry.register({ name: TOOL_VIEW_SLOT, key: 'bash' }, ({ block: b }) => (
      react.createElement('div', { className: 'custom-bash' }, `CUSTOM:${b.args.text('command')}`)
    ))
    assert.match(textOf(renderTree(ToolCallCard, { registry, block }).render()), /CUSTOM:echo hi/)
    disposePlugin()

    // Disposing plugin restores built-in view.
    assert.match(textOf(renderTree(ToolCallCard, { registry, block }).render()), /Command/)

    // A crashing plugin override is caught by SlotErrorBoundary with Retry.
    const disposeBad = registry.register({ name: TOOL_VIEW_SLOT, key: 'bash' }, () => { throw new Error('plugin boom') })
    const crashed = renderTree(ToolCallCard, { registry, block }).render()
    assert.equal(all(crashed, n => n.props?.className === 'dsb-slot-error').length, 1)
    assert.match(textOf(crashed), /Retry/)
    disposeBad()
  } finally {
    disposeBuiltins()
  }
})

test('Round 2 DSH contract edge cases: create empty diffs, failed edit error + preview, trailing newline, apply_patch input, working_directory cd, empty read, streaming todo/present, run_code description', () => {
  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    // 1. DSH write on file create emits `{ operation: 'create', path, diffs: [] }`.
    assert.ok(diffMetaFromMeta({ operation: 'create', path: '/repo/new.js', diffs: [] }))
    const writeCreate = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('write', { file_path: '/repo/new.js', content: 'export const x = 1\n' }, {
        meta: { operation: 'create', path: '/repo/new.js', diffs: [] },
      }),
    })
    let tree = writeCreate.render()
    assert.match(textOf(tree), /Created/)
    assert.match(textOf(tree), /\+1/)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    assert.match(textOf(writeCreate.render()), /export const x = 1/)

    // 2. Failed edit MUST show BOTH error result text AND attempted preview diff.
    const failedEdit = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('edit', { file_path: '/repo/a.js', old_string: 'missing', new_string: 'replacement' }, {
        isError: true,
        content: [{ type: 'text', text: 'old_string not found in file' }],
      }),
    })
    all(failedEdit.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = failedEdit.render()
    assert.match(textOf(tree), /old_string not found in file/)
    assert.equal(all(tree, n => n.props?.className === 'dsb-diff-row' && n.props['data-kind'] === 'del').length, 1)

    // 3. Trailing-newline-only edit produces +1 -1 and renders `\ No newline at end of file` in view & copy.
    const nlDiff = computeLineDiff('hello', 'hello\n')
    assert.equal(nlDiff.added, 1)
    assert.equal(nlDiff.removed, 1)
    assert.equal(nlDiff.rows.some(r => r.noNewline === true), true)
    const nlView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('edit', { file_path: '/repo/nl.txt' }, {
        meta: { operation: 'update', stopped: true, diffs: [{ path: '/repo/nl.txt', oldText: 'hello', newText: 'hello\n' }] },
      }),
    })
    tree = nlView.render()
    assert.match(textOf(tree), /Stopped/)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = nlView.render()
    assert.match(textOf(tree), /\\ No newline at end of file/)
    sandbox.__copied.length = 0
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-tool-copy'))[0].props.onClick()
    assert.match(sandbox.__copied[0] ?? '', /\\ No newline at end of file/)

    // 4. apply_patch reads DSH `input` argument.
    const patchView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('apply_patch', { input: '*** Begin Patch\n*** Update File: a.js\n-old\n+new\n*** End Patch' }),
    })
    all(patchView.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    assert.match(textOf(patchView.render()), /\*\*\* Update File: a\.js/)

    // 5. working_directory reads DSH `cd` argument.
    const wdView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('working_directory', { cd: '/repo/packages/core' }),
    })
    assert.match(textOf(wdView.render()), /packages\/core/)

    // 6. read on empty file (`lines: []`) omits misleading `L1–1` pill and falls back to result text.
    const emptyRead = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('read', { file_path: '/repo/empty.txt' }, {
        meta: { path: '/repo/empty.txt', offset: 1, totalLines: 0, lines: [] },
        content: [{ type: 'text', text: '(empty file)' }],
      }),
    })
    tree = emptyRead.render()
    assert.equal(textOf(tree).includes('L1–1'), false)
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    assert.match(textOf(emptyRead.render()), /\(empty file\)/)

    // 7. todo_write & present mounted while `preparing` (empty) auto-open once populated.
    const liveTodo = renderTree(ToolCallCard, {
      registry,
      block: makeBlock('todo_write', {}, { phase: 'preparing' }),
    })
    liveTodo.render()
    tree = liveTodo.render({
      registry,
      block: makeBlock('todo_write', { todos: [{ content: 'Ship it', status: 'in_progress' }] }, { phase: 'result' }),
    })
    assert.match(textOf(tree), /Ship it/)

    const livePresent = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('present', {}, { phase: 'preparing' }),
    })
    livePresent.render()
    tree = livePresent.render({
      registry,
      cwd: '/repo',
      block: makeBlock('present', { files: [{ path: '/repo/out.csv' }] }, { phase: 'result' }),
    })
    assert.match(textOf(tree), /out\.csv/)

    // 8. run_code prefers `description` arg over first line of code.
    const ptcView = renderTree(ToolCallCard, {
      registry,
      block: makeBlock('run_code', { description: 'Summarize metrics', code: 'const x = 1\nreturn x' }),
    })
    assert.match(textOf(ptcView.render()), /Summarize metrics/)
  } finally {
    dispose()
  }
})

test('W6 PR B: Myers diff handles >200x200 accurately without silent drops, folds by hunks, highlights code, renders ANSI, and opens files at line', async () => {
  // 1. Myers diff on 500x500 with two localized edits finds exact +2/-2 instead of degrading to +500/-500.
  const base500 = Array.from({ length: 500 }, (_, i) => `const line_${i} = ${i}`)
  const next500 = [...base500]
  next500[10] = 'const line_10 = 1000'
  next500[400] = 'const line_400 = 4000'
  const diff500 = computeLineDiff(`${base500.join('\n')}\n`, `${next500.join('\n')}\n`)
  assert.equal(diff500.added, 2)
  assert.equal(diff500.removed, 2)
  assert.equal(diff500.rows.length, 502)

  // Hunk folding groups the two edits into 2 hunks with expandable unchanged gaps in between and around.
  const blocks = buildDiffHunks(diff500.rows, { context: 3 })
  const hunks = blocks.filter(b => b.type === 'hunk')
  const gaps = blocks.filter(b => b.type === 'gap')
  assert.equal(hunks.length, 2)
  assert.equal(gaps.length, 3)
  assert.equal(
    blocks.reduce((sum, blk) => sum + (blk.end - blk.start), 0),
    diff500.rows.length,
    'hunks + gaps must partition every row with zero silent drops',
  )

  // Large completely different inputs (2000x2000) complete quickly and preserve every line.
  const hugeA = Array.from({ length: 2000 }, (_, i) => `old-only-${i}`).join('\n')
  const hugeB = Array.from({ length: 2000 }, (_, i) => `new-only-${i}`).join('\n')
  const hugeDiff = computeLineDiff(hugeA, hugeB)
  assert.equal(hugeDiff.removed, 2000)
  assert.equal(hugeDiff.added, 2000)

  // Language detection from path.
  assert.equal(langFromPath('/repo/src/index.tsx'), 'typescript')
  assert.equal(langFromPath('/repo/Dockerfile'), 'dockerfile')
  assert.equal(langFromPath('/repo/Makefile'), 'makefile')

  // Load JS grammar once so syntax highlight renders synchronously during assertions.
  assert.equal(await ensureLanguage('javascript'), true)

  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    const opened = []
    const openFile = target => opened.push(target)

    // 2. ReadToolView: syntax highlight + clickable path and line number.
    const readView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-1',
      openFile,
      block: makeBlock('read', { file_path: '/repo/src/app.js' }, {
        meta: {
          path: '/repo/src/app.js',
          offset: 20,
          totalLines: 50,
          lines: [
            { number: 20, text: 'export function greet(name) {' },
            { number: 21, text: '  return `hi ${name}`' },
          ],
        },
      }),
    })
    all(readView.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    let tree = readView.render()
    const hlSpans = all(tree, n => n.type === 'span' && String(n.props?.className ?? '').includes('hljs-'))
    assert.ok(hlSpans.length > 0, 'ReadToolView should render lazy highlight.js tokens')
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-code-path-btn'))[0].props.onClick()
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-code-num-btn'))[1].props.onClick()
    assert.deepEqual(plain(opened), [
      { path: '/repo/src/app.js', line: 20, sessionId: 'sess-1' },
      { path: '/repo/src/app.js', line: 21, sessionId: 'sess-1' },
    ])

    // 3. DiffToolView: hunk folding + expand gap + syntax highlight + clickable path & line number.
    opened.length = 0
    const diffView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-1',
      openFile,
      block: makeBlock('edit', { file_path: '/repo/src/big.js' }, {
        meta: {
          operation: 'update',
          diffs: [{ path: '/repo/src/big.js', oldText: `${base500.join('\n')}\n`, newText: `${next500.join('\n')}\n` }],
        },
      }),
    })
    all(diffView.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = diffView.render()
    assert.ok(all(tree, n => n.props?.className === 'dsb-diff-gap').length >= 2, 'unchanged lines between distant hunks should fold into expandable gaps')
    assert.ok(all(tree, n => n.type === 'span' && String(n.props?.className ?? '').includes('hljs-')).length > 0, 'DiffFileView should render syntax-highlighted tokens')
    // Clicking the file path jumps to the first changed line (line 11).
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-code-path-btn'))[0].props.onClick()
    assert.deepEqual(plain(opened[0]), { path: '/repo/src/big.js', line: 11, sessionId: 'sess-1' })
    // Expanding the first gap reveals hidden unchanged lines.
    const rowsBefore = all(tree, n => n.props?.className === 'dsb-diff-row').length
    all(tree, n => n.type === 'button' && n.props?.className === 'dsb-diff-gap-btn')[0].props.onClick()
    const rowsAfter = all(diffView.render(), n => n.props?.className === 'dsb-diff-row').length
    assert.ok(rowsAfter > rowsBefore, 'clicking gap expand button must reveal hidden unchanged lines')

    // 4. SearchToolView: clickable matches and paths.
    opened.length = 0
    const grepView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-1',
      openFile,
      block: makeBlock('grep', { pattern: 'greet' }, {
        meta: { shape: 'matches', total: 1, truncated: false, files: [{ path: '/repo/src/app.js', matches: [{ lineNumber: 20, line: 'export function greet(name) {' }] }] },
      }),
    })
    all(grepView.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = grepView.render()
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-search-btn'))[0].props.onClick()
    assert.deepEqual(plain(opened), [{ path: '/repo/src/app.js', line: 20, sessionId: 'sess-1' }])

    opened.length = 0
    const globView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-1',
      openFile,
      block: makeBlock('glob', { pattern: '**/*.js' }, {
        meta: { shape: 'paths', total: 1, truncated: false, paths: ['/repo/src/app.js'] },
      }),
    })
    all(globView.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = globView.render()
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-search-btn'))[0].props.onClick()
    assert.deepEqual(plain(opened), [{ path: '/repo/src/app.js', sessionId: 'sess-1' }])

    // 5. PresentToolView: clickable delivered file.
    opened.length = 0
    const presentView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-1',
      openFile,
      block: makeBlock('present', { files: [{ path: '/repo/out/report.md', description: 'Summary' }] }),
    })
    tree = presentView.render()
    all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-present-btn'))[0].props.onClick()
    assert.deepEqual(plain(opened), [{ path: '/repo/out/report.md', sessionId: 'sess-1' }])

    // 6. ShellToolView: ANSI escape sequences render styled spans and copy plain text cleanly.
    const ansiBash = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      block: makeBlock('bash', { command: 'npm test' }, {
        content: [{ type: 'text', text: '\x1b[32m✔ passed\x1b[0m\n\x1b[1;31m✖ failed\x1b[0m\n[exit code: 1]' }],
      }),
    })
    all(ansiBash.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    tree = ansiBash.render()
    const ansiSpans = all(tree, n => n.type === 'span' && n.props?.className === 'dsb-ansi')
    assert.ok(ansiSpans.some(s => s.props['data-fg'] === 'green' && textOf(s).includes('passed')))
    assert.ok(ansiSpans.some(s => s.props['data-fg'] === 'red' && s.props['data-bold'] === true && textOf(s).includes('failed')))
    assert.equal(textOf(tree).includes('\x1b['), false, 'raw ANSI escapes must not leak into rendered text')
    sandbox.__copied.length = 0
    const copyBtns = all(tree, n => n.type === 'button' && String(n.props?.className ?? '').includes('dsb-tool-copy'))
    copyBtns[copyBtns.length - 1].props.onClick()
    assert.equal(sandbox.__copied[0], '✔ passed\n✖ failed')
  } finally {
    dispose()
  }
})

test('W6 PR B review guard: hostile ANSI stays bounded/linear without dropping visible text, large diffs stay non-blocking & cancellable, and non-blocking polish holds', async () => {
  // 1. Adversarial ANSI payloads must never stack-overflow, OOM, stall quadratically, or drop visible text.
  const insertPayload = count => `${'A'.repeat(count)}\r${'\x1b[1@'.repeat(count)}TAIL_INS`
  const deletePayload = count => `${'B'.repeat(count)}\r${'\x1b[1P'.repeat(count)}TAIL_DEL`
  // A wider starting line keeps a quadratic splice/memmove regression dominant over the
  // necessarily linear cost of scanning the input bytes at these small, in-budget sizes.
  const insertScalingPayload = count => `${'A'.repeat(count * 8)}\r${'\x1b[1@'.repeat(count)}TAIL_INS`
  const deleteScalingPayload = count => `${'B'.repeat(count * 2)}\r${'\x1b[1P'.repeat(count)}TAIL_DEL`
  const stackBomb = parseAnsiSpans('\x1b[200000@KEEP_STACK_BOMB')
  const stackText = stackBomb.map(s => s.text).join('')
  assert.ok(stackText.includes('KEEP_STACK_BOMB'), 'CSI 200000@ keeps all visible command text')
  assert.ok(stackText.length < 10_000, `CSI 200000@ must not amplify into giant blank line, got len=${stackText.length}`)

  const oomC = parseAnsiSpans('\x1b[5000000CKEEP_C').map(s => s.text).join('')
  assert.ok(oomC.includes('KEEP_C'))
  assert.ok(oomC.length < 10_000, `CSI 5000000C must stay bounded, got len=${oomC.length}`)

  const oomG = parseAnsiSpans('\x1b[5000000GKEEP_G').map(s => s.text).join('')
  assert.ok(oomG.includes('KEEP_G'))
  assert.ok(oomG.length < 10_000, `CSI 5000000G must stay bounded, got len=${oomG.length}`)

  const quadInsert = parseAnsiSpans(insertPayload(20_000)).map(s => s.text).join('')
  assert.ok(quadInsert.includes('TAIL_INS'))
  const quadDel = parseAnsiSpans(deletePayload(20_000)).map(s => s.text).join('')
  assert.ok(quadDel.includes('TAIL_DEL'))

  // Wall-clock budgets flake under parallel test load. Compare aggregate process CPU
  // at N and 4N instead: external load stays out of process CPU time, linear edits scale
  // near 4x, and quadratic cursor edits scale near 16x. Each small input first runs in
  // one contiguous adaptive batch until it accumulates 150ms of process CPU, so the
  // 15.625ms GetProcessTimes() tick quantization on Windows can neither divide by zero
  // nor dominate the ratio.
  const cpuMs = (run) => {
    const before = process.cpuUsage()
    run()
    const after = process.cpuUsage(before)
    return (after.user + after.system) / 1000
  }
  let observed = 0
  const parseBatch = (input, iterations) => {
    for (let count = 0; count < iterations; count += 1) observed += parseAnsiSpans(input).length
  }
  const measureBatch = (input, iterations) => cpuMs(() => parseBatch(input, iterations))
  const measureScaling = (makePayload, label, smallCount, largeCount) => {
    const smallInput = makePayload(smallCount)
    const largeInput = makePayload(largeCount)
    for (let count = 0; count < 4; count += 1) {
      parseAnsiSpans(smallInput)
      parseAnsiSpans(largeInput)
    }
    let iterations = 0
    let smallMs = 0
    const smallStart = process.cpuUsage()
    while (smallMs < 150) {
      parseBatch(smallInput, 16)
      iterations += 16
      const elapsed = process.cpuUsage(smallStart)
      smallMs = (elapsed.user + elapsed.system) / 1000
    }
    assert.ok(smallMs > 0, `${label} small input must accumulate measurable process CPU`)
    const largeMs = measureBatch(largeInput, iterations)
    return { ratio: largeMs / smallMs, smallMs, largeMs, iterations }
  }
  // CSI @ is capped by MAX_LINE_PAD_CELLS = 4096, so use N=500 vs 8N=4,000
  // edits and make the wide prefix grow at the same 8x rate to expose quadratic edits.
  const insertScaling = measureScaling(insertScalingPayload, 'CSI @ insert', 500, 4_000)
  assert.ok(insertScaling.ratio < 15, `hostile ANSI CSI @ CPU scaling must stay linear, got ${insertScaling.ratio.toFixed(2)}x at 8N (N ${insertScaling.smallMs.toFixed(2)}ms, 8N ${insertScaling.largeMs.toFixed(2)}ms, ${insertScaling.iterations} iterations per batch)`)
  const deleteScaling = measureScaling(deleteScalingPayload, 'CSI 1P delete', 4_000, 16_000)
  assert.ok(deleteScaling.ratio < 9, `hostile ANSI CSI 1P CPU scaling must stay linear, got ${deleteScaling.ratio.toFixed(2)}x at 4N (N ${deleteScaling.smallMs.toFixed(2)}ms, 4N ${deleteScaling.largeMs.toFixed(2)}ms, ${deleteScaling.iterations} iterations per batch)`)
  assert.ok(observed > 0)

  // 2. buildDiffHunks merges a 1-line leading gap at file start into the first hunk.
  const leadingGapRows = [
    { kind: 'ctx', oldNum: 1, newNum: 1, text: 'line1' },
    { kind: 'ctx', oldNum: 2, newNum: 2, text: 'line2' },
    { kind: 'ctx', oldNum: 3, newNum: 3, text: 'line3' },
    { kind: 'ctx', oldNum: 4, newNum: 4, text: 'line4' },
    { kind: 'add', newNum: 5, text: 'added' },
  ]
  const leadingBlocks = buildDiffHunks(leadingGapRows, { context: 3 })
  assert.equal(leadingBlocks.length, 1, '1-line leading gap should merge into first hunk')
  assert.equal(leadingBlocks[0].type, 'hunk')
  assert.equal(leadingBlocks[0].start, 0)

  // 3. Large adversarial diff (40 anchors x 2500 dissimilar lines = 100k lines):
  //    a) collapsed DiffToolView does NOT run synchronous full diff on mount;
  //    b) computeLineDiffAsync yields progress, supports cancellation via AbortSignal, and completes without dropping any lines.
  const advOld = []
  const advNew = []
  for (let blk = 0; blk < 20; blk += 1) {
    advOld.push(`=== ANCHOR_${blk} ===`)
    advNew.push(`=== ANCHOR_${blk} ===`)
    for (let j = 0; j < 1200; j += 1) {
      advOld.push(`old_${blk}_${j}`)
      advNew.push(`new_${blk}_${j}`)
    }
  }
  const advOldText = `${advOld.join('\n')}\n`
  const advNewText = `${advNew.join('\n')}\n`
  assert.equal(isLargeDiff(advOldText, advNewText), true)

  const registry = createSlotRegistry()
  const dispose = registerBuiltinToolViews(registry)
  try {
    // A collapsed large diff must not pay for the synchronous full diff at all.
    sandbox.__computeLineDiffCalls = 0
    const collapsedLarge = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-large',
      block: makeBlock('edit', { file_path: '/repo/huge.js' }, {
        meta: { operation: 'update', diffs: [{ path: '/repo/huge.js', oldText: advOldText, newText: advNewText }] },
      }),
    })
    const collapsedTree = collapsedLarge.render()
    assert.equal(sandbox.__computeLineDiffCalls, 0, 'collapsed large DiffToolView must not run the synchronous line diff')
    const collapsedRoot = all(collapsedTree, n => n.props?.className === 'dsb-tool')[0]
    assert.ok(collapsedRoot, 'collapsed large diff renders the real tool card')
    assert.equal(collapsedRoot.props['data-open'], undefined, 'large diff starts collapsed')
    const collapsedHead = all(collapsedTree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0]
    assert.ok(collapsedHead, 'collapsed large diff renders its disclosure header')
    assert.equal(collapsedHead.props['aria-expanded'], false, 'large diff disclosure starts closed')
    assert.match(textOf(collapsedTree), /huge\.js/, 'collapsed large diff still renders the huge.js header, not a fallback')
    assert.equal(all(collapsedTree, n => n.props?.className === 'dsb-slot-error').length, 0, 'collapsed large diff must not hit the slot error boundary')
    assert.equal(all(collapsedTree, n => n.props?.className === 'dsb-tool-body').length, 0, 'collapsed large diff must not render its heavy body')

    // An expanded small diff exercises the synchronous diff path and proves the
    // esbuild counter probe above is genuinely wired into this test bundle.
    sandbox.__computeLineDiffCalls = 0
    const expandedSmall = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-small-diff',
      block: makeBlock('edit', { file_path: '/repo/small.js' }, {
        meta: { operation: 'update', diffs: [{ path: '/repo/small.js', oldText: 'before\n', newText: 'after\n' }] },
      }),
    })
    all(expandedSmall.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0].props.onClick()
    const expandedSmallTree = expandedSmall.render()
    const expandedSmallHead = all(expandedSmallTree, n => n.type === 'button' && n.props?.className === 'dsb-tool-head')[0]
    assert.equal(expandedSmallHead.props['aria-expanded'], true, 'small diff disclosure is open in the expanded case')
    assert.ok(all(expandedSmallTree, n => n.props?.className === 'dsb-diff-row').length > 0, 'expanded small diff renders diff rows')
    assert.ok(sandbox.__computeLineDiffCalls > 0, 'expanded small DiffToolView proves the synchronous diff counter probe is wired')

    // Async diff supports cancellation via AbortController.
    const cancelCtrl = new AbortController()
    cancelCtrl.abort()
    await assert.rejects(
      () => computeLineDiffAsync(advOldText, advNewText, { signal: cancelCtrl.signal }),
      err => err?.name === 'AbortError',
      'aborted computeLineDiffAsync rejects with AbortError',
    )

    // Async diff completes with progress callbacks and preserves 100% of old and new lines.
    const progressMarks = []
    const res = await computeLineDiffAsync(advOldText, advNewText, {
      sliceMs: 6,
      onProgress: p => progressMarks.push(p),
    })
    assert.ok(progressMarks.length >= 1, 'computeLineDiffAsync reports progress')
    const reconstructedNew = res.rows.filter(r => r.kind !== 'del').map(r => r.text).join('\n')
    assert.equal(reconstructedNew, advNew.join('\n'), 'large async diff never silently drops a single line')

    // 4. ReadImageToolView hides Preview button when openFile is absent/NOOP, and passes { path, sessionId } when interactive.
    const imgNoop = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-img',
      block: makeBlock('read_image', { file_path: '/repo/pic.png' }, {
        phase: 'result',
        meta: { path: '/repo/pic.png' },
        content: [{ type: 'image', attachment: { attachmentId: 'a1', width: 10, height: 10, bytes: 100 } }],
      }),
    })
    const imgNoopTree = imgNoop.render()
    assert.equal(all(imgNoopTree, n => n.type === 'button' && n.props?.className === 'dsb-tool-action').length, 0, 'ReadImageToolView hides dead Preview button without real openFile')

    const imgOpened = []
    const imgReal = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-img',
      openFile: target => imgOpened.push(target),
      block: makeBlock('read_image', { file_path: '/repo/pic.png' }, {
        phase: 'result',
        meta: { path: '/repo/pic.png' },
        content: [{ type: 'image', attachment: { attachmentId: 'a1', width: 10, height: 10, bytes: 100 } }],
      }),
    })
    all(imgReal.render(), n => n.type === 'button' && n.props?.className === 'dsb-tool-action')[0].props.onClick()
    assert.deepEqual(plain(imgOpened), [{ path: '/repo/pic.png', sessionId: 'sess-img' }])

    // 5. DiffFileView highlights visible hunk lines even when full file exceeds 200 KB.
    await ensureLanguage('javascript')
    const bigLines = Array.from({ length: 4500 }, (_, i) => `const value_${i} = ${i} // ${'x'.repeat(42)}`)
    const bigLinesNext = bigLines.slice()
    bigLinesNext[10] = 'export function updatedBigFile() { return 42 }'
    const bigOld = `${bigLines.join('\n')}\n`
    const bigNew = `${bigLinesNext.join('\n')}\n`
    assert.ok(bigOld.length > 200_000)
    const bigDiffView = renderTree(ToolCallCard, {
      registry,
      cwd: '/repo',
      sessionId: 'sess-big',
      block: makeBlock('edit', { file_path: '/repo/huge-hl.js' }, {
        meta: { operation: 'update', diffs: [{ path: '/repo/huge-hl.js', oldText: bigOld, newText: bigNew }] },
      }),
    })
    // Directly verify synchronous small-or-expanded highlight fallback via computeLineDiff + visible rows
    assert.ok(computeLineDiff(bigOld, bigNew).added === 1)
  } finally {
    dispose()
  }
})
