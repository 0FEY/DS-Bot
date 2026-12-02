import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { apply as applyJsonlPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createRuntime } from '../index.js'
import { SOURCE_KIND } from '../src/host/constants.js'
import { findMalformedToolHistory, isOrphanToolUseError } from '../src/host/parts.js'
import {
  diagnoseV4Log,
  isCorruptSessionError,
  parseSessionLogBuffer,
  planSessionLogRepair,
} from '../src/host/session-log-repair.js'
import { output } from '../src/host/tools.js'
import { checkSessionLog, repairSessionDetailed } from '../bin/repair-session.mjs'
import { fakeContext } from './fake-ctx.js'

const NOTE_SECTIONS = [
  'Goals',
  'Constraints and preferences',
  'Progress',
  'Decisions',
  'Facts to keep',
  'Open threads',
  'Next step',
  'Where to look',
]
const validNote = marker => NOTE_SECTIONS.map(name => `## ${name}\n- ${marker}`).join('\n\n')

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

function zstdFrame(text) {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

function writeV4ZstdLog(filePath, header, rawRows) {
  const headerLine = `${JSON.stringify(releasedV4SessionFormatCodec.encodeHeader(header, 0))}\n`
  const encodedRows = rawRows.map(ev => JSON.stringify(releasedV4SessionFormatCodec.encodeEvent(ev))).join('\n') + '\n'
  writeFileSync(filePath, Buffer.concat([zstdFrame(headerLine), zstdFrame(encodedRows)]))
}

async function bootRealBotRuntime(t, {
  withGroup = false,
  withRetryPlugin = false,
  retryPolicy,
  onTurn,
  onNote,
} = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-2841-')))
  const root = new Context()
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)

  const calls = []
  const noteCalls = []
  const archived = []
  const warnings = []
  const originalSessionByRequest = new WeakMap()
  let partCounter = 0

  root.on('llm/stream', (options, next) => {
    if (options?.messages && typeof options.sessionId === 'string' && !originalSessionByRequest.has(options.messages)) {
      originalSessionByRequest.set(options.messages, options.sessionId)
    }
    return next()
  }, { prepend: true })

  class ContractAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text'],
        context: { contextWindow: 100_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      const logicalSessionId = originalSessionByRequest.get(req.messages) ?? req.sessionId
      if (req.purpose === 'handoff') {
        const record = { sessionId: logicalSessionId, tools: req.tools, messages: req.messages }
        noteCalls.push(record)
        const reply = onNote ? await onNote(record, noteCalls) : { text: validNote('recovered-note') }
        if (reply?.error) {
          yield { type: 'finish', reason: { kind: 'error', failure: reply.error } }
          return
        }
        const text = reply?.text ?? validNote('recovered-note')
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 60 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const turnCallIndex = calls.length + 1
      calls.push({ index: turnCallIndex, sessionId: logicalSessionId, messages: req.messages })
      const plan = await onTurn(turnCallIndex, { ...req, logicalSessionId })
      if (plan.error) {
        yield { type: 'finish', reason: { kind: 'error', failure: plan.error } }
        return
      }
      if (plan.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: plan.toolCall.id,
            name: plan.toolCall.name,
            arguments: JSON.stringify(plan.toolCall.args ?? {}),
          },
        }
      } else {
        const text = plan.text ?? `reply ${turnCallIndex}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 30 } }
      yield { type: 'finish', reason: { kind: plan.finishKind ?? (plan.toolCall ? 'tool-calls' : 'stop') } }
    }
  }

  root.llm.registerAdapter(['mock'], new ContractAdapter(), retryPolicy ? { retryPolicy } : undefined)
  await mountAgentLoopTestHarness(root)
  if (withRetryPlugin) await root.plugin(LlmRetry)

  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  tools.register(defineTool({
    name: 'inspect_status',
    description: 'Inspect current status',
    parameters: { target: { type: 'string', description: 'Target to inspect' } },
    output,
    execute: async args => `status(${args.target ?? 'all'}): green`,
  }))

  root.provide('sessionTitle', { setTitle: async () => {}, rename: async () => {} })
  root.provide('workspaceRegistry', {
    archiveSession: async id => { archived.push(String(id)) },
    unarchiveSession: async () => {},
    resolveByPath: async () => ({ id: 'ws-1', path: home }),
    create: async () => ({ id: 'ws-1', path: home }),
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
    listAll: async () => [{ id: 'ws-1', path: home }],
  })
  root.provide('connection', { fetch: { register: () => () => {} } })
  root.provide('sessionController', {
    resolveAgent: async id => ({ agent: agents.get(id) }),
    selectModel: async () => {},
    page: async ({ address, beforeSeq, throughSeq, maxMessages = 200 }) => {
      const events = agents.get(address.sessionId)?.session?.snapshotEvents?.() ?? []
      const filtered = events.filter(ev =>
        (throughSeq === undefined || ev.seq <= throughSeq)
        && (beforeSeq === undefined || ev.seq < beforeSeq))
      const slice = filtered.slice(-maxMessages)
      return { records: slice.map(event => ({ event })), hasMore: filtered.length > slice.length }
    },
    create: async ({ cwd }) => {
      const id = `part-${++partCounter}`
      const created = await agents.create({
        sessionId: id,
        agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
        meta: { cwd: cwd ?? home },
      })
      return { sessionId: id, agent: created.agent }
    },
  })
  await new Promise(resolve => root.inject(['sessionTitle', 'workspaceRegistry', 'connection', 'sessionController'], resolve))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Alpha', role: 'Helper', instructions: '', createdAt: 1, model: 'mock/m' },
    },
    rooms: withGroup
      ? {
          r1: {
            id: 'r1',
            name: 'Team Room',
            sessionId: 'room-r1',
            members: ['b1'],
            sessions: { b1: 'grp-b1' },
            seen: {},
            seq: 1,
            createdAt: 1,
          },
        }
      : {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  const rt = createRuntime(root, { home, scheduleAttachWaitMs: 0 })
  const origWarn = rt.warn
  rt.warn = (...args) => {
    warnings.push(args.map(String).join(' '))
    return origWarn?.(...args)
  }
  await rt.load()

  const { agent: dmAgent } = await agents.create({
    sessionId: 'dm-b1',
    agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
    meta: { cwd: home },
  })
  let groupAgent
  if (withGroup) {
    ;({ agent: groupAgent } = await agents.create({
      sessionId: 'grp-b1',
      agentOptions: { provider: 'mock', model: 'm', maxTokens: 4_000 },
      meta: { cwd: home },
    }))
  }

  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  return { root, rt, agents, dmAgent, groupAgent, calls, noteCalls, archived, warnings, home }
}

test('isOrphanToolUseError matches Anthropic, OpenAI, DeepSeek, Bedrock, and Gemini pairing 400s without false positives', () => {
  // Positive cases across providers
  const positives = [
    { code: 'INVALID_REQUEST', status: 400, message: '400 INVALID_REQUEST: messages.11.1: tool_use ids were found without tool_result blocks immediately after: call_01ABC' },
    { code: 'INVALID_REQUEST', status: 400, message: 'messages.11: `tool_use` ids were found without `tool_result` blocks immediately after: toolu_01XYZ. Each `tool_use` block must have a corresponding `tool_result` block in the next message.' },
    { code: 'INVALID_REQUEST', status: 400, message: 'messages.12.content.0: unexpected `tool_use_id` found in `tool_result` blocks: toolu_01XYZ.' },
    { code: 'INVALID_REQUEST', status: 400, message: 'An assistant message with \'tool_calls\' must be followed by tool messages responding to each \'tool_call_id\'. The following tool_call_ids did not have response messages: call_abc' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Invalid parameter: messages with role \'tool\' must be a response to a preceeding message with \'tool_calls\'.' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Insufficient tool messages following tool_calls message' },
    { code: 'INVALID_REQUEST', status: 400, message: 'No tool output found for function call call_123' },
    { code: 'INVALID_REQUEST', status: 400, message: 'No tool call found for function call output with call_id call_123' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages tool calls need immediate results' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages history ends with unresolved tools' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages tool result has no matching call' },
    { code: 'INVALID_REQUEST', message: 'DeepSeek Messages duplicate tool call id' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Expected toolResult blocks at messages.4 for the following Ids: call_7' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Please ensure that the number of function response parts is equal to the number of function call parts of the function call turn.' },
    { code: 'PI_AI_ERROR', message: '400 messages.7.1: tool_use ids were found without tool_result blocks immediately after: call_9' },
    { failure: { code: 'BAD_REQUEST', status: 400, message: 'tool_use ids were found without tool_result blocks' } },
  ]
  for (const err of positives) {
    assert.equal(isOrphanToolUseError(err), true, `expected positive match for: ${JSON.stringify(err)}`)
  }

  // Negative cases: generic 400s, content-inspection blocks, auth/quota/overload/overflow
  const negatives = [
    undefined,
    null,
    { code: 'INVALID_REQUEST', status: 400, message: '400 Bad Request' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Unknown parameter: foo' },
    { code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"data_inspection_failed","message":"tool_use ids were found without tool_result"}}' },
    { code: 'AUTH', status: 401, message: 'tool_use ids were found without tool_result' },
    { code: 'QUOTA', status: 402, message: 'tool_use ids were found without tool_result' },
    { code: 'RATE_LIMIT', status: 429, message: 'tool_use ids were found without tool_result' },
    { code: 'SERVER', status: 500, message: 'tool_use ids were found without tool_result' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', status: 400, message: 'tool_use ids were found without tool_result' },
    { code: 'INVALID_REQUEST', status: 413, message: 'Payload Too Large' },
    { code: 'INVALID_REQUEST', status: 400, message: 'Invalid tool schema for tool_use parameter' },
  ]
  for (const err of negatives) {
    assert.equal(isOrphanToolUseError(err), false, `expected negative match for: ${JSON.stringify(err)}`)
  }
})

test('findMalformedToolHistory accepts healthy multi-step tool histories untouched and flags orphan tool_use/tool_result', () => {
  const healthy = [
    { role: 'system', content: [{ type: 'text', text: 'System prompt' }] },
    { role: 'user', content: [{ type: 'text', text: 'Check A and B' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking both.' },
        { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
        { type: 'tool-call', id: 'c2', name: 'read', arguments: '{}' },
      ],
    },
    // Out-of-order parallel tool results are valid as long as all IDs immediately follow.
    { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'ok2' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok1' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    { role: 'user', content: [{ type: 'text', text: 'Next question' }] },
  ]
  assert.equal(findMalformedToolHistory(healthy), undefined)

  // Orphan tool_use followed by user message (#2841 exact shape)
  const orphanBeforeUser = [
    { role: 'user', content: [{ type: 'text', text: 'List bots' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'list_bots', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'text', text: 'Are you there?' }] },
  ]
  assert.deepEqual(findMalformedToolHistory(orphanBeforeUser), {
    kind: 'missing-tool-result',
    messageIndex: 1,
    callIds: ['call_1'],
  })

  // Partial missing tool_result at end of history
  const partialTail = [
    { role: 'user', content: [{ type: 'text', text: 'Check two' }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'call_a', name: 'a', arguments: '{}' },
        { type: 'tool-call', id: 'call_b', name: 'b', arguments: '{}' },
      ],
    },
    { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'ok' }] },
  ]
  assert.deepEqual(findMalformedToolHistory(partialTail), {
    kind: 'missing-tool-result',
    messageIndex: 1,
    callIds: ['call_b'],
  })

  // Orphan tool_result without preceding tool_use
  const orphanResult = [
    { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
    { role: 'tool', toolCallId: 'call_ghost', content: [{ type: 'text', text: 'ghost' }] },
  ]
  assert.deepEqual(findMalformedToolHistory(orphanResult), {
    kind: 'orphan-tool-result',
    messageIndex: 1,
    callIds: ['call_ghost'],
  })

  // Duplicate tool-call ID
  const duplicateId = [
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'dup_1', name: 'a', arguments: '{}' },
        { type: 'tool-call', id: 'dup_1', name: 'b', arguments: '{}' },
      ],
    },
  ]
  assert.deepEqual(findMalformedToolHistory(duplicateId), {
    kind: 'duplicate-tool-call-id',
    messageIndex: 0,
    callIds: ['dup_1'],
  })
})

test('Layer 1 real-runtime contract (DM): orphan tool_use in session history proactively rotates at pre-step with stripped handoff note and healthy multi-step turns keep Prompt Cache untouched', async (t) => {
  const { rt, agents, dmAgent, calls, noteCalls, warnings } = await bootRealBotRuntime(t, {
    onTurn: (index, req) => {
      // Turn 1: establishes route header normally.
      if (index === 1) return { text: 'Initial healthy turn.' }
      // Assert no subsequent request EVER reaches the provider with an orphan tool_use!
      const malformed = findMalformedToolHistory(req.messages)
      assert.equal(malformed, undefined, `provider must never receive malformed tool history, got: ${JSON.stringify(malformed)}`)
      // Turn 2 on clean fresh part: verify a healthy multi-step tool call runs without false-positive rotation.
      if (index === 2) {
        return { toolCall: { id: 'call_healthy_1', name: 'inspect_status', args: { target: 'api' } } }
      }
      return { text: 'All systems recovered and green.' }
    },
  })

  // Turn 1 runs cleanly so the session has a real request header & route.
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Warm up' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()

  // Simulate an interrupted/broken closed turn that left an assistant tool-call without any tool/result (#2841).
  dmAgent.session.append('turn/start', { turn: 2 })
  dmAgent.session.append('step/start', { turn: 2, step: 1 })
  dmAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Check cluster status' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  dmAgent.session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call_cut_1', name: 'inspect_status', arguments: '{"target":"cluster"}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  dmAgent.session.append('step/end', { turn: 2, step: 1 })
  dmAgent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  const brokenDiag = findMalformedToolHistory(dmAgent.session.deriveMessages())
  assert.equal(brokenDiag?.kind, 'missing-tool-result')
  assert.deepEqual(brokenDiag?.callIds, ['call_cut_1'])

  // Turn 3: user sends a normal message; Layer 1 detects orphan tool_use before hitting the provider.
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Check API status now' }], source: { kind: 'user' } }))
  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
  assert.equal(rotated, true, 'Bot must proactively rotate off broken DM part')
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)
  assert.ok(freshAgent, 'fresh part agent must exist')

  const answered = await waitFor(() => freshAgent.session.deriveMessages().some(
    m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('All systems recovered and green.')),
  ), 5_000)
  assert.equal(answered, true, 'fresh part must complete the user turn cleanly')
  await freshAgent.whenIdle()

  // Old broken part was NEVER sent to the LLM on Turn 3 (only Turn 1 ran on dm-b1).
  assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 1, 'broken part must not send malformed history to provider')

  // Handoff note was generated with stripped tool blocks (zero raw tool-call/tool messages).
  assert.equal(noteCalls.length, 1, 'handoff note must be attempted once using stripped history')
  assert.equal(noteCalls[0].tools, undefined, 'repair handoff note must omit tool schemas')
  assert.equal(
    noteCalls[0].messages.some(m => m.role === 'tool' || (Array.isArray(m.content) && m.content.some(b => b.type === 'tool-call' || b.type === 'tool_use'))),
    false,
    'repair handoff note must strip all raw tool_use/tool blocks',
  )
  assert.ok(warnings.some(w => w.includes('malformed tool history')), 'must log clear diagnostic warning')

  // Healthy multi-step tool turn on freshId did NOT trigger another rotation AND preserved exact message prefix identity!
  assert.equal(rt.chatOf('b1'), freshId, 'healthy multi-step tool turn must stay on the same part')
  const freshTurnCalls = calls.filter(c => c.sessionId === freshId)
  assert.equal(freshTurnCalls.length, 2, 'healthy 2-step tool turn must run cleanly on fresh part')
  const step1Msgs = freshTurnCalls[0].messages
  const step2Msgs = freshTurnCalls[1].messages
  assert.ok(step2Msgs.length > step1Msgs.length)
  for (let i = 0; i < step1Msgs.length; i += 1) {
    assert.strictEqual(step2Msgs[i], step1Msgs[i], `Prompt Cache prefix message ${i} must remain strictly identical`)
  }
})

test('Layer 2 real-runtime contract (Group chat): 400 orphan tool_use bypasses retry loop, rotates cleanly, and resolves live group waiter', async (t) => {
  const { rt, agents, calls, noteCalls, warnings } = await bootRealBotRuntime(t, {
    withGroup: true,
    withRetryPlugin: true,
    // Even an aggressive `always` retry policy must NEVER spin 20x on orphan tool_use 400!
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
    onTurn: (_index, req) => {
      if (req.logicalSessionId === 'grp-b1') {
        return {
          error: {
            code: 'INVALID_REQUEST',
            status: 400,
            message: '400 INVALID_REQUEST: messages.11.1: tool_use ids were found without tool_result blocks immediately after: call_list_bots_42',
          },
        }
      }
      return { text: 'Group answer delivered from clean part!' }
    },
  })

  // Register a live group waiter exactly as groups.js does during a group round.
  const exchangeId = 'ex-group-2841'
  let waiterResult
  let waiterFailure
  const waiterDone = new Promise((resolve) => {
    rt.roomWaiters.set(exchangeId, {
      sessionId: 'grp-b1',
      botId: 'b1',
      roomId: 'r1',
      resolve: (value) => { waiterResult = value; resolve() },
      fail: (failure) => { waiterFailure = failure; resolve() },
      touch: () => {},
      approval: () => {},
    })
  })

  await rt.deliver({
    toId: 'b1',
    sessionId: 'grp-b1',
    role: 'room',
    roomId: 'r1',
    exchangeId,
    text: 'Alpha, summarize the team status.',
  })

  await waiterDone
  assert.equal(waiterFailure, undefined, `group waiter must not fail; got ${JSON.stringify(waiterFailure)}`)
  assert.equal(waiterResult, 'Group answer delivered from clean part!')

  // Old broken part was called ONCE (never retried 20x by dsh-llm-retry!).
  const oldCalls = calls.filter(c => c.sessionId === 'grp-b1')
  assert.equal(oldCalls.length, 1, 'broken group part must fail fast on attempt 1 without retry storm')

  // Group session rotated cleanly to a fresh part and handoff note used stripped history.
  const freshGroupId = rt.roomOf('r1').sessions.b1
  assert.notEqual(freshGroupId, 'grp-b1')
  assert.ok(agents.get(freshGroupId))
  assert.equal(noteCalls.length, 1)
  assert.ok(warnings.some(w => w.includes('orphan tool_use / mismatched tool_result')))
})

test('Layer 2 real-runtime contract (DM): bounded to 1 recovery attempt per turn when upstream permanently rejects with orphan tool_use 400', async (t) => {
  const { rt, agents, dmAgent, calls, warnings } = await bootRealBotRuntime(t, {
    withRetryPlugin: true,
    retryPolicy: { mode: 'always', initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
    onTurn: () => ({
      error: {
        code: 'INVALID_REQUEST',
        status: 400,
        message: '400 INVALID_REQUEST: messages.11.1: tool_use ids were found without tool_result blocks immediately after: call_forever',
      },
    }),
  })

  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hello after corruption' }], source: { kind: 'user' } }))
  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
  assert.equal(rotated, true, 'must attempt 1 clean-part recovery')
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)

  // Wait for the fresh part's resumed turn to run and settle with the surfaced error.
  const freshFailed = await waitFor(() => freshAgent.session.snapshotEvents().some(
    e => e.type === 'turn/end' && e.data?.reason?.kind === 'error',
  ), 5_000)
  assert.equal(freshFailed, true, 'fresh part must fail cleanly when upstream keeps rejecting')
  await freshAgent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 60))

  // Strictly bounded: NO second rotation (still on freshId) and exactly 1 call per part (no retry storm)!
  assert.equal(rt.chatOf('b1'), freshId, 'must NOT rotate a second time on the same turn')
  assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 1)
  assert.equal(calls.filter(c => c.sessionId === freshId).length, 1)
  assert.ok(warnings.some(w => w.includes('stopping recovery to avoid a loop')))
})

test('Layer 1 + Layer 2 combined loop guard: proactive step-1 switch followed by broken proxy 400 on forwarded turn does NOT rotate a second time', async (t) => {
  const { rt, agents, dmAgent, calls, warnings } = await bootRealBotRuntime(t, {
    onTurn: (index) => {
      if (index === 1) return { text: 'Healthy turn 1.' }
      // Broken proxy STILL returns 400 on the clean fresh part's forwarded turn!
      return {
        error: {
          code: 'INVALID_REQUEST',
          status: 400,
          message: '400 INVALID_REQUEST: messages.2.1: tool_use ids were found without tool_result blocks immediately after: call_proxy_bug',
        },
      }
    },
  })

  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'First turn' }], source: { kind: 'user' } }))
  await dmAgent.whenIdle()

  // Inject orphan tool_use into dm-b1 so Turn 3 triggers Layer 1 proactive step-1 switch.
  dmAgent.session.append('turn/start', { turn: 2 })
  dmAgent.session.append('step/start', { turn: 2, step: 1 })
  dmAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Broken turn' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
  dmAgent.session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call_orphan_combo', name: 'inspect_status', arguments: '{"target":"x"}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  dmAgent.session.append('step/end', { turn: 2, step: 1 })
  dmAgent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  // Turn 3 triggers Layer 1 (proactive step-1 rotation dm-b1 -> part-1), then part-1 runs Turn 1 (HANDOFF_ACK) + Turn 2 (forwarded user prompt).
  dmAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'Second turn' }], source: { kind: 'user' } }))
  const rotated = await waitFor(() => rt.chatOf('b1') !== 'dm-b1', 5_000)
  assert.equal(rotated, true)
  const freshId = rt.chatOf('b1')
  const freshAgent = agents.get(freshId)

  const settled = await waitFor(() => freshAgent.session.snapshotEvents().some(
    e => e.type === 'turn/end' && e.data?.reason?.kind === 'error',
  ), 5_000)
  assert.equal(settled, true)
  await freshAgent.whenIdle()
  await new Promise(resolve => setTimeout(resolve, 60))

  // Must stay on part-1 (NO second rotation to part-2) because skipHandoffTurn kept the recovery guard armed across HANDOFF_ACK!
  assert.equal(rt.chatOf('b1'), freshId, 'combined Layer 1 + Layer 2 must stay bounded to 1 recovery switch')
  assert.equal(calls.filter(c => c.sessionId === 'dm-b1').length, 1, 'dm-b1 must have rotated proactively without calling provider on Turn 3')
  assert.equal(calls.filter(c => c.sessionId === freshId).length, 1)
  assert.ok(warnings.some(w => w.includes('malformed tool history')))
  assert.ok(warnings.some(w => w.includes('stopping recovery to avoid a loop')))
})

test('session-log-repair Class C: closes unresolved tool calls in closed steps (both started and not-started), updates compaction spans, passes DSH strict v4 restore, and cold-resumes cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2841-repair-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  assert.equal(isCorruptSessionError(new Error('step/end leaves unresolved tool call call_1')), true)

  const header = { version: 4, id: 's-unresolved-2841', createdAt: 1000, cwd: home, isSeeded: false, delegationDepth: 0 }
  const u1 = createUserMessage({ content: [{ type: 'text', text: 'Run two tools' }], source: { kind: 'user' } })
  const a1 = createAssistantMessage({
    content: [
      { type: 'tool-call', id: 'call_started', name: 'inspect_status', arguments: '{"target":"a"}' },
      { type: 'tool-call', id: 'call_not_started', name: 'inspect_status', arguments: '{"target":"b"}' },
    ],
    source: { provider: 'mock', model: 'm' },
  })
  const u2 = createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } })
  const a2 = createAssistantMessage({
    content: [{ type: 'text', text: 'All done.' }],
    source: { provider: 'mock', model: 'm' },
  })

  const rawRows = [
    { seq: 0, type: 'turn/start', time: 1001, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 1002, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 1003, surfaceOp: 'append', data: u1 },
    { seq: 3, type: 'assistant/message', time: 1004, surfaceOp: 'append', data: { turn: 1, step: 1, message: a1, stream: [] } },
    { seq: 4, type: 'tool/call', time: 1005, data: { turn: 1, step: 1, callId: 'call_started', name: 'inspect_status', arguments: '{"target":"a"}' } },
    // Missing tool/result for both call_started and call_not_started before step/end!
    { seq: 5, type: 'step/end', time: 1006, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 1007, data: { turn: 1, reason: { kind: 'max-tokens' } } },
    { seq: 7, type: 'turn/start', time: 1008, data: { turn: 2 } },
    { seq: 8, type: 'step/start', time: 1009, data: { turn: 2, step: 1 } },
    { seq: 9, type: 'user/message', time: 1010, surfaceOp: 'append', data: u2 },
    { seq: 10, type: 'assistant/message', time: 1011, surfaceOp: 'append', data: { turn: 2, step: 1, message: a2, stream: [] } },
    { seq: 11, type: 'step/end', time: 1012, data: { turn: 2, step: 1 } },
    { seq: 12, type: 'turn/end', time: 1013, data: { turn: 2, reason: { kind: 'completed' } } },
    // Compaction shadowing across the broken step (seqs 2 and 3)
    { seq: 13, type: 'compaction/start', time: 1014, data: { compactionId: 'cmp-1', turn: null } },
    {
      seq: 14,
      type: 'compaction/summary',
      time: 1015,
      data: {
        compactionId: 'cmp-1',
        summary: [{ type: 'text', text: 'Summary of turn 1' }],
        shadowedRange: { start: 2, end: 3 },
        shadowedSeqs: [2, 3],
        shadowedTokenCount: 100,
        provider: 'mock',
        model: 'm',
      },
    },
    {
      seq: 15,
      type: 'user/message',
      time: 1016,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 },
      sourceEventSeqs: [2, 3],
      data: createUserMessage({
        content: [{ type: 'text', text: 'Summary of turn 1' }],
        source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
      }),
    },
    { seq: 16, type: 'compaction/end', time: 1017, data: { compactionId: 'cmp-1', turn: null } },
  ]

  const logPath = join(home, 'session.v4.jsonl.zstd')
  writeV4ZstdLog(logPath, header, rawRows)

  // 1) Pure planner detects unresolved-tool-call and produces a valid Class C repair plan.
  const parsed = parseSessionLogBuffer(readFileSync(logPath))
  const diag = diagnoseV4Log(parsed.header, parsed.events)
  assert.equal(diag.valid, false)
  assert.ok(diag.violations.some(v => v.code === 'unresolved-tool-call'))

  const plan = planSessionLogRepair(parsed.header, parsed.events)
  assert.equal(plan.status, 'repairable')
  assert.equal(plan.strategy, 'close-unresolved-tool-calls')
  assert.equal(plan.repairedUnresolvedToolCalls, 2)
  assert.equal(diagnoseV4Log(parsed.header, plan.events).valid, true)

  const synthResults = plan.events.filter(e => e.type === 'tool/result')
  assert.equal(synthResults.length, 2)
  assert.equal(synthResults[0].data.error.code, 'TOOL_OUTCOME_UNKNOWN')
  assert.deepEqual(synthResults[0].sourceEventSeqs, [4])
  assert.equal(synthResults[1].data.error.code, 'TOOL_NOT_STARTED')
  assert.equal(synthResults[1].sourceEventSeqs, undefined)

  // 2) CLI check & repair pass DSH's own strict v4 restore validator.
  const checked = checkSessionLog(logPath)
  assert.equal(checked.valid, false)
  assert.equal(checked.repairable, true)
  assert.equal(checked.strategy, 'close-unresolved-tool-calls')

  const repairedPath = join(home, 'repaired.v4.jsonl.zstd')
  const repaired = repairSessionDetailed(logPath, repairedPath)
  assert.equal(repaired.repaired, true)
  assert.equal(checkSessionLog(repairedPath).valid, true)

  // 3) Host quarantine metadata exposes repairedUnresolvedToolCalls.
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  ctx.sessionPersistence = { stat: async () => ({ location: { path: logPath } }) }
  const rt = createRuntime(ctx, { home })
  const record = await rt.noteCorruptSession('s-unresolved-2841', new Error('step/end leaves unresolved tool call call_started'))
  assert.equal(record.repairable, true)
  assert.equal(record.repairedUnresolvedToolCalls, 2)

  // 4) Cold-resume the repaired log in a real DSH runtime!
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  const seedRoot = new Context()
  await mountAgentLoopTestDependencies(seedRoot)
  await applyJsonlPersistence(seedRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(seedRoot)
  const { agents: seedAgents } = await new Promise(resolve => seedRoot.inject(['agents'], resolve))
  const { agent: seeded } = await seedAgents.create({
    sessionId: SessionId('s-unresolved-2841'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  await seedRoot.sessions.flush(seeded.session)
  const { location } = await seedRoot.sessionPersistence.stat(SessionId('s-unresolved-2841'))
  await seedRoot.fiber.dispose()
  writeFileSync(location.path, readFileSync(repairedPath))

  const coldRoot = new Context()
  t.after(() => coldRoot.fiber.dispose())
  await mountAgentLoopTestDependencies(coldRoot)
  await applyJsonlPersistence(coldRoot, { root: storageRoot })
  await mountAgentLoopTestHarness(coldRoot)
  const { agents: coldAgents } = await new Promise(resolve => coldRoot.inject(['agents'], resolve))
  const { agent: resumed } = await coldAgents.resume({
    resumeSessionId: SessionId('s-unresolved-2841'),
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.equal(findMalformedToolHistory(resumed.session.deriveMessages()), undefined)
})

test('Layer 1 real-runtime contract (Group chat): orphan tool_use in group member history proactively rotates before hitting provider and resolves live group waiter', async (t) => {
  const { rt, agents, groupAgent, calls, noteCalls, warnings } = await bootRealBotRuntime(t, {
    withGroup: true,
    onTurn: (index, req) => {
      if (index === 1) return { text: 'Warm up group turn.' }
      assert.equal(findMalformedToolHistory(req.messages), undefined, 'provider must never receive orphan tool_use in group turn')
      return { text: 'Recovered group reply via Layer 1!' }
    },
  })

  // Warm up grp-b1 so it has a route header.
  await rt.deliver({ toId: 'b1', sessionId: 'grp-b1', role: 'room', roomId: 'r1', exchangeId: 'ex-warm', text: 'Warm up' })
  await waitFor(() => calls.length >= 1, 5_000)
  await groupAgent.whenIdle()

  // Inject orphan tool_use into grp-b1 (e.g. interrupted list_bots call in group history).
  groupAgent.session.append('turn/start', { turn: 2 })
  groupAgent.session.append('step/start', { turn: 2, step: 1 })
  groupAgent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'Check bots' }], source: { kind: SOURCE_KIND, role: 'room', roomId: 'r1', exchangeId: 'ex-broken' } }), { surfaceOp: 'append' })
  groupAgent.session.append('assistant/message', {
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [{ type: 'tool-call', id: 'call_grp_orphan', name: 'list_bots', arguments: '{}' }],
      source: { provider: 'mock', model: 'm' },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
  groupAgent.session.append('step/end', { turn: 2, step: 1 })
  groupAgent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } })

  // Next group turn with a live roomWaiter: Layer 1 rotates grp-b1 -> fresh part proactively!
  const exchangeId = 'ex-group-layer1'
  let waiterResult
  let waiterFailure
  const waiterDone = new Promise((resolve) => {
    rt.roomWaiters.set(exchangeId, {
      sessionId: 'grp-b1',
      botId: 'b1',
      roomId: 'r1',
      resolve: (value) => { waiterResult = value; resolve() },
      fail: (failure) => { waiterFailure = failure; resolve() },
      touch: () => {},
      approval: () => {},
    })
  })

  await rt.deliver({
    toId: 'b1',
    sessionId: 'grp-b1',
    role: 'room',
    roomId: 'r1',
    exchangeId,
    text: 'Alpha, report status now.',
  })

  await waiterDone
  assert.equal(waiterFailure, undefined)
  assert.equal(waiterResult, 'Recovered group reply via Layer 1!')
  const freshGroupId = rt.roomOf('r1').sessions.b1
  assert.notEqual(freshGroupId, 'grp-b1')
  assert.ok(agents.get(freshGroupId))
  assert.equal(calls.filter(c => c.sessionId === 'grp-b1').length, 1, 'grp-b1 must not call provider again after corruption')
  assert.equal(noteCalls.length, 1)
  assert.ok(warnings.some(w => w.includes('malformed tool history')))
})
