import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LoopbackMcp, flattenSchema } from '../src/host/local-agents/mcp.js'

// Issue #2261: antigravity-acp's Go runtime unmarshals a schema `type` into a Go
// string field, so a type union in array form ("type": ["string", "null"]) crashes
// the first tool call. The loopback server answers tools/list with the flattened
// inputSchema; this test walks every schema node of the real HTTP answer and proves
// no array type survives anywhere in it.

const arrayTypePaths = (node, path = 'root') => {
  const found = []
  if (Array.isArray(node)) {
    node.forEach((item, index) => found.push(...arrayTypePaths(item, `${path}[${index}]`)))
    return found
  }
  if (node === null || typeof node !== 'object') return found
  if (Array.isArray(node.type)) found.push(`${path}.type`)
  for (const [key, value] of Object.entries(node)) found.push(...arrayTypePaths(value, `${path}.${key}`))
  return found
}

const post = async (mcp, method, params = {}) => {
  const response = await fetch(mcp.url, {
    method: 'POST',
    headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  assert.equal(response.status, 200)
  return response.json()
}

test('tools/list over HTTP carries no array type union anywhere in the inputSchema (#2261)', async () => {
  const parameters = {
    type: 'object',
    properties: {
      text: { type: ['string', 'null'], enum: ['a', 'b', null], description: 'nullable text' },
      count: { type: ['null', 'integer'] },
      choice: { type: ['string', 'number'] },
      priority: { type: ['string', 'integer'], enum: [1, 2] },
      nonNull: { not: { type: ['null'] } },
      rows: { type: 'array', items: { type: ['null', 'string'] } },
      tuple: { type: 'array', prefixItems: [{ type: ['null', 'boolean'] }], items: { type: ['null', 'number'] } },
      map: { type: 'object', additionalProperties: { type: ['null', 'string'] } },
      union: { anyOf: [{ type: ['null', 'integer'] }, { type: 'null' }], default: 3 },
      type: { type: ['null', 'string'], description: 'a parameter literally called type' },
      const: { type: ['null', 'string'] },
      oneOf: { type: ['null', 'string'] },
      encoded: { type: 'string', contentSchema: { type: ['null', 'object'], properties: { k: { type: ['null', 'string'] } } } },
    },
    dependentSchemas: {
      text: {
        properties: {
          extra: { oneOf: [{ type: 'null' }, { type: ['null', 'string'] }] },
          legacy: { $ref: '#/$defs/x', const: 'v' },
        },
      },
    },
    unevaluatedProperties: { type: ['null', 'string'] },
    propertyNames: { type: ['null', 'string'] },
    required: ['text', 'type'],
  }
  const tools = [{ name: 'probe_tool', description: 'd', parameters }]
  const mcp = new LoopbackMcp(() => tools, async () => ({ text: 'done' }))
  await mcp.listen()
  try {
    const list = (await post(mcp, 'tools/list')).result
    assert.equal(list.tools.length, 1)
    const schema = list.tools[0].inputSchema

    // The Go unmarshal constraint, recursively: wherever a type is present it is one string.
    assert.deepEqual(arrayTypePaths(schema), [])

    // The first non-null type of each union is the one that survives.
    assert.equal(schema.properties.text.type, 'string')
    assert.equal(schema.properties.count.type, 'integer')
    assert.equal(schema.properties.choice.type, 'string')
    assert.equal(schema.properties.rows.items.type, 'string')
    assert.equal(schema.properties.tuple.prefixItems[0].type, 'boolean')
    assert.equal(schema.properties.tuple.items.type, 'number')
    assert.equal(schema.properties.map.additionalProperties.type, 'string')
    assert.equal(schema.properties.union.type, 'integer')
    assert.equal(schema.properties.encoded.contentSchema.type, 'object')
    assert.equal(schema.properties.encoded.contentSchema.properties.k.type, 'string')
    assert.equal(schema.dependentSchemas.text.type, 'object')
    assert.equal(schema.dependentSchemas.text.properties.extra.type, 'string')
    assert.deepEqual(schema.dependentSchemas.text.properties.legacy, {})
    assert.equal(schema.unevaluatedProperties.type, 'string')
    assert.equal(schema.propertyNames.type, 'string')

    // Null leaves a scalar enum once the type is one string; data values stay data.
    assert.deepEqual(schema.properties.text.enum, ['a', 'b'])
    assert.deepEqual(schema.properties.priority, { type: 'integer', enum: [1, 2] })
    assert.deepEqual(schema.properties.nonNull, { not: { type: 'null' } })
    assert.equal(schema.properties.text.description, 'nullable text')
    assert.equal(schema.properties.union.default, 3)
    assert.deepEqual(schema.required, ['text', 'type'])

    // Parameters named after schema keywords are data, never dropped or merged away.
    assert.equal(schema.properties.type.type, 'string')
    assert.equal(schema.properties.type.description, 'a parameter literally called type')
    assert.equal(schema.properties.const.type, 'string')
    assert.equal(schema.properties.oneOf.type, 'string')

    // The schema the server was given is never changed: another client may use it.
    assert.deepEqual(parameters.properties.text.type, ['string', 'null'])
    assert.deepEqual(parameters.properties.text.enum, ['a', 'b', null])
  } finally {
    mcp.close()
    // fetch keeps the socket alive; on Windows a forced exit with it still
    // closing trips a libuv assertion.
    mcp.server.closeAllConnections()
  }
})

test('flattenSchema keeps its primitive and array passthrough while objects go through plainToolSchema', () => {
  assert.equal(flattenSchema(null), null)
  assert.equal(flattenSchema(undefined), undefined)
  assert.equal(flattenSchema('x'), 'x')
  assert.equal(flattenSchema(3), 3)
  assert.equal(flattenSchema(true), true)
  assert.deepEqual(flattenSchema([]), [])
  assert.deepEqual(flattenSchema([{ type: ['null', 'string'] }]), [{ type: 'string' }])
  const flat = flattenSchema({ type: 'object', properties: { v: { oneOf: [{ type: 'null' }, { type: ['null', 'number'] }] } } })
  assert.equal(flat.properties.v.type, 'number')
})
