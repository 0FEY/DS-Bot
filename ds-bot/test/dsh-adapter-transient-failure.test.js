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
        assert.equal(paused.pauseDetail.attempt, 1, name)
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
      rt.notifyTurnLifecycle({
        type: 'turn/failed',
        sessionId: 'sess-child',
        turn: 1,
        reasonKind: 'error',
        failure: { code: 'TRANSPORT', message: 'connection reset before commit' },
        text: '',
        hadUserMessage: false,
      })
      assert.equal(rt.coordDb.getWork(work.workId).pauseDetail.inputCommitted, false)
      assert.equal(settled.length, 0)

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
})
