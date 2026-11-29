import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'

const tempDirs = []

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-transient-retry-test-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeAgent(sessionId) {
  const followups = []
  return {
    id: sessionId,
    status: 'idle',
    session: { id: sessionId, snapshotEvents: () => [] },
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(id) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(m => m.id === id)
          if (at !== -1) {
            list.splice(at, 1)
            return true
          }
        }
        return false
      },
    },
    capabilities: {},
    followup(msg, opts) { followups.push({ msg, opts }) },
    followups,
    cancelled: [],
    cancel(reason) { this.cancelled.push(reason) },
  }
}

function makeFakeCtx(agent) {
  const listeners = new Map()
  const cleanups = []
  return {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        const at = arr?.indexOf(handler) ?? -1
        if (at !== -1) arr.splice(at, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return {
          get: id => (id === agent.id ? agent : undefined),
          list: () => [agent],
        }
      }
      return undefined
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

function makeHarness(home = makeHome(), backoffMs = 5) {
  const agent = makeFakeAgent('sess-child')
  const ctx = makeFakeCtx(agent)
  const rt = {
    ctx,
    home,
    readOnly: () => undefined,
    warn: () => {},
    coordinationTransientRetryBackoffMs: backoffMs,
    resolveAgent: async id => (id === agent.id ? agent : undefined),
    botOf: id => (id === 'botB' ? { id: 'botB', name: 'Builder' } : undefined),
  }
  installCoordDb(rt)
  installAdapter(rt)
  const settled = []
  rt.onWorkSettled(event => settled.push(event))
  return { home, agent, ctx, rt, settled }
}

function createDelegatedWork(rt, { botId = 'botB', text = 'Build report' } = {}) {
  const { work } = rt.coordDb.createWork({
    botId,
    kind: 'task',
    sessionId: 'sess-child',
    priority: 'interactive',
  })
  rt.coordDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: text,
    payload: { text },
    wake: true,
  })
  return rt.coordDb.getWork(work.workId)
}

async function waitUntil(check, timeoutMs = 300) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.equal(check(), true)
}

function failSentTurn(rt, sessionId, turn, sent, failure) {
  rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: sent.msg.source })
  rt.notifyTurnLifecycle({
    type: 'turn/failed',
    sessionId,
    turn,
    reasonKind: 'error',
    failure,
    text: '',
    hadUserMessage: true,
    toolCount: 0,
  })
}

function completeSentTurn(rt, sessionId, turn, sent, text) {
  rt.notifyTurnLifecycle({ type: 'turn/started', sessionId, turn })
  rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId, turn, source: sent.msg.source })
  rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId, turn, reasonKind: 'completed', text })
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true })
  }
})

