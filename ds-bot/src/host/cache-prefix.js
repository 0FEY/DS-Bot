// Prompt-cache prefix reuse markers, warm-cache heuristics, cache-aware pruning
// and tail calibration, and session-scoped system-prompt pinning.
const prefixReusableCompactions = new WeakSet()

// A prefix used within the last 5 minutes counts as warm on every route. Past
// that, routes differ by orders of magnitude (some gateways drop a prefix after
// 5 minutes, DeepSeek keeps it for hours), so a session only counts as cold once
// its route's recent evidence shows prefixes expiring after a gap that long.
// Treating a warm prefix as cold would make cold-wakeup cleanup bust a cache that
// still hits; treating a cold one as warm only skips that cleanup.
export const DEFAULT_WARM_CACHE_WINDOW_MS = 5 * 60_000
export const DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS = 8_000
export const DEFAULT_PRUNE_MIN_SAVINGS_RATIO = 0.75
export const DEFAULT_PRUNE_MIN_HEADROOM_RATIO = 0.15
export const DEFAULT_PRUNE_MAX_HEADROOM_TOKENS = 24_000
export const DEFAULT_MIN_RETAIN_TOKENS = 2_000
export const DEFAULT_TRANSIENT_ABSENCE_STEPS = 2

const USAGE_SCAN_LIMIT = 400
const MIN_CALIBRATION_REAL_DELTA = 12_000
const MIN_CALIBRATION_HEURISTIC_DELTA = 4_000

// Retention evidence: a request that read at least half of the previous prompt from
// cache shows the prefix survived the gap; one that read under a tenth of it with no
// history or header change in between shows the prefix expired.
const RETENTION_SURVIVED_RATIO = 0.5
const RETENTION_EXPIRED_RATIO = 0.1
const RETENTION_MIN_EXPIRIES = 2
const RETENTION_FIRST_SCAN_LIMIT = 2_000
const RETENTION_ROUTES_MAX = 256
const RETENTION_SAMPLES_MAX = 32

export function markPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.add(options)
  return options
}

export function unmarkPrefixReusableCompaction(options) {
  if (options !== null && typeof options === 'object') prefixReusableCompactions.delete(options)
}

export function isPrefixReusableCompaction(options) {
  return options !== null && typeof options === 'object' && prefixReusableCompactions.has(options)
}

export function carryPrefixReusableCompaction(from, to) {
  if (isPrefixReusableCompaction(from) && to !== null && typeof to === 'object') {
    prefixReusableCompactions.add(to)
  }
  return to
}

const nonNegativeInt = value => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

// Prompt usage of one assistant/message, or undefined when it carries none.
function promptUsageOf(event) {
  const usage = event?.data?.usage
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
  const inputTokens = nonNegativeInt(usage.inputTokens)
  const cacheReadTokens = nonNegativeInt(usage.cacheReadTokens)
  const cacheWriteTokens = nonNegativeInt(usage.cacheWriteTokens)
  const outputTokens = nonNegativeInt(usage.outputTokens)
  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens
  if (promptTokens <= 0) return undefined
  return { inputTokens, cacheReadTokens, cacheWriteTokens, promptTokens, outputTokens }
}

// The provider and model that answered an assistant/message (DSH records both on
// the message source). Prefix retention is a property of this route; an answer
// without one has no route and yields no evidence.
function routeOf(event) {
  const source = event?.data?.message?.source
  const provider = typeof source?.provider === 'string' ? source.provider : ''
  const model = typeof source?.model === 'string' ? source.model : ''
  return provider === '' || model === '' ? undefined : `${provider}\n${model}`
}

// Reads the latest assistant/message with provider usage metadata from a Session.
export function lastSessionUsage(session) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq) || session.seq <= 0) return undefined
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  const floor = Math.max(baseSeq, session.seq - USAGE_SCAN_LIMIT)
  for (let seq = session.seq - 1; seq >= floor; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const usage = promptUsageOf(event)
    if (usage === undefined) continue
    return {
      seq,
      time: Number.isFinite(event.time) ? event.time : undefined,
      route: routeOf(event),
      ...usage,
    }
  }
  return undefined
}

