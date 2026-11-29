import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installContextRuntime, parseContextWindowLimit } from '../src/host/context-runtime.js'
import { install as installModels } from '../src/host/models.js'
import { install as installParts } from '../src/host/parts.js'
import { DEEPSEEK_DEFAULTS, PI_AI_DEFAULTS, install as installProviders } from '../src/host/providers.js'
import { DEFAULT_WINDOW, linesFor } from '../src/host/steward.js'
import { fakeContext } from './fake-ctx.js'

test('undeclared model window defaults are conservative (128k) instead of inflated 500k/1M', async () => {
  assert.equal(DEFAULT_WINDOW, 128_000)
  assert.equal(PI_AI_DEFAULTS.contextWindow, 128_000)
  assert.equal(DEEPSEEK_DEFAULTS.contextWindow, 128_000)
  assert.ok(PI_AI_DEFAULTS.maxTokens < PI_AI_DEFAULTS.contextWindow)
  assert.ok(DEEPSEEK_DEFAULTS.maxTokens < DEEPSEEK_DEFAULTS.contextWindow)

  // Steward fallback uses 128k -> check line ~102.4k instead of 400k.
  const fallbackLines = linesFor({})
  assert.equal(fallbackLines.window, 128_000)
  assert.equal(fallbackLines.check, 102_400)
  assert.equal(fallbackLines.hard, 121_600)

  // providerDetail preserves explicit profile.defaultContextWindow (e.g. DeepSeek 1M),
  // and falls back to conservative 128k when omitted.
  const services = {
    settings: {
      describe: () => [
        { ns: 'llm-deepseek', revision: 0, value: { defaultContextWindow: 1_000_000, maxTokens: 256_000 }, user: {}, base: { defaultContextWindow: 1_000_000, maxTokens: 256_000 } },
        { ns: 'llm-pi-ai', revision: 0, value: { providers: { ollama: { api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1', models: [{ id: 'qwen3' }] } } }, user: { providers: { ollama: { api: 'openai-completions', baseURL: 'http://127.0.0.1:11434/v1', models: [{ id: 'qwen3' }] } } }, base: {} },
      ],
      mutate: async () => {},
    },
    credentials: { describe: async () => ({ configured: true, writable: true }) },
  }
  const ctx = {
    on: () => () => {},
    get: name => services[name],
    llm: {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }, { id: 'ollama', name: 'Ollama' }],
      listModels: async () => [],
      listConfigurableProviders: () => [
        { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] },
        { provider: 'ollama', displayName: 'Ollama', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'ollama'], declared: true },
      ],
      discoverModels: async () => [],
    },
  }
  const rt = { ctx, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)

  const dsDetail = await rt.providerDetail('deepseek-official')
  assert.equal(dsDetail.models.defaults.contextWindow, 1_000_000, 'explicit DeepSeek profile defaultContextWindow is preserved')

  const ollamaDetail = await rt.providerDetail('ollama')
  assert.equal(ollamaDetail.models.defaults.contextWindow, 128_000, 'undeclared custom pi-ai route defaults to conservative 128k')
  assert.equal(ollamaDetail.models.defaults.maxTokens, 16_384)
})

test('parseContextWindowLimit extracts real provider limits without misparsing input sizes or status codes', () => {
  assert.equal(parseContextWindowLimit("This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens."), 128_000)
  assert.equal(parseContextWindowLimit('prompt is too long: 210500 tokens > 200000 maximum'), 200_000)
  assert.equal(parseContextWindowLimit('The input token count (150000) exceeds the maximum number of tokens allowed (128000).'), 128_000)
  assert.equal(parseContextWindowLimit('Request exceeds context window of 32,768 tokens'), 32_768)
  assert.equal(parseContextWindowLimit('context size (8192) exceeded'), 8_192)
  assert.equal(parseContextWindowLimit('Input exceeds token limit of 65,536'), 65_536)
  assert.equal(parseContextWindowLimit('Request exceeds the limit of 128,000 tokens'), 128_000)
  assert.equal(parseContextWindowLimit('413 Payload Too Large'), undefined)
  assert.equal(parseContextWindowLimit('max_tokens 4096 is too large'), undefined)
  assert.equal(parseContextWindowLimit(''), undefined)
})

