// -------------------------------------------------------------------------
// Small observable sources and roster indexing primitives (kept dependency-free
// so mobile/ and lightweight consumers can import directly without browser helpers).

const unsharedRosters = new WeakSet()

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const isArrA = Array.isArray(a)
  if (isArrA !== Array.isArray(b)) return false
  if (isArrA) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]
    if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false
  }
  return true
}

function sameShallowRecord(a, b) {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]
    if (!Object.hasOwn(b, key) || !Object.is(a[key], b[key])) return false
  }
  return true
}

function shareListById(nextList, prevList, prevMap) {
  const list = Array.isArray(nextList) ? nextList : []
  if (!Array.isArray(prevList)) return list
  if (list.length === 0 && prevList.length === 0) return prevList
  let lookup = prevMap
  if (!lookup) {
    lookup = new Map()
    for (let i = 0; i < prevList.length; i += 1) {
      const entry = prevList[i]
      if (entry && entry.id !== undefined) lookup.set(entry.id, entry)
    }
  }
  let sameOrder = list.length === prevList.length
  const out = []
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]
    const prevItem = item && item.id !== undefined
      ? (lookup instanceof Map ? lookup.get(item.id) : lookup[item.id])
      : undefined
    const shared = prevItem !== undefined && deepEqual(item, prevItem) ? prevItem : item
    out.push(shared)
    if (sameOrder && shared !== prevList[i]) sameOrder = false
  }
  return sameOrder ? prevList : out
}

function shareValue(nextVal, prevVal) {
  if (Object.is(nextVal, prevVal)) return prevVal
  if (prevVal === undefined || prevVal === null || nextVal === null || typeof nextVal !== 'object' || typeof prevVal !== 'object') {
    return nextVal
  }
  if (Array.isArray(nextVal) || Array.isArray(prevVal)) {
    return deepEqual(nextVal, prevVal) ? prevVal : nextVal
  }
  if (!isPlainObject(nextVal) || !isPlainObject(prevVal)) {
    return nextVal
  }
  const keysNext = Object.keys(nextVal)
  const keysPrev = Object.keys(prevVal)
  let same = keysNext.length === keysPrev.length
  const out = {}
  for (let i = 0; i < keysNext.length; i += 1) {
    const key = keysNext[i]
    if (Object.hasOwn(prevVal, key) && deepEqual(nextVal[key], prevVal[key])) {
      out[key] = prevVal[key]
    } else {
      out[key] = nextVal[key]
      same = false
    }
  }
  return same ? prevVal : out
}

export function createSource(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next) {
      let resolved = typeof next === 'function' ? next(value) : next
      if (resolved === value) return
      if (typeof resolved === 'object' && resolved !== null && unsharedRosters.has(resolved) && value && typeof value === 'object' && value.ready === true) {
        resolved = indexRoster(resolved, value)
      }
      if (resolved === value) return
      value = resolved
      for (const listener of [...listeners]) listener()
    },
  }
}

export const EMPTY_ROSTER = { revision: -1, mainBotId: null, mainBotIds: [], bots: [], rooms: [], agents: [], sections: [], exchangeTurns: {}, questions: {}, views: {}, btwCards: {}, sideChats: {}, learning: {}, secrets: [], capabilities: [], capabilityStatuses: {}, phone: null, secretRequests: {}, connectorRequests: {}, mailRequests: {}, models: [], defaultModel: null, modelsKey: null, prefs: {}, byId: {}, roomsById: {}, agentsById: {}, agentOf: {}, ready: false }
// Any Main Bot holds the Main Bot powers; `mainBotId`, the first one, is the sidebar tile.
export const isMainOf = (roster, id) => id !== undefined && (roster.mainBotIds ?? []).includes(id)
export const sectionCollapsed = (section, sectionFolds) => sectionFolds?.[section.id] ?? section.collapsed

const DERIVED_KEYS = new Set(['bots', 'rooms', 'agents', 'sections', 'byId', 'roomsById', 'agentsById', 'agentOf', 'ready'])