// Per route, the most recent long-gap samples (gap at least the warm floor):
// whether the prefix was still read from cache after that gap. Retention is
// monotone (alive after a long gap means alive after a shorter one, dead after a
// short gap means dead after a longer one), so an expiry with a later survival at
// an equal or longer gap is noise (e.g. a replica miss), and a survival with a
// later expiry at an equal or shorter gap is outdated (the route's policy changed).
const retentionByRoute = new Map()
const retentionScans = new WeakMap()

function recordRetention(route, sample) {
  let samples = retentionByRoute.get(route)
  if (samples === undefined) {
    if (retentionByRoute.size >= RETENTION_ROUTES_MAX) retentionByRoute.delete(retentionByRoute.keys().next().value)
    samples = []
    retentionByRoute.set(route, samples)
  }
  // One physical observation is counted once: a reloaded Session re-reads its log,
  // and a fork copies its parent's events (same times) into another Session.
  if (samples.some(existing => existing.at === sample.at && existing.gap === sample.gap)) return
  samples.push(sample)
  samples.sort((a, b) => a.at - b.at)
  if (samples.length > RETENTION_SAMPLES_MAX) samples.splice(0, samples.length - RETENTION_SAMPLES_MAX)
}

// True when the route's recent evidence says a prefix is gone after `elapsed`:
// at least two uncontradicted expiries at or below it, outnumbering uncontradicted
// survivals at or above it.
function routeDropsPrefixAfter(route, elapsed) {
  const samples = retentionByRoute.get(route)
  if (samples === undefined) return false
  let dead = 0
  let alive = 0
  for (const sample of samples) {
    if (sample.survived) {
      if (sample.gap < elapsed) continue
      if (samples.some(other => !other.survived && other.at > sample.at && other.gap <= sample.gap)) continue
      alive += 1
    } else {
      if (sample.gap > elapsed) continue
      if (samples.some(other => other.survived && other.at > sample.at && other.gap >= sample.gap)) continue
      dead += 1
    }
  }
  return dead >= RETENTION_MIN_EXPIRIES && dead > alive
}

// Request headers are compared by content: a header that differs from the previous
// one (new tools, model, or parameters) can bust the prefix on its own.
function headerKeyOf(event) {
  const header = event?.data?.header
  if (header === undefined) return undefined
  try {
    return JSON.stringify(header)
  } catch {
    return undefined
  }
}

const startsHeaderSeries = event => event.data?.reason === 'initial' || event.data?.reason === 'series' || event.data?.startsSeries === true

const hasToolUpdate = event => event.type === 'developer/message'
  && Array.isArray(event.data?.message?.content)
  && event.data.message.content.some(block => block?.type === 'tool-addition' || block?.type === 'tool-removal')

// Header state a scan starts from when its window cuts into an existing log: the
// latest request/header before the window, and whether its declaration series may
// already carry tool updates (a new series then re-renders the tools).
function headerBefore(session, from, floor) {
  let seriesUpdates = false
  for (let seq = from - 1; seq >= floor; seq -= 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      event = undefined
    }
    if (hasToolUpdate(event)) seriesUpdates = true
    if (event?.type !== 'request/header') continue
    return { header: headerKeyOf(event), seriesUpdates: seriesUpdates || !startsHeaderSeries(event) }
  }
  return { header: undefined, seriesUpdates: true }
}

// Events that change the prompt prefix between two answers. A `system/message`
// appended at the tail (in-history routes) keeps the prefix; one that replaces
// node 0 is caught by its surfaceOp.
function changesPrefix(event) {
  if (event.type === 'compaction/prune' || event.type === 'compaction/summary' || event.type === 'image/offload') return true
  if (event.type === 'request/context' || event.type === 'model/selection') return true
  const op = event.surfaceOp?.op
  return op === 'replace' || op === 'remove'
}

