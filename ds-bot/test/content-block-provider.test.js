import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { turnFailure } from '../src/host/turns.js'

test('the pinned OpenAI-compatible adapter exposes a content inspection block, not a generic repairable 400', async t => {
  const gateway = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (body.includes('historical test marker')) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'data_inspection_failed', message: 'Input text data may contain inappropriate content' } }))
      return
    }
    if (body.includes('generic error marker')) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { code: 'invalid_request_error', message: 'Unknown parameter' } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end([
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n')
  })
  gateway.listen(0, '127.0.0.1')
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  await once(gateway, 'listening')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, {
    providers: { fixture: {
      api: 'openai-completions',
      baseURL: `http://127.0.0.1:${gateway.address().port}/v1`,
      headers: { Authorization: 'Bearer fixture-key' },
      models: [{ id: 'fixture-model' }],
    } },
  })
  const finish = async (...texts) => {
    const messages = texts.map(text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    for await (const chunk of ctx.llm.stream({ provider: 'fixture', model: 'fixture-model', messages })) {
      if (chunk.type === 'finish') return chunk.reason
    }
    assert.fail('expected a terminal chunk')
  }
  const ordinary = 'A new ordinary question'
  assert.equal((await finish(ordinary)).kind, 'stop')
  const failed = await finish('historical test marker', ordinary)
  assert.equal(failed.kind, 'error')
  assert.equal(failed.failure.code, 'INVALID_REQUEST')
  assert.match(failed.failure.message, /data_inspection_failed/)
  assert.equal(turnFailure(failed.failure).code, 'INPUT_CONTENT_BLOCKED', JSON.stringify(failed.failure))
  assert.equal(turnFailure((await finish('generic error marker')).failure).code, 'INVALID_REQUEST')
  assert.equal((await finish(ordinary)).kind, 'stop')
})

test('only an explicit provider inspection code identifies a rejected request', () => {
  const codeOf = (message, status, code = 'INVALID_REQUEST') => turnFailure({ message, status, code }).code
  assert.equal(codeOf('400 {"code":"data_inspection_failed","message":"blocked"}'), 'INPUT_CONTENT_BLOCKED')
  assert.equal(codeOf('{"error":{"type":"data_inspection_failed","message":"blocked"}}', 400), 'INPUT_CONTENT_BLOCKED')
  assert.equal(codeOf('400 Bad Request'), 'INVALID_REQUEST')
  assert.equal(codeOf('400 {"error":{"code":"invalid_request_error","message":"Unknown value data_inspection_failed"}}'), 'INVALID_REQUEST')
  assert.equal(codeOf('400 {"error":{"code":"invalid_request_error","message":"\\"code\\":\\"data_inspection_failed\\""}}'), 'INVALID_REQUEST')
  assert.equal(codeOf('413 {"code":"data_inspection_failed"}', 413), 'INVALID_REQUEST')
  assert.equal(codeOf('400 {"code":"data_inspection_failed"}', 400, 'CONTENT_REFUSED'), 'CONTENT_REFUSED')
  assert.equal(codeOf('403 content_policy_violation', 403, 'AUTH'), 'CONTENT_POLICY')
})
