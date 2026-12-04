import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LoopbackMcp } from '../src/host/local-agents/mcp.js'

const FAKE_ACP = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const toolResult = (id, callId, text, isError = false) => ({ id, role: 'tool', content: [{ type: 'text', text }], toolCallId: callId, isError, source: { kind: 'tool', callId } })

function makeAdapter({ records = {}, preset = 'workspace-write', acpArgs = [], cwdFor, toolsFor, specPatch } = {}) {
  const spawned = []
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => [
      { id: 'fake', name: 'Fake ACP', command: 'x', args: [] },
      { id: 'fake2', name: 'Fake ACP 2', command: 'x', args: [] },
    ],
    findExecutable: path => path,
    spawnEngine: (_kind, route, spec) => {
      const merged = specPatch ? { ...spec, ...specPatch(route, spec) } : spec
      const engine = new AcpEngine(route, { ...merged, command: process.execPath, args: [FAKE_ACP, ...acpArgs] }, { findExecutable: path => path })
      spawned.push(engine)
      return engine
    },
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: typeof preset === 'function' ? preset : () => preset,
    reviewFor: () => false,
    cwdFor: cwdFor ?? (async () => mkdtempSync(join(tmpdir(), 'dsb-mcp-reconnect-'))),
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-mcp-probe-')),
    toolsFor: toolsFor ?? (() => [{ name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } }]),
  })
  adapter._spawned = spawned
  return adapter
}

async function collect(stream) {
  const out = { text: '', thinking: '', calls: [], finish: undefined }
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') out.text += chunk.text
    else if (chunk.type === 'reasoning-delta') out.thinking += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') out.calls.push(chunk.block)
    else if (chunk.type === 'finish') out.finish = chunk.reason
  }
  return out
}

const options = (sessionId, messages, extra = {}) => ({
  provider: 'local-acp-fake',
  model: 'default',
  sessionId,
  messages,
  tools: [{ name: 'message_bot' }],
  signal: AbortSignal.timeout(30_000),
  ...extra,
})

