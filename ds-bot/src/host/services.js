// Reading an injected service directly throws once the host that provided it is
// disposed; get() returns undefined instead. Work the host started (a model listing, a
// greeting waiting for its model) can still be running at that point, so it reads the
// service through here and stops quietly when the host is gone.
export function serviceOf(ctx, name) {
  try {
    const found = ctx.get?.(name)
    if (found !== undefined) return found
  } catch { /* a disposed context may refuse the lookup itself */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

// `ctx.root` is an experimental convenience DSH 0.2.2 exposes on every context.
// Under Cordis strict inject (DSH 0.2.3+) a plugin context has no inherited `root`,
// so even reading it — with optional chaining or not — throws
// `cannot get property "root" without inject` synchronously. Every root lookup in
// the host must go through here: it yields the root context when DSH provides one
// and `undefined` when the read is refused, never throwing either way.
export function rootOf(ctx) {
  try {
    const root = ctx?.root
    return root !== null && typeof root === 'object' ? root : undefined
  } catch {
    return undefined
  }
}

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

// Cordis returns a fresh traceable Proxy on every read of a tracked Service,
// so keying a WeakMap by the raw proxy misses on the next read or plugin reload.
// Unwrapping via `Symbol.for('cordis.original')` yields the stable underlying
// service object without adding a runtime dependency on `@deepseek-ai/cordis`.
export function unwrapService(service) {
  if (service === null || typeof service !== 'object') return service
  try {
    return service[CORDIS_ORIGINAL] ?? service
  } catch {
    return service
  }
}
