// Desktop-only lazy wrappers for Classic Agent UI modules so Bot-mode cold start never
// downloads or parses classic-sidebar, classic-controls, classic-questions, or tool views.
import { createElement as h, Suspense, useRef } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const loadClassicSidebar = createChunkLoader(
  () => import('../classic-sidebar.js'),
  /\/classic-sidebar(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicControls = createChunkLoader(
  () => import('../classic-controls.js'),
  /\/classic-controls(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicQuestions = createChunkLoader(
  () => import('../classic-questions.js'),
  /\/classic-questions(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadComputerToolView = createChunkLoader(
  () => import('../browser-computer-tool-views.js'),
  /\/browser-computer-tool-views(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadClassicFeedbackUi = createChunkLoader(
  () => import('../classic-feedback-ui.js'),
  /\/classic-feedback-ui(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyClassicSidebar = createRetryableLazy(loadClassicSidebar, m => m.ClassicSidebar)
const LazyClassicHeader = createRetryableLazy(loadClassicSidebar, m => m.ClassicHeader)
const LazyAgentEmptyHero = createRetryableLazy(loadClassicSidebar, m => m.AgentEmptyHero)
const LazyClassicControls = createRetryableLazy(loadClassicControls, m => m.ClassicControls)
const LazyContextMeter = createRetryableLazy(loadClassicControls, m => m.ContextMeter)
const LazyClassicPlanReviewDock = createRetryableLazy(loadClassicQuestions, m => m.ClassicPlanReviewDock)
const LazyClassicQuestionDock = createRetryableLazy(loadClassicQuestions, m => m.ClassicQuestionDock)
const LazyComputerToolView = createRetryableLazy(loadComputerToolView, m => m.ComputerToolView)
const LazyClassicFeedbackActions = createRetryableLazy(loadClassicFeedbackUi, m => m.ClassicFeedbackActions)
const LazyClassicFeedbackDialog = createRetryableLazy(loadClassicFeedbackUi, m => m.ClassicFeedbackDialog)
const LazyClassicSessionFeedbackDialog = createRetryableLazy(loadClassicFeedbackUi, m => m.ClassicSessionFeedbackDialog)

export const isComputerToolName = name => name === 'cua' || name === 'computer_handoff' || String(name ?? '').startsWith('cua_driver_native__')

export function resolveSubagentCatalog(log) {
  const byId = new Map()
  const add = (raw) => {
    if (!raw || typeof raw !== 'object') return
    const childSessionId = typeof raw.id === 'string' && raw.id !== '' ? raw.id
      : (typeof raw.childId === 'string' && raw.childId !== '' ? raw.childId
        : (typeof raw.childSessionId === 'string' && raw.childSessionId !== '' ? raw.childSessionId
          : (typeof raw.sessionId === 'string' && raw.sessionId !== '' ? raw.sessionId : '')))
    if (!childSessionId) return
    const prev = byId.get(childSessionId) ?? {}
    const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt
      : (Number.isFinite(raw.childCreatedAt) ? raw.childCreatedAt : prev.createdAt)
    byId.set(childSessionId, {
      childSessionId,
      name: typeof raw.name === 'string' && raw.name !== '' ? raw.name : (prev.name ?? ''),
      mode: typeof raw.mode === 'string' && raw.mode !== '' ? raw.mode : (prev.mode ?? 'unknown'),
      label: typeof raw.label === 'string' && raw.label !== '' ? raw.label : (prev.label ?? ''),
      createdAt,
    })
  }
  const proj = log?.projections?.values?.subagentCatalog
  if (Array.isArray(proj)) {
    for (const item of proj) add(item)
  } else if (proj && typeof proj === 'object') {
    for (const item of Object.values(proj)) add(item)
  }
  for (const event of Array.isArray(log?.events) ? log.events : []) {
    if (event?.type === 'subagent/catalog') add(event.data)
  }
  return [...byId.values()]
}

export function ClassicSidebar(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicSidebar, props))
}
export function ClassicHeader(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicHeader, props))
}
export function AgentEmptyHero(props) {
  return h(Suspense, { fallback: null }, h(LazyAgentEmptyHero, props))
}
export function ClassicControls(props) {
  return h(Suspense, { fallback: null }, h(LazyClassicControls, props))
}
export function ContextMeter(props) {
  const windowTokens = props?.pressure?.contextWindow
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null
  if (props?.subtle) {
    const rawUsed = Number.isFinite(props.pressure?.projectedTokens)
      ? props.pressure.projectedTokens
      : (Number.isFinite(props.pressure?.pressureTokens) ? props.pressure.pressureTokens : null)
    const bd = props.breakdown
    const breakdownSum = bd ? (bd.systemTokens ?? 0) + (bd.toolsTokens ?? 0) + (bd.messageTokens ?? 0) : 0
    const used = rawUsed ?? (breakdownSum > 0 ? breakdownSum : 0)
    const pct = Math.min(100, Math.round(Math.max(0, Math.min(1, used / windowTokens)) * 100))
    if (pct < 70) return null
  }
  return h(Suspense, { fallback: null }, h(LazyContextMeter, props))
}
export function ComputerToolView(props) {
  return h(Suspense, { fallback: null }, h(LazyComputerToolView, props))
}

const NO_LIST = () => []
export function ClassicPlanReviewDock(props) {
  const useQuestions = props.useUserQuestions ?? NO_LIST
  const hasPlan = useQuestions(list => Array.isArray(list) && list.some(q => q?.sessionId === props.sessionId && q?.kind === 'plan-review'))
  if (!hasPlan) return null
  return h(Suspense, { fallback: null }, h(LazyClassicPlanReviewDock, props))
}
export function ClassicQuestionDock(props) {
  const useQuestions = props.useUserQuestions ?? NO_LIST
  const hasQuestion = useQuestions(list => Array.isArray(list) && list.some(q => q?.sessionId === props.sessionId && q?.kind !== 'plan-review'))
  if (!hasQuestion) return null
  return h(Suspense, { fallback: null }, h(LazyClassicQuestionDock, props))
}
export function ClassicFeedbackActions(props) {
  if (!props?.messageId || props?.readOnly) return null
  return h(Suspense, { fallback: null }, h(LazyClassicFeedbackActions, props))
}
export function ClassicFeedbackDialog(props) {
  const seenRef = useRef(false)
  if (props?.draft) seenRef.current = true
  if (!seenRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyClassicFeedbackDialog, props))
}
export function ClassicSessionFeedbackDialog(props) {
  const seenRef = useRef(false)
  if (props?.open) seenRef.current = true
  if (!seenRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyClassicSessionFeedbackDialog, props))
}