// Reads retention evidence from a Session's log once per event. For each pair of
// consecutive same-route answers the gap runs from the earlier answer to the
// `step/start` of the step whose request produced the later one (events written
// while that request streams, such as inbox splices or job notices, do not count).
// A retried or failed request, or a fork, breaks the chain: the request that
// failed may have refreshed the cache, and a fork runs under its own cache key.
// A pair can only show an expiry when nothing between them changed the prefix.
function ingestRetention(session, { warmWindowMs, minPromptTokens }) {
  if (typeof session?.eventAt !== 'function' || !Number.isInteger(session.seq)) return
  const baseSeq = Number.isInteger(session.baseSeq) && session.baseSeq >= 0 ? session.baseSeq : 0
  let state = retentionScans.get(session)
  if (state === undefined || state.next < baseSeq || state.next > session.seq) {
    const next = Math.max(baseSeq, session.seq - RETENTION_FIRST_SCAN_LIMIT)
    const { header, seriesUpdates } = next > baseSeq
      ? headerBefore(session, next, Math.max(baseSeq, next - RETENTION_FIRST_SCAN_LIMIT))
      : { header: undefined, seriesUpdates: false }
    state = { next, prev: undefined, stepStart: undefined, stepAnswered: false, changed: false, header, seriesUpdates }
    retentionScans.set(session, state)
  }
  for (let seq = state.next; seq < session.seq; seq += 1) {
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      event = undefined
    }
    if (event === undefined || event === null) continue
    switch (event.type) {
      case 'assistant/message': {
        const usage = promptUsageOf(event)
        const route = routeOf(event)
        const prev = state.prev
        if (
          usage !== undefined
          && route !== undefined
          && prev?.route === route
          && prev.promptTokens >= minPromptTokens
          && Number.isFinite(state.stepStart)
        ) {
          const gap = state.stepStart - prev.time
          if (gap >= warmWindowMs) {
            const at = Number.isFinite(event.time) ? event.time : state.stepStart
            if (usage.cacheReadTokens >= prev.promptTokens * RETENTION_SURVIVED_RATIO) {
              recordRetention(route, { at, gap, survived: true })
            } else if (!state.changed && usage.cacheReadTokens < prev.promptTokens * RETENTION_EXPIRED_RATIO) {
              recordRetention(route, { at, gap, survived: false })
            }
          }
        }
        state.prev = usage !== undefined && route !== undefined && Number.isFinite(event.time)
          ? { route, time: event.time, promptTokens: usage.promptTokens }
          : undefined
        state.stepStart = undefined
        state.stepAnswered = true
        state.changed = false
        break
      }
      case 'step/start':
        state.stepStart = Number.isFinite(event.time) ? event.time : undefined
        state.stepAnswered = false
        break
      case 'step/end':
        // A step that ended without an answer sent a request that failed.
        if (!state.stepAnswered) state.prev = undefined
        break
      case 'assistant/attempt':
      case 'llm/retry':
      case 'llm/retry-started':
        state.prev = undefined
        break
      case 'session/end-seed':
        // A fork's first request runs under its own cache key: never pair across it.
        if (event.data?.inherited === true) state.prev = undefined
        break
      case 'request/header': {
        const key = headerKeyOf(event)
        const comparable = key !== undefined && state.header !== undefined
        if (comparable ? key !== state.header : event.data?.reason !== 'initial') state.changed = true
        if (startsHeaderSeries(event)) {
          // A new declaration series renders every active tool up front instead of
          // the earlier series' baseline plus updates.
          if (state.seriesUpdates) state.changed = true
          state.seriesUpdates = false
        }
        if (key !== undefined) state.header = key
        break
      }
      default:
        if (hasToolUpdate(event)) {
          state.seriesUpdates = true
          state.changed = true
        } else if (changesPrefix(event)) {
          state.changed = true
        }
    }
  }
  state.next = session.seq
}

// True when the session's last provider response had a substantial prompt prefix
// that is likely still resident in the provider's KV cache: always within the warm
// floor, and past it unless the route's recent evidence says prefixes are gone
// after a gap this long (see routeDropsPrefixAfter).
export function isSessionPrefixWarm(session, {
  now = Date.now(),
  warmWindowMs = DEFAULT_WARM_CACHE_WINDOW_MS,
  minPromptTokens = DEFAULT_WARM_CACHE_MIN_PROMPT_TOKENS,
} = {}) {
  const latest = lastSessionUsage(session)
  if (latest === undefined || latest.time === undefined) return false
  if (latest.promptTokens < minPromptTokens) return false
  const elapsed = now - latest.time
  if (elapsed < 0) return false
  if (elapsed < warmWindowMs) return true
  if (latest.route === undefined) return true
  ingestRetention(session, { warmWindowMs, minPromptTokens })
  return !routeDropsPrefixAfter(latest.route, elapsed)
}