test('ContextRuntime resolves default/config/declared windows cleanly and learns per-model overflow ceilings', async () => {
  const makeRt = ({ declaredWindow, configContextWindow } = {}) => {
    const ctx = fakeContext()
    ctx.llm = {
      resolveModelInfo: async () => (declaredWindow !== undefined ? { context: { contextWindow: declaredWindow }, defaultMaxTokens: 4_000 } : { defaultMaxTokens: 4_000 }),
    }
    const rt = { ctx, config: configContextWindow !== undefined ? { contextWindow: configContextWindow } : {}, state: {} }
    return installContextRuntime(rt)
  }

  const session = { id: 's1', requestHeader: () => ({ config: { provider: 'openrouter', model: 'qwen-32k' } }) }

  // 1) Undeclared model -> conservative 128k tagged source:'default'.
  const crDefault = makeRt()
  const winDefault = await crDefault.resolveWindow(session)
  assert.deepEqual(winDefault, { window: 128_000, reserve: 4_000, source: 'default', reported: false })
  const linesDefault = await crDefault.linesForSession(session)
  assert.equal(linesDefault.window, 128_000)
  assert.equal(linesDefault.source, 'default')

  // 2) Explicit config.contextWindow is respected when model omits metadata.
  const crConfig = makeRt({ configContextWindow: 64_000 })
  const winConfig = await crConfig.resolveWindow(session)
  assert.deepEqual(winConfig, { window: 64_000, reserve: 4_000, source: 'config', reported: false })

  // 3) Model-declared window is preserved (e.g. 1M model).
  const crDeclared = makeRt({ declaredWindow: 1_000_000, configContextWindow: 64_000 })
  const winDeclared = await crDeclared.resolveWindow(session)
  assert.deepEqual(winDeclared, { window: 1_000_000, reserve: 4_000, source: 'model-declared', reported: false })

  // 4) Adaptive ceiling learning from explicit error limit clamps even a declared 1M window.
  const learned1 = crDeclared.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, {
    message: "This model's maximum context length is 32768 tokens. However, you requested 40000 tokens.",
    lastInputTokens: 40_000,
  })
  assert.equal(learned1, 32_768)
  const winAfterError = await crDeclared.resolveWindow(session)
  assert.equal(winAfterError.window, 32_768)
  assert.equal(winAfterError.source, 'learned')

  // 5) Without a number in the error message, falls back to Math.floor(lastInputTokens * 0.9) and tightens monotonically.
  const learned2 = crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, {
    message: 'context length exceeded',
    lastInputTokens: 50_000,
  })
  assert.equal(learned2, 45_000)
  assert.equal((await crDefault.resolveWindow(session)).window, 45_000)
  // A larger estimate later never inflates the learned ceiling back up.
  assert.equal(crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, { message: 'too big', lastInputTokens: 90_000 }), 45_000)
  // A smaller overflow tightens it further.
  assert.equal(crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, { message: 'too big', lastInputTokens: 30_000 }), 27_000)
  assert.equal((await crDefault.resolveWindow(session)).window, 27_000)

  // Other models on the same provider stay unaffected.
  const otherSession = { id: 's2', requestHeader: () => ({ config: { provider: 'openrouter', model: 'other-model' } }) }
  assert.equal((await crDefault.resolveWindow(otherSession)).window, 128_000)
})

test('parts.js agent/request-error learns overflow ceiling on CONTEXT_WINDOW_EXCEEDED and applies it immediately to steward lines', async () => {
  let currentTokens = 40_000
  const ctx = fakeContext({
    services: {
      tokenMeter: {
        measure: () => ({ totalTokens: currentTokens }),
        estimateMessage: msg => Math.ceil((msg.content ?? []).map(b => b.text ?? '').join('').length / 4),
      },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  // Adapter reports an inflated 1M context window for an undeclared 32k BYOK model.
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 4_000 }),
  }

  const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'byok/local-32k', segments: [] }
  const session = {
    id: 's1',
    header: { cwd: '/tmp/team' },
    requestHeader: () => ({ config: { provider: 'byok', model: 'local-32k' } }),
    deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }],
    toolHistory: () => [],
  }
  const agent = {
    id: 's1', session, status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const fresh = {
    id: 's2',
    session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: { provider: 'byok', model: 'local-32k' } }), deriveMessages: () => [], toolHistory: () => [] },
    status: 'idle',
    whenIdle: async () => {},
    runMaintenance: async job => job(AbortSignal.timeout(5_000)),
    inbox: { nextStep: [], nextTurn: [] },
    followup: () => {},
    send: async () => {},
  }
  const live = new Map()
  const rt = {
    ctx, home: '/unused', config: {},
    state: { bots: { b1: bot }, rooms: {}, prefs: {}, exchanges: [], capabilities: { items: {} }, switching: {}, questions: {}, views: {} },
    warn: () => {}, load: async () => {}, save: async () => {}, readOnly: () => undefined,
    botOf: id => rt.state.bots[id], roomOf: () => undefined, selfOf: () => 'b1',
    chatOf: () => bot.sessionId, sessionOfRoom: () => undefined,
    isBotSession: id => ['s1', 's2'].includes(id), isLocalAgentRef: () => false, isLocalAgentRoute: () => false,
    chatOwners: new Map([['s1', 'b1']]), groupOwners: new Map(), pastOwners: new Map(), roomOwners: new Map(),
    live, liveOf: id => (live.has(id) ? live.get(id) : (live.set(id, { joined: [] }), live.get(id))),
    teamTools: [], groupSessionsOf: () => [], unreadOf: () => [],
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } }
      if (scan) scan.complete = true
    },
    resolveAgent: async id => (id === 's2' ? fresh : agent),
    createSession: async () => 's2',
    desiredModel: async subject => subject.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {}, applyPermission: async () => {}, ensureCapabilities: async () => {},
    renewMemory: () => {}, moveSchedules: async () => {}, deliver: async () => {},
    teamFolder: () => '/tmp/team', workDirOf: () => '/tmp/team', isFolder: async () => true,
    roomProgress: new Map(),
  }
  installParts(rt)

  // Before overflow: steward sees the inflated 1M window.
  const before = await rt.contextRuntime.linesForSession(session)
  assert.equal(before.window, 1_000_000)

  // Trigger CONTEXT_WINDOW_EXCEEDED reporting 32,768 limit.
  const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
  const payload = {
    agent,
    failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: "This model's maximum context length is 32768 tokens." },
  }
  const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
  await dispatch(0)

  // Immediately after overflow: contextRuntime learned 32,768 so Part 2's steward triggers at ~23k instead of 796k!
  const after = await rt.contextRuntime.linesForSession(fresh.session)
  assert.equal(after.window, 32_768)
  assert.equal(after.source, 'learned')
  assert.equal(after.usable, 28_768)
  assert.equal(after.check, Math.floor(28_768 * 0.8))
  currentTokens = 25_000
  assert.ok(currentTokens >= after.check && currentTokens < after.hard, 'Part 2 triggers steward cleanly before overflowing again')
})
