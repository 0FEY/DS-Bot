import { createElement as h, useId, useRef, useState } from 'react'
import { t } from './i18n.js'
import { DeepView } from './ui/deep-view.js'
import { IslandPanel, IslandPod } from './ui/island.js'

// -------------------------------------------------------------------------
// Paused Bot-to-Bot work: a delegation or ask_back hit a loop checkpoint. It is a state
// of the team, so the open Bot's island carries it; the same card also stands in the
// Bot exchange dialog and the Inbox.
// Nothing is dropped: Continue runs the held call verbatim; Cancel closes it.

const EMPTY = []

function titleFor(work, fromName, toName) {
  if (work.kind === 'ask_back') {
    return t('Paused question from {from} to {to}', { from: toName, to: fromName })
  }
  return t('Paused delegation from {from} to {to}', { from: fromName, to: toName })
}

function reasonFor(work) {
  switch (work.reason) {
    case 'idle_loop':
      return t('Went back and forth without running work tools')
    case 'ask_back_limit':
      return t('Asked back {count} times without resolving', { count: work.rounds ?? 2 })
    case 'rework_limit':
      return t('Repeated {count} consecutive hand-offs since your last message', { count: work.bounces ?? 4 })
    default:
      return t('Paused for your decision')
  }
}

export function WorkPauseCard({ work, roster, actions, showViewChat = false, wrap = true }) {
  const [closed, setClosed] = useState(false)
  const busyRef = useRef(false)
  const titleId = useId()
  const fromName = roster.byId[work.from]?.name ?? work.fromName ?? t('a Bot')
  const toName = roster.byId[work.to]?.name ?? work.toName ?? t('a Bot')
  const refTag = work.ref ? `#${work.ref}` : ''
  const detail = work.kind === 'ask_back' ? (work.question || work.goal) : work.goal

  const run = (fn) => {
    if (busyRef.current) return
    busyRef.current = true
    setClosed(true)
    void Promise.resolve().then(fn).catch((error) => {
      setClosed(false)
      actions.reportError?.(error, 'work-pause')
    }).finally(() => { busyRef.current = false })
  }

  return h(DeepView, {
    wrap,
    className: 'bt-work-pause',
    titleId,
    hidden: closed,
    title: [refTag ? h('span', { key: 'ref', className: 'bt-tag', style: { marginRight: '6px' } }, refTag) : null, titleFor(work, fromName, toName)],
    detail: reasonFor(work),
    headMeta: detail ? h('div', { className: 'bt-work-pause-goal' }, detail) : null,
    buttons: [
      { key: 'cancel', label: t('Cancel'), variant: 'secondary', onClick: () => run(() => actions.cancelWork?.(work.id)) },
      showViewChat && work.from && work.to
        ? { key: 'view', label: t('View chat'), variant: 'secondary', onClick: () => actions.openExchange?.(work.from, work.to) }
        : null,
      { key: 'resume', label: t('Continue'), variant: 'primary', onClick: () => run(() => actions.resumeWork?.(work.id)) },
    ],
  })
}

// The paused works that involve the open Bot.
export function usePausedWork(sessionId, useRoster, useWork) {
  const roster = useRoster(value => value)
  const paused = useWork?.(state => state.paused ?? EMPTY) ?? EMPTY
  const bot = roster.byId?.[sessionId]
  return bot ? paused.filter(item => item.from === bot.id || item.to === bot.id) : EMPTY
}

export function WorkPauseIslandPod({ paused, roster, open, onToggle, actions }) {
  if (paused.length === 0) return null
  const nameOf = (id, fallback) => roster.byId[id]?.name ?? fallback ?? t('a Bot')
  const [first] = paused
  const label = t('Paused for your decision')
  return h(IslandPod, {
    dotTone: 'warn',
    label,
    meta: `${nameOf(first.from, first.fromName)} → ${nameOf(first.to, first.toName)}`,
    count: paused.length,
    open,
    onClick: onToggle,
    barClassName: 'bt-pause-island-bar',
    panel: h(IslandPanel, { label, className: 'bt-pause-island-panel' },
      paused.map(item => h(WorkPauseCard, { key: item.id, work: item, roster, actions, showViewChat: true, wrap: false }))),
  })
}