// A Bot's chat is a chain of Sessions ("parts"): the Bot id is its first part's id
// and `sessionId` its current one. Every part id finds the Bot; Session state
// (running, unread, turns) is read from the current part, team state from the Bot id.
// When `prev` is supplied (or when passed straight into a roster `createSource`),
// unchanged sub-trees (`bots`, `byId`, `rooms`, `roomsById`, `agents`, `prefs`,
// `exchangeTurns`, individual unchanged entries, etc.) preserve exact object identity
// so unrelated `state.revision` bumps (like section collapse) do not defeat `React.memo`.
// Inputs must be fresh immutable snapshots — never mutate `value` or `prev` in place.
export function indexRoster(value, prev) {
  const hasPrev = prev !== null && prev !== undefined && typeof prev === 'object'
  const bots = hasPrev ? shareListById(value.bots, prev.bots, prev.byId) : (value.bots ?? [])
  const rooms = hasPrev ? shareListById(value.rooms, prev.rooms, prev.roomsById) : (value.rooms ?? [])
  const agents = hasPrev ? shareListById(value.agents, prev.agents, prev.agentsById) : (value.agents ?? [])
  const sections = hasPrev ? shareListById(value.sections, prev.sections) : (value.sections ?? [])

  let byId = {}
  for (const bot of bots) {
    // Background tasks map back to their Bot so when a busy foreground moves to
    // background, the main view automatically follows the Bot's new foreground sessionId.
    const tasks = (bot.tasks ?? []).flatMap(task => [task.sessionId, ...(task.parts ?? [])])
    for (const id of [...(bot.parts ?? []), ...tasks, bot.sessionId ?? bot.id, bot.id]) byId[id] = bot
  }
  if (hasPrev && prev.byId && sameShallowRecord(byId, prev.byId)) byId = prev.byId

  let roomsById = {}
  // A group's own Session is a chain of parts like a Bot's chat: `room.id` is its
  // first part's id and `sessionId` its current one; every part id finds the room.
  for (const room of rooms) {
    for (const id of [room.id, room.sessionId, ...(room.ownParts ?? [])]) roomsById[id] = room
  }
  if (hasPrev && prev.roomsById && sameShallowRecord(roomsById, prev.roomsById)) roomsById = prev.roomsById

  // The DSH Agent is not a Bot: it indexes by its own id and by each Session it owns.
  let agentsById = {}
  let agentOf = {}
  for (const agent of agents) {
    agentsById[agent.id] = agent
    for (const sessionId of agent.sessions ?? []) agentOf[sessionId] = agent.id
  }
  if (hasPrev && prev.agentsById && sameShallowRecord(agentsById, prev.agentsById)) agentsById = prev.agentsById
  if (hasPrev && prev.agentOf && sameShallowRecord(agentOf, prev.agentOf)) agentOf = prev.agentOf

  const out = {}
  for (const key of Object.keys(value)) {
    if (DERIVED_KEYS.has(key)) continue
    out[key] = hasPrev && Object.hasOwn(prev, key) ? shareValue(value[key], prev[key]) : value[key]
  }
  out.bots = bots
  out.rooms = rooms
  out.agents = agents
  out.sections = sections
  out.byId = byId
  out.roomsById = roomsById
  out.agentsById = agentsById
  out.agentOf = agentOf
  out.ready = true

  if (!hasPrev) unsharedRosters.add(out)
  return out
}

// Whether a main-view Session id belongs to the team's DSH Agent: the conversation
// group then stays withdrawn while the shell keeps the sidebar. Before the roster
// arrives, the ids cached from the last pull answer.
export function isAgentSession(roster, cache, sessionId) {
  if (sessionId === undefined || sessionId === null || sessionId === '') return false
  if (roster.ready) return roster.agentOf[sessionId] !== undefined
  return cache.has(sessionId)
}

// A request can reuse a call id; question and secret ids belong to separate kinds.
export const heldCardKey = (kind, requestId) => JSON.stringify([kind, requestId])

// Per Session, how many mounted cells draw or hold each card; 0 drops the entry.
export function countCards(state, sessionId, callIds, delta) {
  const own = { ...state[sessionId] }
  for (const callId of callIds) {
    const count = (own[callId] ?? 0) + delta
    if (count > 0) own[callId] = count
    else delete own[callId]
  }
  return { ...state, [sessionId]: own }
}