describe('dsh-adapter transient turn failure retry', () => {
  it('retries HTTP 429, HTTP 529, overloaded, and TRANSPORT failures once without settling failed first', async () => {
    const cases = [
      ['http-429', { code: 'HTTP_429', status: 429, message: 'rate limited' }],
      ['http-529', { code: 'HTTP_529', status: 529, message: 'provider overloaded' }],
      ['overloaded-message', { code: 'UNKNOWN', message: 'Provider is at capacity right now' }],
      ['transport', { code: 'TRANSPORT', message: 'network socket closed' }],
      ['local-agent-busy', { code: 'LOCAL_AGENT_BUSY', message: 'the local agent is in the middle of a turn' }],
    ]
    for (const [name, failure] of cases) {
      const { agent, ctx, rt, settled } = makeHarness()
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        assert.equal(agent.followups.length, 1, name)
        assert.match(agent.followups[0].msg.content[0].text, /Build report/)

        failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
        const paused = rt.coordDb.getWork(work.workId)
        assert.equal(paused.status, 'paused', name)
        assert.equal(paused.pauseReason, 'transient_failure_retry', name)
        assert.equal(paused.pauseDetail.transientRetryCount, 1, name)
        assert.equal(settled.length, 0, name)

        await waitUntil(() => agent.followups.length === 2)
        assert.equal(agent.followups[1].msg.content[0].text, '(continue work)', name)
        assert.notEqual(agent.followups[1].opts.idempotencyKey, agent.followups[0].opts.idempotencyKey, name)

        completeSentTurn(rt, 'sess-child', 2, agent.followups[1], 'Report ready')
        assert.equal(rt.coordDb.getWork(work.workId).status, 'done', name)
        assert.deepEqual(settled.map(event => event.outcome), ['done'], name)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('redelivers the original input when the transient failure happened before user message commit', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      const sent = agent.followups[0]
      const failure = { code: 'TRANSPORT', message: 'connection reset before commit' }
      agent.session.snapshotEvents = () => [
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: sent.msg.source }] } },
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
        { seq: 4, type: 'turn/end', data: { reason: { kind: 'error', error: failure } } },
      ]
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure,
        text: '',
        hadUserMessage: false,
      })
      assert.equal(settled.length, 0)
      await waitUntil(() => rt.coordDb.getWork(work.workId).pauseDetail?.inputCommitted === false)

      await waitUntil(() => agent.followups.length === 2)
      assert.match(agent.followups[1].msg.content[0].text, /Build report/)
    } finally {
      ctx.dispose()
    }
  })

  it('re-arms an unrestored transient retry after restart without duplicating the input', async () => {
    const home = makeHome()
    const first = makeHarness(home, 30)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    failSentTurn(first.rt, 'sess-child', 1, first.agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
    assert.equal(first.rt.coordDb.getWork(work.workId).status, 'paused')
    first.ctx.dispose()

    const second = makeHarness(home, 5)
    try {
      await waitUntil(() => second.agent.followups.length === 1)
      assert.equal(second.agent.followups[0].msg.content[0].text, '(continue work)')
      assert.equal(second.rt.coordDb.getWork(work.workId).status, 'running')
    } finally {
      second.ctx.dispose()
    }
  })

  it('stops retrying after the bounded budget and fails visibly as transient retry exhausted', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      const failure = { code: 'RATE_LIMIT', status: 429, message: 'rate limited' }

      failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
      await waitUntil(() => agent.followups.length === 2)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')

      failSentTurn(rt, 'sess-child', 2, agent.followups[1], failure)
      await waitUntil(() => agent.followups.length === 3)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')

      failSentTurn(rt, 'sess-child', 3, agent.followups[2], failure)
      const failed = rt.coordDb.getWork(work.workId)
      assert.equal(failed.status, 'failed')
      assert.equal(failed.error.code, 'TRANSIENT_RETRY_EXHAUSTED')
      assert.equal(failed.error.transientCode, 'RATE_LIMIT')
      assert.match(failed.error.message, /after 3 attempts/)
      assert.deepEqual(settled.map(event => event.outcome), ['failed'])

      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 3)
    } finally {
      ctx.dispose()
    }
  })

  it('keeps blocking auth and quota failures immediate and sweeps queued works unchanged', async () => {
    for (const failure of [
      { code: 'AUTH', status: 401, message: '' },
      { code: 'QUOTA', status: 402, message: 'insufficient balance' },
      { code: 'LOCAL_AGENT_QUOTA', message: 'local agent quota exhausted' },
    ]) {
      const { agent, ctx, rt, settled } = makeHarness()
      try {
        const active = createDelegatedWork(rt, { text: 'Active work' })
        const queued = createDelegatedWork(rt, { text: 'Queued peer work' })
        await rt.kickScheduler({ workId: active.workId })
        assert.equal(agent.followups.length, 1)

        failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
        assert.equal(rt.coordDb.getWork(active.workId).status, 'failed', failure.code)
        assert.equal(rt.coordDb.getWork(active.workId).error.code, failure.code, failure.code)
        assert.equal(rt.coordDb.getWork(queued.workId).status, 'failed', failure.code)
        assert.equal(rt.coordDb.getWork(queued.workId).error.code, failure.code, failure.code)
        assert.deepEqual(settled.map(event => event.outcome), ['failed', 'failed'], failure.code)

        await new Promise(resolve => setTimeout(resolve, 15))
        assert.equal(agent.followups.length, 1, failure.code)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('does not retry context overflow as transient', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const active = createDelegatedWork(rt, { text: 'Active work' })
      const queued = createDelegatedWork(rt, { text: 'Queued peer work' })
      await rt.kickScheduler({ workId: active.workId })

      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context is full' })
      assert.equal(rt.coordDb.getWork(active.workId).status, 'failed')
      assert.equal(rt.coordDb.getWork(active.workId).error.code, 'CONTEXT_WINDOW_EXCEEDED')
      assert.equal(rt.coordDb.getWork(queued.workId).status, 'queued')
      assert.deepEqual(settled.map(event => event.outcome), ['failed'])

      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(agent.followups.length, 2)
      assert.match(agent.followups[1].msg.content[0].text, /Queued peer work/)
    } finally {
      ctx.dispose()
    }
  })

  it('stop during retry backoff keeps the work stopped and does not redispatch', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 1)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
    } finally {
      ctx.dispose()
    }
  })

  it('dispose during retry backoff clears the pending retry without redispatch', async () => {
    const { agent, ctx, rt } = makeHarness()
    const work = createDelegatedWork(rt)
    await rt.kickScheduler({ workId: work.workId })
    failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'TRANSPORT', message: 'connection reset' })
    assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')

    ctx.dispose()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(agent.followups.length, 1)
  })
  it('never attributes an unrelated user-turn failure on the same session to delegated work', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 9 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 9, source: { kind: 'user' } })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 9,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'user turn network failure' },
        isUserTurn: true,
        hadUserMessage: true,
        toolCount: 0,
      })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      assert.equal(settled.length, 0)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 10 })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 10,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'unrelated pre-commit user failure' },
        isUserTurn: true,
        hadUserMessage: false,
        toolCount: 0,
      })
      await new Promise(resolve => setTimeout(resolve, 15))
      assert.equal(rt.coordDb.getWork(work.workId).status, 'running')
      assert.equal(agent.followups.length, 1)
      assert.equal(settled.length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('late D2 ownership proof never overwrites a manual pause', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    let resolveDeliveryStatus
    ctx.sessionController.deliveryStatus = () => new Promise((resolve) => { resolveDeliveryStatus = resolve })
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'pre-commit failure' },
        hadUserMessage: false,
        toolCount: 0,
      })
      await waitUntil(() => resolveDeliveryStatus !== undefined)
      rt.coordDb.pauseWork(work.workId, { reason: 'manual_pause', detail: { source: 'test' } })
      resolveDeliveryStatus({ status: 'failed', consumed: false, turn: 1, toolCalls: 0, interruptedTools: [] })

      await new Promise(resolve => setTimeout(resolve, 15))
      const latest = rt.coordDb.getWork(work.workId)
      assert.equal(latest.status, 'paused')
      assert.equal(latest.pauseReason, 'manual_pause')
      assert.equal(agent.followups.length, 1)
      assert.equal(settled.length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('re-verifies session ownership after stopping subagents before cancelling a turn', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      let releaseSubagents
      rt.stopSubagents = () => new Promise((resolve) => { releaseSubagents = resolve })
      const first = createDelegatedWork(rt, { text: 'First work' })
      const second = createDelegatedWork(rt, { text: 'Second work' })
      await rt.kickScheduler({ workId: first.workId })
      assert.equal(agent.followups.length, 1)
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })
      agent.status = 'running'
      agent.currentTurn = 1
      const cancelCalls = []
      const originalCancel = agent.cancel.bind(agent)
      agent.cancel = (reason) => {
        cancelCalls.push({ reason, turn: agent.currentTurn })
        originalCancel(reason)
      }

      const stopping = rt.abortWorkExecution(first.workId, { reason: 'Stopped by test' })
      await waitUntil(() => releaseSubagents !== undefined)
      assert.equal(rt.coordDb.getWork(first.workId).status, 'stopped')

      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 1, reasonKind: 'completed', text: 'First work finished during stop' })
      agent.status = 'idle'
      agent.currentTurn = undefined
      await rt.kickScheduler({ workId: second.workId })
      assert.equal(agent.followups.length, 2)
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      assert.equal(rt.coordDb.getWork(second.workId).activeTurn, 2)
      agent.status = 'running'
      agent.currentTurn = 2

      releaseSubagents()
      await stopping
      assert.equal(cancelCalls.some(call => call.turn === 2), false)
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
    } finally {
      ctx.dispose()
    }
  })

  it('stopping a work in retry backoff does not cancel another work on the same session', async () => {
    const { agent, ctx, rt } = makeHarness(makeHome(), 200)
    try {
      const first = createDelegatedWork(rt, { text: 'First work' })
      const second = createDelegatedWork(rt, { text: 'Second work' })
      await rt.kickScheduler({ workId: first.workId })
      assert.equal(agent.followups.length, 1)

      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      assert.equal(rt.coordDb.getWork(first.workId).status, 'paused')
      await waitUntil(() => agent.followups.length === 2)
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
      agent.status = 'running'

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      await rt.abortWorkExecution(first.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(first.workId).status, 'stopped')
      assert.equal(rt.coordDb.getWork(second.workId).status, 'running')
      assert.equal(rt.coordDb.getWork(second.workId).activeTurn, 2)
      assert.equal(agent.cancelled.length, 0)
      assert.equal(agent.followups.length, 2)

      completeSentTurn(rt, 'sess-child', 2, agent.followups[1], 'Second work done')
      assert.equal(rt.coordDb.getWork(second.workId).status, 'done')
    } finally {
      ctx.dispose()
    }
  })

  it('rolls back the transient pause when the retry count write fails inside the transaction', async () => {
    const { agent, ctx, rt } = makeHarness()
    const originalUpdateApiMeta = rt.coordDb.updateApiMeta
    rt.coordDb.updateApiMeta = () => { throw new Error('injected meta write failure') }
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      assert.throws(
        () => failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' }),
        /injected meta write failure/,
      )
      const latest = rt.coordDb.getWork(work.workId)
      assert.equal(latest.status, 'running')
      assert.equal(latest.pauseDetail, null)
      assert.equal(latest.apiMeta?.transientRetryCount ?? 0, 0)
    } finally {
      rt.coordDb.updateApiMeta = originalUpdateApiMeta
      ctx.dispose()
    }
  })

  it('rechecks the SQLite claim immediately before sending and never enqueues into stopped work', async () => {
    const agent = makeFakeAgent('sess-child')
    const ctx = makeFakeCtx(agent)
    const rt = {
      ctx,
      home: makeHome(),
      readOnly: () => undefined,
      warn: () => {},
      coordinationTransientRetryBackoffMs: 5,
      resolveAgent: async (id) => {
        if (id === agent.id) {
          rt.coordDb.stopWork(work.workId, { reason: 'stopped during resolve' })
          return agent
        }
        return undefined
      },
      botOf: id => (id === 'botB' ? { id: 'botB', name: 'Builder' } : undefined),
    }
    installCoordDb(rt)
    installAdapter(rt)
    const work = createDelegatedWork(rt)
    try {
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 0)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
    } finally {
      ctx.dispose()
    }
  })

  it('pauses for verification instead of retrying when a transient failure follows tool execution', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'SERVER', status: 503, message: 'temporary 503' },
        hadUserMessage: true,
        toolCount: 1,
      })
      const paused = rt.coordDb.getWork(work.workId)
      assert.equal(paused.status, 'needs_verification')
      assert.equal(paused.pauseReason, 'transient_failure_after_tool_execution')
      assert.equal(paused.pauseDetail.toolCalls, 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 1)
      assert.equal(settled.length, 0)
    } finally {
      ctx.dispose()
    }
  })

  it('treats permanent bad-request quota billing key and invalid-model failures as non-transient', async () => {
    const cases = [
      { code: 'BAD_REQUEST', status: 400, message: 'Invalid model name "overloaded"' },
      { code: 'HTTP_429', status: 429, message: 'insufficient_quota: billing hard limit' },
      { code: 'HTTP_400', status: 400, message: 'bad request' },
      { code: 'UNKNOWN', status: 401, message: 'invalid_api_key' },
      { code: 'UNKNOWN', status: 422, message: 'unprocessable' },
    ]
    for (const failure of cases) {
      const { agent, ctx, rt, settled } = makeHarness()
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        failSentTurn(rt, 'sess-child', 1, agent.followups[0], failure)
        assert.equal(rt.coordDb.getWork(work.workId).status, 'failed', failure.message)
        assert.equal(settled.map(event => event.outcome).join(','), 'failed')
        await new Promise(resolve => setTimeout(resolve, 15))
        assert.equal(agent.followups.length, 1)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('preserves provider Retry-After inside the cap and pauses visibly above the cap', async () => {
    {
      const { agent, ctx, rt } = makeHarness(makeHome(), 1)
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        const before = Date.now()
        failSentTurn(rt, 'sess-child', 1, agent.followups[0], {
          code: 'RATE_LIMIT', status: 429, message: 'rate limited', providerRetryAfterMs: 250,
        })
        const paused = rt.coordDb.getWork(work.workId)
        assert.equal(paused.status, 'paused')
        assert.equal(paused.pauseDetail.providerRetryAfterMs, 250)
        assert.ok(paused.pauseDetail.retryAt - before >= 240)
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(agent.followups.length, 1, 'must not fire before provider Retry-After')
      } finally {
        ctx.dispose()
      }
    }
    {
      const { agent, ctx, rt } = makeHarness()
      try {
        const work = createDelegatedWork(rt)
        await rt.kickScheduler({ workId: work.workId })
        failSentTurn(rt, 'sess-child', 1, agent.followups[0], {
          code: 'RATE_LIMIT', status: 429, message: 'rate limited', providerRetryAfterMs: 60_000,
        })
        const paused = rt.coordDb.getWork(work.workId)
        assert.equal(paused.status, 'needs_verification')
        assert.equal(paused.pauseReason, 'transient_failure_retry_after_exceeds_cap')
        await new Promise(resolve => setTimeout(resolve, 15))
        assert.equal(agent.followups.length, 1)
      } finally {
        ctx.dispose()
      }
    }
  })

  it('memory-only runningJobs do not count as a durable wake source after transient failure', async () => {
    const { agent, ctx, rt } = makeHarness()
    rt.runningJobs = () => [{ status: 'running' }]
    rt.waitsForApproval = () => true
    rt.hasSubagents = () => true
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'paused')
      assert.equal(rt.coordDb.getWork(work.workId).pauseReason, 'transient_failure_retry')
    } finally {
      ctx.dispose()
    }
  })

  it('a requeued revise outcome is not force-settled failed', async () => {
    const { agent, ctx, rt, settled } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      rt.coordDb.addWait({ workId: work.workId, kind: 'approval', targetId: 'approval:test', required: true })
      rt.coordDb.receiveMessage({ workId: work.workId, kind: 'revise', bodyPreview: 'new instructions', wake: true })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      const latest = rt.coordDb.getWork(work.workId)
      assert.equal(latest.status, 'queued')
      assert.equal(settled.length, 0)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 2)
      assert.match(agent.followups[1].msg.content[0].text, /new instructions/)
    } finally {
      ctx.dispose()
    }
  })

  it('restart re-arm scans beyond one thousand unrelated paused works', async () => {
    const home = makeHome()
    const first = makeHarness(home, 20)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    failSentTurn(first.rt, 'sess-child', 1, first.agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
    assert.equal(first.rt.coordDb.getWork(work.workId).status, 'paused')
    for (let i = 0; i < 1005; i += 1) {
      const extra = first.rt.coordDb.createWork({ botId: 'botB', kind: 'task', sessionId: `sess-extra-${i}` }).work
      first.rt.coordDb.pauseWork(extra.workId, { reason: 'unrelated_pause' })
    }
    first.ctx.dispose()

    const second = makeHarness(home, 5)
    try {
      await waitUntil(() => second.agent.followups.length === 1, 500)
      assert.equal(second.agent.followups[0].msg.content[0].text, '(continue work)')
    } finally {
      second.ctx.dispose()
    }
  })

  it('pre-commit failure then abort must never cancel a new native turn on the same session', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      const sent = agent.followups[0]
      const failure = { code: 'TRANSPORT', message: 'connection reset before commit' }
      agent.session.snapshotEvents = () => [
        { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'm1', source: sent.msg.source }] } },
        { seq: 2, type: 'turn/start', data: { turn: 1 } },
        { seq: 3, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'claimed' } },
        { seq: 4, type: 'turn/end', data: { reason: { kind: 'error', error: failure } } },
      ]
      rt.notifyTurnLifecycle({
        type: 'turn/failed', sessionId: 'sess-child', turn: 1, reasonKind: 'error', failure, text: '', hadUserMessage: false,
      })

      // A native (non-coordDb) user turn B starts on the same session before the abort runs.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 0, 'native turn B must never be cancelled by a stale pre-commit claim')

      agent.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 2, reasonKind: 'completed', text: 'user done' })
    } finally {
      ctx.dispose()
    }
  })

  it('pre-commit abort releases the claim so a later abort never cancels a new native turn', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/aborted', sessionId: 'sess-child', turn: 1, reasonKind: 'aborted', text: '', hadUserMessage: false,
      })

      // A native user turn B starts on the same session; the stale pre-commit claim must be gone.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 0, 'pre-commit aborted claim must release before it can hit native turn B')
    } finally {
      ctx.dispose()
    }
  })

  it('committed mid-turn abort still cancels the running turn', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 1, 'a proven committed turn must still be cancelled')
    } finally {
      ctx.dispose()
    }
  })

  it('inbox.remove failure still releases the claim and keeps queued works flowing', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt, { text: 'First work' })
      const queued = createDelegatedWork(rt, { text: 'Queued peer work' })
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // The original input is still parked in the live inbox: abort sweeps it.
      agent.inbox.nextTurn.push({ id: 'parked-1', source: agent.followups[0].msg.source })
      agent.inbox.remove = () => { throw new Error('injected inbox remove failure') }

      const outcome = await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(outcome.stopped, true)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')

      // Despite the inbox sweep throwing, the claim must be released and the scheduler must wake,
      // so the queued peer work still dispatches instead of stalling forever.
      await waitUntil(() => agent.followups.length === 2)
      assert.match(agent.followups[1].msg.content[0].text, /Queued peer work/)
      assert.equal(rt.coordDb.getWork(queued.workId).status, 'running')
    } finally {
      ctx.dispose()
    }
  })

  it('stale steer-cut turn A evidence never cancels native turn B on the same session', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const stopCalls = []
      rt.stopSubagents = async () => { stopCalls.push(1) }
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // Turn A commits the work's input, then is steer-cut: turns.js skips the terminal
      // lifecycle notification entirely, so no turn/ended ever clears turn A's evidence.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: agent.followups[0].msg.source })

      // Native user turn B takes over the session while turn A's terminal event never arrives.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(agent.cancelled.length, 0, 'stale steer-cut evidence from turn A must never cancel native turn B')
      assert.equal(stopCalls.length, 0, 'stale steer-cut evidence must never stop native turn B subagents')

      agent.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 2, reasonKind: 'completed', text: 'user done' })
    } finally {
      ctx.dispose()
    }
  })

  it('pre-commit terminated work stop never stops subagents nor cancels native turn B', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const stopCalls = []
      rt.stopSubagents = async () => { stopCalls.push(1) }
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      assert.equal(agent.followups.length, 1)

      // Turn A terminates BEFORE committing any user/message (pre-commit), releasing the
      // in-memory claim. The durable row still looks running, so ownership must be proven
      // from open-turn delivery evidence — which does not exist for a pre-commit turn.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
      rt.notifyTurnLifecycle({
        type: 'turn/aborted', sessionId: 'sess-child', turn: 1, reasonKind: 'aborted', text: '', hadUserMessage: false,
      })

      // Native user turn B takes over the same session.
      rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })
      rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 2, source: { kind: 'user' } })
      agent.status = 'running'

      await rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(stopCalls.length, 0, 'a work terminated pre-commit must never stop native turn B subagents')
      assert.equal(agent.cancelled.length, 0, 'a work terminated pre-commit must never cancel native turn B')

      agent.status = 'idle'
      rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-child', turn: 2, reasonKind: 'completed', text: 'user done' })
    } finally {
      ctx.dispose()
    }
  })

  it('adopt_live of a running consumed turn seeds evidence so stop cancels the adopted turn', async () => {
    const home = makeHome()
    const first = makeHarness(home)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    assert.equal(first.agent.followups.length, 1)
    first.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
    first.rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: first.agent.followups[0].msg.source })
    const running = first.rt.coordDb.getWork(work.workId)
    assert.equal(running.status, 'running')
    assert.equal(running.activeTurn, 1)
    first.ctx.dispose()

    // Simulated restart: same SQLite home, fresh adapter with zero in-memory evidence.
    const second = makeHarness(home)
    try {
      const stopCalls = []
      second.rt.stopSubagents = async () => { stopCalls.push(1) }
      const adopted = await second.rt.adoptActiveDelivery(running, 'sess-child', {
        status: 'running',
        consumed: true,
        turn: 1,
        idempotencyKey: running.activeDeliveryKey,
      })
      assert.equal(adopted.adopted, true)
      second.agent.status = 'running'

      await second.rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(second.rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(stopCalls.length, 1, 'an adopted live running turn must stop its subagents')
      assert.equal(second.agent.cancelled.length, 1, 'an adopted live running turn must be cancelled on stop')
    } finally {
      second.ctx.dispose()
    }
  })

  it('stale adopt_live after a newer native turn started never re-seeds turn A evidence or cancels turn B', async () => {
    const home = makeHome()
    const first = makeHarness(home)
    const work = createDelegatedWork(first.rt)
    await first.rt.kickScheduler({ workId: work.workId })
    first.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 1 })
    first.rt.notifyTurnLifecycle({ type: 'turn/user-message', sessionId: 'sess-child', turn: 1, source: first.agent.followups[0].msg.source })
    const running = first.rt.coordDb.getWork(work.workId)
    first.ctx.dispose()

    const second = makeHarness(home)
    try {
      const stopCalls = []
      second.rt.stopSubagents = async () => { stopCalls.push(1) }
      // Native turn B (turn 2) starts BEFORE the stale async D2 snapshot for turn 1 resolves.
      second.agent.status = 'running'
      second.rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-child', turn: 2 })

      await second.rt.adoptActiveDelivery(running, 'sess-child', {
        status: 'running',
        consumed: true,
        turn: 1,
        idempotencyKey: running.activeDeliveryKey,
      })

      await second.rt.abortWorkExecution(work.workId, { reason: 'Stopped by test' })
      assert.equal(second.rt.coordDb.getWork(work.workId).status, 'stopped')
      assert.equal(stopCalls.length, 0, 'stale adopt_live must never stop subagents of newer turn B')
      assert.equal(second.agent.cancelled.length, 0, 'stale adopt_live must never cancel newer turn B')
    } finally {
      second.ctx.dispose()
    }
  })

  it('direct stopWork during retry backoff clears the armed timer', async () => {
    const { agent, ctx, rt } = makeHarness()
    try {
      const work = createDelegatedWork(rt)
      await rt.kickScheduler({ workId: work.workId })
      failSentTurn(rt, 'sess-child', 1, agent.followups[0], { code: 'SERVER', status: 503, message: 'temporary 503' })
      rt.coordDb.stopWork(work.workId, { reason: 'direct cancel path' })
      assert.equal(rt.coordDb.getWork(work.workId).status, 'stopped')
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(agent.followups.length, 1)
    } finally {
      ctx.dispose()
    }
  })

})
