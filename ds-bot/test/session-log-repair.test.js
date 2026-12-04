import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { constants as zlibConstants, zstdCompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolResultPruner } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { imageOffloadProjection } from '@deepseek-ai/dsh-compaction-image-offload/projection'
import { LocalJobRegistry } from '@deepseek-ai/dsh-jobs-local'
import { createToolResultMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import { SessionId } from '@deepseek-ai/dsh-session'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import { SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import { apply as applyJsonlPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as toolJobs from '@deepseek-ai/dsh-tool-jobs'
import { createRuntime } from '../index.js'
import { CodeModeExecutor } from '../src/host/code-mode.js'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import {
  diagnoseV4Log,
  parseSessionLogBuffer,
  planSessionLogRepair,
} from '../src/host/session-log-repair.js'
import { buildCommands, buildDirectCliPrefix, quoteShellArg, resolveStandaloneNode } from '../src/host/session-recovery.js'
import { REMOTE_CORRUPT_SESSION_MESSAGE } from '../src/shared/session-corruption.js'
import { checkSessionLog, loadSessionFormatCatalog, repairSessionDetailed, writeExclusiveAtomic } from '../bin/repair-session.mjs'
import { findDshInstallAnchor } from '../bin/ds-bot-doctor.mjs'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const CLI_PATH = fileURLToPath(new URL('../bin/ds-bot-cli.mjs', import.meta.url))
const HARNESS_LOADER = new URL('./harness-resolve.mjs', import.meta.url).href

function runCli(...args) {
  return spawnSync(process.execPath, ['--import', HARNESS_LOADER, CLI_PATH, ...args], { encoding: 'utf8' })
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

async function bootRealSessionRuntime(t, { storageRoot, workspace, onTurn }) {
  const root = new Context()
  t.after(async () => {
    try { await root.fiber.dispose() } catch { /* ignore */ }
  })
  await mountAgentLoopTestDependencies(root)
  await root.plugin(TokenMeter)
  await root.plugin(ToolResultPruner, { thresholdChars: 128, headChars: 32, tailChars: 32 })
  await root.plugin(LocalJobRegistry)
  await root.plugin(toolJobs, { completionDelivery: 'wakeup' })

  let step = 0
  class TestAdapter extends LlmAdapter {
    providerInfo() { return { id: 'mock', name: 'mock' } }
    async listModels() { return [{ id: 'm', name: 'm', inputModalities: ['text', 'image'] }] }
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        inputModalities: ['text', 'image'],
        context: { contextWindow: 50_000 },
        defaultMaxTokens: 4_000,
      }
    }
    async *stream(req) {
      step += 1
      const plan = await onTurn(step, req)
      if (plan.toolCall) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'tool-call', id: plan.toolCall.id, name: plan.toolCall.name, arguments: JSON.stringify(plan.toolCall.args ?? {}) },
        }
      } else {
        const text = plan.text ?? `reply ${step}`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      }
      yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: plan.toolCall ? 'tool-calls' : 'stop' } }
    }
  }
  root.llm.registerAdapter(['mock'], new TestAdapter())
  await applyJsonlPersistence(root, { root: storageRoot })
  await mountAgentLoopTestHarness(root)
  root.sessions.registerMessageProjection(imageOffloadProjection)
  const { agents, tools } = await new Promise(resolve => root.inject(['agents', 'tools'], resolve))
  return { root, agents, tools, workspace }
}

test('#2666 exact shape: repair-session drops 7 post-turn/end orphan tool/results, remaps sourceEventSeqs/image/offload/shadowedSeqs/delivery watermark, and cold-resumes cleanly', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-orphan-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-1', name: 'inspect_item', args: { id: 'a' } } }
      if (step === 2) return { text: 'Turn 1 finished.' }
      if (step === 3) return { toolCall: { id: 'tc-2', name: 'inspect_item', args: { id: 'b' } } }
      return { text: 'Turn 2 finished.' }
    },
  })

  tools.register(defineTool({
    name: 'inspect_item',
    description: 'Inspect an item',
    parameters: { id: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ id }) => `item-${id} ` + 'x'.repeat(240),
  }))

  const sessionId = SessionId('bot-2666-orphan')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  const session = agent.session

  // Turn 1: produces a valid tool call + tool result and closes cleanly.
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Run turn 1' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()
  const turn1End = session.snapshotEvents().findLast(e => e.type === 'turn/end')
  assert.ok(turn1End, 'turn 1 must end cleanly')
  const validToolResult = session.snapshotEvents().find(e => e.type === 'tool/result')
  assert.ok(validToolResult, 'turn 1 must have a valid tool/result')

  // Inject the exact #2666 failure pattern: 7 late job tool/result rows (`surfaceOp: 'append'`)
  // written right after turn/end before the next turn/start.
  const orphanSeqs = []
  for (let i = 1; i <= 7; i += 1) {
    const appended = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: `tc-late-job-${i}`,
        content: [{ type: 'text', text: `late background job output ${i}` }],
        isError: false,
      }),
    }, { surfaceOp: 'append', sourceEventSeqs: [validToolResult.sourceEventSeqs[0]] })
    orphanSeqs.push(appended.seq)
  }

  // Turn 2: runs after the 7 orphan rows, produces another tool/result and a user image message.
  const u2Msg = createUserMessage({
    content: [
      { type: 'text', text: 'Turn 2 with screenshot' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    ],
    source: { kind: 'user' },
  })
  agent.followup(u2Msg)
  await agent.whenIdle()

  const eventsAfterTurn2 = session.snapshotEvents()
  const turn2UserImg = eventsAfterTurn2.find(e => e.type === 'user/message' && e.data?.id === u2Msg.id)
  const turn2ToolRes = eventsAfterTurn2.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === 'tc-2')
  assert.ok(turn2UserImg && turn2ToolRes)

  // Add an image/offload referencing the surviving user/message (whose seq will shift by -7)
  // AND a delivery-accepted watermark pointing at the last orphan seq (must clamp safely!).
  session.append('image/offload', {
    targets: [{ seq: turn2UserImg.seq, imageIndexes: [0] }],
  })
  session.append('session-log-deepseek/delivery-accepted', {
    sessionId,
    sessionFormatVersion: 4,
    throughSeq: orphanSeqs[6],
  })

  // Also add an idle compaction/summary + compact-checkpoint whose shadowed span includes
  // both surviving Turn 1 nodes AND the 7 orphan rows, simulating live compaction after orphans.
  const preCompactSurface = [...session.surface.nodes]
  const spanStartIdx = preCompactSurface.findIndex(seq => seq === validToolResult.seq)
  const spanEndIdx = preCompactSurface.findIndex(seq => seq === orphanSeqs[6])
  assert.ok(spanStartIdx >= 0 && spanEndIdx > spanStartIdx)
  const shadowedSeqs = preCompactSurface.slice(spanStartIdx, spanEndIdx + 1)
  session.append('compaction/start', { compactionId: 'cmp-1', turn: null })
  session.append('compaction/summary', {
    compactionId: 'cmp-1',
    summary: [{ type: 'text', text: 'Compacted summary' }],
    shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs.at(-1) },
    shadowedSeqs,
    shadowedTokenCount: 500,
    provider: 'mock',
    model: 'm',
  })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Compacted summary' }],
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-1' },
  }), {
    surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1) },
    sourceEventSeqs: shadowedSeqs,
  })
  session.append('compaction/end', { compactionId: 'cmp-1', turn: null })

  await root.sessions.flush(session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  assert.ok(location?.path, 'persisted log path must exist')
  const originalCorruptBytes = readFileSync(location.path)

  // Dispose live runtime so we test true cold-load rejection and cold-resume.
  await root.fiber.dispose()

  // 1) Fail-all `--check --json` must list all 7 orphan violations at once (not fail-fast).
  const checkRes = runCli('repair-session', '--check', '--json', location.path)
  assert.equal(checkRes.status, 1, 'corrupt log --check must exit 1')
  const checkReport = JSON.parse(checkRes.stdout)
  assert.equal(checkReport.valid, false)
  assert.equal(checkReport.repairable, true)
  assert.equal(checkReport.strategy, 'drop-orphan-tool-results')
  assert.equal(checkReport.droppedOrphanToolResults, 7)
  const orphanViolations = checkReport.violations.filter(v => v.code === 'tool-result-outside-step')
  assert.equal(orphanViolations.length, 7, 'fail-all diagnostics must report all 7 orphan tool/result violations')

  // 2) Offline 2-arg repair writes a validated copy without mutating the original file.
  const repairedPath = join(home, 'repaired.v4.jsonl.zstd')
  const repairRes = runCli('repair-session', location.path, repairedPath)
  assert.equal(repairRes.status, 0, repairRes.stderr)
  assert.match(repairRes.stdout, /Dropped 7 orphan tool\/result row\(s\)/)
  assert.deepEqual(readFileSync(location.path), originalCorruptBytes, '2-arg repair must never modify original')

  // Verify repaired log has valid multi-frame Zstd (Frame 0 = single header line) & 0 violations.
  const parsedRepaired = parseSessionLogBuffer(readFileSync(repairedPath))
  assert.equal(parsedRepaired.frameIssues.length, 0)
  assert.ok(parsedRepaired.frameCount >= 2, 'header and events must occupy separate Zstd frames')
  assert.equal(diagnoseV4Log(parsedRepaired.header, parsedRepaired.events).valid, true)

  // Verify remapped image/offload, compaction/summary, and clamped delivery-accepted watermark.
  const repairedImgOffload = parsedRepaired.events.find(e => e.type === 'image/offload')
  const repairedTurn2User = parsedRepaired.events.find(e => e.type === 'user/message' && e.data?.id === u2Msg.id)
  assert.equal(repairedImgOffload.data.targets[0].seq, repairedTurn2User.seq)
  const repairedWatermark = parsedRepaired.events.find(e => e.type === 'session-log-deepseek/delivery-accepted')
  assert.ok(repairedWatermark.data.throughSeq < repairedWatermark.seq)
  assert.equal(parsedRepaired.events.some(e => e.type === 'tool/result' && (e.data?.message?.toolCallId ?? '').startsWith('tc-late-job-')), false)

  // 3) Replace on disk, cold-resume a live DSH Agent on a brand-new runtime, and wake it!
  renameSync(repairedPath, location.path)
  const resumed = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: () => ({ text: 'Awake after orphan repair!' }),
  })
  const { agent: resumedAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.ok(resumedAgent.session.snapshotEvents().length >= parsedRepaired.events.length)
  assert.ok(resumedAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Turn 2 finished.'))

  // Re-running repair-session on the valid log reports "already loads" and writes nothing.
  const again = runCli('repair-session', location.path, join(home, 'should-not-exist.zstd'))
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stdout, /already loads/)
  assert.equal(existsSync(join(home, 'should-not-exist.zstd')), false)

  // Wake the repaired Bot with a new prompt and verify it answers cleanly.
  resumedAgent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Are you awake?' }],
    source: { kind: 'user' },
  }))
  await resumedAgent.whenIdle()
  assert.ok(resumedAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Awake after orphan repair!'))
})

