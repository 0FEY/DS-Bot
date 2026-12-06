// Which pending tool approval a tool call in a transcript is waiting on. The chat
// (ds-bot cells and the app's tool card), the composer dock and the island all use
// this one rule, so the same approval is drawn in exactly one place: matched by call
// id (and its turn, when both sides know it) within the viewed Session or the Session that owns it; group and
// background-task approvals stay in the island and the task deck.
export function approvalMatchesCall(entry, sessionId, callIds, turn) {
  return Boolean(entry
    && typeof entry.callId === 'string'
    // Call ids can repeat across turns; a known turn must be the call's own.
    && !(Number.isInteger(entry.callTurn) && Number.isInteger(turn) && entry.callTurn !== turn)
    && (typeof callIds === 'string' ? entry.callId === callIds : callIds.has(entry.callId))
    && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId)
    && !entry.taskId
    && !entry.roomId
    && entry.answerable !== false)
}

// Whether a chat draws this approval inline: `cards` is the per-Session map of
// calls the transcript draws, keyed by the approval's own Session or its owner's.
export function approvalDrawnInline(entry, cards) {
  if (!entry || typeof entry.callId !== 'string' || entry.taskId || !cards) return false
  return (cards[entry.sessionId]?.[entry.callId] ?? 0) > 0
    || (entry.ownerSessionId !== undefined && (cards[entry.ownerSessionId]?.[entry.callId] ?? 0) > 0)
}
