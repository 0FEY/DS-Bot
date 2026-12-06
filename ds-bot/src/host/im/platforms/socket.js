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

let wsModule
// Loaded on first socket so plugin startup skips `ws` when no stream platform
// is in use.
export const loadWs = () => (wsModule ??= import('ws').then(mod => mod.default))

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
// must never hold the process open.
const CLOSE_GRACE_MS = 1_000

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
  const timer = setTimeout(() => {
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