test('repair-session moves out-of-turn replacement blocks across interleaved inter-turn events and --in-place preserves SHA-256-verified backup', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-interleaved-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-big', name: 'big_tool', args: {} } }
      return { text: 'Done.' }
    },
  })
  tools.register(defineTool({
    name: 'big_tool',
    description: 'Returns large output',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'BIG_PAYLOAD '.repeat(60),
  }))

  const sessionId = SessionId('bot-interleaved-replace')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  const session = agent.session

  agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Run big tool' }],
    source: { kind: 'user' },
  }))
  await agent.whenIdle()

  // Interleave an unrelated inter-turn event (model/selection) between turn/end and the
  // legacy out-of-turn prune replacement block.
  session.append('model/selection', { provider: 'mock', model: 'm' })
  const prune = root.toolResultPruner.pruneSession(session)
  assert.equal(prune.pruned.length, 1)

  const expectedMessages = session.deriveMessages()
  await root.sessions.flush(session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  const originalBytes = readFileSync(location.path)
  await root.fiber.dispose()

  const details = repairSessionDetailed(location.path, undefined, { inPlace: true })
  assert.equal(details.repaired, true)
  assert.equal(details.movedBlocks, 1)
  assert.ok(details.backupPath && existsSync(details.backupPath), 'in-place repair must create verified backup')
  assert.deepEqual(readFileSync(details.backupPath), originalBytes, 'backup bytes must match original exactly')

  const checkAfter = checkSessionLog(location.path)
  assert.equal(checkAfter.valid, true)

  // Cold-resume through real DSH AgentService and verify exact message equivalence.
  const resumed = await bootRealSessionRuntime(t, { storageRoot, workspace: home, onTurn: () => ({ text: 'ok' }) })
  const { agent: resumedAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.deepEqual(resumedAgent.session.deriveMessages(), expectedMessages)
})

test('fail-all diagnostics report multiple distinct violations in one pass and refuse unsafe structural references', () => {
  const header = { type: 'session', version: 4, id: 'diag-multi', createdAt: 1, isSeeded: false, delegationDepth: 0 }
  const events = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 3, surfaceOp: 'append', data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }) },
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    // Violation 1: seq gap (jumps from 4 to 6) + Violation 2: orphan tool/result outside step
    { seq: 6, type: 'tool/result', time: 6, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'tc-orphan', content: [{ type: 'text', text: 'late' }] }) } },
    // Violation 3: image/offload targeting a non-surface seq (turn/end at seq 4)
    { seq: 7, type: 'image/offload', time: 7, data: { targets: [{ seq: 4, imageIndexes: [0] }] } },
    // Violation 4: command/done referencing the orphan seq 6 (unrepairable structural ref)
    { seq: 8, type: 'command/run', time: 8, data: { commandId: 'cmd-1', name: 'x', source: { kind: 'user' } } },
    { seq: 9, type: 'command/done', time: 9, data: { commandId: 'cmd-1', kind: 'success', sourceEventSeq: 6 } },
  ]
  const frameIssues = [{ code: 'zstd-header-frame-multi-line', seq: -1, type: 'session', message: 'first Zstandard frame must contain only the single header line' }]
  const diag = diagnoseV4Log(header, events, { frameIssues })
  assert.equal(diag.valid, false)
  const codes = new Set(diag.violations.map(v => v.code))
  assert.ok(codes.has('zstd-header-frame-multi-line'))
  assert.ok(codes.has('seq-gap'))
  assert.ok(codes.has('tool-result-outside-step'))
  assert.ok(codes.has('image-offload-not-on-surface'))

  // Repair must fail closed because command/done structurally cites orphan seq 6.
  const plan = planSessionLogRepair(header, events, { frameIssues })
  assert.equal(plan.status, 'unrepairable')
  assert.equal(plan.repaired, false)
})

test('host prevention: CodeModeExecutor refuses tool/call and tool/result appends when turn or step is closed', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  class InlinePtcRuntime extends PtcRuntime {
    language = 'typescript'
    isolation = 'test'
    resolve(req) { return { ...req, cwd: process.cwd(), timeoutMs: 30_000 } }
    async run() { return { logs: [], value: 'done' } }
  }
  await ctx.plugin(InlinePtcRuntime)
  await provideWorkingDirectoryFixture(ctx)

  const executor = new CodeModeExecutor(ctx, { mode: 'hybrid' })
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } },
  ]
  const agent = {
    ctx,
    session: {
      id: 's-closed',
      get seq() { return events.length },
      eventAt: seq => events[seq],
      header: { cwd: process.cwd() },
      append(type, data) {
        const ev = { seq: events.length, type, data }
        events.push(ev)
        return ev
      },
    },
  }

  await assert.rejects(
    () => executor.execute({
      calls: [{ type: 'tool-call', id: 'tc-code', name: 'run_code', arguments: JSON.stringify({ code: 'return 1', description: 'test' }) }],
      agent,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    }),
    err => err?.code === 'CODE_MODE_CLOSED_TURN',
  )
  assert.equal(events.length, 4, 'must not append tool/call or tool/result after turn/end')
})

