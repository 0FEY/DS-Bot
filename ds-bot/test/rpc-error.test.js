import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call } from '../src/client/api.js'
import { DELIVERY_PHASE, classifyRpcFailure, deliveryPhaseOf, isTransportFailure } from '../src/client/rpc-error.js'
import {
  clearFailedSends,
  heldFailedUrls,
  inFlightUrls,
  pendingFailedByChat,
  reconcileFailedSends,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightUrls,
} from '../src/client/team-core/drafts.js'

function withGlobals(overrides, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  const restore = () => {
    for (const [key, desc] of saved.entries()) {
      if (desc === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, desc)
    }
  }
  return Promise.resolve().then(fn).finally(restore)
}

test('call() classifies online fetch throw as NETWORK transport failure with delivered-unknown phase', async () => {
  await withGlobals({
    navigator: { onLine: true },
    fetch: async () => { throw new TypeError('Failed to fetch') },
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        assert.match(error.message, /Could not reach DSH/)
        assert.deepEqual(classifyRpcFailure(error), {
          code: 'NETWORK',
          transport: true,
          phase: DELIVERY_PHASE.DELIVERED_UNKNOWN,
        })
        return true
      },
    )
  })
})

test('call() classifies offline fetch throw as NETWORK transport failure with not-delivered phase', async () => {
  await withGlobals({
    navigator: { onLine: false },
    fetch: async () => { throw new TypeError('Failed to fetch') },
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.NOT_DELIVERED)
        return true
      },
    )
  })
})

test('call() classifies HTTP 502/503/504 as transport delivered-unknown and HTTP 400 as non-transport not-delivered', async () => {
  for (const status of [502, 503, 504]) {
    await withGlobals({
      fetch: async () => ({ ok: false, status }),
    }, async () => {
      await assert.rejects(
        () => call('send', { sessionId: 'bot-1', text: 'hello' }),
        (error) => {
          assert.equal(error.code, `HTTP_${status}`)
          assert.equal(error.status, status)
          assert.equal(error.transport, true)
          assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
          return true
        },
      )
    })
  }
  await withGlobals({
    fetch: async () => ({ ok: false, status: 400 }),
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'HTTP_400')
        assert.equal(error.transport, false)
        assert.equal(error.phase, DELIVERY_PHASE.NOT_DELIVERED)
        return true
      },
    )
  })
})

test('call() catches broken response.json() after HTTP 200 as transport delivered-unknown', async () => {
  await withGlobals({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected end of JSON input') },
    }),
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        assert.equal(error.message, 'Lost connection while waiting for a response.')
        return true
      },
    )
  })
})

test('call() preserves AbortError and classifies structured host errors by phase', async () => {
  const abortError = Object.assign(new Error('Aborted'), { name: 'AbortError' })
  await withGlobals({
    fetch: async () => { throw abortError },
  }, async () => {
    await assert.rejects(() => call('send', {}), err => err === abortError)
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'bot/unavailable', message: 'Not confirmed', details: { requestId: 'r1' } } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'bot/unavailable')
      assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
      assert.equal(isTransportFailure(error), false)
      assert.equal(error.details?.requestId, 'r1')
      return true
    })
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'bot/refused', message: 'Read only' } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'bot/refused')
      assert.equal(error.phase, DELIVERY_PHASE.NOT_DELIVERED)
      assert.equal(isTransportFailure(error), false)
      return true
    })
  })

  await withGlobals({
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: false, error: { code: 'gateway/internal', message: 'carrier fault' } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'gateway/internal')
      assert.equal(error.transport, true)
      assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
      assert.equal(deliveryPhaseOf(error), DELIVERY_PHASE.DELIVERED_UNKNOWN)
      return true
    })
  })
})

test('reconcileFailedSends clears only matching delivered-unknown entries and protects in-flight URLs', () => {
  clearFailedSends()
  const revoked = []
  const origUrl = globalThis.URL
  globalThis.URL = { revokeObjectURL: url => revoked.push(url) }
  const notified = []
  const off = subscribeFailedSends(key => notified.push(key))
  try {
    const unknownItem = { isImage: true, previewUrl: 'blob:unknown-img' }
    const notDeliveredItem = { isImage: false, previewUrl: 'blob:not-delivered' }
    const inFlightItem = { isImage: true, previewUrl: 'blob:retrying-img' }
    trackFailedUrls([unknownItem, notDeliveredItem, inFlightItem], true)
    trackInFlightUrls([inFlightItem], true)

    pendingFailedByChat.set('bot-1', [
      { id: 'f1', text: 'hello', items: [unknownItem], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
      { id: 'f2', text: 'hello', items: [notDeliveredItem], phase: DELIVERY_PHASE.NOT_DELIVERED, time: 10_000 },
      { id: 'f3', text: 'retrying', items: [inFlightItem], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    // Older message before send timestamp must not clear the entry.
    assert.equal(reconcileFailedSends('bot-1', [{ text: 'hello', images: 1, fileCount: 0, time: 5_000 }], false), false)
    assert.equal(pendingFailedByChat.get('bot-1').length, 3)

    // Matching confirmed message clears f1 (delivered-unknown) and revokes its URL,
    // while leaving f2 (not-delivered) untouched.
    assert.equal(reconcileFailedSends('bot-1', [{ text: 'hello', images: 1, fileCount: 0, time: 10_500 }], false), true)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2', 'f3'])
    assert.deepEqual(revoked, ['blob:unknown-img'])
    assert.equal(heldFailedUrls.has('blob:unknown-img'), false)
    assert.deepEqual(notified, ['bot-1'])

    // Matching f3 while its URL is in-flight clears f3 from FailedSendBar without revoking the live in-flight URL.
    assert.equal(reconcileFailedSends('bot-1', [{ text: 'retrying', images: 1, fileCount: 0, time: 11_000 }], false), true)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2'])
    assert.deepEqual(revoked, ['blob:unknown-img'])
    assert.equal(inFlightUrls.has('blob:retrying-img'), true)

    // Trying to reconcile f2 (not-delivered) does not clear it.
    assert.equal(reconcileFailedSends('bot-1', [{ text: 'hello', images: 0, fileCount: 1, time: 12_000 }], false), false)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2'])
  } finally {
    off()
    clearFailedSends()
    globalThis.URL = origUrl
  }
})