// Read-only dry-run measuring both reclaimed tokens and the cached suffix that
// mutating the earliest prunable tool/result would invalidate.
export function assessPruneCacheImpact(session, pruner, { beforeSeq, meter, fallbackMessageTokens } = {}) {
  if (typeof pruner?.pruneContent !== 'function' || typeof session?.eventAt !== 'function') return undefined
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes)) return undefined
  const priceOf = (message) => {
    if (typeof meter?.estimateMessage === 'function') {
      try {
        const value = meter.estimateMessage(message)
        if (Number.isFinite(value) && value >= 0) return value
      } catch {}
    }
    return typeof fallbackMessageTokens === 'function' ? fallbackMessageTokens(message) : 0
  }
  let count = 0
  let saved = 0
  let suffixTotal = 0
  let firstPrunedIndex = -1
  for (let index = 0; index < nodes.length; index += 1) {
    const seq = nodes[index]
    const event = session.eventAt(seq)
    if (event === undefined || event === null) continue
    let message
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.type === 'user/message' ? event.data : event.data?.message)
    } catch {
      continue
    }
    if (message === undefined || message === null) continue
    const before = priceOf(message)
    let nodeSaved = 0
    if (event.type === 'tool/result' && (beforeSeq === undefined || seq < beforeSeq) && Array.isArray(message.content)) {
      const pruned = pruner.pruneContent(message.content)
      if (pruned !== null) {
        const after = priceOf({ ...message, content: pruned })
        nodeSaved = Math.max(0, before - after)
        count += 1
        saved += nodeSaved
        if (firstPrunedIndex === -1) firstPrunedIndex = index
      }
    }
    if (firstPrunedIndex !== -1) suffixTotal += before
  }
  const invalidatedSuffix = firstPrunedIndex === -1 ? 0 : Math.max(0, suffixTotal - saved)
  return { count, saved, invalidatedSuffix, firstPrunedIndex }
}

// Decides whether model-free tool-result pruning is net-positive for prompt cache.
// On cold caches pruning has zero invalidation penalty and directly shrinks the
// cold reload; on warm caches it only runs when savings justify invalidating the
// trailing suffix and buy substantial headroom below `target`.
export function shouldPruneForCache({
  warm,
  tokens,
  target,
  usable,
  saved,
  invalidatedSuffix,
  count,
  minSavingsRatio = DEFAULT_PRUNE_MIN_SAVINGS_RATIO,
  minHeadroomRatio = DEFAULT_PRUNE_MIN_HEADROOM_RATIO,
  maxHeadroomTokens = DEFAULT_PRUNE_MAX_HEADROOM_TOKENS,
} = {}) {
  if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(saved) || saved <= 0) return false
  if (!warm) return true
  const suffix = Number.isFinite(invalidatedSuffix) && invalidatedSuffix > 0 ? invalidatedSuffix : 0
  if (saved < suffix * minSavingsRatio) return false
  if (Number.isFinite(target) && Number.isFinite(tokens) && Number.isFinite(usable) && usable > 0) {
    const minHeadroom = Math.min(Math.floor(usable * minHeadroomRatio), maxHeadroomTokens)
    const clearsTarget = tokens - saved < target
    const buysRoom = saved >= minHeadroom || tokens - saved <= target - minHeadroom
    if (!clearsTarget || !buysRoom) return false
  }
  return true
}

// Real DSH session event types and surfaceOp markers that mutate history or
// shift fixed request overhead between two usage snapshots.
const HISTORY_MUTATION_EVENTS = new Set([
  'compaction/prune',
  'compaction/summary',
  'image/offload',
  'system/message',
])

function isHistoryMutationEvent(event) {
  if (event === undefined || event === null) return false
  if (HISTORY_MUTATION_EVENTS.has(event.type)) return true
  const op = event.surfaceOp?.op
  return op === 'replace' || op === 'remove'
}

function isCalibrationBoundaryEvent(event) {
  return isHistoryMutationEvent(event) || event?.type === 'request/header' || event?.type === 'model/selection'
}

