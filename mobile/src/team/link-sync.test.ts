import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import type { TeamState } from '../connection.ts'
import { pendingCountOf } from '../nav/pending.ts'

let hooks: ReturnType<typeof registerHooks> | undefined
let useTeamLinkFn: any
let reconnectDelayMsFn: (hadLink: boolean, failStreak: number, authError?: boolean) => number
let authRetryMs = 30_000
let bgDisconnectMs = 15_000
let foregroundProbeMs = 5_000

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'react' || specifier === 'react-native' || specifier === '../connection.ts' || specifier === './gate' || specifier === '../ui/i18n.ts') {
        return { url: `mock:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url === 'mock:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useState = (...args) => globalThis.__syncTestHooks.useState(...args)
            export const useRef = (...args) => globalThis.__syncTestHooks.useRef(...args)
            export const useCallback = (...args) => globalThis.__syncTestHooks.useCallback(...args)
            export const useEffect = (...args) => globalThis.__syncTestHooks.useEffect(...args)
          `,
        }
      }
      if (url === 'mock:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const AppState = { addEventListener: (_ev, fn) => { globalThis.__syncTestHooks.setAppStateListener(fn); return { remove() {} } } }`,
        }
      }
      if (url === 'mock:../connection.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const openLink = (...args) => globalThis.__syncTestHooks.openLink(...args)
            export const callBot = (...args) => globalThis.__syncTestHooks.callBot(...args)
            export const callBotBinary = (...args) => (globalThis.__syncTestHooks.callBotBinary ?? globalThis.__syncTestHooks.callBot)(...args)
            export const callBotState = (...args) => globalThis.__syncTestHooks.callBotState(...args)
          `,
        }
      }
      if (url === 'mock:./gate') {
        return { format: 'module', shortCircuit: true, source: `export const ensureUnlock = async () => {}` }
      }
      if (url === 'mock:../ui/i18n.ts') {
        return { format: 'module', shortCircuit: true, source: `export const t = (s) => s` }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__syncTestHooks = {}
  const mod = await import('./link.ts')
  useTeamLinkFn = mod.useTeamLink
  reconnectDelayMsFn = mod.reconnectDelayMs
  authRetryMs = mod.AUTH_RETRY_MS
  bgDisconnectMs = mod.BACKGROUND_DISCONNECT_MS
  foregroundProbeMs = mod.FOREGROUND_PROBE_MS
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__syncTestHooks
})

function mountUseTeamLink(options: {
  onStateCall: (payload: { since?: number; live?: string }) => Promise<TeamState>
  onCallBotState?: (endpoint: string, payload: unknown, state: unknown) => Promise<{ value: unknown; state?: TeamState }>
  onHelloCall?: () => Promise<{ api: number | null; capabilities: string[]; boot: string; seq: number }>
  onNoticesCall?: (payload: any) => Promise<any>
  onRawCallBot?: (endpoint: string, payload: unknown) => Promise<unknown>
  onOpen?: (attempt: number, signal?: AbortSignal) => void | Promise<void>
  onClose?: () => void
  onProbe?: (timeoutMs?: number) => void
  linkHooks?: any
}) {
  let states: any[] = []
  let refs: { current: any }[] = []
  let callbacks: { fn: unknown; deps?: unknown[] }[] = []
  let effects: { deps?: unknown[]; cleanup?: () => void }[] = []
  let cursor = 0
  let refCursor = 0
  let cbCursor = 0
  let effectCursor = 0
  let pendingEffects: (() => void)[] = []
  let eventListener: ((ev: { event: string; data: any }) => void) | undefined
  let closeListener: (() => void) | undefined
  let appStateListener: ((status: string) => void) | undefined
  let opens = 0

  ;(globalThis as any).__syncTestHooks = {
    setAppStateListener(fn: (status: string) => void) { appStateListener = fn },
    useState(init: unknown) {
      const idx = cursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const set = (next: unknown) => { states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next }
      return [states[idx], set]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
    useCallback(fn: unknown, deps?: unknown[]) {
      const idx = cbCursor++
      const prev = callbacks[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const idx = effectCursor++
      const prev = effects[idx]
      const changed = prev === undefined || deps === undefined || prev.deps === undefined || deps.some((d, i) => !Object.is(d, prev.deps![i]))
      if (changed) {
        effects[idx] = { deps, cleanup: prev?.cleanup }
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = fn()
          effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    openLink: async (_computer: unknown, _identity: unknown, _code?: string, openOpts?: { signal?: AbortSignal }) => {
      opens += 1
      await options.onOpen?.(opens, openOpts?.signal)
      return {
        onEvent(fn: (ev: { event: string; data: any }) => void) { eventListener = fn },
        onClose(fn: () => void) { closeListener = fn },
        close: async () => { options.onClose?.() },
        probe(timeoutMs?: number) { options.onProbe?.(timeoutMs) },
      }
    },
    callBot: async (_client: unknown, endpoint: string, payload: unknown) => {
      if (endpoint === 'state') return options.onStateCall(payload as { since?: number; live?: string })
      if (endpoint === 'hello') return options.onHelloCall ? options.onHelloCall() : { api: 1, capabilities: [], boot: 'boot-1', seq: 0 }
      if (endpoint === 'notices') return options.onNoticesCall ? options.onNoticesCall(payload) : { reset: false, notices: [] }
      if (options.onRawCallBot) return options.onRawCallBot(endpoint, payload)
      return {}
    },
    callBotState: async (_client: unknown, endpoint: string, payload: unknown, state: unknown) => {
      if (options.onCallBotState) return options.onCallBotState(endpoint, payload, state)
      return { value: true }
    },
  }

  const computer = { server: 's', hostDeviceId: 'h1', hostKey: 'k1', name: 'PC' }
  const identity = { deviceId: 'p1', publicKey: 'k', privateKey: 's', accessToken: 't' }

  const render = (nextComputer = computer, nextIdentity = identity) => {
    for (let pass = 0; pass < 4; pass += 1) {
      cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
      const out = useTeamLinkFn(nextComputer, nextIdentity, options.linkHooks)
      if (pendingEffects.length === 0) return out
      for (const run of pendingEffects) run()
    }
    cursor = 0; refCursor = 0; cbCursor = 0; effectCursor = 0; pendingEffects = []
    return useTeamLinkFn(nextComputer, nextIdentity, options.linkHooks)
  }

  return {
    render,
    emit: (event: string, data: any = {}) => eventListener?.({ event, data }),
    dropLink: () => closeListener?.(),
    appState: (s: string) => appStateListener?.(s),
    cleanup: () => { for (const effect of effects) effect?.cleanup?.() },
  }
}

test('useTeamLink forwards hello and replay events to chat feed listeners in order', async (t) => {
  const link = mountUseTeamLink({ onStateCall: async () => ({ revision: 1, bots: [], rooms: [] }) as TeamState })
  t.after(link.cleanup)
  link.render()
  await new Promise(resolve => setImmediate(resolve))
  const events: string[] = []
  const off = link.render().onFeed((event: string) => events.push(event))
  t.after(off)
  link.emit('hello', { revision: 1 })
  link.emit('stream', { phase: 'start', sessionId: 's1', attemptId: 'a1' })
  link.emit('stream', { text: 'Replay', sessionId: 's1', attemptId: 'a1' })
  assert.deepEqual(events, ['hello', 'stream', 'stream'])
})

test('useTeamLink continues polling after a transient state error and reconciles settled pending items', async (t) => {
  const scheduled: { ms: number; run: () => void }[] = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map<number, { cleared: boolean }>()
  let nextTimerId = 1
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number = 0) => {
    if (ms >= 10_000) {
      const id = nextTimerId++
      timers.set(id, { cleared: false })
      scheduled.push({ ms, run: () => { if (!timers.get(id)?.cleared) fn() } })
      return id as unknown as ReturnType<typeof setTimeout>
    }
    return origSetTimeout(fn, ms)
  }
  ;(globalThis as any).clearTimeout = (id: any) => {
    const entry = timers.get(id)
    if (entry) entry.cleared = true
    else origClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  let phase = 0
  const hostSnapshots: TeamState[] = [
    {
      revision: 5,
      liveKey: 'run:1',
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
      questions: { s1: { id: 'q1', question: 'Confirm?' } },
      work: { approvals: [] },
    },
    {
      revision: 6,
      liveKey: 'run:2',
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
      questions: {},
      work: { approvals: [] },
    },
  ]

  const h = mountUseTeamLink({
    async onStateCall() {
      phase += 1
      if (phase === 1) return hostSnapshots[0]
      if (phase === 2) throw new Error('Transient relay timeout')
      return hostSnapshots[1]
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(pendingCountOf(h.render().team), 1)
  assert.equal(scheduled.length, 1)

  // Next periodic poll fails transiently.
  scheduled.shift()!.run()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(h.render().error !== null, true)
  // Polling timer MUST still be rescheduled despite the failed poll so recovery happens automatically.
  assert.equal(scheduled.length, 1, 'poll timer must stay scheduled after transient failure')

  scheduled.shift()!.run()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(pendingCountOf(h.render().team), 0)
})

test('useTeamLink reconciles settled approvals and browserHolds via refresh and non-revision write calls', async (t) => {
  let stateCalls = 0
  let settled = false
  const openSnapshot: TeamState = {
    revision: 10,
    liveKey: 'run:1',
    bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
    questions: {},
    views: {},
    browserHolds: { b1: { callId: 'hold-1', reason: 'verification', note: 'Log in' } },
    work: { approvals: [{ id: 'a1', sessionId: 's1', botId: 'b1', tool: 'bash', reason: 'test', answerable: true }] },
  }
  const h = mountUseTeamLink({
    async onStateCall() {
      stateCalls += 1
      if (!settled) return openSnapshot
      return {
        revision: 10,
        unchanged: true,
        liveKey: 'run:2',
        browserHolds: {},
        work: { approvals: [] },
      } as unknown as TeamState
    },
    async onCallBotState(endpoint) {
      if (endpoint === 'approval-answer') settled = true
      return { value: true } // host phone.js omits state when revision did not change
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  const first = h.render()
  assert.equal(pendingCountOf(first.team), 2)

  // Calling approval-answer returns no embedded state (revision didn't bump); link should still poll & settle.
  await first.call('approval-answer', { id: 'a1', choice: 'allow' })
  await new Promise(resolve => setTimeout(resolve, 20))
  const afterCall = h.render()
  assert.equal(pendingCountOf(afterCall.team), 0)
  assert.ok(stateCalls >= 2)
  assert.equal(typeof afterCall.refresh, 'function', 'useTeamLink should expose refresh() for screen reconciliation')

  // Also verify live feed event and refresh() reconcile desktop-side open and settlement.
  settled = false
  h.emit('live', {})
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pendingCountOf(h.render().team), 2)

  settled = true
  h.emit('live', {})
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pendingCountOf(h.render().team), 0)

  settled = false
  afterCall.refresh()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pendingCountOf(h.render().team), 2)

  settled = true
  afterCall.refresh()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(pendingCountOf(h.render().team), 0)
})

test('learning answers immediately reconcile idle pending cards without a revision bump', async (t) => {
  for (const approve of [false, true]) {
    let stateCalls = 0
    let settled = false
    const openSnapshot: TeamState = {
      revision: 10,
      bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }],
      learning: { b1: [{ id: 'learn-1', botId: 'b1', kind: 'agents', folder: '/project', edits: [] }] },
    }
    const h = mountUseTeamLink({
      async onStateCall() {
        stateCalls += 1
        return settled ? { ...openSnapshot, unchanged: true, learning: {} } : openSnapshot
      },
      async onCallBotState(endpoint, payload) {
        assert.equal(endpoint, 'learning-answer')
        assert.deepEqual(payload, { id: 'learn-1', approve })
        settled = true
        return { value: { applied: approve } }
      },
    })
    t.after(h.cleanup)
    h.render()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(pendingCountOf(h.render().team), 1)
    await h.render().call('learning-answer', { id: 'learn-1', approve })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(pendingCountOf(h.render().team), 0, `approve=${approve} should settle without the 15s poll`)
    assert.equal(stateCalls, 2)
    h.cleanup()
  }
})

test('useTeamLink keeps connection retry timer when initial handshake fails before concurrent poll rejects', async (t) => {
  const scheduled: { id: number; ms: number; run: () => void }[] = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map<number, { cleared: boolean }>()
  let nextTimerId = 1
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number = 0) => {
    if (ms >= 1_000) {
      const id = nextTimerId++
      timers.set(id, { cleared: false })
      scheduled.push({ id, ms, run: () => { if (!timers.get(id)?.cleared) fn() } })
      return id as unknown as ReturnType<typeof setTimeout>
    }
    return origSetTimeout(fn, ms)
  }
  ;(globalThis as any).clearTimeout = (id: any) => {
    const entry = timers.get(id)
    if (entry) entry.cleared = true
    else origClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  let openCount = 0
  let attempt = 0
  let stateCalls = 0
  let rejectFirstState!: (err: Error) => void
  const h = mountUseTeamLink({
    onOpen() { openCount += 1 },
    async onHelloCall() {
      attempt += 1
      if (attempt === 1) throw new Error('handshake failed')
      return { api: 1, capabilities: [], boot: 'boot-1', seq: 0 }
    },
    async onStateCall() {
      stateCalls += 1
      if (stateCalls === 1) {
        return new Promise<TeamState>((_resolve, reject) => { rejectFirstState = reject })
      }
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => origSetTimeout(resolve, 20))

  // First hello failed, so connect() scheduled a 2_000ms retry timer.
  // Now the concurrent first poll rejects because the socket closed: it MUST NOT cancel the 2_000ms retry timer!
  rejectFirstState(new Error('closed'))
  await new Promise(resolve => origSetTimeout(resolve, 20))

  const retryEntry = scheduled.find(entry => entry.ms === 2_000)
  assert.ok(retryEntry, 'expected 2_000ms reconnect timer to be scheduled')
  assert.equal(timers.get(retryEntry.id)?.cleared, false, 'failed concurrent poll must not cancel connect retry timer')
  assert.equal(scheduled.some(entry => entry.ms === 15_000 && !timers.get(entry.id)?.cleared), false, 'closed handshake client must not schedule 15_000ms poll timer')

  // Firing the retry timer reconnects and loads state.
  retryEntry.run()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(openCount, 2)
  const reconnected = h.render()
  assert.equal(reconnected.online, true)
  assert.equal(reconnected.team?.revision, 1)
})

test('reconnectDelayMs retries at once on first drop after a live link, then backs off', () => {
  assert.equal(reconnectDelayMsFn(false, 0), 2_000)
  assert.equal(reconnectDelayMsFn(true, 0), 0)
  assert.equal(reconnectDelayMsFn(true, 1), 2_000)
})

test('useTeamLink reconnects at once when returning to foreground while disconnected, and probes with FOREGROUND_PROBE_MS while linked', async (t) => {
  let opens = 0
  const probes: (number | undefined)[] = []
  let failOpen = false
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      opens = attempt
      if (failOpen) throw new Error('offline')
    },
    onProbe(ms) { probes.push(ms) },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(opens, 1)
  assert.equal(h.render().online, true)

  // Foreground while connected: probes with FOREGROUND_PROBE_MS budget.
  h.appState('active')
  assert.deepEqual(probes, [foregroundProbeMs])

  // Drop link, fail the immediate retry so a 2_000ms timer is pending, then go to background
  // (which clears timers). Returning to active must connect immediately instead of staying stuck offline.
  failOpen = true
  h.dropLink()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(opens, 2, 'first drop after live session retried immediately at 0ms')
  assert.equal(h.render().online, false)

  h.appState('background')
  failOpen = false
  h.appState('active')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(opens, 3, 'returning to foreground while disconnected connects at once')
  assert.equal(h.render().online, true)
})

test('useTeamLink closes socket after grace window in background when keepAliveInBackground is false, and reconnects on return', async (t) => {
  const scheduled: { id: number; ms: number; run: () => void }[] = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map<number, { cleared: boolean }>()
  let nextTimerId = 1
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number = 0) => {
    if (ms >= 1_000) {
      const id = nextTimerId++
      timers.set(id, { cleared: false })
      scheduled.push({ id, ms, run: () => { if (!timers.get(id)?.cleared) fn() } })
      return id as unknown as ReturnType<typeof setTimeout>
    }
    return origSetTimeout(fn, ms)
  }
  ;(globalThis as any).clearTimeout = (id: any) => {
    const entry = timers.get(id)
    if (entry) entry.cleared = true
    else origClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  let opens = 0
  let closes = 0
  let disconnectedCalls = 0
  let keepAlive = false
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    onClose() { closes += 1 },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [{ id: 'b1', name: 'Chief', sessionId: 's1' }], questions: {} }
    },
    linkHooks: {
      keepAliveInBackground: () => keepAlive,
      onDisconnected: () => { disconnectedCalls += 1 },
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(h.render().online, true)

  // Backgrounding in periodic/off mode schedules the grace disconnect timer.
  h.appState('background')
  const bgEntry = scheduled.find(entry => entry.ms === bgDisconnectMs && !timers.get(entry.id)?.cleared)
  assert.ok(bgEntry, 'expected background grace disconnect timer')
  bgEntry.run()
  assert.equal(closes, 1)
  assert.equal(disconnectedCalls, 1)
  assert.equal(h.render().online, false)

  // Returning to foreground reconnects immediately.
  h.appState('active')
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(opens, 2)
  assert.equal(h.render().online, true)

  // In Instant keepalive mode, backgrounding does NOT schedule a grace disconnect.
  keepAlive = true
  scheduled.length = 0
  h.appState('background')
  assert.equal(scheduled.some(entry => entry.ms === bgDisconnectMs && !timers.get(entry.id)?.cleared), false)
  assert.equal(h.render().online, true)
})

test('useTeamLink distinguishes transient hello RPC failure from outdated desktop (api === null) and routes push-register via plain callBot', async (t) => {
  let helloMode: 'network' | 'old' | 'ok' = 'network'
  const rawCalls: string[] = []
  const stateCalls: string[] = []
  const h = mountUseTeamLink({
    async onHelloCall() {
      if (helloMode === 'network') throw new Error('Relay timeout')
      if (helloMode === 'old') return { api: null, capabilities: [], boot: 'b0', seq: 0 }
      return { api: 1, capabilities: ['push-register'], boot: 'boot-2', seq: 4 }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    async onRawCallBot(endpoint) {
      rawCalls.push(endpoint)
      return { registered: true }
    },
    async onCallBotState(endpoint) {
      stateCalls.push(endpoint)
      return { value: true }
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  // Transient hello error must show the real network error, not "Update DS Bot on the computer..."
  assert.equal(h.render().error, 'Relay timeout')

  // Simulate returning to foreground with an outdated desktop (api: null).
  helloMode = 'old'
  h.appState('active')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.render().error, 'Update DS Bot on the computer to use this phone.')

  // Recover with current desktop and verify push-register bypasses callBotState.
  helloMode = 'ok'
  h.appState('active')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(h.render().online, true)
  await h.render().call('push-register', { kind: 'unifiedpush', endpoint: 'https://ntfy.sh/x' })
  assert.deepEqual(rawCalls, ['push-register'])
  assert.deepEqual(stateCalls, [])
})

test('useTeamLink holds background disconnect until an active file-download finishes and clears pending disconnect on return', async (t) => {
  const scheduled: { id: number; ms: number; run: () => void }[] = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map<number, { cleared: boolean }>()
  let nextTimerId = 1
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number = 0) => {
    if (ms >= 1_000) {
      const id = nextTimerId++
      timers.set(id, { cleared: false })
      scheduled.push({ id, ms, run: () => { if (!timers.get(id)?.cleared) fn() } })
      return id as unknown as ReturnType<typeof setTimeout>
    }
    return origSetTimeout(fn, ms)
  }
  ;(globalThis as any).clearTimeout = (id: any) => {
    const entry = timers.get(id)
    if (entry) entry.cleared = true
    else origClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  let closes = 0
  let resolveDownload!: (v: { value: unknown }) => void
  const h = mountUseTeamLink({
    onClose() { closes += 1 },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    async onCallBotState(endpoint) {
      if (endpoint === 'file-download') {
        return new Promise(resolve => { resolveDownload = resolve })
      }
      return { value: true }
    },
    linkHooks: { keepAliveInBackground: () => false },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => origSetTimeout(resolve, 20))
  assert.equal(h.render().online, true)

  // Start a chunked file download, then background the app past the 4s grace timer.
  const dlPromise = h.render().call('file-download', { sessionId: 's1', offset: 0 })
  await new Promise(resolve => origSetTimeout(resolve, 10))
  h.appState('background')
  const bgEntry = scheduled.find(entry => entry.ms === bgDisconnectMs && !timers.get(entry.id)?.cleared)
  assert.ok(bgEntry, 'expected background grace timer')
  bgEntry.run()
  // Socket must stay open while the download chunk is in flight.
  assert.equal(closes, 0)
  assert.equal(h.render().online, true)

  // Once the download finishes while still backgrounded, the deferred disconnect applies immediately.
  resolveDownload({ value: { bytes: '', done: true } })
  await dlPromise
  assert.equal(closes, 1)
  assert.equal(h.render().online, false)
  assert.equal(h.render().error, null)
})

test('useTeamLink backs off on ACCOUNT_AUTH_REQUIRED and reconnects immediately when cloud auth changes', async (t) => {
  assert.equal(reconnectDelayMsFn(true, 0, true), authRetryMs)
  assert.equal(reconnectDelayMsFn(false, 0, true), authRetryMs)

  const scheduled: { id: number; ms: number; run: () => void }[] = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map<number, { cleared: boolean }>()
  let nextTimerId = 1
  ;(globalThis as any).setTimeout = (fn: () => void, ms: number = 0) => {
    if (ms >= 1_000) {
      const id = nextTimerId++
      timers.set(id, { cleared: false })
      scheduled.push({ id, ms, run: () => { if (!timers.get(id)?.cleared) fn() } })
      return id as unknown as ReturnType<typeof setTimeout>
    }
    return origSetTimeout(fn, ms)
  }
  ;(globalThis as any).clearTimeout = (id: any) => {
    const entry = timers.get(id)
    if (entry) entry.cleared = true
    else origClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  })

  let signedIn = false
  let authListener: (() => void) | undefined
  let openAttempts = 0
  const h = mountUseTeamLink({
    async onOpen() {
      openAttempts += 1
      if (!signedIn) {
        throw Object.assign(new Error('Sign in required'), { code: 'ACCOUNT_AUTH_REQUIRED' })
      }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    linkHooks: {
      subscribeCloudAuth: (fn: () => void) => {
        authListener = fn
        return () => { authListener = undefined }
      },
    },
  })
  t.after(h.cleanup)

  h.render()
  await new Promise(resolve => origSetTimeout(resolve, 20))

  // First attempt fails with ACCOUNT_AUTH_REQUIRED and schedules long backoff (30s)
  const failed = h.render()
  assert.equal(failed.online, false)
  assert.equal(failed.authError, 'ACCOUNT_AUTH_REQUIRED')
  assert.equal(openAttempts, 1)
  assert.ok(scheduled.some(entry => entry.ms === authRetryMs && !timers.get(entry.id)?.cleared), 'expected 30s auth backoff timer')

  // Completing sign-in triggers subscribeCloudAuth -> cancels backoff and reconnects immediately
  signedIn = true
  authListener?.()
  await new Promise(resolve => origSetTimeout(resolve, 30))

  const recovered = h.render()
  assert.equal(openAttempts, 2)
  assert.equal(recovered.online, true)
  assert.equal(recovered.authError, null)
  assert.equal(recovered.error, null)
})

test('useTeamLink recovers without deadlocking when onClose fires while loadCursor is still pending', async (t) => {
  let opens = 0
  let cursorCalls = 0
  let resolveSlowCursor!: (val: { boot: string; seq: number } | null) => void
  const h = mountUseTeamLink({
    onOpen(attempt) { opens = attempt },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
    linkHooks: {
      loadCursor: () => {
        cursorCalls += 1
        if (cursorCalls === 2) {
          return new Promise(resolve => { resolveSlowCursor = resolve })
        }
        return Promise.resolve(null)
      },
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(opens, 1)
  assert.equal(h.render().online, true)

  // Drop attempt #1, then foreground-resume resets failStreak=0 and starts attempt #2
  // with hadLink=true and failStreak=0.
  h.dropLink()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(opens, 2)
  h.appState('active')
  // Drop attempt #2 while loadCursor is still pending: its 0 ms retry fires while connecting === true.
  h.dropLink()
  await new Promise(resolve => setTimeout(resolve, 15))
  // Now resolve the slow loadCursor so attempt #2 unwinds. It must NOT deadlock!
  resolveSlowCursor(null)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(opens, 3, 'must automatically retry once the unwinding connect finishes')
  assert.equal(h.render().online, true)
})

test('useTeamLink supersedes a stalled pre-background dial on foreground resume and ignores same-endpoint object churn', async (t) => {
  let opens = 0
  let closes = 0
  let releaseFirstOpen!: () => void
  let firstSignal: AbortSignal | undefined
  const h = mountUseTeamLink({
    async onOpen(attempt, signal) {
      opens = attempt
      if (attempt === 1) {
        firstSignal = signal
        await new Promise<void>(resolve => { releaseFirstOpen = resolve })
      }
    },
    onClose() { closes += 1 },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(opens, 1)
  assert.equal(firstSignal?.aborted, false)
  assert.equal(h.render().online, false)

  // App backgrounds and returns while attempt #1 is still stalled: attempt #1's dial
  // signal is aborted immediately and attempt #2 starts at once.
  h.appState('background')
  h.appState('active')
  assert.equal(firstSignal?.aborted, true, 'superseded dial signal must be aborted to prevent CONNECTION_REPLACED')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(opens, 2, 'foreground resume must supersede stalled pre-background dial')
  assert.equal(h.render().online, true)

  // When the superseded attempt #1 finally resolves later, it closes quietly without touching attempt #2.
  releaseFirstOpen()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(closes, 1, 'late-resolving superseded client must be closed')
  assert.equal(h.render().online, true)

  // Re-rendering with a new computer object reference for the exact same endpoint must not reconnect.
  h.render({ server: 's', hostDeviceId: 'h1', hostKey: 'k1', name: 'Renamed PC' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(opens, 2, 'same-endpoint computer object refresh must keep live connection')
  assert.equal(h.render().online, true)
})

test('useTeamLink does not retry NOT_PAIRED even if foreground woke while the rejected dial was in flight', async (t) => {
  let opens = 0
  let rejectFirst!: (err: Error) => void
  const h = mountUseTeamLink({
    async onOpen(attempt) {
      opens = attempt
      if (attempt === 1) {
        await new Promise<void>((_resolve, reject) => { rejectFirst = reject })
      }
    },
    async onStateCall() {
      return { revision: 1, liveKey: 'ok', bots: [], questions: {} }
    },
  })
  t.after(h.cleanup)
  h.render()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(opens, 1)

  // Active transition while attempt #1 is still dialing (not from background) marks pendingReconnect.
  h.appState('active')
  rejectFirst(Object.assign(new Error('not paired'), { code: 'NOT_PAIRED' }))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(opens, 1, 'revoked phone must NOT retry after NOT_PAIRED')
})
