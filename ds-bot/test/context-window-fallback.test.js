import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installContextRuntime, isTokenContextOverflow, parseContextWindowLimit } from '../src/host/context-runtime.js'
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

test('parseContextWindowLimit extracts real provider limits without misparsing input sizes, status codes, rate limits, or output limits', () => {
  assert.equal(parseContextWindowLimit("This model's maximum context length is 128000 tokens. However, your messages resulted in 135000 tokens."), 128_000)
  assert.equal(parseContextWindowLimit('prompt is too long: 210500 tokens > 200000 maximum'), 200_000)
  assert.equal(parseContextWindowLimit('The input token count (150000) exceeds the maximum number of tokens allowed (128000).'), 128_000)
  assert.equal(parseContextWindowLimit('Request exceeds context window of 32,768 tokens'), 32_768)
  assert.equal(parseContextWindowLimit('context size (8192) exceeded'), 8_192)
  assert.equal(parseContextWindowLimit('Input exceeds token limit of 65,536'), 65_536)
  assert.equal(parseContextWindowLimit('Prompt exceeds the limit of 128,000 tokens'), 128_000)
  assert.equal(parseContextWindowLimit('413 Payload Too Large: maximum context length is 32768 tokens'), 32_768)
  assert.equal(parseContextWindowLimit('input length and max_tokens exceed context limit: 200000'), 200_000)

  // Non-context limits and bare HTTP/payload rejections must NOT be parsed as context windows.
  assert.equal(parseContextWindowLimit('413 Payload Too Large'), undefined)
  assert.equal(parseContextWindowLimit('max_tokens 4096 is too large'), undefined)
  assert.equal(parseContextWindowLimit('rate limit is 10000 tokens per minute'), undefined)
  assert.equal(parseContextWindowLimit('completion limit of 4096 tokens'), undefined)
  assert.equal(parseContextWindowLimit('output token limit is 4096'), undefined)
  assert.equal(parseContextWindowLimit('completion token limit of 4096'), undefined)
  assert.equal(parseContextWindowLimit('organization TPM limit is 50000 tokens'), undefined)
  assert.equal(parseContextWindowLimit('RPM limit of 10000 tokens'), undefined)
  assert.equal(parseContextWindowLimit('prompt rate limit is 10000 tokens per minute'), undefined)
  assert.equal(parseContextWindowLimit('input token limit is 30000 TPM'), undefined)
  assert.equal(parseContextWindowLimit('Request exceeds the limit of 128,000 tokens'), undefined)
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

  // 5) Without a number in the error message, falls back to Math.floor(lastInputTokens * 0.9) and tightens monotonically
  // only when genuine token/context overflow evidence is present.
  const learned2 = crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, {
    message: 'context length exceeded',
    lastInputTokens: 50_000,
  })
  assert.equal(learned2, 45_000)
  assert.equal((await crDefault.resolveWindow(session)).window, 45_000)
  // A larger estimate later never inflates the learned ceiling back up.
  assert.equal(crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too big', lastInputTokens: 90_000 }), 45_000)
  // A smaller genuine overflow tightens it further.
  assert.equal(crDefault.learnWindowCeiling({ provider: 'openrouter', model: 'qwen-32k' }, { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too big', lastInputTokens: 30_000 }), 27_000)
  assert.equal((await crDefault.resolveWindow(session)).window, 27_000)

  // Other models on the same provider stay unaffected.
  const otherSession = { id: 's2', requestHeader: () => ({ config: { provider: 'openrouter', model: 'other-model' } }) }
  assert.equal((await crDefault.resolveWindow(otherSession)).window, 128_000)
})

test('bare HTTP 413 / byte-payload errors never poison learned token-window ceilings, while explicit 413 token limits still learn', async () => {
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large' }), false)
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', status: 413, message: 'Request entity too large (body size exceeds 10MB)' }), false)
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', message: 'rate limit is 10000 tokens per minute' }), false)
  assert.equal(isTokenContextOverflow({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'request rejected' }), true)
  assert.equal(isTokenContextOverflow({ code: 'INVALID_REQUEST', message: 'context length exceeded' }), true)

  const makeHarness = ({ declaredWindow = 128_000, currentTokens = 20_000 } = {}) => {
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
    ctx.llm = {
      resolveModelInfo: async () => ({ context: { contextWindow: declaredWindow }, defaultMaxTokens: 4_000 }),
    }
    const bot = { id: 'b1', name: 'Kai', sessionId: 's1', model: 'gateway/vision-128k', segments: [] }
    const session = {
      id: 's1',
      header: { cwd: '/tmp/team' },
      requestHeader: () => ({ config: { provider: 'gateway', model: 'vision-128k' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'image turn' }], source: { kind: 'user' } }],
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
      session: { id: 's2', header: { cwd: '/tmp/team' }, requestHeader: () => ({ config: { provider: 'gateway', model: 'vision-128k' } }), deriveMessages: () => [], toolHistory: () => [] },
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
        yield { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text: 'image turn' }], source: { kind: 'user' } } }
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
    const fireRequestError = async (failure) => {
      const reqErrListeners = ctx.listeners.get('agent/request-error') ?? []
      const payload = { agent, failure }
      const dispatch = i => (i < reqErrListeners.length ? reqErrListeners[i](payload, () => dispatch(i + 1)) : Promise.resolve(undefined))
      await dispatch(0)
    }
    return { rt, session, fresh, fireRequestError }
  }

  // (a) Bare HTTP 413 Payload Too Large at 20k tokens (e.g. large image attachment)
  // must NOT lower/poison the 128k model's resolved window.
  const bare413 = makeHarness({ declaredWindow: 128_000, currentTokens: 20_000 })
  await bare413.fireRequestError({ code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large' })
  assert.equal(bare413.rt.contextRuntime.learnedCeilingOf('gateway', 'vision-128k'), undefined)
  const resolvedAfterBare413 = await bare413.rt.contextRuntime.resolveWindow(bare413.fresh.session)
  assert.equal(resolvedAfterBare413.window, 128_000)
  assert.equal(resolvedAfterBare413.source, 'model-declared')

  // Also verify request entity / body size rejections do not poison ceilings directly.
  assert.equal(bare413.rt.contextRuntime.learnWindowCeiling({ provider: 'gateway', model: 'vision-128k' }, {
    code: 'INVALID_REQUEST',
    status: 413,
    message: 'Request entity too large: body size limit exceeded',
    lastInputTokens: 20_000,
  }), undefined)
  assert.equal((await bare413.rt.contextRuntime.resolveWindow(bare413.fresh.session)).window, 128_000)

  // (b) A 413 that explicitly reports a context window token limit MUST still learn 32,768.
  const explicit413 = makeHarness({ declaredWindow: 128_000, currentTokens: 40_000 })
  await explicit413.fireRequestError({
    code: 'INVALID_REQUEST',
    status: 413,
    message: "413 Payload Too Large: This model's maximum context length is 32768 tokens.",
  })
  const resolvedAfterExplicit413 = await explicit413.rt.contextRuntime.resolveWindow(explicit413.fresh.session)
  assert.equal(resolvedAfterExplicit413.window, 32_768)
  assert.equal(resolvedAfterExplicit413.source, 'learned')
})

test('learned ceilings reset cleanly on provider endpoint/metadata updates, adapter/settings events, and clearLearnedCeiling', async () => {
  let providerUrl = 'http://old-gateway.local:8000/v1'
  let revision = 1
  const settings = {
    describe: () => [
      {
        ns: 'llm-pi-ai',
        revision,
        value: {
          providers: {
            gateway: { api: 'openai-completions', baseURL: providerUrl, models: [{ id: 'qwen-32k' }] },
            other: { api: 'openai-completions', baseURL: 'http://other.local:8000/v1', models: [{ id: 'llama-32k' }] },
          },
        },
        user: {
          providers: {
            gateway: { api: 'openai-completions', baseURL: providerUrl, models: [{ id: 'qwen-32k' }] },
            other: { api: 'openai-completions', baseURL: 'http://other.local:8000/v1', models: [{ id: 'llama-32k' }] },
          },
        },
        base: {},
      },
    ],
    mutate: async (_ns, ops) => {
      for (const op of ops) {
        if (op.op === 'set' && op.path.join('.') === 'providers.gateway.baseURL') providerUrl = op.value
      }
      revision += 1
    },
  }
  const credentials = { describe: async () => ({ configured: true, writable: true }) }
  const ctx = fakeContext({ services: { settings, credentials } })
  let declaredWindow = 128_000
  ctx.llm = {
    listProviders: () => [{ id: 'gateway', name: 'Gateway' }, { id: 'other', name: 'Other' }],
    listModels: async provider => (provider === 'gateway' ? [{ id: 'qwen-32k' }] : [{ id: 'llama-32k' }]),
    listConfigurableProviders: () => [
      { provider: 'gateway', displayName: 'Gateway', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'gateway'], declared: true },
      { provider: 'other', displayName: 'Other', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'other'], declared: true },
    ],
    discoverModels: async () => [],
    resolveModelInfo: async () => ({ context: { contextWindow: declaredWindow }, defaultMaxTokens: 4_000 }),
  }
  const rt = { ctx, config: {}, state: { bots: {} } }
  installModels(rt)
  installProviders(rt)
  const cr = installContextRuntime(rt)

  const gwSession = { id: 's-gw', requestHeader: () => ({ config: { provider: 'gateway', model: 'qwen-32k' } }) }
  const otherSession = { id: 's-other', requestHeader: () => ({ config: { provider: 'other', model: 'llama-32k' } }) }

  // Learn ceilings for both providers.
  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  cr.learnWindowCeiling({ provider: 'other', model: 'llama-32k' }, { message: 'maximum context length is 16384 tokens' })
  assert.equal((await cr.resolveWindow(gwSession)).window, 32_768)
  assert.equal((await cr.resolveWindow(otherSession)).window, 16_384)

  // 1) Updating gateway's endpoint via saveProvider clears gateway's learned ceiling without wiping `other`.
  await rt.saveProvider({ provider: 'gateway', revision, patch: { baseURL: 'http://new-gateway.local:8000/v1' } })
  const gwAfterSave = await cr.resolveWindow(gwSession)
  assert.equal(gwAfterSave.window, 128_000)
  assert.equal(gwAfterSave.source, 'model-declared')
  assert.equal((await cr.resolveWindow(otherSession)).window, 16_384, 'unrelated provider keeps its learned ceiling')

  // 2) Provider-scoped clearLearnedCeiling(provider) clears only that provider.
  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  cr.clearLearnedCeiling('other')
  assert.equal((await cr.resolveWindow(otherSession)).window, 128_000)
  assert.equal((await cr.resolveWindow(gwSession)).window, 32_768)

  // 3) Changing model's declared metadata window invalidates the stale learned ceiling automatically.
  declaredWindow = 65_536
  const gwAfterMetadataFix = await cr.resolveWindow(gwSession)
  assert.equal(gwAfterMetadataFix.window, 65_536)
  assert.equal(gwAfterMetadataFix.source, 'model-declared')

  // 4) `settings/document-updated` for an LLM namespace (and `llm/adapters-updated`) clears stale ceilings.
  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  assert.equal((await cr.resolveWindow(gwSession)).window, 32_768)
  for (const fn of ctx.listeners.get('settings/document-updated') ?? []) fn('llm-pi-ai', revision + 1)
  assert.equal((await cr.resolveWindow(gwSession)).window, 65_536)

  cr.learnWindowCeiling({ provider: 'gateway', model: 'qwen-32k' }, { message: 'maximum context length is 32768 tokens' })
  assert.equal((await cr.resolveWindow(gwSession)).window, 32_768)
  for (const fn of ctx.listeners.get('llm/adapters-updated') ?? []) await fn()
  assert.equal((await cr.resolveWindow(gwSession)).window, 65_536)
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
