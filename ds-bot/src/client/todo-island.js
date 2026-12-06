// Session todo list and Classic `/goal` status pods rendered inside DynamicIsland.
// Keeps progress and checklist state inside the single top glass carrier instead of
// stacking ad-hoc status docks above the composer.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { CheckIcon, GoalIcon, ListCheckIcon, PauseIcon, ResumeIcon, TrashIcon } from './icons.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { t } from './i18n.js'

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
  return items.length > 0 && items.some(item => item.status !== 'completed')
}

export function TodoIslandPod({ todos, open = false, onToggle }) {
  const items = normalizeTodoItems(todos)
  const activeItems = items.filter(item => item.status !== 'completed')
  if (items.length === 0 || activeItems.length === 0) return null

  const doneCount = items.length - activeItems.length
  const inProgressItem = items.find(item => item.status === 'in_progress')
  const currentItem = inProgressItem ?? activeItems[0]
  const summary = currentItem?.content || t('Tasks')

  return h(IslandPod, {
    icon: h(ListCheckIcon),
    label: summary,
    count: `${doneCount}/${items.length}`,
    open,
    onClick: onToggle,
    barClassName: 'bt-todo-island-bar',
    barAttrs: {
      'data-todo-island': '',
      'data-active': inProgressItem ? '' : undefined,
    },
    panel: h(IslandPanel, { label: t('Tasks'), className: 'bt-todo-island-panel' },
      h('ul', { className: 'bt-todo-island-list', role: 'list' },
        items.map((item, index) => h('li', {
          key: `${index}:${item.content}`,
          className: 'bt-todo-island-item',
          'data-status': item.status,
        },
        h('span', { className: 'bt-todo-island-mark', 'aria-hidden': true },
          item.status === 'completed' ? h(CheckIcon) : null),
        h('span', { className: 'bt-todo-island-text' }, item.content))))),
  })
}

export function ClassicGoalIslandPod({ sessionId, goal, disabled = false, actions, onUpdated }) {
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  useEffect(() => () => { mountedRef.current = false }, [])
  useEffect(() => { setBusy(false) }, [sessionId])
  if (!goal || goal.phase === 'complete') return null

  const isArmed = goal.phase === 'active' && goal.activation !== 'disarmed'
  const phaseLabel = goal.phase === 'paused'
    ? t('Paused')
    : goal.phase === 'blocked'
      ? t('Blocked')
      : goal.activation === 'disarmed'
        ? t('Waiting to continue')
        : t('Goal')
  const roundText = Number.isSafeInteger(goal.maxGoalRounds) && goal.maxGoalRounds > 0
    ? `${goal.roundsStarted ?? 0}/${goal.maxGoalRounds}`
    : ''

  const runGoalAction = async (subcommand) => {
    if (disabled || busy || typeof actions?.runSessionCommand !== 'function') return
    const originSessionId = sessionId
    setBusy(true)
    try {
      const res = await actions.runSessionCommand(originSessionId, `/goal ${subcommand}`)
      if (mountedRef.current && sessionRef.current === originSessionId && res?.controls) {
        onUpdated?.(res.controls)
      }
    } catch (error) {
      if (mountedRef.current && sessionRef.current === originSessionId) {
        actions?.reportError?.(error, 'classic-goal')
      }
    } finally {
      if (mountedRef.current && sessionRef.current === originSessionId) {
        setBusy(false)
      }
    }
  }

  return h(IslandPod, {
    icon: h(GoalIcon),
    label: h(Fragment, null,
      h('span', { className: 'bt-cgoal-island-phase' }, phaseLabel),
      h('span', { className: 'bt-cgoal-island-obj' }, goal.objective)),
    meta: roundText || null,
    expandable: false,
    barClassName: 'bt-cgoal-island-bar',
    barAttrs: {
      'data-classic-goal-island': '',
      'data-phase': goal.phase,
      title: goal.phase === 'blocked' && goal.blockedReason?.message ? goal.blockedReason.message : goal.objective,
    },
    action: h('div', { className: 'bt-cgoal-island-acts' },
      isArmed
        ? h('button', {
          type: 'button',
          className: 'bt-cgoal-island-btn',
          disabled: disabled || busy,
          'aria-label': t('Pause goal'),
          title: t('Pause goal'),
          onClick: () => { void runGoalAction('pause') },
        }, h(PauseIcon))
        : h('button', {
          type: 'button',
          className: 'bt-cgoal-island-btn',
          disabled: disabled || busy,
          'aria-label': t('Resume goal'),
          title: t('Resume goal'),
          onClick: () => { void runGoalAction('resume') },
        }, h(ResumeIcon)),
      h('button', {
        type: 'button',
        className: 'bt-cgoal-island-btn',
        disabled: disabled || busy,
        'aria-label': t('Clear goal'),
        title: t('Clear goal'),
        onClick: () => { void runGoalAction('clear') },
      }, h(TrashIcon))),
  })
}
