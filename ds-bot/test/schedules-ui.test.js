// #2418: SchedulesPage / BotSchedules / ScheduleSummary must offer one-click
// enablement when the host's DSH schedule plugin is off, surface load errors with
// Retry instead of sticking on "Loading…", and show real startup diagnostics.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadSchedulesModule() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SchedulesPage, BotSchedules, ScheduleSummary } from './src/client/schedules.js'",
      resolveDir: join(repoRoot, 'ds-bot'),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

function makeReact() {
  const states = new Map()
  const refs = new Map()
  const effects = []
  const cleanups = []
  let path = ''
  let idx = 0

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return {
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true),
      }
    },
    useState(init) {
      const key = `${path}#${idx++}`
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      const set = (next) => {
        const prev = states.get(key)
        states.set(key, typeof next === 'function' ? next(prev) : next)
      }
      return [states.get(key), set]
    },
    useRef(init) {
      const key = `${path}#${idx++}`
      if (!refs.has(key)) refs.set(key, { current: init })
      return refs.get(key)
    },
    useEffect(fn, deps) {
      const key = `${path}#${idx++}`
      if (deps !== undefined && deps.length === 0 && refs.has(`eff:${key}`)) return
      refs.set(`eff:${key}`, true)
      effects.push(fn)
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useId() { return 'bt-sched-id' },
  }

  function renderNode(node, p = 'root') {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${p}[${i}]`))
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevIdx = idx
      path = `${p}/${node.type.name || 'fn'}`
      idx = 0
      const out = node.type(node.props)
      path = prevPath
      idx = prevIdx
      return renderNode(out, `${p}/${node.type.name || 'fn'}`)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => renderNode(child, `${p}.${i}`)) }
  }

  return {
    React,
    render(el) {
      const tree = renderNode(el)
      while (effects.length > 0) {
        const fn = effects.shift()
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      return tree
    },
    unmount() {
      let firstError = null
      while (cleanups.length > 0) {
        try { cleanups.pop()() } catch (error) { firstError ??= error }
      }
      if (firstError) throw firstError
    },
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

const tick = () => new Promise(resolve => setImmediate(resolve))
const ROSTER = {
  bots: [{ id: 'b1', name: 'Chief', color: 'deepseek', avatar: { shape: 'whale' } }],
  rooms: [],
  byId: { b1: { id: 'b1', name: 'Chief' } },
  roomsById: {},
}

test('SchedulesPage edits an existing task and keeps the form open when saving fails', async (t) => {
  const globals = { window: globalThis.window, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      for (const [key, value] of Object.entries(globals)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports
  const task = {
    id: 'schedule-1', botId: 'b1', sessionId: 'chat-1', title: 'Morning report',
    prompt: 'Report yesterday’s activity', kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Taipei',
    status: 'active', updatedAt: '2026-12-01T00:00:00Z', scheduledAt: '2099-01-01T01:00:00Z',
  }
  const view = { available: true, canPause: true, tasks: [task] }
  let fail = true
  const calls = []
  const actions = {
    schedules: async () => view,
    scheduleEdit: async edit => {
      calls.push(edit)
      if (fail) throw new Error('Schedule changed elsewhere')
      return { ...view, tasks: [{ ...task, title: 'Evening report', expression: '0 18 * * *', scheduledAt: '2099-01-01T10:00:00Z' }] }
    },
  }
  const render = () => harness.render(harness.React.createElement(SchedulesPage, { roster: ROSTER, actions }))
  render()
  await tick()
  const before = render()
  const edit = findAll(before, n => n.type === 'button' && n.props['aria-label'] === 'Edit task')[0]
  assert.ok(edit, 'the existing task has an Edit task action')
  edit.props.onClick()
  const form = () => findAll(render(), n => n.type === 'form')[0]
  const field = (name) => findAll(form(), n => n.type === 'input' && n.props['aria-label'] === name)[0]
  const name = findAll(form(), n => n.type === 'input' && n.props.value === 'Morning report')[0]
  assert.equal(field('Cron expression').props.value, '0 9 * * *')
  assert.equal(field('Time zone').props.value, 'Asia/Taipei')
  name.props.onChange({ target: { value: 'Evening report' } })
  field('Cron expression').props.onChange({ target: { value: '0 18 * * *' } })
  form().props.onSubmit({ preventDefault() {} })
  await tick()
  assert.match(textOf(form()), /Schedule changed elsewhere/)
  assert.equal(field('Cron expression').props.value, '0 18 * * *')

  fail = false
  form().props.onSubmit({ preventDefault() {} })
  await tick()
  assert.equal(form(), undefined)
  assert.deepEqual(calls, Array(2).fill({
    id: task.id, sessionId: task.sessionId, expectedUpdatedAt: task.updatedAt,
    title: 'Evening report', when: { kind: 'cron', expression: '0 18 * * *', timeZone: 'Asia/Taipei' },
  }))
  const after = render()
  assert.match(textOf(after), /Evening report/)
  const next = tree => textOf(findAll(tree, n => n.props?.className === 'bt-task-next')[0])
  assert.match(next(after), /^Next:/)
  assert.notEqual(next(after), next(before))
})

test('SchedulesPage distinguishes a Bot’s group task from direct and shared group delivery', async (t) => {
  const globals = { window: globalThis.window, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  t.after(() => {
    for (const [key, value] of Object.entries(globals)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  const room = { id: 'g1', name: 'Launch', members: ['b1'] }
  const roster = { ...ROSTER, rooms: [room], roomsById: { g1: room } }
  const task = {
    id: 'schedule-1', botId: 'b1', roomId: 'g1', sessionId: 'group-member-session',
    title: 'Morning report', prompt: 'Summarize', kind: 'every', everySeconds: 300,
    status: 'active', updatedAt: '2026-12-01T00:00:00Z', scheduledAt: '2099-01-01T01:00:00Z',
  }
  const view = { available: true, canPause: true, tasks: [task] }
  const calls = []
  const actions = { schedules: async () => view, scheduleEdit: async edit => { calls.push(edit); return view } }
  for (const target of [undefined, 'g1', 'b1']) await t.test(target ?? 'keep current destination', async (sub) => {
    const harness = makeReact()
    sub.after(() => harness.unmount())
    const createElement = harness.React.createElement
    let destination
    harness.React.createElement = (type, props, ...children) => {
      if (typeof type === 'function' && props?.['aria-label'] === 'Send to') {
        destination = props
        return createElement('div', null)
      }
      return createElement(type, props, ...children)
    }
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
    const draw = () => harness.render(createElement(mod.exports.SchedulesPage, { roster, actions }))
    draw()
    await tick()
    findAll(draw(), node => node.props?.['aria-label'] === 'Edit task')[0].props.onClick()
    draw()
    assert.notEqual(destination.value, 'g1', 'the Bot’s group session is not the shared group')
    assert.notEqual(destination.value, 'b1', 'the Bot’s group session is not its direct chat')
    const options = destination.options.flatMap(option => option.options ?? [option])
    assert.equal(options.find(option => option.value === destination.value)?.label, `${roster.byId.b1.name} in Launch`)
    if (target !== undefined) destination.onChange(target)
    findAll(draw(), node => node.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    await tick()
  })
  const request = { id: task.id, sessionId: task.sessionId, expectedUpdatedAt: task.updatedAt }
  assert.deepEqual(calls, [request, { ...request, target: 'g1' }, { ...request, target: 'b1' }])
})

test('SchedulesPage resumes an ended task when only its time moves to the future', async (t) => {
  const globals = { window: globalThis.window, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      for (const [key, value] of Object.entries(globals)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports
  const task = {
    id: 'schedule-1', botId: 'b1', sessionId: 'chat-1', title: 'Morning report',
    prompt: 'Report yesterday’s activity', kind: 'at', scheduledAt: '2020-01-01T00:00:00.000Z',
    status: 'ended', updatedAt: '2026-12-01T00:00:00Z',
  }
  const view = { available: true, canPause: true, tasks: [task] }
  const calls = []
  const actions = {
    schedules: async () => view,
    scheduleEdit: async edit => { calls.push(edit); return view },
  }
  const render = () => harness.render(harness.React.createElement(SchedulesPage, { roster: ROSTER, actions }))
  render()
  await tick()
  findAll(render(), n => n.type === 'button' && n.props['aria-label'] === 'Edit task')[0].props.onClick()
  const form = () => findAll(render(), n => n.type === 'form')[0]
  const at = findAll(form(), n => n.type === 'input' && n.props['aria-label'] === 'Date and time')[0]
  const enabled = findAll(form(), n => n.props?.role === 'switch' && n.props['aria-label'] === 'Enabled')[0]
  assert.equal(enabled.props['aria-checked'], true, 'ended tasks default to Enabled so a reschedule resumes')
  at.props.onChange({ target: { value: '2099-06-01T12:00' } })
  form().props.onSubmit({ preventDefault() {} })
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].active, true)
  assert.deepEqual(calls[0].when, { kind: 'at', at: new Date('2099-06-01T12:00').toISOString() })
  assert.equal(calls[0].id, task.id)
})

test('SchedulesPage refreshes the task list after a conflict so a reopen uses the new snapshot', async (t) => {
  const globals = { window: globalThis.window, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame }
  globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }) }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      for (const [key, value] of Object.entries(globals)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports
  const task = {
    id: 'schedule-1', botId: 'b1', sessionId: 'chat-1', title: 'Morning report',
    prompt: 'Report yesterday’s activity', kind: 'daily', time: '09:00', timeZone: 'UTC',
    status: 'active', updatedAt: 'v1', scheduledAt: '2099-01-01T01:00:00Z',
  }
  let view = { available: true, canPause: true, tasks: [task] }
  let schedulesCalls = 0
  const actions = {
    schedules: async () => {
      schedulesCalls += 1
      return view
    },
    scheduleEdit: async () => {
      view = {
        available: true, canPause: true,
        tasks: [{ ...task, title: 'Changed elsewhere', updatedAt: 'v2' }],
      }
      throw new Error('This task changed while you were editing. Reopen it and try again.')
    },
  }
  const render = () => harness.render(harness.React.createElement(SchedulesPage, { roster: ROSTER, actions }))
  render()
  await tick()
  const before = schedulesCalls
  findAll(render(), n => n.type === 'button' && n.props['aria-label'] === 'Edit task')[0].props.onClick()
  const name = findAll(render(), n => n.type === 'input' && n.props.value === 'Morning report')[0]
  name.props.onChange({ target: { value: 'Evening report' } })
  findAll(render(), n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  await tick()
  await tick()
  assert.ok(schedulesCalls > before, 'a conflict must refresh the schedule snapshot')
  const tree = render()
  assert.match(textOf(tree), /This task changed while you were editing/)
  assert.match(textOf(tree), /Changed elsewhere/)
})

test('SchedulesPage surfaces load errors with Retry instead of hanging on Loading…', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let fail = true
  let calls = 0
  const actions = {
    schedules: async () => {
      calls += 1
      if (fail) throw new Error('Host temporarily unreachable')
      return { available: true, canPause: true, tasks: [] }
    },
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  const first = harness.render(el())
  assert.match(textOf(first), /Loading…/)
  await tick()
  await tick()
  const failed = harness.render(el())
  assert.match(textOf(failed), /Host temporarily unreachable/)
  const retryBtn = findAll(failed, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn, 'failed load must offer a Retry button')

  fail = false
  retryBtn.props.onClick()
  await tick()
  await tick()
  const recovered = harness.render(el())
  assert.equal(calls, 2)
  assert.match(textOf(recovered), /No scheduled tasks yet\./)
})

test('SchedulesPage enables a disabled DSH schedule plugin in one click and opens TaskForm when started for a Bot', async (t) => {
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame
      else globalThis.requestAnimationFrame = prevRaf
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame
      else globalThis.cancelAnimationFrame = prevCancelRaf
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let enabled = false
  let enableCalls = 0
  const actions = {
    schedules: async () => (enabled
      ? { available: true, canPause: true, tasks: [] }
      : { available: false, tasks: [], canEnable: true, reason: 'disabled' }),
    scheduleEnable: async () => {
      enableCalls += 1
      enabled = true
      return { available: true, canPause: true, tasks: [] }
    },
    scheduleCreate: async () => ({ available: true, canPause: true, tasks: [] }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions, start: 'b1' })
  harness.render(el())
  await tick()
  await tick()
  const off = harness.render(el())
  assert.match(textOf(off), /Scheduled tasks are off/)
  const enableBtn = findAll(off, n => n.type === 'button' && n.props['data-tour'] === 'open-plugins')[0]
  assert.ok(enableBtn, 'one-click enable button must keep data-tour="open-plugins" for SettingsTour')
  assert.equal(textOf(enableBtn), 'Turn on scheduled tasks')

  enableBtn.props.onClick()
  await tick()
  await tick()
  const on = harness.render(el())
  assert.equal(enableCalls, 1)
  // Because `start="b1"` was passed, enabling immediately reveals the create form.
  const form = findAll(on, n => n.type === 'form')[0]
  assert.ok(form, 'enabling scheduled tasks should immediately reveal TaskForm when opened with a target Bot')
})

test('SchedulesPage shows startup failure diagnostics instead of the obsolete Automation tasks prompt', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  const actions = {
    schedules: async () => ({ available: false, tasks: [], reason: 'error', error: 'corrupt_schedule_log' }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()
  const tree = harness.render(el())
  assert.match(textOf(tree), /Scheduled tasks failed to start/)
  assert.match(textOf(tree), /corrupt_schedule_log/)
  assert.match(textOf(tree), /Restart DS Bot, or refresh status after fixing the issue\./)
  const refreshBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Refresh status')[0]
  assert.ok(refreshBtn, 'startup failure must offer Refresh status')
  assert.equal(refreshBtn.props['data-tour'], undefined, 'error Refresh status button must not hijack SettingsTour anchor')
  assert.equal(textOf(tree).includes('Turn on Automation tasks in DSH'), false)
})

test('useSchedulesState ignores stale in-flight poll responses after scheduleEnable and reschedules fast polling on pending:true', async (t) => {
  const scheduledDelays = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++
    scheduledDelays.push(ms)
    timers.set(id, fn)
    return id
  }
  globalThis.clearTimeout = (id) => { timers.delete(id) }

  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let resolvePoll1
  let pollCount = 0
  const actions = {
    schedules: () => {
      pollCount += 1
      if (pollCount === 1) return Promise.resolve({ available: false, tasks: [], canEnable: true, reason: 'disabled' })
      if (pollCount === 2) return new Promise((resolve) => { resolvePoll1 = resolve })
      return Promise.resolve({ available: true, canPause: true, tasks: [] })
    },
    scheduleEnable: async () => ({ available: false, tasks: [], pending: true }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()
  const off = harness.render(el())
  assert.equal(scheduledDelays.at(-1), 30_000, 'idle disabled state schedules 30s poll')

  // Trigger a second poll (e.g. via timer) that stays in-flight while user clicks enable.
  const pendingTimerFn = [...timers.values()].at(-1)
  timers.clear()
  pendingTimerFn()
  assert.equal(pollCount, 2)

  // User clicks enable -> resolves with pending:true while poll #2 is still in flight.
  const enableBtn = findAll(off, n => n.type === 'button' && textOf(n) === 'Turn on scheduled tasks')[0]
  enableBtn.props.onClick()
  await tick()
  await tick()
  const starting = harness.render(el())
  assert.match(textOf(starting), /Starting scheduled tasks…/)

  // Now the stale poll #2 resolves with the old disabled snapshot; it must NOT overwrite pending:true,
  // and the next poll timer must be shortened to 1000ms (PENDING_POLL_MS).
  resolvePoll1({ available: false, tasks: [], canEnable: true, reason: 'disabled' })
  await tick()
  await tick()
  const stillStarting = harness.render(el())
  assert.match(textOf(stillStarting), /Starting scheduled tasks…/)
  assert.equal(scheduledDelays.at(-1), 1_000, 'pending:true must shorten polling interval to 1s')
})

test('BotSchedules and ScheduleSummary handle restartRequired, pending, readOnly, and locked-disabled consistently', async (t) => {
  const code = await loadSchedulesModule()
  for (const [label, view, roster, expectText, expectButtonDisabled, expectNoButton] of [
    ['restartRequired', { available: false, tasks: [], restartRequired: true }, ROSTER, /Restart DS Bot for scheduled tasks to take effect\./, false, true],
    ['pending', { available: false, tasks: [], pending: true }, ROSTER, /Starting scheduled tasks…/, false, true],
    ['readOnly', { available: false, tasks: [], canEnable: true, reason: 'disabled' }, { ...ROSTER, readOnly: 'Another window owns the team' }, /Scheduled tasks are off/, true, false],
    ['locked-disabled', { available: false, tasks: [], reason: 'disabled' }, ROSTER, /Scheduled tasks are off/, false, true],
  ]) {
    const harness = makeReact()
    t.after(() => harness.unmount())
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { BotSchedules, ScheduleSummary } = mod.exports
    const actions = {
      schedules: async () => view,
      scheduleEnable: async () => view,
      openSettings() {},
    }
    const bot = ROSTER.bots[0]
    const tree = harness.React.createElement(harness.React.Fragment, null,
      harness.React.createElement(BotSchedules, { bot, roster, actions }),
      harness.React.createElement(ScheduleSummary, { bot, actions }))
    harness.render(tree)
    await tick()
    await tick()
    const rendered = harness.render(tree)
    const text = textOf(rendered)
    assert.match(text, expectText, `${label}: expected text`)
    assert.equal(text.includes('Open Plugins'), false, `${label}: must not fall back to Open Plugins`)
    const enableBtns = findAll(rendered, n => n.type === 'button' && textOf(n) === 'Turn on scheduled tasks')
    if (expectNoButton) assert.equal(enableBtns.length, 0, `${label}: must not render enable button`)
    else assert.equal(enableBtns[0]?.props.disabled, expectButtonDisabled, `${label}: button disabled state`)
  }
})
