// A minimal OpenCode-shaped ACP peer for cold-probe tests: the default model
// has no thought_level config; switching model reveals that model's levels.
import { createInterface } from 'node:readline'

const defaultModelEfforts = process.argv.includes('--default-thoughts')
  ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default']
  : []
const MODELS = [
  { id: 'opencode/big-pickle', name: 'Big Pickle', efforts: defaultModelEfforts },
  { id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek v4.1 Flash', efforts: ['low', 'high', 'max'] },
  { id: 'opencode-go/no-thinking', name: 'No Thinking', efforts: [] },
]
const MODES = ['build', 'plan']
const sessions = new Map()
let nextId = 0

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32602, message } })
const modelOf = session => MODELS.find(model => model.id === session.model) ?? MODELS[0]
const effortOptions = efforts => efforts.map(value => ({ value, name: value }))
const configOptionsOf = (session) => {
  const model = modelOf(session)
  return [
    {
      id: 'model', category: 'model', name: 'Model', currentValue: model.id,
      options: MODELS.map(entry => ({ value: entry.id, name: entry.name })),
    },
    ...(model.efforts.length > 0 ? [{
      id: 'thought_level', category: 'thought_level', name: 'Thinking Level',
      currentValue: session.effort ?? model.efforts[0], options: effortOptions(model.efforts),
    }] : []),
    { id: 'mode', category: 'mode', name: 'Mode', currentValue: session.mode, options: MODES.map(value => ({ value, name: value })) },
  ]
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of rl) {
  if (line.trim() === '') continue
  let message
  try { message = JSON.parse(line) } catch { continue }
  const { id, method, params } = message
  if (id === undefined) continue
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: false, sse: false },
          sessionCapabilities: { close: {} },
          promptCapabilities: { image: false },
        },
        authMethods: [],
      })
      break
    case 'session/new': {
      const session = { id: `opencode-${++nextId}`, model: MODELS[0].id, mode: MODES[0], effort: undefined }
      sessions.set(session.id, session)
      reply(id, {
        sessionId: session.id,
        configOptions: configOptionsOf(session),
        models: { availableModels: MODELS.map(entry => ({ modelId: entry.id, name: entry.name })) },
      })
      break
    }
    case 'session/set_config_option': {
      const session = sessions.get(params?.sessionId)
      if (session === undefined) { fail(id, 'unknown session'); break }
      if (params.configId === 'model') {
        if (!MODELS.some(model => model.id === params.value)) { fail(id, `unknown model ${params.value}`); break }
        session.model = params.value
        session.effort = undefined
      } else if (params.configId === 'thought_level') {
        if (!modelOf(session).efforts.includes(params.value)) { fail(id, `unknown thought_level ${params.value}`); break }
        session.effort = params.value
      } else if (params.configId === 'mode') {
        if (!MODES.includes(params.value)) { fail(id, `unknown mode ${params.value}`); break }
        session.mode = params.value
      }
      reply(id, { configOptions: configOptionsOf(session) })
      break
    }
    case 'session/close':
      sessions.delete(params?.sessionId)
      reply(id, {})
      break
    default:
      fail(id, 'Method not found')
  }
}
