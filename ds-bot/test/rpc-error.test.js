import assert from 'node:assert/strict'
import { test } from 'node:test'
import { call } from '../src/client/api.js'
import { DELIVERY_PHASE, classifyRpcFailure, deliveryPhaseOf, isAbortError, isTransportFailure } from '../src/client/rpc-error.js'
import { roomItems } from '../src/host/mobile.js'
import {
  beginFailedSendRetry,
  clearFailedSends,
  createSendRequestId,
  endFailedSendRetry,
  finishInFlightSend,
  heldFailedUrls,
  inFlightUrls,
  isFailedSendRetrying,
  isSendConfirmed,
  pendingFailedByChat,
  reconcileFailedSends,
  subscribeFailedSends,
  trackFailedUrls,
  trackInFlightSend,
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

test('call() keeps delivered-unknown when browser goes offline after fetch() starts', async () => {
  const nav = { onLine: true }
  await withGlobals({
    navigator: nav,
    fetch: async () => {
      nav.onLine = false
      throw new TypeError('Failed to fetch')
    },
  }, async () => {
    await assert.rejects(
      () => call('send', { sessionId: 'bot-1', text: 'hello' }),
      (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        return true
      },
    )
  })
})

test('call() classifies HTTP 500/502/503/504 as transport delivered-unknown and HTTP 400 as non-transport not-delivered', async () => {
  for (const status of [500, 502, 503, 504]) {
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
          assert.equal(isTransportFailure(error), true)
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

test('call() classifies broken response.json() and incomplete HTTP 200 envelopes as transport delivered-unknown', async () => {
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

  for (const incomplete of [{}, [], null, { ok: false }, { ok: false, error: {} }, { value: true }]) {
    await withGlobals({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => incomplete,
      }),
    }, async () => {
      await assert.rejects(
        () => call('send', { sessionId: 'bot-1', text: 'hello' }),
        (error) => {
          assert.equal(error.code, 'NETWORK')
          assert.equal(error.transport, true)
          assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
          return true
        },
      )
    })
  }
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
      status: 200,
      json: async () => { throw abortError },
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), err => err === abortError)
  })
  assert.equal(isAbortError(abortError), true)
  assert.equal(isTransportFailure(abortError), false)
  assert.deepEqual(classifyRpcFailure(abortError), {
    code: null,
    transport: false,
    phase: DELIVERY_PHASE.NOT_DELIVERED,
    aborted: true,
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
      json: async () => ({ ok: false, error: { code: 'bot/internal', message: 'Unexpected host failure' } }),
    }),
  }, async () => {
    await assert.rejects(() => call('send', {}), (error) => {
      assert.equal(error.code, 'bot/internal')
      assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
      assert.equal(deliveryPhaseOf(error), DELIVERY_PHASE.DELIVERED_UNKNOWN)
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

test('createSendRequestId returns a UUID v4 compatible with host COMPOSER_REQUEST_ID', () => {
  const id = createSendRequestId()
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.notEqual(createSendRequestId(), id)
})

test('reconcileFailedSends matches strictly by requestId, never lets identical message B or timeless queue rows clear A, and protects in-flight URLs', () => {
  clearFailedSends()
  const revoked = []
  const origUrl = globalThis.URL
  globalThis.URL = { revokeObjectURL: url => revoked.push(url) }
  const notified = []
  const off = subscribeFailedSends(key => notified.push(key))
  try {
    const unknownItem = { isImage: true, name: 'a.png', mediaType: 'image/png', size: 120, previewUrl: 'blob:unknown-img' }
    const notDeliveredItem = { isImage: false, name: 'doc.txt', mediaType: 'text/plain', size: 40, previewUrl: 'blob:not-delivered' }
    const inFlightItem = { isImage: true, name: 'retry.png', mediaType: 'image/png', size: 99, previewUrl: 'blob:retrying-img' }
    trackFailedUrls([unknownItem, notDeliveredItem, inFlightItem], true)
    trackInFlightUrls([inFlightItem], true)

    pendingFailedByChat.set('bot-1', [
      { id: 'f1', requestId: 'req-a', text: 'hello', items: [unknownItem], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
      { id: 'f2', requestId: 'req-b', text: 'hello', items: [notDeliveredItem], phase: DELIVERY_PHASE.NOT_DELIVERED, time: 10_000 },
      { id: 'f3', requestId: 'req-c', text: 'retrying', items: [inFlightItem], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    // Timeless Queue Dock row without requestId must never clear failed entry A.
    assert.equal(reconcileFailedSends('bot-1', [{ text: 'hello', images: 1, fileCount: 0, fromQueue: true }], false), false)
    assert.equal(pendingFailedByChat.get('bot-1').length, 3)

    // Identical text + same attachment count with a DIFFERENT requestId (independent send B) must never clear A.
    assert.equal(reconcileFailedSends('bot-1', [{
      requestId: 'req-other',
      text: 'hello',
      images: 1,
      fileCount: 0,
      imageList: [{ name: 'a.png', mediaType: 'image/png', bytes: 120 }],
      time: 10_500,
    }], false), false)
    assert.equal(pendingFailedByChat.get('bot-1').length, 3)

    // Exact requestId match clears f1 (delivered-unknown) and revokes its URL, leaving f2 (not-delivered) untouched.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-a', text: 'hello', images: 1, fileCount: 0, time: 10_600 }], false), true)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2', 'f3'])
    assert.deepEqual(revoked, ['blob:unknown-img'])
    assert.equal(heldFailedUrls.has('blob:unknown-img'), false)
    assert.deepEqual(notified, ['bot-1'])

    // Live queue rows (fromQueue: true) read in-memory agent.inbox before disk flush and
    // must NEVER confirm delivery or clear failed sends, even when carrying a matching requestId.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-c', text: 'retrying', images: 1, fileCount: 0, fromQueue: true }], false), false)
    assert.equal(isSendConfirmed('bot-1', 'req-c'), false)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2', 'f3'])

    // Only a durable (non-queue) receipt with matching requestId clears f3, while still protecting its live in-flight URL.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-c', text: 'retrying', images: 1, fileCount: 0, time: 11_000 }], false), true)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2'])
    assert.deepEqual(revoked, ['blob:unknown-img'])
    assert.equal(inFlightUrls.has('blob:retrying-img'), true)

    // Matching requestId of a `not-delivered` entry does not clear it.
    assert.equal(reconcileFailedSends('bot-1', [{ requestId: 'req-b', text: 'hello', images: 0, fileCount: 1, time: 12_000 }], false), false)
    assert.deepEqual(pendingFailedByChat.get('bot-1').map(e => e.id), ['f2'])
  } finally {
    off()
    clearFailedSends()
    globalThis.URL = origUrl
  }
})

test('reconcileFailedSends legacy fallback without requestId distinguishes attachment identity and independent sibling sends', () => {
  clearFailedSends()
  try {
    const imgA = { isImage: true, name: 'alpha.png', mediaType: 'image/png', size: 100 }
    pendingFailedByChat.set('bot-legacy', [
      { id: 'f-text', requestId: 'req-1', text: 'ping', items: [], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
      { id: 'f-att', requestId: 'req-2', text: '', items: [imgA], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    // Independent identical text send B succeeds -> its legacy (no-rpcId) echo must NOT clear failed entry A.
    trackInFlightSend('bot-legacy', { requestId: 'req-b', text: 'ping', items: [], time: 10_200 })
    assert.deepEqual(finishInFlightSend('bot-legacy', 'req-b', { succeeded: true }), { confirmed: false })
    assert.equal(reconcileFailedSends('bot-legacy', [{ text: 'ping', images: 0, fileCount: 0, time: 10_300 }], false), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy').map(e => e.id), ['f-text', 'f-att'])

    // Attachment-only receipt missing concrete attachment metadata (count-only) must NOT clear f-att.
    assert.equal(reconcileFailedSends('bot-legacy', [{ text: '', images: 1, fileCount: 0, time: 10_400 }], false), false)
    // Attachment-only receipt with same count but DIFFERENT file name must NOT clear f-att.
    assert.equal(reconcileFailedSends('bot-legacy', [{
      text: '',
      images: 1,
      fileCount: 0,
      imageList: [{ name: 'beta.png', mediaType: 'image/png', bytes: 100 }],
      time: 10_500,
    }], false), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy').map(e => e.id), ['f-text', 'f-att'])

    // Concrete attachment identity match clears f-att.
    assert.equal(reconcileFailedSends('bot-legacy', [{
      text: '',
      images: 1,
      fileCount: 0,
      imageList: [{ name: 'alpha.png', mediaType: 'image/png', bytes: 100 }],
      time: 10_600,
    }], false), true)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy').map(e => e.id), ['f-text'])
  } finally {
    clearFailedSends()
  }
})

test('in-flight confirmation and shared retry lock coordinate across SSE-first arrivals and chat switches', () => {
  clearFailedSends()
  try {
    trackInFlightSend('bot-1', { requestId: 'req-early', text: 'fast sse', items: [], time: 20_000 })
    assert.equal(isSendConfirmed('bot-1', 'req-early'), false)

    // SSE event arrives before the unary RPC settles.
    reconcileFailedSends('bot-1', [{ requestId: 'req-early', text: 'fast sse', images: 0, fileCount: 0, time: 20_010 }], false)
    assert.equal(isSendConfirmed('bot-1', 'req-early'), true)
    assert.deepEqual(finishInFlightSend('bot-1', 'req-early', { succeeded: false }), { confirmed: true })

    // Shared retry lock blocks concurrent retries by entry id or requestId until explicitly ended.
    const entry = { id: 'fail-1', requestId: 'req-retry' }
    assert.equal(beginFailedSendRetry('bot-1', entry), true)
    assert.equal(isFailedSendRetrying(entry), true)
    assert.equal(beginFailedSendRetry('bot-1', entry), false)
    assert.equal(beginFailedSendRetry('bot-1', { id: 'fail-other', requestId: 'req-retry' }), false)
    endFailedSendRetry('bot-1', entry)
    assert.equal(isFailedSendRetrying(entry), false)
    assert.equal(beginFailedSendRetry('bot-1', entry), true)
  } finally {
    clearFailedSends()
  }
})

test('call("send") requires {"ok":true,"value":true} and treats missing or non-true value as delivered-unknown transport failure', async () => {
  for (const body of [{ ok: true }, { ok: true, value: false }, { ok: true, value: null }]) {
    await withGlobals({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => body,
      }),
    }, async () => {
      await assert.rejects(() => call('send', { sessionId: 'bot-1', text: 'hello' }), (error) => {
        assert.equal(error.code, 'NETWORK')
        assert.equal(error.transport, true)
        assert.equal(error.phase, DELIVERY_PHASE.DELIVERED_UNKNOWN)
        return true
      })
    })
  }

  await withGlobals({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, value: true }),
    }),
  }, async () => {
    assert.equal(await call('send', { sessionId: 'bot-1', text: 'hello' }), true)
  })
})

test('P1-1: roomItems preserves source.rpcId for user/message and mid-round user rows so another client identical text never clears failed A', () => {
  clearFailedSends()
  try {
    pendingFailedByChat.set('room-1', [
      { id: 'f-room-a', requestId: 'req-room-a', text: 'same room msg', items: [], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    const otherClientHistory = roomItems([
      {
        seq: 5,
        type: 'user/message',
        time: 10_200,
        data: { source: { kind: 'user', rpcId: 'req-room-b' }, content: [{ type: 'text', text: 'same room msg' }] },
      },
      { seq: 6, type: 'tool/call', data: { name: 'group_relay', callId: 'c1' } },
      { seq: 7, type: 'tool/result', data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '§1§ {"from":1,"anchor":"a1"}' }] } } },
    ], () => [{ kind: 'user', text: 'same room msg', time: 10_300, requestId: 'req-room-c' }])

    assert.equal(otherClientHistory.items[0].requestId, 'req-room-b')
    assert.equal(otherClientHistory.items[1].requestId, 'req-room-c')

    assert.equal(reconcileFailedSends('room-1', otherClientHistory.items, false), false)
    assert.deepEqual(pendingFailedByChat.get('room-1').map(e => e.id), ['f-room-a'])

    const ownReceipt = roomItems([
      {
        seq: 8,
        type: 'user/message',
        time: 10_400,
        data: { source: { kind: 'user', rpcId: 'req-room-a' }, content: [{ type: 'text', text: 'same room msg' }] },
      },
    ])
    assert.equal(ownReceipt.items[0].requestId, 'req-room-a')
    assert.equal(reconcileFailedSends('room-1', ownReceipt.items, false), true)
    assert.equal(pendingFailedByChat.has('room-1'), false)
  } finally {
    clearFailedSends()
  }
})

test('P1-2: legacy host receipt replayed after chat switch never clears another failed send', () => {
  clearFailedSends()
  try {
    pendingFailedByChat.set('bot-legacy-replay', [
      { id: 'f-a', requestId: 'req-a', text: 'same text', items: [], phase: DELIVERY_PHASE.DELIVERED_UNKNOWN, time: 10_000 },
    ])

    // Identical send B succeeds on a legacy host without rpcId.
    trackInFlightSend('bot-legacy-replay', { requestId: 'req-b', text: 'same text', items: [], time: 10_200 })
    assert.deepEqual(finishInFlightSend('bot-legacy-replay', 'req-b', { succeeded: true }), { confirmed: false })

    // First arrival of B (seq 42) consumes B's echo and leaves A intact.
    const receiptB = { sessionId: 's1', seq: 42, text: 'same text', images: 0, fileCount: 0, time: 10_250 }
    assert.equal(reconcileFailedSends('bot-legacy-replay', [receiptB], false), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy-replay').map(e => e.id), ['f-a'])

    // Switching away and back replays snapshot containing B (seq 42): must NOT clear A.
    assert.equal(reconcileFailedSends('bot-legacy-replay', [receiptB], true), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy-replay').map(e => e.id), ['f-a'])

    // Even a synthetic replay without seq/id matching an already-consumed echo must NOT clear A.
    trackInFlightSend('bot-legacy-replay', { requestId: 'req-c', text: 'same text', items: [], time: 10_400 })
    finishInFlightSend('bot-legacy-replay', 'req-c', { succeeded: true })
    const syntheticC = { text: 'same text', images: 0, fileCount: 0, time: 10_450 }
    assert.equal(reconcileFailedSends('bot-legacy-replay', [syntheticC], false), false)
    assert.equal(reconcileFailedSends('bot-legacy-replay', [syntheticC], true), false)
    assert.deepEqual(pendingFailedByChat.get('bot-legacy-replay').map(e => e.id), ['f-a'])

    // An unseen legacy receipt (seq 43) genuinely confirming A still reconciles A cleanly.
    assert.equal(reconcileFailedSends('bot-legacy-replay', [{ sessionId: 's1', seq: 43, text: 'same text', images: 0, fileCount: 0, time: 10_500 }], false), true)
    assert.equal(pendingFailedByChat.has('bot-legacy-replay'), false)
  } finally {
    clearFailedSends()
  }
})

test('P1-3: finishInFlightSend with unconfirm rejects premature confirmation when host explicitly reports bot/unavailable', () => {
  clearFailedSends()
  try {
    trackInFlightSend('bot-q', { requestId: 'req-q', text: 'queued', items: [], time: 30_000 })
    // Live queue projection must not confirm req-q.
    reconcileFailedSends('bot-q', [{ requestId: 'req-q', text: 'queued', fromQueue: true }], false)
    assert.equal(isSendConfirmed('bot-q', 'req-q'), false)
    assert.deepEqual(finishInFlightSend('bot-q', 'req-q', { succeeded: false, unconfirm: true }), { confirmed: false })
  } finally {
    clearFailedSends()
  }
})
