// Pure, zero-dependency helpers for recognizing DSH persisted session-log corruption
// errors across host runtime, CLI, and browser UI.

/**
 * Fixed, sanitized error message returned to remote/paired clients and SSE streams
 * so local filesystem paths and shell recovery commands never cross trust boundaries.
 */
export const REMOTE_CORRUPT_SESSION_MESSAGE = 'This conversation log is corrupt and requires offline repair on the computer.'

/**
 * Detect DSH persistence / format corruption errors across live Error instances,
 * serialized RemoteError payloads, and gateway/internal error objects.
 */
export function isCorruptSessionError(error) {
  if (error === undefined || error === null) return false
  if (error.name === 'SessionPersistenceCorruptionError' || error.name === 'SessionFormatError') return true
  if (error.code === 'session/log_unreadable' || error.code === 'bot/session-corrupt') return true
  const message = String(error?.message ?? error)
  return /\bis corrupt\b|\bcorrupt session log\b|\bcorrupt Zstandard session log\b|\bSessionFormatError\b|\btool\/result is outside an open turn\b|\btool\/result does not match an open turn and step\b|\bleaves unresolved tool call\b|\bhas seq gap\b/i.test(message)
}

/**
 * Extract the `(raw log: <path>)` annotation DSH includes on persistence corruption errors.
 */
export function extractRawLogPath(error) {
  const message = String(error?.message ?? error ?? '')
  const match = /\(raw log:\s*([^)\r\n]+)\)/.exec(message)
  const path = match?.[1]?.trim()
  return path && path.length > 0 ? path : undefined
}
