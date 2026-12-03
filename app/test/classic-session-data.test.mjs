import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClassicSessionData } from '../ui/src/classic-session-data.js'

test('Classic statistics replace projection keys and accept a fresh baseline on reconnect', () => {
  const data = createClassicSessionData('classic')
  const event = (kind, asOfSeq, values) => ({ kind, asOfSeq, values, sessionId: 'classic' })
  data.onStats(event('delta', 1, { tokenUsage: { outputTokens: 1 } }))
  assert.equal(data.stats.getSnapshot(), null)
  data.onStats(event('snapshot', 9, { contextPressure: { percent: 10 }, tokenUsage: { outputTokens: 4, cacheReadTokens: 320 } }))
  data.onStats(event('delta', 10, { tokenUsage: { outputTokens: 8 } }))
  data.onStats(event('delta', 11, { contextPressure: null }))
  const updated = data.stats.getSnapshot()
  assert.deepEqual(updated, { asOfSeq: 11, values: { tokenUsage: { outputTokens: 8 }, contextPressure: null } })
  data.onStats(event('delta', 10, { tokenUsage: null }))
  data.onStats({ ...event('delta', 12, { tokenUsage: null }), sessionId: 'other' })
  assert.equal(data.stats.getSnapshot(), updated)
  data.onStats(event('snapshot', 2, { contextPressure: { percent: null } }))
  assert.deepEqual(data.stats.getSnapshot(), { asOfSeq: 2, values: { contextPressure: { percent: null } } })
  data.onStats(null)
  assert.equal(data.stats.getSnapshot(), null)
})
