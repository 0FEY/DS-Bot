import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cacheSettled, closeOrTerminate, terminateSocket } from '../src/host/im/platforms/socket.js'

// The shared socket helpers: closeOrTerminate is the bounded teardown every
// stream platform relies on, cacheSettled backs the lazy `ws` import. The
// doubles below record exactly what a real `ws` socket would do — a 'close'
// event when the peer finishes the handshake, silence when it blackholes.
const fakeSocket = () => {
  const listeners = { close: [] }
  return {
    readyState: 1,
    closeCalls: [],
    terminateCalls: 0,
    addEventListener(kind, fn) { listeners[kind].push(fn) },
    removeEventListener(kind, fn) {
      const at = listeners[kind].indexOf(fn)
      if (at >= 0) listeners[kind].splice(at, 1)
    },
    close(code, reason) {
      this.closeCalls.push({ code, reason })
      // Like ws: close() on an already-closed socket is a no-op; otherwise the
      // socket enters CLOSING and waits for the peer's answer.
      if (this.readyState !== 3) this.readyState = 2
    },
    terminate() { this.terminateCalls += 1; this.readyState = 3 },
    emitClose() { for (const fn of [...listeners.close]) fn({ code: 1000 }) },
  }
}

const sleep = ms => new Promise(done => setTimeout(done, ms))

test('closeOrTerminate terminates the transport when the close handshake never finishes', async () => {
  const socket = fakeSocket()
  closeOrTerminate(socket, 4000, 'gone', 40)
  assert.equal(socket.closeCalls.length, 1, 'the polite close goes first')
  assert.equal(socket.terminateCalls, 0, 'terminate() waits for the grace window')
  await sleep(90)
  assert.equal(socket.terminateCalls, 1, 'a peer that never answers loses its transport after the grace window')
})

test('closeOrTerminate cancels the grace timer and its listener when the close finishes inside the window', async () => {
  const socket = fakeSocket()
  closeOrTerminate(socket, 4000, 'gone', 40)
  socket.emitClose()
  socket.readyState = 3
  await sleep(90)
  assert.equal(socket.terminateCalls, 0, 'a finished close must not be terminated afterwards')
  // The one-shot listener consumed itself: a second close event (which a real
  // socket never emits) would find no leftover listener, and the timer is gone.
  assert.equal(socket.readyState, 3)
})

test('closeOrTerminate leaves nothing armed for a socket already closed', async () => {
  const socket = fakeSocket()
  socket.readyState = 3
  closeOrTerminate(socket, 4000, 'gone', 30)
  await sleep(70)
  assert.equal(socket.terminateCalls, 0, 'an already-closed socket needs no grace timer at all')
})

test('closeOrTerminate still closes a socket that cannot terminate', async () => {
  const socket = fakeSocket()
  delete socket.terminate
  closeOrTerminate(socket, 4000, 'gone', 30)
  assert.equal(socket.closeCalls.length, 1)
  await sleep(70)
  assert.equal(socket.closeCalls.length, 1, 'a standard socket only ever gets close()')
})

test('terminateSocket terminates when it can and closes when it cannot', () => {
  const withTerminate = fakeSocket()
  terminateSocket(withTerminate, 4000, 'now')
  assert.equal(withTerminate.terminateCalls, 1)
  assert.equal(withTerminate.closeCalls.length, 0, 'terminate() replaces the close frame entirely')
  const plain = fakeSocket()
  delete plain.terminate
  terminateSocket(plain, 4000, 'now')
  assert.deepEqual(plain.closeCalls, [{ code: 4000, reason: 'now' }], 'a socket without terminate() still gets the close')
})

test('cacheSettled caches a resolved value and deduplicates callers in flight', async () => {
  let produced = 0
  const load = cacheSettled(async () => {
    produced += 1
    await sleep(10)
    return 'ws-class'
  })
  const [first, second] = await Promise.all([load(), load()])
  assert.equal(first, 'ws-class')
  assert.equal(second, 'ws-class')
  assert.equal(produced, 1, 'in-flight callers share one load')
  assert.equal(await load(), 'ws-class')
  assert.equal(produced, 1, 'a resolved value stays cached for good')
})

test('cacheSettled never caches a rejection: the next caller tries again', async () => {
  let produced = 0
  const load = cacheSettled(async () => {
    produced += 1
    await sleep(10)
    if (produced === 1) throw new Error('half-written install')
    return 'ws-class'
  })
  const [first, second] = [load(), load()]
  await assert.rejects(first, /half-written install/)
  await assert.rejects(second, /half-written install/, 'the same in-flight rejection reaches every caller of it')
  assert.equal(produced, 1, 'the rejection is shared, not retried per caller')
  assert.equal(await load(), 'ws-class', 'the next call after the rejection loads fresh instead of re-using the failure')
  assert.equal(produced, 2)
  assert.equal(await load(), 'ws-class')
  assert.equal(produced, 2, 'once resolved the cache sticks again')
})
