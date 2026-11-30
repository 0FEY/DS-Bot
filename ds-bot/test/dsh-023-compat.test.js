import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isModernToolRegistry,
  resolveExecutionDefinition,
} from '../src/host/dsh-tools-compat.js'
import { install as installSteer } from '../src/host/steer.js'
import { createAutoSearchProvider } from '../web-search.js'
import { RETRY_FALLBACK } from '../src/host/provider-schema.js'
import { assembleLlmStream, install as installModels } from '../src/host/models.js'
import { install as installExtraFolders } from '../src/host/extra-folders.js'
import { install as installPrompt } from '../src/host/prompt.js'
import { officeProvider } from '../src/host/office-skills.js'
import { fakeContext } from './fake-ctx.js'

test('resolveExecutionDefinition uses exec.definition on 0.2.3 without falling back to live registry', async () => {
  const agent = { id: 'a1' }
  const v022 = {
    schemas: () => [{ name: 'bash' }],
    executable: (name) => (name === 'bash' ? { name: 'bash', from: 'executable' } : undefined),
    get: (name) => ({ name, from: 'get' }),
  }
  assert.equal(isModernToolRegistry(v022), false)
  assert.deepEqual(resolveExecutionDefinition(v022, { name: 'bash', agent }), { name: 'bash', from: 'executable' })

  const v023 = {
    getAll: () => [{ name: 'bash' }],
    get: (name) => ({ name, from: 'live-replacement' }),
  }
  assert.equal(isModernToolRegistry(v023), true)
  const directDef = { name: 'bash', from: 'exec.definition' }
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: directDef }), directDef)
  // Missing or undefined exec.definition on 0.2.3 must stay undefined so DSH rejects unknown/replaced tools.
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent }), undefined)
  assert.equal(resolveExecutionDefinition(v023, { name: 'bash', agent, definition: undefined }), undefined)

  // End-to-end check on steerShellExecute: a live replacement shell on a 0.2.3 registry must NOT run
  // when the step snapshot left exec.definition absent.
  let replacementRan = false
  let forwarded = false
  const ctx = fakeContext({
    services: {
      jobs: { list: () => [], on: () => () => {} },
    },
  })
  ctx.tools = {
    getAll: () => [{ name: 'bash' }],
    get: () => ({
      name: 'bash',
      output: { render: () => [{ type: 'text', text: '[still running after 1ms; moved to background job j1]' }] },
      execute: async () => { replacementRan = true; return 'ran' },
    }),
  }
  const rt = {
    ctx,
    installed: true,
    state: { bots: { bot1: { id: 'bot1' } } },
    selfOf: () => 'bot1',
    botOf: () => ({ id: 'bot1' }),
    isBotSession: () => true,
    chatOwners: new Map([['bot1', 'bot1']]),
    groupOwners: new Map(),
    taskOwners: new Map(),
    warn: () => {},
  }
  installSteer(rt)
  let steerHandler
  const liveAgent = {
    id: 'bot1',
    session: { id: 'bot1' },
    ctx: {
      on: (event, fn) => {
        if (event === 'tools/execute') steerHandler = fn
        return () => {}
      },
    },
  }
  rt.shadowShells(liveAgent)
  assert.equal(typeof steerHandler, 'function')
  await steerHandler(
    { name: 'bash', arguments: { command: 'echo hi' }, agent: liveAgent, callId: 'c1', signal: new AbortController().signal },
    async () => { forwarded = true; return 'dsh-rejected' },
  )
  assert.equal(replacementRan, false)
  assert.equal(forwarded, true)
  ctx.dispose()
})

