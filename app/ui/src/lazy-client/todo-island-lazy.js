// Desktop-only lazy wrapper for todo-island.js: keeps `hasActiveTodos` eager while
// deferring TodoIslandPod until Classic Agent mode actually has active todos, isolating
// chunk failures inside a local compact boundary with working Retry reset.
import { createElement as h, Suspense, useEffect, useRef } from 'react'
import { ChatErrorBoundary } from '../error-boundary.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export function normalizeTodoItems(todos) {
  if (!Array.isArray(todos)) return []
  const items = []
  for (const item of todos) {
    if (!item || typeof item !== 'object' || typeof item.content !== 'string') continue
    const status = item.status === 'completed' || item.status === 'in_progress' ? item.status : 'pending'
    items.push({ content: item.content, status })
  }
  return items
}

export function hasActiveTodos(todos) {
  const items = normalizeTodoItems(todos)
  return items.some(item => item.status !== 'completed')
}

let loadFailed = false
const baseLoadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/todo-island.js'),
  /\/todo-island(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const loadMod = (attempt = 0) => Promise.resolve()
  .then(() => baseLoadMod(attempt))
  .then(
    (mod) => { loadFailed = false; return mod },
    (err) => { loadFailed = true; throw err },
  )
const LazyTodoIslandPod = createRetryableLazy(loadMod, m => m.TodoIslandPod)
const resetTodoIsland = () => {
  loadFailed = false
  LazyTodoIslandPod.reset()
}

export function TodoIslandPod(props) {
  const attemptedRef = useRef(false)
  useEffect(() => () => {
    if (loadFailed) resetTodoIsland()
  }, [])
  if (!hasActiveTodos(props?.todos)) {
    attemptedRef.current = false
    return null
  }
  if (loadFailed && !attemptedRef.current) resetTodoIsland()
  attemptedRef.current = true
  return h(
    ChatErrorBoundary,
    { name: 'todo-island', variant: 'compact', onRetry: resetTodoIsland },
    h(Suspense, { fallback: null }, h(LazyTodoIslandPod, props)),
  )
}
TodoIslandPod.reset = resetTodoIsland
