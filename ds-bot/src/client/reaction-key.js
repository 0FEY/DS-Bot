// Canonical reaction keys and idempotent legacy-key migration shared across
// plugin mode (AssistantCell, TriggerCell, GroupReplies), desktop live views
// (AssistantRow), and earlier-part history (ChatRows / EarlierParts).
//
// Canonical keys are anchored to the immutable owning part `sessionId` plus
// the durable message identifier (`seq` for Bot DM replies; `messageId`,
// `callId:index`, or `seq` for group messages), so reactions survive segment
// rollovers, reloads, and switching between plugin mode and the desktop app.

// Matches DSH's `conversationContextKey('assistant-step', `${turn}:${step}`)`
// from `@deepseek-ai/dsh-client-ui-conversation` (`${kind.length}:${kind}${id}`).
export function assistantStepContextKey(turn, step) {
  if (!Number.isInteger(turn) || !Number.isInteger(step)) return undefined
  const kind = 'assistant-step'
  return `${kind.length}:${kind}${turn}:${step}`
}

// Chronological segment IDs after `partSessionId` for a Bot or group chat.
// Recovers pre-migration reactions that old `ChatRows` saved under whichever
// later part `sessionId` was active when the user reacted (across 1, 2, or N
// rollovers). Boundary: if an intermediate segment ID was permanently dropped
// from `bot.parts` / `room.ownParts`, legacy keys stored under that vanished
// segment ID cannot be inferred.
export function laterPartIdsOf(roster, partSessionId, activeSessionId, { room = false } = {}) {
  if (typeof partSessionId !== 'string' || partSessionId === '') return []
  const entry = room
    ? (roster?.roomsById?.[partSessionId] ?? roster?.roomsById?.[activeSessionId])
    : (roster?.byId?.[partSessionId] ?? roster?.byId?.[activeSessionId])
  const raw = room
    ? [...(entry?.ownParts ?? []), entry?.sessionId, activeSessionId]
    : [...(entry?.parts ?? []), entry?.sessionId, activeSessionId]
  const chain = []
  for (const id of raw) {
    if (typeof id === 'string' && id !== '' && !chain.includes(id)) chain.push(id)
  }
  const idx = chain.indexOf(partSessionId)
  if (idx >= 0) return chain.slice(idx + 1)
  return typeof activeSessionId === 'string' && activeSessionId !== '' && activeSessionId !== partSessionId
    ? [activeSessionId]
    : []
}

function uniqueKeys(canonical, candidates) {
  const legacy = []
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate === '' || candidate === canonical || legacy.includes(candidate)) continue
    legacy.push(candidate)
  }
  return legacy.length > 0 ? legacy : undefined
}

