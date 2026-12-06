// Dual-version compatibility helper for DSH tool execution lookup.
// DSH 0.2.2 exposes `ctx.tools.executable(name, agent, toolSet)` (and `get()`).
// DSH 0.2.3 snapshots each model step's tool definitions onto `exec.definition` and
// revalidates at dispatch start that the live registry still offers that exact object:
// top-level calls (`exec.parent === undefined`, even though `rootCallId` is set on every
// execution) resolve against the selected root via `ctx.tools.get(name, agent)`. Nested
// PTC calls (`exec.parent !== undefined`) resolve against `ctx.tools.registered(name, agent)`
// when runtime-visible (note: `registered` is currently a private `ToolsService` helper,
// not part of the public `ToolRegistry` surface; if absent, falling back to `get()` yields
// `undefined` and safely defers to `next()`).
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
      const isNested = exec.parent !== undefined
      const lookup = isNested && typeof tools?.registered === 'function'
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

// Check whether a named tool is currently executable for `exec.agent` across DSH 0.2.2 and 0.2.3.
// On 0.2.2, `tools.executable(name, agent, toolSet)` honors agent masking and per-step `toolSet`.
// On 0.2.3 (`executable` removed), top-level calls check the selected root via `tools.get(name, agent)`,
// while nested PTC calls (`exec.parent !== undefined`) check `tools.registered(name, agent)` when
// runtime-visible. Registry lookup errors fail closed (`undefined`).
export function lookupExecutableTool(tools, name, exec) {
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') {
    try {
      return tools.executable(name, exec?.agent, exec?.toolSet)
    } catch {
      return undefined
    }
  }
  const lookup = exec?.parent !== undefined && typeof tools?.registered === 'function'
    ? () => tools.registered(name, exec?.agent)
    : typeof tools?.get === 'function'
      ? () => tools.get(name, exec?.agent)
      : undefined
  if (lookup === undefined) return undefined
  try {
    return lookup()
  } catch {
    return undefined
  }
}

// Build a Map<name, definition> of tools admitted for `scope` when `input.toolSet` is absent.
// On DSH 0.2.2, filters `tools.definitions(scope)` through `tools.executable(name, scope) === tool`.
// On DSH 0.2.3 (`definitions` and `executable` removed), enumerates `tools.getAll(scope)` (falling
// back to `tools.definitions(scope)` on hybrid mocks) and validates live entries via `tools.get`.
export function admittedToolMap(tools, scope) {
  if (typeof tools?.executable === 'function' && typeof tools?.definitions === 'function') {
    return new Map(tools.definitions(scope)
      .filter(tool => tools.executable(tool.name, scope) === tool)
      .map(tool => [tool.name, tool]))
  }
  const list = typeof tools?.getAll === 'function'
    ? tools.getAll(scope)
    : typeof tools?.definitions === 'function'
      ? tools.definitions(scope)
      : []
  const items = Array.isArray(list) ? list : []
  const check = typeof tools?.get === 'function'
    ? tool => tools.get(tool.name, scope) === tool
    : () => true
  return new Map(items.filter(check).map(tool => [tool.name, tool]))
}