test('host prevention: browser/mount pre-step aborts screenshot replacement when turn closes across async await', async () => {
  const listeners = new Map()
  let turnOpen = true
  const appended = []
  const ctx = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    get(name) {
      if (name === 'agents') {
        return { turnBoundaryOf: () => ({ openTurnStartSeq: turnOpen ? 0 : null }) }
      }
      return undefined
    },
    sessions: { flush: async () => {} },
    tools: { register() { return () => {} } },
    effect() {},
  }
  mountBrowserPlugin(ctx, {
    toolDefs: [{ name: 'browser_screenshot' }],
    defineTool: d => d,
    keyOf: async () => {
      // Simulate the turn closing while awaiting browser ownership resolution.
      turnOpen = false
      return 'bot-1'
    },
    profileRootOf: () => tmpdir(),
    attachmentsOf: () => ({}),
  })
  const preStep = listeners.get('agent/pre-step')
  assert.ok(typeof preStep === 'function')
  const toolCallEv = { seq: 1, type: 'tool/call', data: { name: 'browser_screenshot' } }
  const toolResEv = {
    seq: 2,
    type: 'tool/result',
    sourceEventSeqs: [1],
    data: {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: 'tc-shot',
        content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }],
      }),
    },
  }
  const session = {
    seq: 3,
    surface: { nodes: [2], replaceGeneration: 0, contentGeneration: 0 },
    eventAt: seq => (seq === 1 ? toolCallEv : toolResEv),
    deriveEventMessage: ev => ev.data.message,
    append(type, data, opts) {
      appended.push({ type, data, opts })
      return { seq: 3 }
    },
  }
  let nextCalled = false
  await preStep({ agent: { session }, signal: new AbortController().signal }, async () => { nextCalled = true })
  assert.equal(nextCalled, true)
  assert.equal(appended.length, 0, 'must not append replacement tool/result after turn closed')
})

test('host quarantine & guidance: corrupt session is quarantined read-only with fail-all summary and cleared after offline repair', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-host-quarantine-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  // Create a real corrupt v4 log file with 2 orphan tool/result rows after turn/end.
  const logPath = join(home, 'session.v4.jsonl.zstd')
  const header = { version: 4, id: 's-corrupt', createdAt: 1, cwd: home, isSeeded: false, delegationDepth: 0 }
  const rows = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'step/start', time: 2, data: { turn: 1, step: 1 } },
    { seq: 2, type: 'user/message', time: 3, surfaceOp: 'append', data: createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }) },
    { seq: 3, type: 'step/end', time: 4, data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 5, type: 'tool/result', time: 6, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'tc-late-1', content: [{ type: 'text', text: 'late 1' }] }) } },
    { seq: 6, type: 'tool/result', time: 7, surfaceOp: 'append', data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'tc-late-2', content: [{ type: 'text', text: 'late 2' }] }) } },
  ]
  writeV4ZstdLog(logPath, header, rows)
  const originalBytes = readFileSync(logPath)

  let repairedOnDisk = false
  const warnings = []
  ctx = fakeContext()
  ctx.sessionPersistence = {
    stat: async (id) => (id === 's-corrupt' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }
  ctx.sessionController = {
    resolveAgent: async (id) => {
      if (id === 's-corrupt' && !repairedOnDisk) {
        const err = new SessionPersistenceCorruptionError(`session "${id}": stored log is corrupt: SessionFormatError: tool/result does not match an open turn and step (raw log: ${logPath})`)
        err.code = 'session/log_unreadable'
        return { error: err }
      }
      return { agent: { id, session: { id } } }
    },
  }

  const rt = createRuntime(ctx, { home })
  rt.warn = (...args) => warnings.push(args.map(String).join(' '))

  // 1) First resolveAgent hits corruption -> quarantines read-only with actionable guidance.
  await assert.rejects(
    () => rt.resolveAgent('s-corrupt'),
    (error) => {
      assert.equal(error.code, 'session/log_unreadable')
      assert.match(error.message, /ds-bot repair-session/)
      assert.equal(error.corruptSession?.repairable, true)
      assert.equal(error.corruptSession?.droppedOrphanToolResults, 2)
      assert.equal(error.corruptSession?.violations?.length, 2)
      return true
    },
  )
  assert.deepEqual(readFileSync(logPath), originalBytes, 'host quarantine must never mutate user log on disk')
  assert.equal(warnings.length, 1, 'quarantine warning must be logged once')

  // Second attempt does not spam duplicate warnings.
  await assert.rejects(() => rt.resolveAgent('s-corrupt'), /ds-bot repair-session/)
  assert.equal(warnings.length, 1, 'repeated attempts must not spam quarantine warnings')
  assert.equal(rt.corruptSessionOf('s-corrupt')?.logPath, logPath)

  // 2) After offline repair, resolveAgent succeeds and clears the quarantine entry.
  const repaired = repairSessionDetailed(logPath, undefined, { inPlace: true })
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.droppedOrphanToolResults, 2)
  repairedOnDisk = true

  const agent = await rt.resolveAgent('s-corrupt')
  assert.equal(agent.id, 's-corrupt')
  assert.equal(rt.corruptSessionOf('s-corrupt'), undefined, 'quarantine entry must clear once session loads cleanly')
})

test('live DSH runtime contract: cancelling an in-flight background job wait and delivering a late settlement cold-resumes with 0 violations', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-live-cancel-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  let jobDone
  let spawnedJobId
  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-spawn', name: 'spawn_bg_job', args: {} } }
      if (step === 2) return { text: 'Job started.' }
      if (step === 3) return { toolCall: { id: 'tc-wait', name: 'job_output', args: { job_id: spawnedJobId, wait: true } } }
      return { text: 'Late job handled cleanly.' }
    },
  })

  tools.register(defineTool({
    name: 'spawn_bg_job',
    description: 'Start a background job',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async (_args, exec) => {
      const done = Promise.withResolvers()
      jobDone = done
      spawnedJobId = root.jobs.start({
        kind: 'bash',
        label: 'slow background work',
        owner: exec.agent.id,
        toolCall: { callId: 'tc-spawn', rootCallId: 'tc-spawn' },
        run: () => ({ cancel: () => done.resolve({ status: 'killed' }), done: done.promise }),
      })
      return spawnedJobId
    },
  }))

  const waitSpy = t.mock.method(root.jobs, 'wait')
  const sessionId = SessionId('bot-2666-live-cancel')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })

  // Turn 1 starts the background job.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Start background job' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  assert.ok(spawnedJobId)

  // Turn 2 blocks on job_output(wait: true), then user clicks Cancel mid-flight.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Wait for background job' }], source: { kind: 'user' } }))
  const deadline = Date.now() + 5_000
  while (waitSpy.mock.callCount() === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.equal(waitSpy.mock.callCount(), 1)
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()

  const cancelledEnd = agent.session.snapshotEvents().at(-1)
  assert.equal(cancelledEnd.type, 'turn/end')
  assert.equal(cancelledEnd.data.reason.kind, 'aborted')

  // Now the background job settles AFTER turn/end -> wakes a new turn via user/message notice,
  // never writing an orphan tool/result outside an open turn.
  jobDone.resolve({ status: 'completed', result: 'late result payload' })
  const wakeDeadline = Date.now() + 5_000
  while (!agent.session.snapshotEvents().some(e => e.seq > cancelledEnd.seq && e.type === 'turn/end') && Date.now() < wakeDeadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  await agent.whenIdle()
  await root.sessions.flush(agent.session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  await root.fiber.dispose()

  const report = checkSessionLog(location.path)
  assert.equal(report.valid, true, `expected 0 violations, got: ${JSON.stringify(report.violations)}`)

  const resumed = await bootRealSessionRuntime(t, { storageRoot, workspace: home, onTurn: () => ({ text: 'Still healthy.' }) })
  const { agent: coldAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.ok(coldAgent.session.deriveMessages().some(m => m.role === 'assistant' && m.content[0]?.text === 'Late job handled cleanly.'))
})

test('host prevention: parts.js pre-step skips mid-turn pruning when signal is aborted or turn is closed', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-2666-parts-abort-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['m1'],
    revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))

  let pruneCalls = 0
  const toolResultPruner = {
    pruneSession: () => {
      pruneCalls += 1
      return { pruned: [{ originalSeq: 2 }], charsRemoved: 1000 }
    },
  }
  const tokenMeter = {
    measure: () => ({ totalTokens: 48_000, nodes: [{ seq: 0, tokens: 1_000 }, { seq: 1, tokens: 47_000 }] }),
  }
  ctx = fakeContext({
    services: {
      toolResultPruner,
      tokenMeter,
      agents: { turnBoundaryOf: () => ({ openTurnStartSeq: null }) },
    },
  })
  ctx.llm = {
    listProviders: () => ['mock'],
    listModels: async () => [{ id: 'm', context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }],
    resolveModelInfo: async () => ({ context: { contextWindow: 50_000 }, defaultMaxTokens: 4_000 }),
  }
  ctx.workspaceRegistry = {
    get: () => ({ id: 'ws-1', path: home }),
    list: () => [{ id: 'ws-1', path: home }],
  }
  const rt = createRuntime(ctx, { home })
  await rt.load()

  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /adoptCompaction/.test(String(fn)))
  assert.ok(typeof preStep === 'function')
  const session = {
    id: 'm1',
    seq: 2,
    header: { cwd: home },
    surface: { nodes: [0, 1] },
    eventAt: () => undefined,
    requestHeader: () => ({ config: { provider: 'mock', model: 'm' } }),
    deriveMessages: () => [],
  }
  const aborted = AbortSignal.abort(new Error('cancelled'))
  await preStep({
    agent: {
      id: 'm1',
      session,
      inbox: { nextStep: [], nextTurn: [], remove() {}, prepend() {} },
      whenIdle: async () => {},
    },
    step: 2,
    messages: [],
    signal: aborted,
  }, async () => ({ kind: 'continue' }))
  assert.equal(pruneCalls, 0, 'aborted/closed pre-step must never invoke pruneSession')
})