// Measures heuristic-vs-provider tokenizer density using the delta between two
// comparable assistant usage records on the current surface (with no intervening
// model/tool header shift or history rewrite, and no post-usage history mutation)
// so fixed system+tools overhead cancels out cleanly.
function measureDensityScale(session, { meter, fallbackMessageTokens } = {}) {
  if (typeof session?.eventAt !== 'function') return 1
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length < 2) return 1
  const usagePromptOf = (event) => {
    if (event?.type !== 'assistant/message') return undefined
    const usage = event.data?.usage
    if (usage === undefined || usage === null || typeof usage !== 'object') return undefined
    const total = nonNegativeInt(usage.inputTokens) + nonNegativeInt(usage.cacheReadTokens) + nonNegativeInt(usage.cacheWriteTokens)
    return total > 0 ? total : undefined
  }
  let lastIndex = -1
  let lastPrompt = 0
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const promptTokens = usagePromptOf(session.eventAt(nodes[index]))
    if (promptTokens !== undefined) {
      lastIndex = index
      lastPrompt = promptTokens
      break
    }
  }
  if (lastIndex <= 0) return 1
  const lastSeq = nodes[lastIndex]
  const earliestSeq = nodes[0]
  if (Number.isInteger(lastSeq)) {
    // Reject calibration if a history rewrite (e.g. compaction/prune, compaction/summary,
    // image/offload, or surfaceOp replace) occurred AFTER the latest usage record:
    // the current surface messages no longer match what `lastPrompt` measured.
    const upperSeq = Number.isInteger(session.seq) && session.seq > lastSeq ? session.seq - 1 : lastSeq
    for (let seq = upperSeq; seq > lastSeq; seq -= 1) {
      if (isHistoryMutationEvent(session.eventAt(seq))) return 1
    }
  }
  let minComparableSeq = earliestSeq
  if (Number.isInteger(lastSeq) && Number.isInteger(earliestSeq)) {
    for (let seq = lastSeq - 1; seq > earliestSeq; seq -= 1) {
      if (isCalibrationBoundaryEvent(session.eventAt(seq))) {
        minComparableSeq = seq + 1
        break
      }
    }
  }
  let firstIndex = -1
  let firstPrompt = 0
  for (let index = 0; index < lastIndex; index += 1) {
    if (Number.isInteger(minComparableSeq) && nodes[index] < minComparableSeq) continue
    const promptTokens = usagePromptOf(session.eventAt(nodes[index]))
    if (promptTokens !== undefined) {
      firstIndex = index
      firstPrompt = promptTokens
      break
    }
  }
  if (firstIndex === -1 || lastIndex <= firstIndex) return 1
  const deltaReal = lastPrompt - firstPrompt
  if (deltaReal < MIN_CALIBRATION_REAL_DELTA) return 1
  const priceOf = (message) => {
    if (typeof meter?.estimateMessage === 'function') {
      try {
        const value = meter.estimateMessage(message)
        if (Number.isFinite(value) && value >= 0) return value
      } catch {}
    }
    return typeof fallbackMessageTokens === 'function' ? fallbackMessageTokens(message) : 0
  }
  let deltaHeuristic = 0
  for (let index = firstIndex; index < lastIndex; index += 1) {
    const event = session.eventAt(nodes[index])
    if (event === undefined || event === null) continue
    let message
    try {
      message = typeof session.deriveEventMessage === 'function'
        ? session.deriveEventMessage(event)
        : (event.type === 'user/message' ? event.data : event.data?.message)
    } catch {
      continue
    }
    if (message !== undefined && message !== null) deltaHeuristic += priceOf(message)
  }
  if (deltaHeuristic < MIN_CALIBRATION_HEURISTIC_DELTA || deltaReal <= deltaHeuristic * 1.1) return 1
  return Math.max(0.4, Math.min(1, deltaHeuristic / deltaReal))
}

// Verbatim-tail retention budget for mid-turn compaction: ~16% of the usable window,
// capped below the check line, so the recent tail scales with the model's window.
// The budget is in provider tokens; dense CJK/JSON content that the local meter
// undercounts is converted via usage deltas so the real tail matches it (actual
// retention may exceed it slightly when preserving an atomic tool-call/result pair).
export function calibratedRetainTokens({
  usable,
  check,
  session,
  meter,
  fallbackMessageTokens,
  maxRetainTokens = Infinity,
  minRetainTokens = DEFAULT_MIN_RETAIN_TOKENS,
} = {}) {
  const budgets = [maxRetainTokens]
  if (Number.isFinite(usable) && usable > 0) budgets.push(Math.floor(usable * 0.16))
  if (Number.isFinite(check) && check > 0) budgets.push(Math.floor(check * 0.35))
  const targetReal = Math.min(...budgets)
  if (!Number.isFinite(targetReal) || targetReal <= 0) return 0
  const scale = measureDensityScale(session, { meter, fallbackMessageTokens })
  if (scale < 1) {
    return Math.max(Math.min(minRetainTokens, targetReal), Math.floor(targetReal * scale))
  }
  return targetReal
}

