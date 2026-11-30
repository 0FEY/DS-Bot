// Tool schemas handed to a model provider. An MCP server may describe a property as a
// union with no `type` of its own, or list null in an enum; a strict provider
// (Moonshot/KIMI validates a subset of JSON Schema) refuses the whole request for that,
// while others accept it. Every connector schema is handed on plain instead, so the same
// tool list works on every provider.

const scalarType = type => typeof type === 'string'

// Whether a JSON value satisfies one JSON Schema primitive type name.
function matchesSchemaType(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'array': return Array.isArray(value)
    case 'object': return value !== null && typeof value === 'object' && !Array.isArray(value)
    case 'null': return value === null
    default: return false
  }
}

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
function typed(node, { negated = false, enumValues } = {}) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node
  const out = { ...node }
  delete out.$ref
  delete out.$defs
  delete out.definitions
  delete out.const
  let narrowedType = false
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    const list = node[key]
    const first = list?.find?.(branch => !nullBranch(branch))
      ?? (negated && Array.isArray(list)
        ? list.find(branch => branch?.type === 'null' || (Array.isArray(branch?.type) && branch.type.includes('null')))
        : undefined)
    delete out[key]
    if (first !== undefined) {
      const inheritedEnum = Array.isArray(out.enum) ? out.enum : enumValues
      if (Array.isArray(first.type) && Array.isArray(inheritedEnum)) narrowedType = true
      Object.assign(out, typed(first, { negated, enumValues: Array.isArray(first.enum) ? undefined : inheritedEnum }))
    }
  }
  // A type union collapses to its first non-null type that admits an enum value (or the
  // first non-null type when no enum narrows it); a null-only union disappears in
  // positive schemas so the shape or enum below can name a type, but stays `type: 'null'`
  // inside `not` so null exclusion does not widen into `not: {}` and reject every value.
  const activeEnum = Array.isArray(out.enum) ? out.enum : enumValues
  if (Array.isArray(out.type)) {
    const hasNull = out.type.includes('null')
    const named = out.type.filter(part => typeof part === 'string' && part !== 'null')
    if (named.length > 0) {
      const matched = Array.isArray(activeEnum)
        ? named.find(candidate => activeEnum.some(value => value !== null && matchesSchemaType(value, candidate)))
        : undefined
      out.type = matched ?? named[0]
      if (matched !== undefined) narrowedType = true
    } else if (negated && hasNull) {
      out.type = 'null'
    } else {
      delete out.type
    }
  }
  // Property names and enum/default payloads are data, not schema keywords.
  for (const key of ['properties', 'patternProperties', 'dependentSchemas']) {
    if (out[key] !== null && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, schema]) => [name, typed(schema, { negated })]))
    }
  }
  // Draft-07 `dependencies` values are either property-name arrays (data) or sub-schemas.
  if (out.dependencies !== null && typeof out.dependencies === 'object' && !Array.isArray(out.dependencies)) {
    out.dependencies = Object.fromEntries(Object.entries(out.dependencies).map(([name, value]) => [
      name,
      value !== null && typeof value === 'object' && !Array.isArray(value) ? typed(value, { negated }) : value,
    ]))
  }
  for (const key of [
    'items', 'prefixItems', 'additionalItems', 'additionalProperties',
    'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'contentSchema',
    'contains', 'not', 'if', 'then', 'else',
  ]) {
    if (out[key] !== undefined) {
      const childOptions = { negated: key === 'not' ? !negated : negated }
      out[key] = Array.isArray(out[key]) ? out[key].map(item => typed(item, childOptions)) : typed(out[key], childOptions)
    }
  }
  if (out.type === undefined) {
    if (out.properties !== undefined) out.type = 'object'
    else if (out.items !== undefined) out.type = 'array'
    else if (Array.isArray(out.enum)) out.type = enumType(out.enum)
  }
  if (Array.isArray(out.enum) && scalarType(out.type) && out.type !== 'null') {
    const matched = narrowedType ? out.enum.filter(value => value !== null && matchesSchemaType(value, out.type)) : []
    out.enum = matched.length > 0 ? matched : out.enum.filter(value => value !== null)
  }
  return out
}

// One tool's parameters, plain enough for any provider: unions collapsed to their
// first non-null branch, array type unions collapsed to one string, no refs or const,
// every object typed, null out of a scalar enum. The input is never changed.
export function plainToolSchema(parameters) {
  return typed(parameters ?? {})
}
