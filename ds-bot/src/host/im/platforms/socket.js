// Shared production WebSocket for the stream platforms. Every gateway here is a
// long-lived connection, and Node's built-in WebSocket cannot drop one for good:
// it only has close(), which waits for the peer's close handshake, so a gateway
// that accepts the upgrade, never speaks and blackholes close frames keeps its
// TCP socket open on every reconnect forever — the reconnect loop leaks one
// socket each round. The `ws` package speaks the same standard interface
// (constructor, addEventListener, readyState, send, close) and adds terminate(),
// which destroys the transport at once. It also answers a close frame it
// already received even when the FIN never comes: terminate() then still fires
// 'close' with the peer's real close code instead of an abnormal 1006, so a
// fatal close code is never lost to a half-dead transport.

// One shared promise per producer: callers in flight at the same time
// deduplicate onto it, a resolved value stays cached for good, and a rejection
// clears the cache so the next caller tries again instead of re-using a
// failure. A load that never settles keeps its entry either way — there is
// nothing better to hand out.
export const cacheSettled = (produce) => {
  let cached
  return () => {
    cached ??= produce().then(
      value => value,
      (error) => { cached = undefined; throw error },
    )
    return cached
  }
}

// Loaded on first socket so plugin startup skips `ws` when no stream platform
// is in use. The rejection must not be cached either: one transient resolution
// failure (a corrupted read, a half-written install) cannot be allowed to
// poison every socket the process ever opens.
export const loadWs = cacheSettled(() => import('ws').then(mod => mod.default))

// A test's own WebSocket class wins. Anything else — undefined, or Node's
// built-in passed straight through by the host — is replaced by `ws`, which is
// the only implementation that can drop a blackholed connection for good.
export const socketClass = (env) => env.WebSocket !== undefined && env.WebSocket !== null && env.WebSocket !== globalThis.WebSocket
  ? Promise.resolve(env.WebSocket)
  : loadWs()

// How long a polite close() gets before the transport is destroyed anyway: long
// enough for a healthy peer to finish the close handshake (and for a close frame
// carrying a fatal code to be delivered), short enough that a blackholed peer
// does not pin the socket for long. The timer is unref'd: a teardown in flight
// must never hold the process open. Exported because the reconnect fallback of
// a dropped socket is sized from it: that fallback must fire only after the
// grace window has had its chance to deliver the real close code.
export const CLOSE_GRACE_MS = 1_000

// Tearing a socket down for good. close() is sent first so a healthy peer sees
// a proper close handshake and a fake socket in a test only ever needs close();
// when the implementation can terminate() and the close handshake has not
// finished inside the grace window, the transport is destroyed so the socket
// (and its file descriptor) is reclaimed even against a peer that blackholes
// close frames. A socket with no terminate() is all a standard or fake socket
// can do: close() and hope. Already-closed and never-opened sockets are safe —
// close() on them either no-ops or aborts the handshake.
export const closeOrTerminate = (target, code, reason, graceMs = CLOSE_GRACE_MS) => {
  if (target === undefined || target === null) return
  try { target.close(code, reason) } catch { /* already gone */ }
  if (typeof target.terminate !== 'function') return
  if (target.readyState === 3) return
  // The grace timer pins the socket object until it fires, so a close that
  // finishes inside the window must cancel it: a healthy connection churning
  // sockets would otherwise hold every one of them alive for a full second
  // past its natural end. The one-shot listener is removed again from whichever
  // side runs second, so it never outlives its need either.
  let timer
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (typeof target.removeEventListener === 'function') target.removeEventListener('close', cancel)
    else if (typeof target.removeListener === 'function') target.removeListener('close', cancel)
  }
  if (typeof target.addEventListener === 'function') target.addEventListener('close', cancel, { once: true })
  else if (typeof target.once === 'function') target.once('close', cancel)
  else if (typeof target.on === 'function') target.on('close', cancel)
  timer = setTimeout(() => {
    cancel()
    try {
      if (target.readyState !== 3) target.terminate()
    } catch { /* already gone */ }
  }, graceMs)
  timer.unref?.()
}

// Dropping a socket without any close frame at all: terminate() when the
// implementation has it, so the TCP transport dies at once even when the peer
// ignores close frames; close() otherwise, which is all a standard socket (or
// a fake one in a test) can do.
export const terminateSocket = (target, code, reason) => {
  try {
    if (typeof target?.terminate === 'function') target.terminate()
    else target?.close?.(code, reason)
  } catch { /* already gone */ }
}
