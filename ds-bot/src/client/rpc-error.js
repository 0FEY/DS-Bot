// Structured transport and delivery-phase classification for unary client RPCs.
// Distinguishes failures guaranteed to happen before host acceptance (`not-delivered`)
// from ambiguous mid-flight / response-loss faults (`delivered-unknown`) so callers
// never blindly retry non-idempotent sends and the UI can surface clear recovery actions.

export const DELIVERY_PHASE = Object.freeze({
  NOT_DELIVERED: 'not-delivered',
  DELIVERED_UNKNOWN: 'delivered-unknown',
})

export const TRANSPORT_ERROR_CODES = new Set([
  'NETWORK',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
  'gateway/internal',
  'gateway/timeout',
  'gateway/unavailable',
  'bot/network',
])

export function isTransportFailure(error) {
  return Boolean(error && (error.transport === true || TRANSPORT_ERROR_CODES.has(error.code)))
}

export function deliveryPhaseOf(error) {
  if (error?.phase === DELIVERY_PHASE.NOT_DELIVERED || error?.phase === DELIVERY_PHASE.DELIVERED_UNKNOWN) {
    return error.phase
  }
  if (error?.code === 'bot/unavailable') return DELIVERY_PHASE.DELIVERED_UNKNOWN
  if (isTransportFailure(error)) return DELIVERY_PHASE.DELIVERED_UNKNOWN
  return DELIVERY_PHASE.NOT_DELIVERED
}

export function classifyRpcFailure(error) {
  const code = typeof error?.code === 'string' && error.code !== '' ? error.code : null
  const transport = isTransportFailure(error)
  const phase = deliveryPhaseOf(error)
  return { code, transport, phase }
}