export function botReactionIdentity({ partSessionId, sessionId, roster, seq, turn, step, time, nodeKey } = {}) {
  const owner = typeof partSessionId === 'string' && partSessionId !== ''
    ? partSessionId
    : (typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
  if (owner === undefined) return null

  const hasSeq = Number.isInteger(seq)
  const hasTurn = Number.isInteger(turn)
  const hasTime = Number.isFinite(time)
  const key = hasSeq
    ? `${owner}:msg:${seq}`
    : hasTime
      ? `${owner}:${time}`
      : (typeof nodeKey === 'string' && nodeKey !== '' ? `${owner}:${turn ?? ''}:${nodeKey}` : undefined)
  if (key === undefined) return null

  const candidates = []
  // Previous desktop live key (`${partSessionId}:${turn}:${seq}`).
  if (hasSeq && hasTurn) candidates.push(`${owner}:${turn}:${seq}`)
  // Previous plugin live key (`${partSessionId}:${turn}:${node.key}` where node.key is DSH's context key).
  if (typeof nodeKey === 'string' && nodeKey !== '' && turn !== undefined) {
    candidates.push(`${owner}:${turn}:${nodeKey}`)
  }
  const derivedStepKey = assistantStepContextKey(turn, step)
  if (derivedStepKey !== undefined) {
    candidates.push(`${owner}:${turn}:${derivedStepKey}`)
  }
  // Previous `ChatRows` / earlier-part time-based keys across this part and every later rollover.
  if (hasTime) {
    candidates.push(`${owner}:${time}`)
    for (const laterId of laterPartIdsOf(roster, owner, sessionId, { room: false })) {
      candidates.push(`${laterId}:${time}`)
    }
  }

  return { key, legacy: uniqueKeys(key, candidates) }
}

export function postReactionIdentity({ partSessionId, sessionId, roster, seq, callId, index, messageId, time, claimedKeys } = {}) {
  const owner = typeof partSessionId === 'string' && partSessionId !== ''
    ? partSessionId
    : (typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
  if (owner === undefined) return null

  const hasMessageId = typeof messageId === 'string' && messageId !== ''
  const hasCall = typeof callId === 'string' && callId !== '' && Number.isInteger(index)
  const hasSeq = seq !== undefined && seq !== null && seq !== ''
  const hasTime = Number.isFinite(time)
  const key = hasMessageId
    ? `${owner}:post:${messageId}`
    : hasCall
      ? `${owner}:post:${callId}:${index}`
      : hasSeq
        ? `${owner}:post:${seq}`
        : hasTime
          ? `${owner}:post:${time}`
          : undefined
  if (key === undefined) return null

  const candidates = []
  // Same-part pre-migration keys (plugin `GroupReplies`, desktop `room-chat`, standalone post, earlier `parts.js`).
  if (hasCall) {
    candidates.push(`${owner}:${callId}:${index}`)
    candidates.push(`${owner}:post:${callId}:${index}`)
  }
  if (hasSeq) candidates.push(`${owner}:post:${seq}`)
  if (hasTime) candidates.push(`${owner}:post:${time}`)

  // Cross-part pre-migration keys written by old `ChatRows` under the active room `sessionId`.
  // Skip numeric/seq candidates already claimed by a rendered row of that later part so
  // segment-local sequence numbers never steal a newer part's own reaction.
  for (const laterId of laterPartIdsOf(roster, owner, sessionId, { room: true })) {
    if (hasCall) candidates.push(`${laterId}:post:${callId}:${index}`)
    if (hasSeq) {
      const candidate = `${laterId}:post:${seq}`
      if (!claimedKeys?.has(candidate)) candidates.push(candidate)
    }
    if (hasTime) {
      const candidate = `${laterId}:post:${time}`
      if (!claimedKeys?.has(candidate)) candidates.push(candidate)
    }
  }

  return { key, legacy: uniqueKeys(key, candidates) }
}

// Reads bubble reactions for `key`, folding any unmigrated `legacyKeys` without duplicating emojis.
export function readReactionsFor(reactions, key, legacyKeys) {
  if (!reactions || typeof reactions !== 'object' || !key) return null
  const own = reactions[key]
  if (!Array.isArray(legacyKeys) || legacyKeys.length === 0) return own ?? null
  let merged = null
  for (const legacy of legacyKeys) {
    if (!legacy || legacy === key || !Object.hasOwn(reactions, legacy)) continue
    const entry = reactions[legacy]
    if (!entry || typeof entry !== 'object') continue
    if (merged === null) {
      merged = {}
      if (own && typeof own === 'object') {
        for (const [idx, list] of Object.entries(own)) {
          if (Array.isArray(list) && list.length > 0) merged[idx] = [...list]
        }
      }
    }
    for (const [idx, list] of Object.entries(entry)) {
      if (!Array.isArray(list) || list.length === 0) continue
      const target = merged[idx] ?? (merged[idx] = [])
      for (const emoji of list) {
        if (!target.includes(emoji)) target.push(emoji)
      }
    }
  }
  return merged ?? own ?? null
}

// Idempotent migration: folds any present `legacyKeys` into `canonicalKey` and deletes the
// legacy keys. Returns the exact input reference when nothing changed so `sharedMap.update`
// skips writing storage.
export function migrateReactionKeys(reactions, canonicalKey, legacyKeys) {
  if (!reactions || typeof reactions !== 'object' || !canonicalKey || !Array.isArray(legacyKeys) || legacyKeys.length === 0) {
    return reactions
  }
  const present = legacyKeys.filter(legacy => legacy && legacy !== canonicalKey && Object.hasOwn(reactions, legacy))
  if (present.length === 0) return reactions
  const merged = readReactionsFor(reactions, canonicalKey, present)
  const next = { ...reactions }
  for (const legacy of present) delete next[legacy]
  if (merged && Object.keys(merged).length > 0) next[canonicalKey] = merged
  else delete next[canonicalKey]
  return next
}