async function mcpPost(mcp, body) {
  return fetch(mcp.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${mcp.token}` },
    body: JSON.stringify(body),
  })
}

async function mcpCallDirect(mcp, name, args = {}) {
  const response = await mcpPost(mcp, { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name, arguments: args } })
  assert.equal(response.status, 200)
  const text = await response.text()
  const dataLine = text.split('\n').map(row => row.trim()).find(row => row.startsWith('data: ') && row.includes('"result"'))
  assert.ok(dataLine, `expected JSON-RPC result SSE line, got: ${text}`)
  return JSON.parse(dataLine.slice(6)).result
}

async function openSseStream(mcp) {
  const controller = new AbortController()
  const response = await fetch(mcp.url, {
    method: 'GET',
    headers: { authorization: `Bearer ${mcp.token}`, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  return {
    controller,
    reader,
    async nextEvent(timeoutMs = 5_000) {
      let buf = ''
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now())
        const { done, value } = await Promise.race([
          reader.read(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for SSE event')), remaining)),
        ])
        if (done) return undefined
        buf += decoder.decode(value, { stream: true })
        const at = buf.indexOf('\n\n')
        if (at !== -1) {
          const block = buf.slice(0, at)
          const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n')
          if (data !== '') return JSON.parse(data)
          buf = buf.slice(at + 2)
        }
      }
      throw new Error('timed out waiting for SSE data event')
    },
    async close() {
      controller.abort()
      await reader.cancel().catch(() => {})
    },
  }
}

async function waitClosed(server, timeoutMs = 5_000) {
  if (!server.listening) return
  await once(server, 'close', { signal: AbortSignal.timeout(timeoutMs) })
  assert.equal(server.listening, false)
}

test('LoopbackMcp detach fails in-flight calls, rejects direct detached calls safely, keeps SSE open, and rebind restores calls', async (t) => {
  let tools = [{ name: 'message_bot', description: 'Send message' }]
  let holdCall
  let listedCount = 0
  let streamsEmptyCount = 0
  const mcp = new LoopbackMcp(
    () => tools,
    () => new Promise((resolve) => { holdCall = resolve }),
    {
      onToolsListed: () => { listedCount += 1 },
      onStreamsEmpty: () => { streamsEmptyCount += 1 },
    },
  )
  t.after(() => mcp.close())
  await mcp.listen()

  const sse = await openSseStream(mcp)
  t.after(() => sse.close())
  assert.equal(mcp.streams.size, 1)

  // Start an in-flight tools/call that will hang until detach().
  const inFlightPromise = mcpCallDirect(mcp, 'message_bot', { to: 'Chief', message: 'hi' })
  while (holdCall === undefined) await new Promise(resolve => setTimeout(resolve, 5))

  mcp.detach()

  const inFlightResult = await inFlightPromise
  assert.equal(inFlightResult.isError, true)
  assert.equal(inFlightResult.content[0].text, 'the session closed')

  // Server & SSE remain alive after detach().
  assert.equal(mcp.server.listening, true)
  assert.equal(mcp.streams.size, 1)

  // tools/list returns the snapshotted tools without invoking the cleared callback.
  tools = [{ name: 'should_not_appear', description: 'stale ref' }]
  const listRes = await (await mcpPost(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).json()
  assert.deepEqual(listRes.result.tools.map(entry => entry.name), ['message_bot'])
  assert.equal(listedCount, 0)

  // Direct tools/call while detached returns a safe error stub.
  const detachedResult = await mcpCallDirect(mcp, 'message_bot', { to: 'Chief', message: 'hello' })
  assert.equal(detachedResult.isError, true)
  assert.equal(detachedResult.content[0].text, 'The session is idle and not accepting tool calls.')

  // Rebind to new callbacks and updated tools.
  let reboundListed = 0
  const updatedTools = [
    { name: 'message_bot', description: 'Send message' },
    { name: 'delegate_work', description: 'Delegate work' },
  ]
  mcp.rebind(
    () => updatedTools,
    async ({ name, arguments: args }) => ({ isError: false, text: `rebound:${name}:${args.to}` }),
    { onToolsListed: () => { reboundListed += 1 } },
  )

  const reboundList = await (await mcpPost(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).json()
  assert.deepEqual(reboundList.result.tools.map(entry => entry.name), ['message_bot', 'delegate_work'])
  assert.equal(reboundListed, 1)

  const reboundCall = await mcpCallDirect(mcp, 'message_bot', { to: 'Kai' })
  assert.equal(reboundCall.isError, false)
  assert.equal(reboundCall.content[0].text, 'rebound:message_bot:Kai')

  // Detach again and verify idempotent close() while detached cleans up server & SSE.
  mcp.detach()
  mcp.close()
  mcp.close()
  await waitClosed(mcp.server)
  assert.equal(mcp.streams.size, 0)
  assert.equal(streamsEmptyCount, 0)
})

for (const transport of ['HTTP', 'stdio']) {
  test(`shared-process ACP retains and rebinds ${transport} MCP across idle teardown and notifies tool changes (#3119)`, async (t) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-mcp-retain-')))
    const records = {}
    let currentTools = [
      { name: 'message_bot', description: 'Message another Bot', parameters: { type: 'object', properties: { to: { type: 'string' }, message: { type: 'string' } } } },
    ]
    const acpArgs = ['--keep-loaded-mcp', ...(transport === 'stdio' ? ['--no-http-mcp'] : [])]
    const adapter = makeAdapter({
      records,
      cwdFor: async () => cwd,
      acpArgs,
      toolsFor: () => currentTools,
    })
    t.after(async () => {
      await adapter.dispose()
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    })

    const send = (id, messages) => collect(adapter.stream(options(id, messages)))
    const useTool = async (id, messages, replyId, result) => {
      const call = await send(id, messages)
      assert.equal(call.calls[0]?.name, 'message_bot', call.text)
      const reply = toolResult(replyId, call.calls[0].id, result)
      const answer = await send(id, [...messages, reply])
      assert.equal(answer.text, `tool said: ${result}`)
      return [...messages, reply]
    }

    const first = [user('m1', 'call-tool')]
    const aHistory = await useTool('a', first, 'm2', 'initial A')
    const bHistory = await useTool('b', first, 'm2', 'initial B')

    const a = adapter.live.get('a')
    const b = adapter.live.get('b')
    assert.equal(a.engine, b.engine)
    const sharedPid = a.engine.child.pid
    const originalMcp = a.mcp
    const originalUrl = originalMcp.url
    const originalToken = originalMcp.token

    // Establish an open SSE stream and record initial served tools on `a`.
    const sse = await openSseStream(originalMcp)
    t.after(() => sse.close())
    const initialList = await (await mcpPost(originalMcp, { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })).json()
    assert.deepEqual(initialList.result.tools.map(entry => entry.name), ['message_bot'])
    assert.equal(originalMcp.streams.size, 1)

    // Idle-close `a` while `b` keeps the shared CLI process alive.
    await adapter.closeLive(a, { idle: true })
    assert.equal(adapter.live.has('a'), false)
    assert.equal(b.engine.child.pid, sharedPid)
    assert.equal(originalMcp.server.listening, true)
    assert.equal(originalMcp.streams.size, 1)

    // Detached MCP rejects direct tools/call safely.
    const detachedCall = await mcpCallDirect(originalMcp, 'message_bot', { to: 'Chief', message: 'ping' })
    assert.equal(detachedCall.isError, true)
    assert.equal(detachedCall.content[0].text, 'The session is idle and not accepting tool calls.')

    // Session `b` continues calling team tools unaffected on the same process.
    const bHistory2 = await useTool('b', [...bHistory, user('m3', 'call-tool')], 'm4', 'still alive B')
    assert.equal(adapter.live.get('b').engine.child.pid, sharedPid)

    // Change the Bot's tool list while `a` is idle.
    currentTools = [
      ...currentTools,
      { name: 'delegate_work', description: 'Delegate work to another Bot', parameters: { type: 'object', properties: { to: { type: 'string' } } } },
    ]

    // Resume `a` with a team tool call; it must reuse the exact same MCP & PID and notify SSE.
    const notified = sse.nextEvent()
    const aHistory2 = await useTool('a', [...aHistory, user('m3', 'call-tool')], 'm4', 'resumed A')
    const aResumed = adapter.live.get('a')
    assert.equal(aResumed.engine.child.pid, sharedPid)
    assert.equal(aResumed.engineSession.resumed, true)
    assert.equal(aResumed.mcp, originalMcp)
    assert.equal(aResumed.mcp.url, originalUrl)
    assert.equal(aResumed.mcp.token, originalToken)

    const notice = await notified
    assert.equal(notice?.method, 'notifications/tools/list_changed')

    const refreshedList = await (await mcpPost(originalMcp, { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} })).json()
    assert.deepEqual(refreshedList.result.tools.map(entry => entry.name), ['message_bot', 'delegate_work'])

    // Verify `b` still works and then closing the last session shuts down all retained MCPs.
    await useTool('b', [...bHistory2, user('m5', 'call-tool')], 'm6', 'final B')
    assert.ok(aHistory2.length > aHistory.length)

    // Idle-close `a` again (retains MCP), then close `b` (last session) -> engine closes all retained MCPs.
    await adapter.closeLive(aResumed, { idle: true })
    assert.equal(originalMcp.server.listening, true)
    const bLive = adapter.live.get('b')
    await adapter.closeLive(bLive, { idle: true })
    await waitClosed(originalMcp.server)
    await waitClosed(bLive.mcp.server)
    assert.equal(aResumed.engine.retainedMcps.size, 0)
  })
}

