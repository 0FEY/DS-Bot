import { hostText, t } from './i18n.js'
import { markNoted, noteClientError } from './diagnostics.js'
import { DELIVERY_PHASE } from './rpc-error.js'

const ROUTE = 'api/bot'
// Refusals carry a message meant for the user, who sees it where they acted.
const REFUSALS = new Set(['bot/refused', 'bot/invalid', 'bot/read-only', 'bot/not-found', 'bot/stale', 'bot/browser-off'])
const TRANSPORT_HTTP_STATUSES = new Set([502, 503, 504])
const GATEWAY_TRANSPORT_CODES = new Set(['gateway/internal', 'gateway/timeout', 'gateway/unavailable'])

export const call = async (endpoint, payload, signal) => {
  let response
  try {
    // Document-relative so the Web UI keeps working under a mounted base path.
    response = await fetch(ROUTE, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload: payload ?? null }),
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    // Only an explicitly offline browser proves the request never left the page; an online
    // fetch throw (e.g. host restart or socket reset) leaves delivery unconfirmed.
    const phase = typeof navigator !== 'undefined' && navigator.onLine === false
      ? DELIVERY_PHASE.NOT_DELIVERED
      : DELIVERY_PHASE.DELIVERED_UNKNOWN
    noteClientError(endpoint, Object.assign(new Error(`network error: ${error?.message ?? error}`), { code: 'NETWORK', transport: true, phase }))
    // The browser's own text ("Failed to fetch", "Load failed") does not say what failed.
    throw markNoted(Object.assign(new Error(t('Could not reach DSH. Check that it is still running.')), { code: 'NETWORK', transport: true, phase, cause: error }))
  }
  if (!response.ok) {
    const transport = TRANSPORT_HTTP_STATUSES.has(response.status)
    const phase = transport ? DELIVERY_PHASE.DELIVERED_UNKNOWN : DELIVERY_PHASE.NOT_DELIVERED
    const error = Object.assign(new Error(hostText(`HTTP ${response.status}`)), {
      code: `HTTP_${response.status}`,
      status: response.status,
      transport,
      phase,
    })
    noteClientError(endpoint, error)
    throw error
  }
  let result
  try {
    result = await response.json()
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    const phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
    noteClientError(endpoint, Object.assign(new Error(`invalid response: ${error?.message ?? error}`), { code: 'NETWORK', transport: true, phase }))
    throw markNoted(Object.assign(new Error(t('Lost connection while waiting for a response.')), { code: 'NETWORK', transport: true, phase, cause: error }))
  }
  if (result === null || typeof result !== 'object') {
    const phase = DELIVERY_PHASE.DELIVERED_UNKNOWN
    const error = Object.assign(new Error(t('Lost connection while waiting for a response.')), { code: 'NETWORK', transport: true, phase })
    noteClientError(endpoint, error)
    throw markNoted(error)
  }
  if (!result.ok) {
    const code = result.error?.code ?? 'bot/error'
    const message = hostText(result.error?.message ?? 'Request failed')
    const transport = GATEWAY_TRANSPORT_CODES.has(code)
    const phase = code === 'bot/unavailable' || transport
      ? DELIVERY_PHASE.DELIVERED_UNKNOWN
      : (REFUSALS.has(code) ? DELIVERY_PHASE.NOT_DELIVERED : undefined)
    const error = Object.assign(
      new Error(code === 'bot/internal' ? `${message} ${t('Settings → Feedback has the details.')}` : message),
      {
        code,
        ...(transport ? { transport: true } : {}),
        ...(phase !== undefined ? { phase } : {}),
        ...(result.error?.details !== undefined ? { details: result.error.details } : {}),
      },
    )
    if (!REFUSALS.has(code)) {
      noteClientError(endpoint, Object.assign(new Error(result.error?.message ?? 'Request failed'), { code }))
      markNoted(error)
    }
    throw error
  }
  return result.value
}
