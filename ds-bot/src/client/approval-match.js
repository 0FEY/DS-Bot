// Matches pending tool approvals to the specific tool call that triggered them,
// so Bot DM and Classic Agent transcripts can draw approval cards inline right
// under their call while ApprovalDock / HeaderPill stay quiet for inline cards.

export const approvalCardKey = id => `approval:${id}`

export function matchCallApprovals(approvals, { sessionId = null, botId = null, callId = null, turn = undefined } = {}) {
  if (!Array.isArray(approvals) || approvals.length === 0 || !callId) return []
  return approvals.filter((entry) => {
    if (!entry || entry.answerable === false || entry.roomId || entry.taskId) return false
    if (entry.callId !== callId) return false
    const belongs = botId
      ? entry.botId === botId
      : Boolean(sessionId && (entry.sessionId === sessionId || entry.ownerSessionId === sessionId) && !entry.botId)
    if (!belongs) return false
    if (typeof entry.callTurn === 'number' && typeof turn === 'number' && entry.callTurn !== turn) return false
    return true
  })
}
