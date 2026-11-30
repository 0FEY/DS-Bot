// Unified runtime cleanup for archived and retired Sessions.
// DSH's session controller does not dispose live Agents when a Session is archived, so
// `agent/disposed` never fires during the process lifetime. Modules that attach per-session
// state, scoped tools, or Cordis child fibers subscribe via `rt.onSessionReleased` so
// archived segments, retired tasks, and removed chats release their runtime footprint at once.

export function install(rt) {
  const { ctx } = rt
  const listeners = new Set()
  let disposed = false

  const isActiveOwner = (sessionId) => (
    rt.chatOwners?.has(sessionId) === true
    || rt.groupOwners?.has(sessionId) === true
    || rt.roomOwners?.has(sessionId) === true
    || rt.agentOf?.(sessionId) !== undefined
  )

  function onSessionReleased(listener) {
    if (disposed || typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function releaseSession(sessionId, { reason = 'released', force = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    if (!force && isActiveOwner(sessionId)) return false
    if (listeners.size === 0) return false
    const agent = ctx.get?.('agents')?.get?.(sessionId) ?? ctx.agents?.get?.(sessionId)
    for (const listener of Array.from(listeners)) {
      try {
        const result = listener(sessionId, { agent, reason })
        if (result && typeof result.catch === 'function') {
          result.catch(error => rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error))
        }
      } catch (error) {
        rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
      }
    }
    return true
  }

  ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    releaseSession(sessionId, { reason: 'archived' })
  })

  ctx.effect?.(() => () => {
    disposed = true
    listeners.clear()
  }, 'ds-bot: session lifecycle')

  Object.assign(rt, { onSessionReleased, releaseSession })
}