// Strict allowlist of external volatile prompt-section namespaces (MCP server
// instructions, MCP resource listings, and third-party/browser plugin rules).
// Every DSH / DS Bot core, security, plan-mode (`plan:policy`), team (`team:policy`),
// computer-use (`computer-use:*`), tool, and future harness section is core-mutable
// by default and passes straight through to DSH's system-prompt assembly unchanged
// (where DSH places it according to the route's placement policy, e.g. appending
// updated system messages on `in-history` routes).
const VOLATILE_PINNABLE_SECTIONS = new Set([
  'mcp-resource-servers',
])

const VOLATILE_PINNABLE_PREFIXES = [
  'mcp:',
  'plugin:',
  'ds-bot-browser-slot:',
]

export function isCoreMutablePromptSection(name) {
  if (typeof name !== 'string' || name === '') return true
  if (VOLATILE_PINNABLE_SECTIONS.has(name)) return false
  return !VOLATILE_PINNABLE_PREFIXES.some(prefix => name.startsWith(prefix))
}

// Only literal sections (either interpolate: false, or containing no `{{` template
// directives) are safe to pin and re-insert across plugin reloads without risking
// `unknown prompt variable` errors when a plugin unregisters its variables.
function isPinnablePromptSection(section) {
  if (!section || typeof section.name !== 'string' || isCoreMutablePromptSection(section.name)) return false
  if (section.interpolate === false) return true
  return !String(section.text ?? '').includes('{{')
}

function hasCommittedSystemHead(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.eventAt !== 'function') return false
  try {
    return session.eventAt(nodes[0])?.type === 'system/message'
  } catch {
    return false
  }
}