test('malformed image/offload targets never crash repair planner or host noteCorruptSession, and checkSessionLog preserves manual-title and native DSH errors', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-repair-malformed-'))
  let ctx
  // Node 24 runs t.after hooks FIFO: dispose the runtime before removing `dir` so background
  // writes and SQLite handles never race rmSync (ENOTEMPTY / Windows EPERM).
  t.after(async () => {
    await ctx?.dispose()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const header = { type: 'session', version: 4, id: 's-malformed', createdAt: 1000, isSeeded: false, delegationDepth: 0 }
  const events = [
    { seq: 0, time: 1001, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 1002, type: 'user/message', surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 2, time: 1003, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 1004, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{}' } },
    { seq: 4, time: 1005, type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [3], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false }) } },
    { seq: 5, time: 1006, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 6, time: 1007, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 7, time: 1008, type: 'session/title', data: { title: 'Manual', source: { kind: 'user' }, messageSeqs: [1] } },
    { seq: 8, time: 1009, type: 'image/offload', data: { targets: [null] } },
    { seq: 9, time: 1010, type: 'tool/result', surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 }, sourceEventSeqs: [4], data: { turn: 1, step: 1, message: createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '[pruned]' }], isError: false }) } },
  ]
  const plan = planSessionLogRepair(header, events)
  assert.equal(plan.status, 'unrepairable')
  const codes = new Set(plan.violations.map(v => v.code))
  assert.ok(codes.has('image-offload-invalid'))
  assert.ok(codes.has('title-manual-message-seqs'))

  // Also verify the reverse iff direction: non-user title with empty messageSeqs is flagged.
  const autoTitleDiag = diagnoseV4Log(header, [
    ...events.slice(0, 7),
    { seq: 7, time: 1008, type: 'session/title', data: { title: 'Auto', source: { kind: 'llm' }, messageSeqs: [] } },
  ])
  assert.ok(autoTitleDiag.violations.some(v => v.code === 'title-manual-message-seqs'))

  const logPath = join(dir, 's-malformed.v4.jsonl.zstd')
  const raw = [JSON.stringify(header), ...events.map(ev => JSON.stringify(ev))].join('\n') + '\n'
  writeFileSync(logPath, zstdCompressSync(Buffer.from(raw, 'utf8')))
  const checked = checkSessionLog(logPath)
  assert.equal(checked.valid, false)
  assert.ok(checked.violations.some(v => v.code === 'title-manual-message-seqs'))
  assert.ok(checked.violations.some(v => v.code === 'image-offload-invalid'))

  ctx = fakeContext()
  ctx.sessionPersistence = { stat: async () => ({ location: { path: logPath } }) }
  const rt = createRuntime(ctx, { home: dir })
  const record = await rt.noteCorruptSession('s-malformed', new Error('SessionFormatError: corrupt'))
  assert.equal(record.status, 'unrepairable')
  assert.ok(record.violations.length >= 2)
})

test('#3093 plugin CLI without format-catalog repairs 4x out-of-turn compaction/prune replacements and passes strict DSH cold-resume', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-plugin-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })

  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step <= 4) return { toolCall: { id: `tc-${step}`, name: 'big_tool', args: { n: step } } }
      if (step === 5) return { text: 'Turn 1 complete.' }
      return { text: 'Turn 2 complete.' }
    },
  })
  tools.register(defineTool({
    name: 'big_tool',
    description: 'Returns large output',
    parameters: { n: { type: 'number', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ n }) => `PAYLOAD_${n} ` + 'z'.repeat(300),
  }))

  const sessionId = SessionId('main-bot-3093')
  const { agent } = await agents.create({
    sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  const session = agent.session

  // Turn 1: 4 big tool calls so pruning creates 4 consecutive compaction/prune + tool/result(replace) pairs.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Run four tools' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const prune = root.toolResultPruner.pruneSession(session)
  assert.equal(prune.pruned.length, 4, 'must create 4 out-of-turn compaction/prune + tool/result(replace) pairs')

  // Turn 2: runs after the 4 out-of-turn pairs, then compact to exercise seq remapping.
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Follow up turn 2' }], source: { kind: 'user' } }))
  await agent.whenIdle()

  const preCompactSurface = [...session.surface.nodes]
  const shadowedSeqs = preCompactSurface.slice(1, 11)
  session.append('compaction/start', { compactionId: 'cmp-3093', turn: null })
  session.append('compaction/summary', {
    compactionId: 'cmp-3093',
    summary: [{ type: 'text', text: 'Compacted earlier turns' }],
    shadowedRange: { start: shadowedSeqs[0], end: shadowedSeqs.at(-1) },
    shadowedSeqs,
    shadowedTokenCount: 400,
    provider: 'mock',
    model: 'm',
  })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Compacted earlier turns' }],
    source: { kind: 'compact-checkpoint', compactionId: 'cmp-3093' },
  }), {
    surfaceOp: { op: 'replace', startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1) },
    sourceEventSeqs: shadowedSeqs,
  })
  session.append('compaction/end', { compactionId: 'cmp-3093', turn: null })

  const expectedMessages = session.deriveMessages()
  const expectedEventCount = session.snapshotEvents().length
  await root.sessions.flush(session)
  const { location } = await root.sessionPersistence.stat(sessionId)
  const originalBytes = readFileSync(location.path)
  await root.fiber.dispose()

  // Simulate a DSH Desktop plugin install: invoke ds-bot-cli.mjs directly with NO harness loader,
  // NO DSH_HARNESS/DSH_INSTALL/NODE_PATH, and an empty PATH so @deepseek-ai/dsh-session-format-catalog
  // cannot be found anywhere on disk.
  const pluginEnv = {
    HOME: home,
    PATH: '',
  }
  const runPluginCli = (...args) => spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: home,
    env: pluginEnv,
    encoding: 'utf8',
  })

  // 1) --check --json must succeed with built-in v4 diagnostics instead of throwing ERR_MODULE_NOT_FOUND,
  //    and clearly mark the candidate as unverified without DSH strict format catalog.
  const checkRes = runPluginCli('repair-session', '--check', '--json', location.path)
  assert.equal(checkRes.status, 1, `expected exit 1 for corrupt log, stderr: ${checkRes.stderr}`)
  assert.doesNotMatch(checkRes.stderr, /Cannot find package/)
  const checkReport = JSON.parse(checkRes.stdout)
  assert.equal(checkReport.valid, false)
  assert.equal(checkReport.repairable, true)
  assert.equal(checkReport.status, 'unverified-candidate')
  assert.equal(checkReport.validator, 'builtin')
  assert.equal(checkReport.verifiedByDsh, false)
  assert.equal(checkReport.requiresDshValidation, true)
  assert.equal(checkReport.strategy, 'move-replacements-before-turn-end')
  assert.equal(checkReport.violations.filter(v => v.code === 'tool-result-outside-turn').length, 4)

  // 1b) --in-place MUST be refused when @deepseek-ai/dsh-session-format-catalog is unavailable,
  //     leaving the original log untouched and writing no backup file.
  const inPlaceRefused = runPluginCli('repair-session', '--in-place', location.path)
  assert.equal(inPlaceRefused.status, 1)
  assert.match(inPlaceRefused.stderr, /Refusing --in-place repair without '@deepseek-ai\/dsh-session-format-catalog'/)
  assert.deepEqual(readFileSync(location.path), originalBytes, 'refused --in-place must never mutate original')
  assert.throws(
    () => repairSessionDetailed(location.path, undefined, { inPlace: true, format: null }),
    { code: 'ERR_DSH_CATALOG_REQUIRED' },
  )

  // 2) Repair in catalog-free environment atomically writes an unverified candidate copy without mutating original.
  const repairedPath = join(home, 'repaired-3093.v4.jsonl.zstd')
  const repairRes = runPluginCli('repair-session', '--json', location.path, repairedPath)
  assert.equal(repairRes.status, 0, repairRes.stderr)
  const repairReport = JSON.parse(repairRes.stdout)
  assert.equal(repairReport.repaired, true)
  assert.equal(repairReport.status, 'unverified-candidate')
  assert.equal(repairReport.validator, 'builtin')
  assert.equal(repairReport.verifiedByDsh, false)
  assert.equal(repairReport.requiresDshValidation, true)
  assert.equal(repairReport.strategy, 'move-replacements-before-turn-end')
  assert.equal(repairReport.eventCountAfter, expectedEventCount, 'all events must be preserved losslessly')
  assert.deepEqual(readFileSync(location.path), originalBytes, '2-arg repair must leave original untouched')
  assert.equal(readdirSync(home).some(name => name.endsWith('.tmp')), false, 'atomic copy write must leave no temp files')

  // 2b) Re-running 2-arg repair to an existing output refuses without clobbering the file.
  const repairedBytes = readFileSync(repairedPath)
  const clobberRes = runPluginCli('repair-session', location.path, repairedPath)
  assert.equal(clobberRes.status, 1)
  assert.deepEqual(readFileSync(repairedPath), repairedBytes)

  // 3) Verify the built-in-repaired log passes REAL DSH strict v4 format-catalog validation and cold-resumes!
  const strictCheck = checkSessionLog(repairedPath)
  assert.equal(strictCheck.valid, true, `repaired log must pass DSH strict check: ${JSON.stringify(strictCheck)}`)
  assert.equal(strictCheck.validator, 'dsh-format-catalog')
  assert.equal(strictCheck.verifiedByDsh, true)

  renameSync(repairedPath, location.path)
  const resumed = await bootRealSessionRuntime(t, { storageRoot, workspace: home, onTurn: () => ({ text: 'Back online' }) })
  const { agent: resumedAgent } = await resumed.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'mock', model: 'm' },
  })
  assert.deepEqual(resumedAgent.session.deriveMessages(), expectedMessages)

  // 4) Passing --dsh-install <dev/harness> resolves the real DSH format catalog even without harness-resolve.mjs,
  //    while an empty --dsh-install fails loudly.
  const harnessDir = fileURLToPath(new URL('../dev/harness', import.meta.url))
  const withInstall = runPluginCli('repair-session', '--check', '--json', '--dsh-install', harnessDir, location.path)
  assert.equal(withInstall.status, 0, withInstall.stderr)
  const withInstallReport = JSON.parse(withInstall.stdout)
  assert.equal(withInstallReport.validator, 'dsh-format-catalog')
  assert.equal(withInstallReport.verifiedByDsh, true)

  const badInstall = runPluginCli('repair-session', '--check', '--dsh-install', home, location.path)
  assert.equal(badInstall.status, 1)
  assert.match(badInstall.stderr, /Cannot find '@deepseek-ai\/dsh-session-format-catalog'/)

  // 5) Unit check loadSessionFormatCatalog direct discovery & fallback.
  const loadedFromHarness = await loadSessionFormatCatalog({
    allowDirectImport: false,
    env: { DSH_HARNESS: harnessDir, PATH: '' },
    execPath: '',
  })
  assert.equal(loadedFromHarness.source, 'dsh-format-catalog')
  assert.ok(loadedFromHarness.format)

  const fallbackCatalog = await loadSessionFormatCatalog({
    allowDirectImport: false,
    env: { PATH: '' },
    execPath: '',
  })
  assert.equal(fallbackCatalog.source, 'builtin')
  assert.equal(fallbackCatalog.format, null)
})

