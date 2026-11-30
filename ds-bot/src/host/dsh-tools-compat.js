// Dual-version compatibility helper for DSH tool execution lookup.
// DSH 0.2.2 exposes `ctx.tools.executable(name, agent, toolSet)` (and `get()`).
// DSH 0.2.3 snapshots each model step's tool definitions onto `exec.definition` and
// revalidates at dispatch start that the live registry still offers that exact object:
// top-level calls resolve against `ctx.tools.get(name, agent)`, while nested PTC calls
// (`exec.rootCallId !== undefined`) resolve against `ctx.tools.registered(name, agent)`.
// Callers bypassing `next()` must neither fall back to live lookups when `exec.definition`
// is absent nor run a stale `exec.definition` after replacement/unload.

export function isModernToolRegistry(tools) {
  return (typeof tools?.getAll === 'function' || typeof tools?.registered === 'function')
    && typeof tools?.schemas !== 'function'
    && typeof tools?.executable !== 'function'
}

export function resolveExecutionDefinition(tools, exec) {
  const hasCaptured = exec !== null && typeof exec === 'object' && Object.hasOwn(exec, 'definition')
  if (hasCaptured || isModernToolRegistry(tools)) {
    const captured = exec?.definition
    if (captured === undefined) return undefined
    const name = exec?.name
    if (typeof name === 'string' && name !== '') {
      const lookup = exec.rootCallId !== undefined && typeof tools?.registered === 'function'
        ? () => tools.registered(name, exec.agent)
        : typeof tools?.get === 'function'
          ? () => tools.get(name, exec.agent)
          : undefined
      if (lookup !== undefined) {
        let live
        try {
          live = lookup()
        } catch {
          return undefined
        }
        if (live !== captured) return undefined
      }
    }
    return captured
  }
  const name = exec?.name
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') return tools.executable(name, exec.agent, exec.toolSet)
  return tools?.get?.(name, exec.agent, exec.toolSet)
}
