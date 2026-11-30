// Dual-version compatibility helpers for `@deepseek-ai/dsh-tools`.
// DSH 0.2.2 exposes `ctx.tools.schemas(agent)` and `ctx.tools.executable(name, agent, toolSet)`.
// DSH 0.2.3 replaces them with composable tool registry roots (`ctx.tools.getAll(agent)` and
// `exec.definition` on `ToolExecution`). Keeping the fallback in one place lets DS Bot stay
// pinned on 0.2.2-rc while remaining forward-compatible with 0.2.3-rc.

export function hasToolListApi(tools) {
  return typeof tools?.schemas === 'function' || typeof tools?.getAll === 'function'
}

export function listAgentTools(tools, agent) {
  if (typeof tools?.schemas === 'function') {
    const list = tools.schemas(agent)
    return Array.isArray(list) ? list : []
  }
  if (typeof tools?.getAll === 'function') {
    const list = tools.getAll(agent)
    return Array.isArray(list) ? list : []
  }
  return []
}

export function listAgentToolNames(tools, agent) {
  return listAgentTools(tools, agent)
    .map(tool => tool?.name)
    .filter(name => typeof name === 'string' && name !== '')
}

export function resolveExecutionDefinition(tools, exec) {
  if (exec?.definition !== undefined) return exec.definition
  const name = exec?.name
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') return tools.executable(name, exec.agent, exec.toolSet)
  return tools?.get?.(name, exec.agent, exec.toolSet)
}