test('shared-process ACP model and preset switch hot-recycle reuses the same MCP and PID', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-recycle-')))
  const records = {}
  let presetA = 'workspace-write'
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    preset: sessionId => (sessionId === 'a' ? presetA : 'workspace-write'),
    acpArgs: ['--keep-loaded-mcp'],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages, extra = {}) => collect(adapter.stream(options(id, messages, extra)))
  const useTool = async (id, messages, replyId, result, extra = {}) => {
    const call = await send(id, messages, extra)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply], extra)
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before switch', { model: 'fake-large' })
  await useTool('b', [user('m1', 'call-tool')], 'm2', 'keep warm B', { model: 'fake-large' })

  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const originalMcp = adapter.live.get('a').mcp

  // Switch model on `a` (triggers hot-recycle via closeLive({ idle: true })).
  const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after model switch', { model: 'fake-small' })
  const afterModel = adapter.live.get('a')
  assert.equal(engine.child.pid, sharedPid)
  assert.equal(afterModel.mcp, originalMcp)
  assert.equal(afterModel.mcp.url, originalMcp.url)
  assert.equal(afterModel.mcp.token, originalMcp.token)

  // Switch preset on `a` (triggers hot-recycle again).
  presetA = 'danger-full-access'
  await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'after preset switch', { model: 'fake-small' })
  const afterPreset = adapter.live.get('a')
  assert.equal(engine.child.pid, sharedPid)
  assert.equal(afterPreset.mcp, originalMcp)
})