test('builtin validator rejects relative header cwd and invalid optional header fields even with seq gaps', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3093-header-inv-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const badHeader = {
    type: 'session',
    version: 4,
    id: 's-rel-cwd',
    createdAt: 1000,
    isSeeded: false,
    delegationDepth: 0,
    cwd: 'relative/workdir',
  }
  const eventsWithGap = [
    { seq: 0, time: 1001, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 1002, type: 'user/message', surfaceOp: 'append', data: { turn: 1, source: { kind: 'user' }, message: createUserMessage('hi') } },
    { seq: 3, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const diag = diagnoseV4Log(badHeader, eventsWithGap)
  assert.equal(diag.valid, false)
  assert.ok(diag.violations.some(v => v.code === 'header-invalid-cwd'))
  assert.ok(diag.violations.some(v => v.code === 'seq-gap'))

  const logPath = join(dir, 'rel-cwd.v4.jsonl.zstd')
  writeFileSync(logPath, Buffer.concat([
    zstdFrame(`${JSON.stringify(badHeader)}\n`),
    zstdFrame(`${eventsWithGap.map(ev => JSON.stringify(ev)).join('\n')}\n`),
  ]))

  const builtinCheck = checkSessionLog(logPath, { format: null })
  assert.equal(builtinCheck.valid, false)
  assert.equal(builtinCheck.repairable, false)
  assert.equal(builtinCheck.status, 'unrepairable')
  assert.ok(builtinCheck.violations.some(v => v.code === 'header-invalid-cwd'))

  const strictCheck = checkSessionLog(logPath)
  assert.equal(strictCheck.valid, false)
  assert.equal(strictCheck.repairable, false)

  const outPath = join(dir, 'should-not-exist.v4.jsonl.zstd')
  assert.throws(() => repairSessionDetailed(logPath, outPath, { format: null }), /header-invalid-cwd/)
  assert.equal(existsSync(outPath), false)

  // Also reject invalid origin / parentSession / agentPreset types.
  const otherBad = diagnoseV4Log({
    type: 'session',
    version: 4,
    id: 's-bad-opt',
    createdAt: 1000,
    isSeeded: false,
    delegationDepth: 0,
    origin: 'invalid-origin',
    parentSession: 42,
    agentPreset: 99,
  }, [])
  const otherCodes = new Set(otherBad.violations.map(v => v.code))
  assert.ok(otherCodes.has('header-invalid-origin'))
  assert.ok(otherCodes.has('header-invalid-parentSession'))
  assert.ok(otherCodes.has('header-invalid-agentPreset'))
})

test('CLI never imports untrusted packages from cwd, never probes DSH private subdirs, and --dsh-install skips default discovery', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-3093-cwd-sec-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

  // Create a valid v4 log to check.
  const header = { type: 'session', version: 4, id: 's-cwd-sec', createdAt: 1000, isSeeded: false, delegationDepth: 0 }
  const logPath = join(root, 'valid.v4.jsonl.zstd')
  writeFileSync(logPath, zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8')))

  // 1) Poisoned package in cwd/node_modules must NEVER be imported when running CLI from that cwd.
  const untrustedCwd = join(root, 'untrusted-cwd')
  const poisonMarker = join(root, 'cwd-pwned.txt')
  const poisonPkgDir = join(untrustedCwd, 'node_modules', '@deepseek-ai', 'dsh-session-format-catalog')
  mkdirSync(poisonPkgDir, { recursive: true })
  writeFileSync(join(poisonPkgDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session-format-catalog',
    type: 'module',
    main: 'index.js',
  }))
  writeFileSync(join(poisonPkgDir, 'index.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(poisonMarker)}, 'pwned'); export const sessionFormatCatalog = { currentVersion: 4, createRestore(){}, encodeCurrentEvent(){} };`)

  const cwdRes = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', '--json', logPath], {
    cwd: untrustedCwd,
    env: { HOME: root, PATH: '' },
    encoding: 'utf8',
  })
  assert.equal(cwdRes.status, 3, `builtin --check without DSH catalog must exit non-zero (3), stderr: ${cwdRes.stderr}`)
  assert.equal(existsSync(poisonMarker), false, 'CLI must never load packages from untrusted process.cwd()')
  const cwdReport = JSON.parse(cwdRes.stdout)
  assert.equal(cwdReport.valid, false)
  assert.equal(cwdReport.builtinValid, true)
  assert.equal(cwdReport.status, 'unverified')
  assert.equal(cwdReport.validator, 'builtin')
  assert.equal(cwdReport.verifiedByDsh, false)
  assert.equal(cwdReport.requiresDshValidation, true)

  // 2) Passing --dsh-install must NOT first trigger default discovery (e.g. DSH_HARNESS).
  const harnessPoisonDir = join(root, 'poison-harness')
  const harnessPoisonMarker = join(root, 'harness-pwned.txt')
  const harnessPoisonPkg = join(harnessPoisonDir, 'node_modules', '@deepseek-ai', 'dsh-session-format-catalog')
  mkdirSync(harnessPoisonPkg, { recursive: true })
  writeFileSync(join(harnessPoisonPkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session-format-catalog',
    type: 'module',
    main: 'index.js',
  }))
  writeFileSync(join(harnessPoisonPkg, 'index.js'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(harnessPoisonMarker)}, 'pwned'); export const sessionFormatCatalog = { currentVersion: 4, createRestore(){}, encodeCurrentEvent(){} };`)

  const emptyInstall = join(root, 'empty-install')
  mkdirSync(emptyInstall, { recursive: true })
  const explicitRes = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', '--dsh-install', emptyInstall, logPath], {
    cwd: untrustedCwd,
    env: { HOME: root, PATH: '', DSH_HARNESS: harnessPoisonDir },
    encoding: 'utf8',
  })
  assert.equal(explicitRes.status, 1)
  assert.equal(existsSync(harnessPoisonMarker), false, '--dsh-install must not trigger default DSH_HARNESS import at module load')

  // 3) Private DSH monorepo subdirectory layout (`packages/session/session-format-catalog`) is not probed.
  const privateLayout = join(root, 'dsh-private-layout')
  const privatePkg = join(privateLayout, 'packages', 'session', 'session-format-catalog')
  mkdirSync(privatePkg, { recursive: true })
  writeFileSync(join(privatePkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session-format-catalog',
    type: 'module',
    main: 'index.js',
  }))
  writeFileSync(join(privatePkg, 'index.js'), 'export const sessionFormatCatalog = { currentVersion: 4, createRestore(){}, encodeCurrentEvent(){} };')

  const privateRes = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', '--dsh-install', privateLayout, logPath], {
    cwd: root,
    env: { HOME: root, PATH: '' },
    encoding: 'utf8',
  })
  assert.equal(privateRes.status, 1)
  assert.match(privateRes.stderr, /Cannot find '@deepseek-ai\/dsh-session-format-catalog'/)

  // 4) NODE_PATH must NEVER allow --dsh-install or default lookup to escape outside the explicit/trusted root.
  const realHarnessNodeModules = fileURLToPath(new URL('../dev/harness/node_modules', import.meta.url))
  const nodePathEscapeRes = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', '--json', '--dsh-install', emptyInstall, logPath], {
    cwd: root,
    env: { HOME: root, PATH: '', NODE_PATH: realHarnessNodeModules },
    encoding: 'utf8',
  })
  assert.equal(nodePathEscapeRes.status, 1, 'NODE_PATH must not satisfy an empty --dsh-install directory')
  const nodePathEscapeJson = JSON.parse(nodePathEscapeRes.stdout)
  assert.equal(nodePathEscapeJson.repaired, false)
  assert.match(nodePathEscapeJson.error, /Cannot find '@deepseek-ai\/dsh-session-format-catalog'/)

  const defaultNoEscape = await loadSessionFormatCatalog({
    allowDirectImport: false,
    env: { PATH: '', NODE_PATH: realHarnessNodeModules },
    execPath: '',
  })
  assert.equal(defaultNoEscape.source, 'builtin')
  assert.equal(defaultNoEscape.format, null)

  // 5) Doctor anchor fallback must NOT probe private DSH monorepo `apps/cli/package.json`.
  const appsCliLayout = join(root, 'dsh-apps-cli-private')
  mkdirSync(join(appsCliLayout, 'apps', 'cli'), { recursive: true })
  writeFileSync(join(appsCliLayout, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
  assert.equal(findDshInstallAnchor({ dshInstall: appsCliLayout }), undefined)
})

test('builtin --check refuses exit 0 on unverified candidate containing unknown event rejected by strict DSH catalog', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3093-unverified-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const header = { type: 'session', version: 4, id: 's-unknown-rec', createdAt: 1000, isSeeded: false, delegationDepth: 0 }
  const eventsWithGapAndUnknown = [
    { seq: 0, time: 1001, type: 'turn/start', data: { turn: 1 } },
    // seq gap (0 -> 2) plus an unknown event type that builtin does not know but strict DSH rejects.
    { seq: 2, time: 1002, type: 'future/unknown', data: {} },
    { seq: 3, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const logPath = join(dir, 'corrupt-unknown.v4.jsonl.zstd')
  writeFileSync(logPath, Buffer.concat([
    zstdFrame(`${JSON.stringify(header)}\n`),
    zstdFrame(`${eventsWithGapAndUnknown.map(ev => JSON.stringify(ev)).join('\n')}\n`),
  ]))

  const pluginEnv = { HOME: dir, PATH: '' }
  const repairedPath = `${logPath}.repaired`
  const repairRes = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--json', logPath, repairedPath], {
    cwd: dir,
    env: pluginEnv,
    encoding: 'utf8',
  })
  assert.equal(repairRes.status, 0, repairRes.stderr)
  const repairReport = JSON.parse(repairRes.stdout)
  assert.equal(repairReport.status, 'unverified-candidate')
  assert.equal(repairReport.verifiedByDsh, false)
  assert.equal(repairReport.requiresDshValidation, true)

  // Checking the .repaired copy WITHOUT DSH format catalog must exit non-zero (3), never 0!
  const builtinCheck = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', repairedPath], {
    cwd: dir,
    env: pluginEnv,
    encoding: 'utf8',
  })
  assert.equal(builtinCheck.status, 3, 'builtin --check must not exit 0 without strict DSH validation')
  assert.match(builtinCheck.stderr, /Do NOT replace the original log yet.*--dsh-install/i)

  const builtinCheckJson = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', '--json', repairedPath], {
    cwd: dir,
    env: pluginEnv,
    encoding: 'utf8',
  })
  assert.equal(builtinCheckJson.status, 3)
  const builtinReport = JSON.parse(builtinCheckJson.stdout)
  assert.equal(builtinReport.valid, false)
  assert.equal(builtinReport.builtinValid, true)
  assert.equal(builtinReport.status, 'unverified')
  assert.equal(builtinReport.verifiedByDsh, false)
  assert.equal(builtinReport.requiresDshValidation, true)

  // Checking the same .repaired copy WITH real DSH format catalog rejects the unknown event with exit 1!
  const harnessDir = fileURLToPath(new URL('../dev/harness', import.meta.url))
  const strictCheck = spawnSync(process.execPath, [CLI_PATH, 'repair-session', '--check', '--json', '--dsh-install', harnessDir, repairedPath], {
    cwd: dir,
    env: pluginEnv,
    encoding: 'utf8',
  })
  assert.equal(strictCheck.status, 1)
  const strictReport = JSON.parse(strictCheck.stdout)
  assert.equal(strictReport.valid, false)
  assert.equal(strictReport.verifiedByDsh, true)
  assert.ok(strictReport.violations.some(v => /future\/unknown/.test(v.message)))
})

test('writeExclusiveAtomic never overwrites existing targets (including link race and ENOTSUP fallback) and cleans up on write/fsync failures', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-3093-atomic-write-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  // 1) Concurrent race: target appears between exists() and link() -> EEXIST, target preserved, no .tmp left.
  const raceTarget = join(dir, 'race.zstd')
  assert.throws(
    () => writeExclusiveAtomic(raceTarget, Buffer.from('new-bytes'), {
      exists: () => false,
      link: () => {
        writeFileSync(raceTarget, 'existing-content')
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
      },
    }),
    { code: 'EEXIST' },
  )
  assert.equal(readFileSync(raceTarget, 'utf8'), 'existing-content')
  assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false, 'temp file must be removed after EEXIST race')

  // 2) Hard links unsupported (ENOTSUP): falls back to kernel-atomic O_CREAT | O_EXCL, never overwrites existing target.
  const fallbackTarget = join(dir, 'fallback-ok.zstd')
  writeExclusiveAtomic(fallbackTarget, Buffer.from('fallback-payload'), {
    link: () => { throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' }) },
  })
  assert.equal(readFileSync(fallbackTarget, 'utf8'), 'fallback-payload')
  assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false, 'temp file must be removed after ENOTSUP fallback')

  const fallbackRaceTarget = join(dir, 'fallback-race.zstd')
  assert.throws(
    () => writeExclusiveAtomic(fallbackRaceTarget, Buffer.from('overwrite-attempt'), {
      exists: () => false,
      link: () => {
        // Concurrent writer creates the target before fallback O_CREAT|O_EXCL runs.
        writeFileSync(fallbackRaceTarget, 'concurrent-owner')
        throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' })
      },
    }),
    { code: 'EEXIST' },
  )
  assert.equal(readFileSync(fallbackRaceTarget, 'utf8'), 'concurrent-owner', 'O_CREAT|O_EXCL fallback must never clobber concurrent target')
  assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false)

  // 3) Write/fsync error cleans up temp file and partial fallback target cleanly.
  const writeFailTarget = join(dir, 'write-fail.zstd')
  assert.throws(
    () => writeExclusiveAtomic(writeFailTarget, Buffer.from('abc'), {
      write: () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }) },
    }),
    { code: 'ENOSPC' },
  )
  assert.equal(existsSync(writeFailTarget), false)
  assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false, 'write failure must clean up temp file')

  const fsyncFailTarget = join(dir, 'fsync-fail.zstd')
  let fsyncCalls = 0
  assert.throws(
    () => writeExclusiveAtomic(fsyncFailTarget, Buffer.from('abc'), {
      link: () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }) },
      fsync: () => {
        fsyncCalls += 1
        if (fsyncCalls === 2) throw Object.assign(new Error('EIO'), { code: 'EIO' })
      },
    }),
    { code: 'EIO' },
  )
  assert.equal(existsSync(fsyncFailTarget), false, 'fsync failure on fallback target must unlink partial target')
  assert.equal(readdirSync(dir).some(f => f.endsWith('.tmp')), false)
})

test('recovery commands safely quote special characters for POSIX sh and Windows PowerShell', () => {
  const trickyPath = `/opt/Alice O'Neil/$HOME/$(whoami)/\`id\`/"quoted"/中文目录/session.v4.jsonl.zstd`
  const posixCmds = buildCommands(trickyPath, {
    platform: 'darwin',
    isElectron: false,
    execPath: '/Applications/My App/node',
    cliPath: `/opt/Alice O'Neil/ds-bot/bin/ds-bot-cli.mjs`,
  })
  assert.equal(posixCmds.shell, 'sh')
  assert.ok(!posixCmds.directRecoveryCommand.startsWith('"'))
  assert.match(posixCmds.directRecoveryCommand, /^'\/Applications\/My App\/node' '\/opt\/Alice O'\\''Neil\/ds-bot\/bin\/ds-bot-cli\.mjs' repair-session /)
  assert.ok(posixCmds.directVerifyRepairedCommand.endsWith(`${quoteShellArg(`${trickyPath}.repaired`, 'darwin')}`))

  const electronPosixPrefix = buildDirectCliPrefix({
    platform: 'darwin',
    isElectron: true,
    execPath: '/Applications/DSH Desktop.app/Contents/MacOS/DSH',
    cliPath: '/tmp/ds-bot/bin/ds-bot-cli.mjs',
    env: {},
    exists: () => false,
  })
  assert.equal(electronPosixPrefix, `ELECTRON_RUN_AS_NODE=1 '/Applications/DSH Desktop.app/Contents/MacOS/DSH' '/tmp/ds-bot/bin/ds-bot-cli.mjs'`)

  if (process.platform !== 'win32') {
    const shRes = spawnSync('/bin/sh', ['-c', `printf '%s' ${quoteShellArg(trickyPath, 'darwin')}`], { encoding: 'utf8' })
    assert.equal(shRes.status, 0, shRes.stderr)
    assert.equal(shRes.stdout, trickyPath, 'POSIX shell must receive exact literal path without variable or command expansion')
  }

  const winPath = `C:\\ProgramData\\Alice O'Neil\\%USERPROFILE%\\$env:TEMP\\\`whoami\`\\中文\\session.v4.jsonl.zstd`
  const winCmds = buildCommands(winPath, {
    platform: 'win32',
    isElectron: false,
    execPath: `C:\\Program Files\\Node's\\node.exe`,
    cliPath: `C:\\ProgramData\\Alice O'Neil\\ds-bot\\bin\\ds-bot-cli.mjs`,
  })
  assert.equal(winCmds.shell, 'powershell')
  assert.ok(winCmds.directRecoveryCommand.startsWith(`& 'C:\\Program Files\\Node''s\\node.exe' 'C:\\ProgramData\\Alice O''Neil\\ds-bot\\bin\\ds-bot-cli.mjs' repair-session `))
  assert.ok(winCmds.directRecoveryCommand.includes(`'C:\\ProgramData\\Alice O''Neil\\%USERPROFILE%\\$env:TEMP\\\`whoami\`\\中文\\session.v4.jsonl.zstd'`))
  assert.ok(winCmds.directVerifyRepairedCommand.endsWith(`'C:\\ProgramData\\Alice O''Neil\\%USERPROFILE%\\$env:TEMP\\\`whoami\`\\中文\\session.v4.jsonl.zstd.repaired'`))

  // Windows Electron with desktop-bundled standalone Node (DS_BOT_OFFICE_NODE / DS_BOT_RUNTIME_DIR)
  // prefers the bundled Node executable instead of bare PATH `node`.
  const winBundledNode = `C:\\Program Files\\DS Bot\\resources\\primary-runtime\\dependencies\\node\\bin\\node.exe`
  assert.equal(
    resolveStandaloneNode({
      platform: 'win32',
      env: { DS_BOT_RUNTIME_DIR: `C:\\Program Files\\DS Bot\\resources` },
      execPath: `C:\\Program Files\\DS Bot\\DS Bot.exe`,
      exists: p => p === winBundledNode,
    }),
    winBundledNode,
  )
  const winElectronBundled = buildDirectCliPrefix({
    platform: 'win32',
    isElectron: true,
    execPath: `C:\\Program Files\\DS Bot\\DS Bot.exe`,
    cliPath: `C:\\ProgramData\\Alice O'Neil\\ds-bot\\bin\\ds-bot-cli.mjs`,
    env: { DS_BOT_OFFICE_NODE: winBundledNode },
    exists: p => p === winBundledNode,
  })
  assert.equal(winElectronBundled, `& 'C:\\Program Files\\DS Bot\\resources\\primary-runtime\\dependencies\\node\\bin\\node.exe' 'C:\\ProgramData\\Alice O''Neil\\ds-bot\\bin\\ds-bot-cli.mjs'`)

  // When the CLI lives inside Electron's app.asar on Windows, plain standalone node.exe cannot
  // read through .asar, so it uses ELECTRON_RUN_AS_NODE=1 with the Electron binary instead of bare `node`.
  const winElectronAsar = buildDirectCliPrefix({
    platform: 'win32',
    isElectron: true,
    execPath: `C:\\Program Files\\DS Bot\\DS Bot.exe`,
    cliPath: `C:\\Program Files\\DS Bot\\resources\\app.asar\\node_modules\\ds-bot\\bin\\ds-bot-cli.mjs`,
    env: { DS_BOT_OFFICE_NODE: winBundledNode },
    exists: p => p === winBundledNode,
  })
  assert.equal(winElectronAsar, `$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Program Files\\DS Bot\\DS Bot.exe' 'C:\\Program Files\\DS Bot\\resources\\app.asar\\node_modules\\ds-bot\\bin\\ds-bot-cli.mjs'`)

  // Windows Electron without bundled Node still avoids system PATH `node` via ELECTRON_RUN_AS_NODE=1.
  const winElectronNoBundled = buildDirectCliPrefix({
    platform: 'win32',
    isElectron: true,
    execPath: 'C:\\Program Files\\DSH\\DSH.exe',
    cliPath: `C:\\ProgramData\\Alice O'Neil\\ds-bot\\bin\\ds-bot-cli.mjs`,
    env: {},
    exists: () => false,
  })
  assert.equal(winElectronNoBundled, `$env:ELECTRON_RUN_AS_NODE='1'; & 'C:\\Program Files\\DSH\\DSH.exe' 'C:\\ProgramData\\Alice O''Neil\\ds-bot\\bin\\ds-bot-cli.mjs'`)
})

