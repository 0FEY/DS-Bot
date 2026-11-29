// Tool schemas handed to a model provider. An MCP server may describe a property as a
// union with no `type` of its own, or list null in an enum; a strict provider
// (Moonshot/KIMI validates a subset of JSON Schema) refuses the whole request for that,
// while others accept it. Every connector schema is handed on plain instead, so the same
// tool list works on every provider.

const scalarType = type => typeof type === 'string'

// A branch a union can fall back to: anything except a bare null. A null-only type
// union ("type": ["null"], or the unsatisfiable empty one) names no usable type either.
const nullBranch = (branch) => {
  const type = branch?.type
  if (type === 'null') return true
  return Array.isArray(type) && !type.some(part => typeof part === 'string' && part !== 'null')
}

// The type a non-empty enum implies, for a schema that carries none.
function enumType(values) {
  const kept = values.filter(value => value !== null)
  if (kept.length === 0) return undefined
  if (kept.every(value => typeof value === 'string')) return 'string'
  if (kept.every(value => typeof value === 'boolean')) return 'boolean'
  if (kept.every(value => typeof value === 'number')) return kept.every(Number.isInteger) ? 'integer' : 'number'
  return undefined
}

// A schema with a type on every node it can name one for, and no null left in a
// scalar enum: the two things a strict provider rejects in an otherwise valid schema.
function typed(node) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node
  const out = { ...node }
  delete out.$ref
  delete out.$defs
  delete out.definitions
  delete out.const
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    const first = node[key]?.find?.(branch => !nullBranch(branch))
    delete out[key]
    if (first !== undefined) Object.assign(out, typed(first))
  }
  // A type union collapses to its first non-null type; a null-only or empty one
  // disappears, so the shape or enum below can still name one instead. This runs after
  // the union merge so a chosen branch carrying a union type is collapsed as well.
  if (Array.isArray(out.type)) {
    const named = out.type.filter(part => typeof part === 'string' && part !== 'null')
    if (named.length > 0) out.type = named[0]
    else delete out.type
  }
  // Property names and enum/default payloads are data, not schema keywords.
  for (const key of ['properties', 'patternProperties', 'dependentSchemas']) {
    if (out[key] !== null && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, schema]) => [name, typed(schema)]))
    }
  }
  // Draft-07 `dependencies` values are either property-name arrays (data) or sub-schemas.
  if (out.dependencies !== null && typeof out.dependencies === 'object' && !Array.isArray(out.dependencies)) {
    out.dependencies = Object.fromEntries(Object.entries(out.dependencies).map(([name, value]) => [
      name,
      value !== null && typeof value === 'object' && !Array.isArray(value) ? typed(value) : value,
    ]))
  }
  for (const key of [
    'items', 'prefixItems', 'additionalItems', 'additionalProperties',
    'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contentSchema',
    'contains', 'not', 'if', 'then', 'else',
  ]) {
    if (out[key] !== undefined) out[key] = Array.isArray(out[key]) ? out[key].map(typed) : typed(out[key])
  }
  if (out.type === undefined) {
    if (out.properties !== undefined) out.type = 'object'
    else if (out.items !== undefined) out.type = 'array'
    else if (Array.isArray(out.enum)) out.type = enumType(out.enum)
  }
  if (Array.isArray(out.enum) && scalarType(out.type)) out.enum = out.enum.filter(value => value !== null)
  return out
}

// One tool's parameters, plain enough for any provider: unions collapsed to their
// first non-null branch, array type unions collapsed to one string, no refs or const,
// every object typed, null out of a scalar enum. The input is never changed.
export function plainToolSchema(parameters) {
  return typed(parameters ?? {})
}