test('shared CLI crash (SIGKILL) closes retained MCPs immediately and recovers on respawn', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-crash-')))
  const records = {}
  const adapter = makeAdapter({ records, cwdFor: async () => cwd, acpArgs: ['--keep-loaded-mcp'] })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const first = [user('m1', 'hello')]
  await send('a', first)
  await send('b', first)

  const a = adapter.live.get('a')
  const engine = a.engine
  const oldPid = engine.child.pid
  const retainedMcp = a.mcp

  await adapter.closeLive(a, { idle: true })
  assert.equal(retainedMcp.server.listening, true)
  assert.equal(engine.retainedMcps.size, 1)

  const mcpClosed = waitClosed(retainedMcp.server)
  engine.child.kill('SIGKILL')
  await mcpClosed
  assert.equal(engine.retainedMcps.size, 0)

  // Respawn via `b`, then resume `a` -> `a` gets a fresh MCP on the new CLI process and calls team tools.
  await send('b', [...first, user('m2', 'after crash B')])
  const newPid = engine.child.pid
  assert.notEqual(newPid, oldPid)

  const aMsgs = [...first, user('m2', 'call-tool')]
  const call = await send('a', aMsgs)
  assert.equal(call.calls[0]?.name, 'message_bot', call.text)
  const aNew = adapter.live.get('a')
  assert.notEqual(aNew.mcp, retainedMcp)
  assert.notEqual(aNew.mcp.url, retainedMcp.url)
  const answer = await send('a', [...aMsgs, toolResult('m3', call.calls[0].id, 'recovered A')])
  assert.equal(answer.text, 'tool said: recovered A')
})

