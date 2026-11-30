// Dual-version compatibility helper for DSH tool execution lookup.
// DSH 0.2.2 exposes `ctx.tools.executable(name, agent, toolSet)` (and `get()`).
// DSH 0.2.3 snapshots each model step's tool definitions onto `exec.definition` and
// intentionally leaves `exec.definition` absent when a live registration replaced the
// snapshotted tool — callers must NOT fall back to live `ctx.tools.get()` on 0.2.3
// registries, or a rejected replacement shell would execute before DSH reports UNKNOWN_TOOL.

export function isModernToolRegistry(tools) {
  return (typeof tools?.getAll === 'function' || typeof tools?.registered === 'function')
    && typeof tools?.schemas !== 'function'
    && typeof tools?.executable !== 'function'
}

export function resolveExecutionDefinition(tools, exec) {
  if (exec !== null && typeof exec === 'object' && Object.hasOwn(exec, 'definition')) {
    return exec.definition
  }
  if (isModernToolRegistry(tools)) return undefined
  const name = exec?.name
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') return tools.executable(name, exec.agent, exec.toolSet)
  return tools?.get?.(name, exec.agent, exec.toolSet)
}