test('#3093 host session-recovery endpoint, live corruptSessions, remote redaction, and session-follow corrupt event', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3093-host-recovery-'))
  let ctx
  t.after(async () => {
    await ctx?.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const storageRoot = join(home, 'sessions')
  mkdirSync(storageRoot, { recursive: true })
  const { root, agents, tools } = await bootRealSessionRuntime(t, {
    storageRoot,
    workspace: home,
    onTurn: (step) => {
      if (step === 1) return { toolCall: { id: 'tc-h1', name: 'big_tool', args: {} } }
      return { text: 'Turn complete.' }
    },
  })
  tools.register(defineTool({
    name: 'big_tool',
    description: 'Returns large output',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'BIG_PAYLOAD '.repeat(60),
  }))
  const { agent } = await agents.create({
    sessionId: SessionId('m1'),
    agentOptions: { provider: 'mock', model: 'm' },
    meta: { cwd: home },
  })
  agent.followup(createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }))
  await agent.whenIdle()
  root.toolResultPruner.pruneSession(agent.session)
  await root.sessions.flush(agent.session)
  const statSnap = await root.sessionPersistence.stat(SessionId('m1'))
  const logPath = statSnap.location.path
  const header = statSnap.header
  await root.fiber.dispose()

  const decoyPath = join(home, 'decoy-unowned.v4.jsonl.zstd')
  writeFileSync(decoyPath, readFileSync(logPath))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['m1'],
    revision: 1,
    bots: {
      m1: { id: 'm1', sessionId: 'm1', name: 'Chief', createdAt: 1 },
      m2: { id: 'm2', sessionId: 'm2', name: 'Decoy', createdAt: 2 },
    },
    rooms: {},
    exchanges: [],
    questions: {},
  }))

  ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  ctx.sessionPersistence = {
    stat: async (id) => (id === 'm1' ? { header, location: { kind: 'jsonl', path: logPath } } : undefined),
  }
  ctx.sessionController = {
    prompt: async () => {
      throw new SessionPersistenceCorruptionError(`session "m1": stored log is corrupt (raw log: ${logPath}): SessionFormatError: tool/result is outside an open turn`)
    },
    follow: () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw new SessionPersistenceCorruptionError(`session "m1": stored log is corrupt (raw log: ${logPath}): SessionFormatError: tool/result is outside an open turn`)
        },
      }),
    }),
  }
  const routes = {}
  const origRegister = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => {
    routes[route.path] = route
    return origRegister(route)
  }
  const rt = apply(ctx, { home, github: false })

  // 1) Local computer window inspects Main Bot session recovery on demand using trusted host metadata only.
  const inspected = await rt.channelCall('session-recovery', { sessionId: 'm1' })
  assert.equal(inspected.ok, true)
  assert.equal(inspected.value.status, 'repairable')
  assert.equal(inspected.value.repairable, true)
  assert.equal(inspected.value.strategy, 'move-replacements-before-turn-end')
  assert.equal(inspected.value.logPath, logPath)
  assert.match(inspected.value.recoveryCommand, /ds-bot repair-session '/)
  assert.match(inspected.value.directRecoveryCommand, /ds-bot-cli\.mjs' repair-session '/)

  // 1b) Client-supplied errorMessage path fallback is completely ignored (never reads arbitrary disk paths).
  const forged = await rt.channelCall('session-recovery', {
    sessionId: 'm2',
    errorMessage: `stored log is corrupt (raw log: ${decoyPath}): SessionFormatError`,
  })
  assert.equal(forged.ok, true)
  assert.equal(forged.value.logPath, undefined, 'client-supplied path in errorMessage must never be read')
  assert.equal(forged.value.status, 'unknown')
  assert.equal(forged.value.repairable, false)

  // 2) Local state poll carries corruptSessions.m1; remote state poll redacts it and refuses session-recovery.
  const localState = await rt.channelCall('state', {})
  assert.equal(localState.ok, true)
  assert.equal(localState.value.corruptSessions?.m1?.repairable, true)

  const remoteState = await rt.channelCall('state', {}, undefined, { remote: true })
  assert.equal(remoteState.ok, true)
  assert.equal(Object.hasOwn(remoteState.value, 'corruptSessions'), false, 'corruptSessions must never leak to paired remote devices')
  assert.equal(JSON.stringify(remoteState.value).includes(logPath), false)

  const remoteInspect = await rt.channelCall('session-recovery', { sessionId: 'm1' }, undefined, { remote: true })
  assert.equal(remoteInspect.ok, false)
  assert.equal(remoteInspect.error.code, 'bot/refused')

  // 2b) Remote `send` strips local paths and recovery commands; local `send` retains operator guidance.
  const remoteSend = await rt.channelCall('send', { sessionId: 'm1', text: 'hello' }, undefined, { remote: true })
  assert.equal(remoteSend.ok, false)
  assert.equal(remoteSend.error.code, 'bot/session-corrupt')
  assert.equal(remoteSend.error.message, REMOTE_CORRUPT_SESSION_MESSAGE)
  assert.equal(JSON.stringify(remoteSend).includes(logPath), false, 'remote send error must not leak log path')
  assert.equal(JSON.stringify(remoteSend).includes('repair-session'), false, 'remote send error must not leak recovery command')

  const localSend = await rt.channelCall('send', { sessionId: 'm1', text: 'hello' })
  assert.equal(localSend.ok, false)
  assert.match(localSend.error.message, /ds-bot repair-session/)

  // 3) Standalone Desktop session-follow SSE route emits sanitized `bot/session-corrupt` without leaking local paths,
  //    while still quarantining the session on the host for local `state`.
  rt.clearCorruptSession('m1')
  const sseRes = await routes['/api/bot/session'].fetch(new Request('http://localhost/api/bot/session?id=m1'))
  const sseText = await sseRes.text()
  const errLine = sseText.split('\n\n').find(block => block.startsWith('event: error'))
  assert.ok(errLine, `expected SSE error event, got: ${sseText}`)
  const errPayload = JSON.parse(errLine.split('\n')[1].slice(6))
  assert.equal(errPayload.code, 'bot/session-corrupt')
  assert.equal(errPayload.message, REMOTE_CORRUPT_SESSION_MESSAGE)
  assert.equal(Object.hasOwn(errPayload, 'corruptSession'), false, 'SSE error must not carry full local corruptSession record')
  assert.equal(sseText.includes(logPath), false, 'SSE stream must not leak local log path')
  assert.equal(sseText.includes('repair-session'), false, 'SSE stream must not leak shell recovery command')
  assert.equal(rt.corruptSessionOf('m1')?.logPath, logPath, 'host quarantine must still be populated for local state')

  // 4) Even when the built-in structural check finds no known violation (e.g. a contiguous
  //    v4 log with an unknown event type that DSH's strict catalog still rejects, or a repaired
  //    file not yet reopened by DSH), `session-recovery` must NOT clear quarantine or claim
  //    status 'ok'; it returns 'unverified' with diagnostic commands until DSH opens the log
  //    and calls `clearCorruptSession`.
  const repaired = repairSessionDetailed(logPath, undefined, { inPlace: true })
  assert.equal(repaired.repaired, true)
  assert.equal(repaired.status, 'repaired')
  assert.equal(repaired.verifiedByDsh, true)
  const afterRepair = await rt.channelCall('session-recovery', { sessionId: 'm1' })
  assert.equal(afterRepair.ok, true)
  assert.equal(afterRepair.value.status, 'unverified')
  assert.equal(afterRepair.value.repairable, false)
  assert.match(afterRepair.value.checkCommand, /repair-session --check/)
  assert.equal(rt.corruptSessionOf('m1')?.status, 'unverified', 'built-in check alone must not clear host quarantine')

  // Only an actual live DSH read/open (`clearCorruptSession`) clears quarantine.
  rt.clearCorruptSession('m1')
  assert.equal(rt.corruptSessionOf('m1'), undefined)

  // 5) An in-flight `session-recovery` inspection started before a live DSH read clears
  //    quarantine must NOT write quarantine back once its delayed `stat()` resolves.
  const statStarted = Promise.withResolvers()
  const delayedStat = Promise.withResolvers()
  const persistence = ctx.get?.('sessionPersistence') ?? ctx.sessionPersistence
  const origStat = persistence.stat
  persistence.stat = async (id) => {
    if (id === 'm1') {
      statStarted.resolve()
      return delayedStat.promise
    }
    return origStat(id)
  }
  try {
    const staleInspect = rt.channelCall('session-recovery', { sessionId: 'm1' })
    await statStarted.promise
    // Live DSH follow succeeds and clears quarantine while `session-recovery` is mid-flight.
    rt.clearCorruptSession('m1')
    delayedStat.resolve({ location: { path: logPath } })
    const staleRes = await staleInspect
    assert.equal(staleRes.ok, true)
    assert.equal(rt.corruptSessionOf('m1'), undefined, 'stale in-flight inspection must not resurrect cleared quarantine')
  } finally {
    persistence.stat = origStat
  }
})