test('explicit closeSession, closeRoute, dispose, and route switch clean up retained MCPs', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-cleanup-')))
  const recordPath = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--record', recordPath],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages, provider = 'local-acp-fake') => collect(adapter.stream(options(id, messages, { provider })))
  const useTool = async (id, messages, replyId, result, provider = 'local-acp-fake') => {
    const call = await send(id, messages, provider)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply], provider)
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }
  const recordedCloses = () => readFileSync(recordPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.method === 'session/close')

  // 1. Explicit closeSession on an active session closes MCP + sends session/close while `b` stays alive.
  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'A1')
  const hB1 = await useTool('b', [user('m1', 'call-tool')], 'm2', 'B1')
  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const mcpA1 = adapter.live.get('a').mcp
  const savedCliIdA = records.a.cliSessionId

  await adapter.closeSession('a')
  await waitClosed(mcpA1.server)
  assert.equal(engine.child.pid, sharedPid)
  assert.equal(engine.retainedMcps.size, 0)
  assert.ok(recordedCloses().some(entry => entry.params.sessionId === savedCliIdA))

  // Re-opening `a` on the same shared CLI gets a fresh MCP and team tools still work because session/close unloaded it.
  const hA2 = await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'A2')
  const mcpA2 = adapter.live.get('a').mcp
  assert.notEqual(mcpA2, mcpA1)
  assert.equal(engine.child.pid, sharedPid)

  // 2. Explicit closeSession on an ALREADY-IDLE session closes its retained MCP + sends session/close.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(mcpA2.server.listening, true)
  const closesBefore = recordedCloses().length
  await adapter.closeSession('a')
  await waitClosed(mcpA2.server)
  assert.equal(engine.retainedMcps.size, 0)
  assert.equal(recordedCloses().length, closesBefore + 1)

  // Re-opening `a` again works with fresh MCP on same PID.
  const hA3 = await useTool('a', [...hA2, user('m5', 'call-tool')], 'm6', 'A3')
  const mcpA3 = adapter.live.get('a').mcp
  assert.notEqual(mcpA3, mcpA2)

  // 3. Route switch from an idle session releases its retained MCP on the old route.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(mcpA3.server.listening, true)
  await send('a', [...hA3, user('m7', 'switched route')], 'local-acp-fake2')
  await waitClosed(mcpA3.server)
  assert.equal(engine.retainedMcps.size, 0)
  // `b` on the old route is still alive and working.
  await useTool('b', [...hB1, user('m3', 'call-tool')], 'm4', 'B2')

  // 4. closeRoute closes both live and retained MCPs on that route.
  await send('c', [user('m1', 'hello')], 'local-acp-fake')
  const mcpC = adapter.live.get('c').mcp
  await adapter.closeLive(adapter.live.get('c'), { idle: true })
  assert.equal(mcpC.server.listening, true)
  const mcpB = adapter.live.get('b').mcp
  await adapter.closeRoute('local-acp-fake')
  await waitClosed(mcpC.server)
  await waitClosed(mcpB.server)

  // 5. dispose() closes retained MCPs across remaining routes.
  await send('d', [user('m1', 'hello')], 'local-acp-fake2')
  const mcpD = adapter.live.get('d').mcp
  await adapter.closeLive(adapter.live.get('d'), { idle: true })
  assert.equal(mcpD.server.listening, true)
  await adapter.dispose()
  await waitClosed(mcpD.server)
})

