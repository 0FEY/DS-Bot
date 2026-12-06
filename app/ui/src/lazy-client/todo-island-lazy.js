// Desktop-only lazy wrapper for todo-island.js: keeps `hasActiveTodos` eager while
// deferring TodoIslandPod until Classic Agent mode actually has active todos.
import { createElement as h, Suspense } from 'react'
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

const LazyTodoIslandPod = createRetryableLazy(
  createChunkLoader(
    () => import('../../../../ds-bot/src/client/todo-island.js'),
    /\/todo-island(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  ),
  m => m.TodoIslandPod,
)

export function TodoIslandPod(props) {
  if (!hasActiveTodos(props?.todos)) return null
  return h(Suspense, { fallback: null }, h(LazyTodoIslandPod, props))
}