// Pins literal non-core system prompt sections (e.g. plugin browser rules and
// static MCP instruction blocks) for the duration of a Session's context epoch
// once surface node 0 is committed. Core/security sections, templated sections
// containing `{{...}}` variables, and explicit empty-text clears always reach
// node 0 directly.
export function createSystemPromptPinner({
  getEpoch = () => 0,
  maxTransientAbsenceSteps = DEFAULT_TRANSIENT_ABSENCE_STEPS,
  now = () => Date.now(),
} = {}) {
  const pinnedBySession = new Map()

  const captureBaseline = (epoch, assembled) => {
    const sections = Array.isArray(assembled.sections) ? assembled.sections : []
    const baselineOrder = []
    const volatileOrder = []
    const volatileSections = new Map()
    let personaPrefix = ''
    for (let index = 0; index < sections.length; index += 1) {
      const section = sections[index]
      if (!section || typeof section.name !== 'string') continue
      baselineOrder.push(section.name)
      if (section.name === 'deployment:persona-prefix') personaPrefix = String(section.text ?? '')
      if (!isPinnablePromptSection(section)) continue
      // Stored copy is guaranteed literal (interpolate: false or contains no `{{`),
      // so marking interpolate: false makes later re-insertion crash-proof.
      const copy = { ...section, interpolate: false }
      volatileOrder.push({ name: section.name, baselineIndex: baselineOrder.length - 1 })
      volatileSections.set(section.name, copy)
    }
    return { epoch, personaPrefix, baselineOrder, volatileOrder, volatileSections, missedCounts: new Map() }
  }

  const deferredContextFor = (section, text) => ({
    name: `deferred-section:${section.name}`,
    text,
    ...(section.interpolate === false ? { interpolate: false } : {}),
  })

  function stabilize(agent, sessionId, assembled) {
    if (typeof sessionId !== 'string' || sessionId === '' || assembled === undefined || assembled === null) return assembled
    if (!Array.isArray(assembled.sections)) return assembled
    const session = agent?.session
    const epoch = getEpoch(sessionId) ?? 0
    const committed = hasCommittedSystemHead(session)
    const personaPrefix = String(assembled.sections.find(s => s?.name === 'deployment:persona-prefix')?.text ?? '')
    const existing = pinnedBySession.get(sessionId)

    // Establish or reset baseline before node 0 is committed, across compaction/switch
    // epochs, or when the routed model persona changes (which starts a new cache prefix).
    if (
      existing === undefined
      || !committed
      || existing.epoch !== epoch
      || existing.personaPrefix !== personaPrefix
    ) {
      pinnedBySession.set(sessionId, captureBaseline(epoch, assembled))
      return assembled
    }

    let sectionsChanged = false
    const deferredContexts = []
    const seenVolatile = new Set()
    const nextSections = []

    for (const section of assembled.sections) {
      if (!section || typeof section.name !== 'string') {
        nextSections.push(section)
        continue
      }
      const name = section.name
      if (!isPinnablePromptSection(section)) {
        // Core/security sections or newly templated sections pass through directly;
        // retire any stale pinned entry under the same name so it is never re-inserted.
        seenVolatile.add(name)
        existing.volatileSections.delete(name)
        existing.missedCounts.delete(name)
        nextSections.push(section)
        continue
      }
      seenVolatile.add(name)
      existing.missedCounts.delete(name)
      const currentText = String(section.text ?? '')
      const baseline = existing.volatileSections.get(name)
      if (baseline === undefined) {
        // Brand-new literal volatile section appearing mid-session: keep it out of node 0
        // and deliver its non-empty text via trailing runtime-context.
        sectionsChanged = true
        if (currentText.trim() !== '') {
          deferredContexts.push(deferredContextFor(section, currentText))
        }
        continue
      }
      const baseText = String(baseline.text ?? '')
      if (currentText === baseText) {
        nextSections.push(section)
        continue
      }
      // Explicit clear (owner remained mounted and returned empty text, e.g. feature
      // disabled): never preserve stale non-empty prose in node 0.
      if (currentText.trim() === '' && baseText.trim() !== '') {
        existing.volatileSections.delete(name)
        existing.missedCounts.delete(name)
        nextSections.push(section)
        continue
      }
      // Literal volatile section mutated mid-session (e.g. lazy plugin rule activation):
      // preserve node-0 text byte-for-byte and route non-empty updates to contexts.
      sectionsChanged = true
      nextSections.push(baseline)
      if (currentText.trim() !== '') {
        deferredContexts.push(deferredContextFor(section, currentText))
      }
    }

    // Re-insert baseline literal sections that transiently vanished mid-session
    // (e.g. brief MCP reconnect), preserving exact baseline relative order.
    // Permanent removals (absent past the grace window, or once the KV prefix is
    // already cold) are retired from baseline so deleted connectors/plugins never
    // haunt the rest of the epoch.
    const hasUsage = lastSessionUsage(session) !== undefined
    const warm = !hasUsage || isSessionPrefixWarm(session, { now: now() })
    for (const entry of existing.volatileOrder) {
      const { name, baselineIndex } = entry
      if (seenVolatile.has(name)) continue
      const baseline = existing.volatileSections.get(name)
      if (baseline === undefined || String(baseline.text ?? '').trim() === '') continue
      const misses = (existing.missedCounts.get(name) ?? 0) + 1
      if (!warm || misses > maxTransientAbsenceSteps) {
        existing.volatileSections.delete(name)
        existing.missedCounts.delete(name)
        continue
      }
      existing.missedCounts.set(name, misses)
      sectionsChanged = true
      let anchor = -1
      for (let prevIdx = baselineIndex - 1; prevIdx >= 0; prevIdx -= 1) {
        const prevName = existing.baselineOrder[prevIdx]
        const found = nextSections.findIndex(s => s?.name === prevName)
        if (found >= 0) {
          anchor = found
          break
        }
      }
      if (anchor >= 0) nextSections.splice(anchor + 1, 0, baseline)
      else nextSections.unshift(baseline)
    }

    if (!sectionsChanged && deferredContexts.length === 0) return assembled
    const baseContexts = Array.isArray(assembled.contexts) ? assembled.contexts : []
    const existingNames = new Set(baseContexts.map(c => c?.name))
    const appended = deferredContexts.filter(c => !existingNames.has(c.name))
    return {
      ...assembled,
      ...(sectionsChanged ? { sections: nextSections } : {}),
      ...(appended.length > 0 ? { contexts: [...baseContexts, ...appended] } : {}),
    }
  }

  return {
    stabilize,
    forget(sessionId) { pinnedBySession.delete(sessionId) },
    clear() { pinnedBySession.clear() },
  }
}