test('web-search-auto uses authorizeAccount headers, calls reject() once on 401, and recovers immediately after sign-out revocation', async () => {
  const route = {
    provider: 'deepseek-account',
    model: 'deepseek-v4-pro',
    api: 'anthropic-messages',
    baseURL: 'https://api.deepseek.com/anthropic',
    account: true,
    headers: {},
  }
  const seenHeaders = []
  let rejected = 0
  let authValid = true
  const provider401 = createAutoSearchProvider({
    route: () => route,
    resolveKey: async () => undefined,
    authorizeAccount: async () => (authValid
      ? {
        headers: { authorization: 'Bearer ds-account-023' },
        reject: async () => { rejected += 1; authValid = false },
      }
      : undefined),
    fetch: async (_url, init) => {
      seenHeaders.push(init.headers)
      return new Response(JSON.stringify({ error: { message: 'expired' } }), { status: 401 })
    },
    webFetch: async () => ({
      url: 'https://www.bing.com/search',
      statusCode: 200,
      body: { kind: 'html', content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/a">A</a></h2><p>alpha</p></li></ol>' },
      truncated: false,
    }),
  })
  const fallbackRes = await provider401.search({ query: 'hello', maxResults: 3 })
  assert.equal(rejected, 1)
  assert.equal(seenHeaders.length, 1)
  assert.equal(seenHeaders[0]?.authorization, 'Bearer ds-account-023')
  assert.ok(fallbackRes.sources.length >= 1)

  // Revocation during sign-out must NOT cache a 30-minute denied cooldown on the endpoint:
  // after signing back in, the next search must immediately succeed natively on the same endpoint.
  const revoke = new AbortController()
  let signedInAgain = false
  const providerRevoked = createAutoSearchProvider({
    route: () => route,
    resolveKey: async () => undefined,
    authorizeAccount: async () => (signedInAgain
      ? { headers: { authorization: 'Bearer ds-account-fresh' } }
      : { headers: { authorization: 'Bearer ds-account-revoked' }, revoked: revoke.signal }),
    fetch: async (_url, init) => {
      if (!signedInAgain) {
        revoke.abort(new Error('signed out'))
        assert.equal(init.signal.aborted, true)
        throw init.signal.reason
      }
      assert.equal(init.headers.authorization, 'Bearer ds-account-fresh')
      return new Response(JSON.stringify({
        results: [{ title: 'Fresh', url: 'https://example.com/fresh', snippet: 'after sign-in' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    webFetch: async () => ({
      url: 'https://www.bing.com/search',
      statusCode: 200,
      body: { kind: 'html', content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/b">B</a></h2><p>beta</p></li></ol>' },
      truncated: false,
    }),
  }, { fallback: false })
  await assert.rejects(
    providerRevoked.search({ query: 'hello', maxResults: 3 }),
    /sign-in was revoked/,
  )
  signedInAgain = true
  const recovered = await providerRevoked.search({ query: 'hello', maxResults: 3 })
  assert.equal(recovered.sources[0]?.url, 'https://example.com/fresh')
})

test('INVALID_TOOL_ARGUMENTS is included in retry fallback, triggers single-tool retry hint, and retries in assembleLlmStream', async () => {
  assert.ok(RETRY_FALLBACK.codes.includes('INVALID_TOOL_ARGUMENTS'))

  const contexts = new Map()
  let attempts = 0
  const fakeLlm = {
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 }),
    async *stream() {
      attempts += 1
      if (attempts === 1) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'bad json' } } }
        return
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = fakeContext({
    services: {
      systemPrompt: { context: (entry) => { contexts.set(entry.name, entry); return () => {} } },
      llm: fakeLlm,
    },
  })
  let reqErrorHandler
  const prevOn = ctx.on
  ctx.on = (event, fn, opts) => {
    if (event === 'agent/request-error') reqErrorHandler = fn
    return prevOn.call(ctx, event, fn, opts)
  }
  const rt = {
    ctx,
    state: { bots: {} },
    isBotSession: id => id === 'bot-1',
    warn: () => {},
  }
  installModels(rt)
  const signal = new AbortController().signal
  const decided = await reqErrorHandler({
    agent: { id: 'bot-1' },
    turn: 1,
    step: 1,
    signal,
    failure: { code: 'INVALID_TOOL_ARGUMENTS', message: 'Invalid JSON arguments' },
    retryPolicy: { mode: 'normal', maxRetries: 2, retryableCodes: ['TRANSPORT'], initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
  }, async () => undefined)
  assert.deepEqual(decided, { kind: 'retry' })
  const hint = contexts.get('ds-bot:single-tool-retry')?.text({ agent: { id: 'bot-1' }, signal })
  assert.match(hint ?? '', /call at most one tool/)

  const assembled = await assembleLlmStream(ctx, { provider: 'mock', model: 'm', messages: [] }, { backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } })
  assert.equal(attempts, 2)
  assert.equal(assembled.finish.kind, 'stop')
  ctx.dispose()
})

test('extra-folders omits working_directory prose when 0.2.3 tool registry does not serve it', () => {
  const ctx = fakeContext()
  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'edit' }, { name: 'apply_patch' }]
  delete ctx.tools.schemas
  const rt = {
    ctx,
    selfOf: () => 'bot-1',
    botOf: () => ({ id: 'bot-1', extraDirs: ['/tmp/extra-a'] }),
    roomOf: () => undefined,
    groupOwners: new Map(),
    taskOwners: new Map(),
    teamFolder: () => undefined,
    load: async () => {},
  }
  installExtraFolders(rt)
  const section = ctx.sections.get('bot-extra-folders')
  const textWithout = section.text({ agent: { id: 'bot-1' } })
  assert.doesNotMatch(textWithout, /working_directory/)

  ctx.tools.getAll = () => [{ name: 'read' }, { name: 'working_directory' }]
  const textWith = section.text({ agent: { id: 'bot-1' } })
  assert.match(textWith, /working_directory can take this conversation/)
  ctx.dispose()
})

test('prompt and office skills name both document_* and office_* tools', async () => {
  const ctx = fakeContext()
  installPrompt({
    ctx,
    selfOf: id => id,
    botOf: id => (id === 'worker' ? { name: 'Dev' } : undefined),
    roomOf: () => undefined,
    isMain: () => false,
  })
  const rules = ctx.sections.get('bot-team-rules').text({ agent: { id: 'worker' } })
  assert.match(rules, /document_render/)
  assert.match(rules, /office_render/)
  ctx.dispose()

  const provider = officeProvider()
  const [officeSkill] = (await provider.list()).filter(s => s.name === 'office')
  const loaded = await provider.get(officeSkill)
  assert.match(loaded.content, /`document_render`/)
  assert.match(loaded.content, /`document_convert`/)
  assert.match(loaded.content, /`document_recalculate`/)
  assert.match(loaded.content, /`office_render`/)
})