test('maintain() (note and compact) preserves an idle session retained MCP and unloads cold sessions so future tools are not poisoned', async (t) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-shared-maintain-')))
  const recordPath = join(cwd, 'rpc.jsonl')
  const records = {}
  const adapter = makeAdapter({
    records,
    cwdFor: async () => cwd,
    acpArgs: ['--keep-loaded-mcp', '--record', recordPath],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  // Warm sessions `a` and `b` share one CLI process.
  const hA1 = await useTool('a', [user('m1', 'call-tool')], 'm2', 'before maintain A')
  await send('b', [user('m1', 'keep warm B')])
  const engine = adapter.live.get('a').engine
  const sharedPid = engine.child.pid
  const mcpA = adapter.live.get('a').mcp

  // Idle-close `a` so its MCP is retained.
  await adapter.closeLive(adapter.live.get('a'), { idle: true })
  assert.equal(mcpA.server.listening, true)

  // Running note() and compact() on idle `a` must NOT close or release its retained MCP.
  const noteText = await adapter.note('a', 'write a handoff note')
  assert.match(noteText, /ok: write a handoff note/)
  assert.equal(mcpA.server.listening, true)
  assert.equal(engine.hasRetainedMcp('a', { cwd }), true)

  const compactResult = await adapter.compact('a')
  assert.equal(compactResult, 'done')
  assert.equal(mcpA.server.listening, true)
  assert.equal(engine.hasRetainedMcp('a', { cwd }), true)

  // Resuming `a` reuses the retained MCP and calls team tools on the same PID.
  await useTool('a', [...hA1, user('m3', 'call-tool')], 'm4', 'after maintain A')
  assert.equal(adapter.live.get('a').mcp, mcpA)
  assert.equal(engine.child.pid, sharedPid)

  // Cold session `cold` was never loaded in this shared CLI process (no retained MCP).
  records.cold = {
    route: 'local-acp-fake',
    cliSessionId: 'acp-cold-saved',
    cwd,
    model: 'default',
    handedId: 'm0',
  }
  const coldNote = await adapter.note('cold', 'cold handoff')
  assert.match(coldNote, /ok: cold handoff/)
  assert.equal(engine.child.pid, sharedPid)

  // Cold maintain() must have called session/close so the next real turn can attach MCP cleanly.
  const closeEvents = readFileSync(recordPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .filter(entry => entry.method === 'session/close')
  assert.ok(closeEvents.some(entry => entry.params.sessionId === 'acp-cold-saved'))

  await useTool('cold', [user('m0', 'old'), user('m1', 'call-tool')], 'm2', 'cold tool works')
  assert.equal(engine.child.pid, sharedPid)
})

test('cwdPerProcess shared ACP retains per-worker MCPs and closes them when the worker retires', async (t) => {
  const dirA = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-cwd-retain-a-')))
  const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-cwd-retain-b-')))
  const records = {}
  const cwds = { a1: dirA, a2: dirA, b1: dirB }
  const adapter = makeAdapter({
    records,
    cwdFor: async sessionId => cwds[sessionId],
    acpArgs: ['--keep-loaded-mcp'],
    specPatch: () => ({ cwdPerProcess: true, sessionPerProcess: false }),
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(dirA, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    rmSync(dirB, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const send = (id, messages) => collect(adapter.stream(options(id, messages)))
  const useTool = async (id, messages, replyId, result) => {
    const call = await send(id, messages)
    assert.equal(call.calls[0]?.name, 'message_bot', call.text)
    const reply = toolResult(replyId, call.calls[0].id, result)
    const answer = await send(id, [...messages, reply])
    assert.equal(answer.text, `tool said: ${result}`)
    return [...messages, reply]
  }

  const hA1 = await useTool('a1', [user('m1', 'call-tool')], 'm2', 'A1 init')
  await send('a2', [user('m1', 'keep dirA alive')])
  await send('b1', [user('m1', 'keep dirB alive')])

  const engine = adapter.live.get('a1').engine
  const workerA = engine.workerOf(adapter.live.get('a1').engineSession)
  const workerB = engine.workerOf(adapter.live.get('b1').engineSession)
  assert.notEqual(workerA, workerB)
  const pidA = workerA.child.pid
  const mcpA1 = adapter.live.get('a1').mcp

  // Idling `a1` while `a2` stays on workerA retains `a1`'s MCP on workerA.
  await adapter.closeLive(adapter.live.get('a1'), { idle: true })
  assert.equal(mcpA1.server.listening, true)
  assert.equal(workerA.retired, false)

  // Resuming `a1` in dirA claims the retained MCP on workerA.
  await useTool('a1', [...hA1, user('m3', 'call-tool')], 'm4', 'A1 resumed')
  assert.equal(adapter.live.get('a1').mcp, mcpA1)
  assert.equal(engine.workerOf(adapter.live.get('a1').engineSession).child.pid, pidA)

  // Idling `a1` again, then idling `a2` (last session in dirA) retires workerA and closes both MCPs even while dirB stays live.
  await adapter.closeLive(adapter.live.get('a1'), { idle: true })
  assert.equal(mcpA1.server.listening, true)
  const mcpA2 = adapter.live.get('a2').mcp
  await adapter.closeLive(adapter.live.get('a2'), { idle: true })
  await waitClosed(mcpA1.server)
  await waitClosed(mcpA2.server)
  assert.equal(workerA.retired, true)
  assert.equal(workerB.retired, false)
})
