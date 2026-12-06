// Scheduled tasks: Settings → Scheduled tasks, a Bot's card in its settings, and the
// line in its details panel. DSH runs the tasks (see src/host/schedules.js); a task
// sends its prompt to the Bot's chat when it is due.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { BotAvatar, RoomAvatar } from './mark.js'
import { ClockIcon, PauseIcon, PencilIcon, PlusIcon, ResumeIcon, TrashIcon } from './icons.js'
import { reducedMotion } from './motion.js'
import { Segmented, SelectMenu, SwitchRow } from './ui/controls.js'
import { dateLocale, hostText, t } from './i18n.js'

const POLL_MS = 30_000
const PENDING_POLL_MS = 1_000

// One view for every surface that shows tasks; each asks again when it mounts.
let shared = null
let publishSeq = 0
const listeners = new Set()
const rescheduleListeners = new Set()
function publish(view) {
  publishSeq += 1
  shared = view
  for (const listener of listeners) listener(view)
  for (const listener of rescheduleListeners) listener(view)
}
export function useSchedulesState(actions) {
  const [view, setView] = useState(shared)
  const [error, setError] = useState('')
  const loadRef = useRef(null)
  useEffect(() => {
    listeners.add(setView)
    let stopped = false
    let inFlight = false
    let timer
    const schedule = (nextView) => {
      clearTimeout(timer)
      if (stopped || (typeof document !== 'undefined' && document.hidden)) return
      timer = setTimeout(load, nextView?.pending === true ? PENDING_POLL_MS : POLL_MS)
    }
    const onPublish = (nextView) => {
      if (!stopped && !inFlight && nextView?.pending === true) schedule(nextView)
    }
    rescheduleListeners.add(onPublish)
    const load = () => {
      if (stopped || inFlight) return
      if (typeof document !== 'undefined' && document.hidden) return
      inFlight = true
      const seq = publishSeq
      let latest = shared
      Promise.resolve(actions.schedules?.())
        .then((next) => {
          if (stopped) return
          setError('')
          if (next !== undefined && publishSeq === seq) {
            latest = next
            publish(next)
          } else {
            latest = shared
          }
        })
        .catch((failure) => {
          if (!stopped && publishSeq === seq) setError(hostText(failure?.message ?? String(failure)))
          latest = shared
        })
        .finally(() => { inFlight = false; schedule(latest) })
    }
    loadRef.current = load
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer)
      else if (!stopped) load()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    load()
    return () => {
      stopped = true
      loadRef.current = null
      clearTimeout(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      listeners.delete(setView)
      rescheduleListeners.delete(onPublish)
    }
  }, [])
  return { view, error, retry: () => { setError(''); loadRef.current?.() } }
}
export function useSchedules(actions) {
  return useSchedulesState(actions).view
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
// The time of day as the service keeps it, HH:mm:ss.SSS: whole minutes show as HH:mm, and a
// task set to a second past the minute keeps its seconds, so the row says when it fires.
const clock = (time) => {
  const text = String(time ?? '')
  const [, minutes, seconds, fraction] = /^(\d\d:\d\d)(?::(\d\d)(\.\d+)?)?/.exec(text) ?? []
  if (minutes === undefined) return text.slice(0, 5)
  if (Number(fraction) > 0) return `${minutes}:${seconds}${fraction.replace(/0+$/, '')}`
  return seconds === undefined || seconds === '00' ? minutes : `${minutes}:${seconds}`
}
const when = (ms, options) => new Intl.DateTimeFormat(dateLocale(), options).format(ms)
function dayAndTime(ms) {
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear()
  return when(ms, { ...(sameYear ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
function weekdayNames(days) {
  const names = days.map(day => when(Date.UTC(2024, 0, day), { weekday: 'short', timeZone: 'UTC' }))
  return names.join(dateLocale().startsWith('zh') || dateLocale().startsWith('ja') ? '、' : ', ')
}
function everyText(seconds) {
  if (seconds % 86400 === 0) return seconds === 86400 ? t('Every day') : t('Every {count} days', { count: seconds / 86400 })
  if (seconds % 3600 === 0) return seconds === 3600 ? t('Every hour') : t('Every {count} hours', { count: seconds / 3600 })
  return seconds % 60 === 0
    ? t('Every {count} minutes', { count: seconds / 60 })
    : t('Every {count} seconds', { count: seconds })
}

// How often a task runs, in the user's words.
export function timingText(task) {
  const zone = task.timeZone && task.timeZone !== localZone() ? ` (${task.timeZone})` : ''
  switch (task.kind) {
    case 'after':
    case 'at': return t('Once, {time}', { time: dayAndTime(Date.parse(task.scheduledAt)) })
    case 'every': return everyText(task.everySeconds)
    case 'daily': return `${t('Every day at {time}', { time: clock(task.time) })}${zone}`
    case 'weekly': {
      const days = (task.weekdays ?? []).join()
      const text = days === '1,2,3,4,5' ? t('Every weekday at {time}', { time: clock(task.time) })
        : days === '6,7' ? t('Every weekend at {time}', { time: clock(task.time) })
          : days === '1,2,3,4,5,6,7' ? t('Every day at {time}', { time: clock(task.time) })
            : t('Every {days} at {time}', { days: weekdayNames(task.weekdays ?? []), time: clock(task.time) })
      return `${text}${zone}`
    }
    case 'cron': return `${t('On the schedule {expression}', { expression: task.expression })}${zone}`
    case 'rrule': return t('Custom schedule')
    default: return ''
  }
}
export const nextText = (task) => {
  if (task.state === 'overdue' || (task.state === undefined && task.status === 'active' && Date.parse(task.scheduledAt) <= Date.now())) return t('Overdue: {time}', { time: dayAndTime(Date.parse(task.scheduledAt)) })
  if (task.status === 'paused') return t('Paused')
  return task.status === 'active' ? t('Next: {time}', { time: dayAndTime(Date.parse(task.scheduledAt)) }) : t('Finished')
}

// A one-time task whose time has passed has nothing to resume to, so it is not paused
// either: it could only be deleted afterwards.
const lateOnce = task => (task.kind === 'at' || task.kind === 'after') && Date.parse(task.scheduledAt) <= Date.now()
const canPauseTask = task => (task.status === 'active' || task.status === 'paused') && !lateOnce(task)

function TaskRow({ task, actions, onView, showBot, roster, canPause, onEdit }) {
  const readOnly = Boolean(roster?.readOnly)
  const [confirming, setConfirming] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(timer)
  }, [confirming])
  const remove = () => {
    if (readOnly) return
    if (!confirming) { setConfirming(true); return }
    setBusy(true)
    void actions.scheduleDelete(task.sessionId, task.id).then(onView, () => setBusy(false))
  }
  const [failed, setFailed] = useState('')
  const toggle = () => {
    if (readOnly) return
    setBusy(true)
    setFailed('')
    void actions.schedulePause(task.sessionId, task.id, task.status !== 'active').then((next) => { setBusy(false); onView(next) }, (failure) => {
      setBusy(false)
      setFailed(hostText(failure?.message ?? String(failure)))
      // The task may have ended or changed meanwhile: show it as it is now.
      void actions.schedules?.().then(onView, () => {})
    })
  }
  const pausable = canPause && canPauseTask(task)
  const room = task.roomId ? roster.roomsById[task.roomId] : undefined
  // The reason a pause or resume failed goes on a line of its own: not inside the row's
  // expand button, and not dimmed with a paused row.
  return h(Fragment, null, h('div', { className: 'bt-set-row bt-task', 'data-done': task.status === 'active' ? undefined : '', 'data-busy': busy || undefined },
    showBot ? h(BotAvatar, { bot: roster.byId[task.botId], size: 28, badge: false, live: false }) : null,
    h('button', { type: 'button', className: 'bt-set-copy bt-task-copy', 'aria-expanded': expanded || undefined, onClick: () => setExpanded(open => !open) },
      h('span', { className: 'bt-task-title' }, task.title),
      h('span', { className: 'bt-set-hint' }, [timingText(task), room ? t('in {name}', { name: room.name }) : ''].filter(Boolean).join(' · ')),
      expanded && task.kind === 'rrule' ? h('span', { className: 'bt-task-prompt', 'data-open': '' }, task.rrule) : null,
      task.prompt && task.prompt !== task.title ? h('span', { className: 'bt-task-prompt', 'data-open': expanded || undefined }, task.prompt) : null),
    h('span', { className: 'bt-task-next', 'data-state': task.state === 'overdue' ? 'overdue' : undefined }, nextText(task)),
    onEdit ? h('button', {
      type: 'button', className: 'bt-mini bt-task-remove', disabled: busy || readOnly || task.editProtected,
      'aria-label': t('Edit task'), title: task.editProtected ? t('This task contains protected details and cannot be edited here.') : t('Edit task'),
      onClick: () => onEdit(task),
    }, h(PencilIcon)) : null,
    pausable ? h('button', {
      type: 'button', className: 'bt-mini bt-task-remove bt-task-pause', disabled: busy || readOnly,
      'aria-label': task.status === 'active' ? t('Pause task') : t('Resume task'), title: task.status === 'active' ? t('Pause task') : t('Resume task'), onClick: toggle,
    }, task.status === 'active' ? h(PauseIcon) : h(ResumeIcon)) : null,
    h('button', {
      type: 'button', className: 'bt-mini bt-task-remove', 'data-confirm': confirming || undefined, disabled: busy || readOnly,
      'aria-label': confirming ? t('Click again to delete') : t('Delete task'), title: confirming ? undefined : t('Delete task'), onClick: remove,
    }, confirming ? t('Delete') : h(TrashIcon))),
  failed ? h('div', { className: 'bt-set-row bt-task-failed', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, failed)) : null)
}

function localDateTime(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, -1)
}

function inAnHour() {
  const date = new Date(Date.now() + 3600_000)
  date.setMinutes(0, 0, 0)
  return localDateTime(date).slice(0, 16)
}
const KINDS = [['at', 'Once'], ['daily', 'Every day'], ['weekly', 'Every week'], ['every', 'Repeat']]
const EDIT_KINDS = [...KINDS, ['cron', 'Cron'], ['rrule', 'Custom schedule']]
const UNITS = [['minutes', 60, 'minutes'], ['hours', 3600, 'hours'], ['days', 86400, 'days']]
const EDIT_UNITS = [['seconds', 1, 'seconds'], ...UNITS]
const GROUP_MEMBER_TARGET = Symbol('group member')

// DSH restores an ended task when its rule changes, unless the caller sends
// `active: false`. The Enabled switch starts on for ended tasks so a reschedule
// resumes by default; only turning it off keeps the task paused.
function editActivePatch(task, active, changedTiming) {
  if (task.status === 'ended') {
    if (active === false) return { active: false }
    if (changedTiming) return { active: true }
    return {}
  }
  return active !== (task.status === 'active') ? { active } : {}
}

function TaskForm({ roster, actions, start, task, onDone, onCancel }) {
  const groupMemberTarget = task?.roomId !== undefined && task?.botId !== undefined
  const originalTarget = groupMemberTarget ? GROUP_MEMBER_TARGET : task?.botId ?? task?.roomId
  const [target, setTarget] = useState(originalTarget ?? start ?? roster.bots[0]?.id ?? '')
  const [title, setTitle] = useState(task?.title ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [active, setActive] = useState(task?.status === 'active' || task?.status === 'ended')
  const [timeZone, setTimeZone] = useState(task?.timeZone ?? localZone())
  const [expression, setExpression] = useState(task?.expression ?? '')
  const [rrule, setRrule] = useState(task?.rrule ?? '')
  const [kind, setKind] = useState(task?.kind === 'after' ? 'at' : task?.kind ?? 'daily')
  const [at, setAt] = useState(() => task?.kind === 'at' || task?.kind === 'after' ? localDateTime(new Date(task.scheduledAt)) : inAnHour())
  const [time, setTime] = useState(task?.time ?? '09:00')
  const [weekdays, setWeekdays] = useState(task?.weekdays ?? [1, 2, 3, 4, 5])
  const initialUnit = task?.kind === 'every'
    ? [...EDIT_UNITS].reverse().find(([, seconds]) => task.everySeconds % seconds === 0)
    : UNITS[1]
  const [count, setCount] = useState(task?.kind === 'every' ? task.everySeconds / initialUnit[1] : 1)
  const [unit, setUnit] = useState(initialUnit[0])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const formRef = useRef(null)
  useEffect(() => { formRef.current?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' }) }, [])
  const validAt = kind !== 'at' || (at !== '' && Number.isFinite(Date.parse(at)))
  const validDays = kind !== 'weekly' || weekdays.length > 0
  const validEvery = kind !== 'every' || (Number.isSafeInteger(Number(count)) && Number(count) >= (unit === 'seconds' ? 60 : 1))
  const validRule = kind === 'cron' ? expression.trim() !== '' && timeZone.trim() !== ''
    : kind === 'rrule' ? rrule.trim() !== ''
      : (kind !== 'daily' && kind !== 'weekly') || (time !== '' && timeZone.trim() !== '')
  const timing = () => {
    if (kind === 'at') {
      const parsed = new Date(at)
      if (!Number.isFinite(parsed.getTime())) throw new Error('invalid date')
      return { kind, at: parsed.toISOString() }
    }
    if (kind === 'every') {
      const seconds = Number(count) * EDIT_UNITS.find(([id]) => id === unit)[1]
      if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error('invalid interval')
      return task ? { kind, seconds } : { kind, minutes: seconds / 60 }
    }
    if (kind === 'cron') return { kind, expression: expression.trim(), timeZone: timeZone.trim() }
    if (kind === 'rrule') return { kind, rrule: rrule.trim() }
    if (kind === 'weekly' && weekdays.length === 0) throw new Error('pick a day')
    return { kind, time, timeZone: timeZone.trim(), ...(kind === 'weekly' ? { weekdays } : {}) }
  }
  const timingChanged = (value) => {
    if ((task.kind === 'after' ? 'at' : task.kind) !== value.kind) return true
    switch (value.kind) {
      case 'at': return at !== localDateTime(new Date(task.scheduledAt))
      case 'every': return value.seconds !== task.everySeconds
      case 'cron': return value.expression !== task.expression || value.timeZone !== task.timeZone
      case 'rrule': return value.rrule !== task.rrule
      case 'weekly': return value.weekdays.join() !== task.weekdays.join() || value.time !== task.time || value.timeZone !== task.timeZone
      case 'daily': return value.time !== task.time || value.timeZone !== task.timeZone
      default: return false
    }
  }
  const invalidForm = !target || title.trim() === '' || prompt.trim() === '' || !validAt || !validDays || !validEvery || !validRule
  const submit = (event) => {
    event.preventDefault()
    if (busy || invalidForm || roster.readOnly) return
    setBusy(true)
    setError('')
    let when
    try { when = timing() } catch { setError(kind === 'weekly' ? t('Pick at least one day') : t('Pick a date and time')); setBusy(false); return }
    const changedTiming = task && timingChanged(when)
    const edit = task ? {
      id: task.id, sessionId: task.sessionId, expectedUpdatedAt: task.updatedAt ?? null,
      ...(target === originalTarget ? {} : { target }),
      ...(title.trim() === task.title ? {} : { title }),
      ...(prompt.trim() === task.prompt ? {} : { prompt }),
      ...editActivePatch(task, active, changedTiming),
      ...(changedTiming ? { when } : {}),
    } : null
    const saving = edit ? actions.scheduleEdit(edit) : actions.scheduleCreate({ target, title, prompt, when })
    void saving.then(next => onDone(next, edit?.target), (failure) => {
      setError(hostText(failure?.message ?? String(failure)))
      setBusy(false)
      if (/changed while you were editing/i.test(failure?.message ?? '')) {
        void Promise.resolve(actions.schedules?.()).then((next) => { if (next !== undefined) publish(next) }, () => {})
      }
    })
  }
  const toggleDay = day => setWeekdays(days => (days.includes(day) ? days.filter(item => item !== day) : [...days, day].sort()))
  return h('form', { ref: formRef, className: 'bt-set-card bt-task-form', onSubmit: submit },
    task ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-bs-label' }, t('Edit task')),
      h('span', { className: 'bt-set-hint' }, t('Changes apply to future triggers, not to work already queued in a chat or running.'))) : null,
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Send to'))),
      h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Send to'),
        value: target,
        options: [
          ...(groupMemberTarget ? [{
            value: GROUP_MEMBER_TARGET,
            label: `${roster.byId[task.botId]?.name ?? task.botId} ${t('in {name}', { name: roster.roomsById[task.roomId]?.name ?? task.roomId })}`,
          }] : []),
          { group: t('Bots'), options: roster.bots.map(bot => ({ value: bot.id, label: bot.name })) },
          ...(roster.rooms.length > 0 ? [{ group: t('Group chats'), options: roster.rooms.map(room => ({ value: room.id, label: room.name })) }] : []),
        ],
        onChange: setTarget,
      })),
    h('label', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Name'))),
      h('input', { className: 'bt-bs-input', value: title, maxLength: 120, placeholder: t('Morning briefing'), autoFocus: true, onChange: event => setTitle(event.target.value) })),
    h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('What to do'))),
      h('textarea', { className: 'bt-bs-input bt-bs-area', value: prompt, rows: 3, placeholder: t('Sum up what changed since yesterday and what needs me today.'), onChange: event => setPrompt(event.target.value) })),
    task ? h(SwitchRow, { label: t('Enabled'), on: active, onChange: setActive, disabled: busy }) : null,
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('When'))),
      h(Segmented, { label: t('When'), value: kind }, (task ? EDIT_KINDS : KINDS).map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': kind === id, onClick: () => setKind(id) }, t(label)))),
      h('div', { key: kind, className: 'bt-task-when bt-veil' },
        kind === 'at' ? h('input', { className: 'bt-input', type: 'datetime-local', step: task ? 'any' : undefined, value: at, 'aria-label': t('Date and time'), onChange: event => setAt(event.target.value) }) : null,
        kind === 'weekly' ? h('div', { className: 'bt-task-days', role: 'group', 'aria-label': t('Days') }, [1, 2, 3, 4, 5, 6, 7].map(day => h('button', {
          key: day, type: 'button', className: 'bt-task-day', 'aria-pressed': weekdays.includes(day), onClick: () => toggleDay(day),
        }, when(Date.UTC(2024, 0, day), { weekday: 'narrow', timeZone: 'UTC' })))) : null,
        kind === 'daily' || kind === 'weekly' ? h('input', { className: 'bt-input bt-task-time', type: 'time', step: task ? 'any' : undefined, value: time, 'aria-label': t('Time'), onChange: event => setTime(event.target.value) }) : null,
        kind === 'cron' ? h('input', { className: 'bt-input', value: expression, 'aria-label': t('Cron expression'), placeholder: t('Cron expression'), onChange: event => setExpression(event.target.value) }) : null,
        kind === 'rrule' ? h('textarea', { className: 'bt-bs-input bt-bs-area', rows: 3, value: rrule, 'aria-label': t('Recurrence rule (iCalendar)'), placeholder: t('Recurrence rule (iCalendar)'), onChange: event => setRrule(event.target.value) }) : null,
        kind === 'every' ? h(Fragment, null,
          h('span', { className: 'bt-task-every' }, t('Every')),
          h('input', { className: 'bt-input bt-task-count', type: 'number', min: unit === 'seconds' ? 60 : 1, value: count, 'aria-label': t('How many'), onChange: event => setCount(event.target.value) }),
          h(SelectMenu, {
            className: 'bt-task-unit',
            'aria-label': t('Unit'),
            value: unit,
            options: (task ? EDIT_UNITS : UNITS).map(([id, , label]) => ({ value: id, label: t(label) })),
            onChange: setUnit,
          })) : null)),
    task && ['daily', 'weekly', 'cron'].includes(kind) ? h('label', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Time zone'))),
      h('input', { className: 'bt-bs-input', value: timeZone, 'aria-label': t('Time zone'), placeholder: 'Asia/Taipei', onChange: event => setTimeZone(event.target.value) })) : null,
    error ? h('div', { className: 'bt-set-row', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, error)) : null,
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy || invalidForm },
        task ? (busy ? t('Saving…') : t('Save changes')) : (busy ? t('Creating…') : t('Create task')))))
}

// Settings has no schedule service to show: either the DSH schedule plugin is off
// (and can be enabled directly on DSH 0.2.2+), waiting for a restart, failed to start,
// or needs the older DSH Plugins page to turn on Automation tasks.
function AutomationOff({ view, actions, readOnly, onEnabled, onRetry }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const restartRequired = view?.restartRequired === true
  const canEnable = !restartRequired && view?.canEnable === true && typeof actions.scheduleEnable === 'function'
  const failed = view?.reason === 'error'
  const lockedDisabled = !restartRequired && !canEnable && view?.reason === 'disabled'
  const enable = () => {
    if (busy || !canEnable || readOnly) return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.scheduleEnable())
      .then((next) => {
        setBusy(false)
        if (next?.error) setError(hostText(next.error))
        if (next !== undefined) onEnabled?.(next)
      }, (failure) => {
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      })
  }
  if (restartRequired) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks are off')),
      h('span', { className: 'bt-set-hint' }, t('Restart DS Bot for scheduled tasks to take effect.')))
  }
  if (canEnable) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks are off')),
      h('span', { className: 'bt-set-hint' }, t('Turn on scheduled tasks to run prompts automatically on a schedule.')),
      error ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', 'data-tour': 'open-plugins', disabled: busy || readOnly, onClick: enable }, busy ? t('Turning on…') : t('Turn on scheduled tasks')))
  }
  if (failed) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks failed to start')),
      h('span', { className: 'bt-set-hint' }, t('Restart DS Bot, or refresh status after fixing the issue.')),
      view?.error ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, hostText(view.error)) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => onRetry?.() }, t('Refresh status')))
  }
  if (lockedDisabled) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks are off')),
      h('span', { className: 'bt-set-hint' }, t('Scheduled tasks cannot be changed here.')))
  }
  return h('div', { className: 'bt-set-card bt-task-off' },
    h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
    h('span', { className: 'bt-task-off-title' }, t('Turn on Automation tasks in DSH')),
    h('span', { className: 'bt-set-hint' }, t('Switch on Automation tasks on the Plugins page in Settings.')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'data-tour': 'open-plugins', onClick: () => actions.openSettings('dsh', 'plugins') }, t('Open Plugins')))
}

// A plain `start` opens the create form for that Bot or group chat; the
// `bot:<id>`/`room:<id>` form asks for just that owner's tasks, which is how a
// Bot's own view gets here.
export function SchedulesPage({ roster, actions, start }) {
  const readOnly = Boolean(roster?.readOnly)
  const { view, error: loadError, retry } = useSchedulesState(actions)
  // "Show all" lifts the owner filter here: Settings keeps one Scheduled tasks page per
  // visit, so a route back to the same page would not reach it.
  const [owner, setOwner] = useState(() => (start?.startsWith('bot:') ? start.slice(4) : start?.startsWith('room:') ? start.slice(5) : null))
  // `start` is either a Bot or group chat id (open the form for it) or a `bot:` / `room:`
  // filter; the form only ever gets a plain id, so a lifted filter leaves it unset.
  const filter = start?.startsWith('bot:') || start?.startsWith('room:')
  const [adding, setAdding] = useState(Boolean(start) && !filter && !readOnly)
  const [editing, setEditing] = useState(null)
  if (view === null) {
    if (loadError) {
      return h('div', { className: 'bt-set-card bt-task-off' },
        h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
        h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, loadError),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: retry }, t('Retry')))
    }
    return h('div', { className: 'bt-set-hint' }, t('Loading…'))
  }
  if (!view.available) {
    if (view.pending === true) return h('div', { className: 'bt-set-hint' }, t('Starting scheduled tasks…'))
    return h(AutomationOff, { view, actions, readOnly, onEnabled: publish, onRetry: retry })
  }
  const shown = (next, target) => {
    publish(next)
    setAdding(false)
    setEditing(null)
    if (target !== undefined && owner !== null && owner !== target) setOwner(null)
  }
  const onEdit = !adding && editing === null && view.canPause === true && typeof actions.scheduleEdit === 'function' ? setEditing : undefined
  const byChat = [
    ...roster.bots.map(bot => [bot.id, h(BotAvatar, { bot, size: 18, badge: false, live: false }), bot.name, view.tasks.filter(task => task.botId === bot.id)]),
    ...roster.rooms.map(room => [room.id, h(RoomAvatar, { room, roster, size: 18 }), room.name, view.tasks.filter(task => task.botId === undefined && task.roomId === room.id)]),
  ].filter(([id, , , tasks]) => tasks.length > 0 && (owner === null || id === owner))
  const addBar = adding || editing !== null ? null : h('div', { className: 'bt-actions' },
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'new-task', disabled: readOnly, onClick: () => { if (!readOnly) setAdding(true) } }, h(PlusIcon), t('New task')),
    owner !== null ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setOwner(null) }, t('Show all')) : null)
  return [
    adding && !readOnly ? h(TaskForm, { key: 'form', roster, actions, start: owner ?? (filter ? undefined : start), onDone: shown, onCancel: () => setAdding(false) }) : null,
    editing && !readOnly ? h(TaskForm, { key: editing.id, roster, actions, task: editing, onDone: shown, onCancel: () => setEditing(null) }) : null,
    byChat.length === 0
      ? (!adding ? h('section', { key: 'none', className: 'bt-set-section' },
          h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Scheduled tasks · {count}', { count: 0 })), addBar),
          h('div', { className: 'bt-set-card' }, h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No scheduled tasks yet.'))))) : null)
      : byChat.map(([id, avatar, name, tasks], index) => h('section', { key: id, className: 'bt-set-section' },
          index === 0
            ? h('div', { className: 'bt-la-sec-head' }, h('h3', { className: 'bt-task-head' }, avatar, name), addBar)
            : h('h3', { className: 'bt-task-head' }, avatar, name),
          h('div', { className: 'bt-set-card' }, tasks.map(task => h(TaskRow, { key: task.id, task, actions, roster, canPause: view.canPause === true, onView: publish, onEdit }))))),
  ]
}

// A Bot's tasks in its settings form, with the way to add one.
export function BotSchedules({ bot, roster, actions }) {
  const view = useSchedules(actions)
  const [enabling, setEnabling] = useState(false)
  const [enableError, setEnableError] = useState('')
  if (view === null) return null
  const tasks = view.available ? view.tasks.filter(task => task.botId === bot.id) : []
  const readOnly = Boolean(roster?.readOnly)
  const restartRequired = !view.available && view.restartRequired === true
  const pending = !view.available && view.pending === true
  const canEnable = !view.available && !restartRequired && !pending && view.canEnable === true && typeof actions.scheduleEnable === 'function'
  const lockedDisabled = !view.available && !restartRequired && !pending && !canEnable && view.reason === 'disabled'
  const enable = () => {
    if (enabling || !canEnable || readOnly) return
    setEnabling(true)
    setEnableError('')
    void Promise.resolve(actions.scheduleEnable())
      .then((next) => {
        setEnabling(false)
        if (next?.error) setEnableError(hostText(next.error))
        if (next !== undefined) publish(next)
      }, (failure) => {
        setEnabling(false)
        setEnableError(hostText(failure?.message ?? String(failure)))
      })
  }
  return h('section', { className: 'bt-set-section' },
    h('h3', null, t('Scheduled tasks')),
    h('div', { className: 'bt-set-card' },
      !view.available
        ? [
            h('div', { key: 'off', className: 'bt-set-row bt-bs-row' },
              h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' },
                pending ? t('Starting scheduled tasks…')
                  : restartRequired ? t('Restart DS Bot for scheduled tasks to take effect.')
                    : canEnable || lockedDisabled ? t('Scheduled tasks are off')
                      : view.reason === 'error' ? t('Scheduled tasks failed to start')
                        : t('Switch on Automation tasks on the Plugins page in Settings.'))),
              pending || restartRequired || lockedDisabled
                ? null
                : canEnable
                  ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: enabling || readOnly, onClick: enable }, enabling ? t('Turning on…') : t('Turn on scheduled tasks'))
                  : view.reason === 'error'
                    ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('schedules', bot.id) }, t('Scheduled tasks'))
                    : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('dsh', 'plugins') }, t('Open Plugins'))),
            enableError ? h('div', { key: 'err', className: 'bt-set-row bt-task-failed', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, enableError)) : null,
          ]
        : [
            ...tasks.map(task => h(TaskRow, { key: task.id, task, actions, roster, canPause: view.canPause === true, onView: publish })),
            h('button', { key: 'new', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly, onClick: () => { if (!readOnly) actions.openSettings('schedules', bot.id) } }, h(PlusIcon), t('New task')),
          ]))
}

// The details panel's line: the Bot's next tasks, or how to add one.
export function ScheduleSummary({ bot, actions }) {
  const view = useSchedules(actions)
  const tasks = view?.available ? view.tasks.filter(task => task.botId === bot.id && task.status === 'active') : []
  const offLabel = view?.pending ? t('Starting scheduled tasks…')
    : view?.restartRequired ? t('Restart DS Bot for scheduled tasks to take effect.')
      : view?.canEnable || view?.reason === 'disabled' ? t('Scheduled tasks are off')
        : view?.reason === 'error' ? t('Scheduled tasks failed to start')
          : t('Switch on Automation tasks on the Plugins page in Settings.')
  return h('div', null,
    h('div', { className: 'bt-section-title' }, tasks.length === 0 ? t('Scheduled tasks') : t('Scheduled tasks · {count}', { count: tasks.length })),
    tasks.length === 0
      ? h('button', { type: 'button', className: 'bt-more', onClick: () => actions.openSettings('schedules', bot.id) }, view?.available === false ? offLabel : t('No scheduled tasks yet. Add one'))
      : h('div', { className: 'bt-task-list' }, tasks.slice(0, 3).map(task => h('button', { key: task.id, type: 'button', className: 'bt-task-line', onClick: () => actions.openSettings('schedules', `bot:${bot.id}`) },

          h(ClockIcon), h('span', { className: 'bt-task-line-title' }, task.title), h('span', { className: 'bt-task-line-when' }, timingText(task))))))
}

export const SCHEDULE_CSS = `
.bt-task{gap:10px}
.bt-task[data-done]{opacity:.6}
.bt-task[data-busy]{opacity:.4}
.bt-task-title{font-size:13px;line-height:18px;font-weight:500;overflow-wrap:anywhere}
.bt-task-prompt{font-size:12px;line-height:16px;color:var(--bt-ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.bt-task-prompt[data-open]{display:block;-webkit-line-clamp:unset;overflow:visible;overflow-wrap:anywhere;white-space:pre-wrap}
.bt-task-copy{padding:0;border:0;background:none;font:inherit;text-align:left;cursor:pointer}
.bt-task-next{flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-task-next[data-state=overdue]{color:var(--bt-danger)}
.bt-task-remove{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:26px;color:var(--bt-ink-3)}
.bt-task-remove svg{width:14px;height:14px}
.bt-task-remove[data-confirm]{background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger)}
.bt-task-head{display:flex;align-items:center;gap:6px}
.bt-task-form{animation:bt-q-in .4s cubic-bezier(.22,1,.36,1),bt-veil-in .2s ease-out}
.bt-task-form .bt-bs-input:not(.bt-bs-area){flex:0 1 320px;max-width:58%}
.bt-sel.bt-task-bot{width:auto;min-width:min(220px,58%);max-width:58%}
.bt-task-when{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding-top:4px}
.bt-task-when .bt-input{width:auto;height:34px}
.bt-task-time{min-width:116px}
.bt-task-count{width:76px!important}
.bt-task-unit{width:auto;height:34px}
.bt-task-every{font-size:13px;color:var(--bt-ink-2)}
.bt-task-days{display:flex;gap:6px}
.bt-task-day{width:32px;height:32px;border-radius:50%;border:.5px solid var(--bt-line-2);background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}
.bt-task-day:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-task-day[aria-pressed=true]{background:var(--bt-user);border-color:var(--bt-user);color:var(--bt-user-ink)}
.bt-task-foot{justify-content:flex-end;gap:8px}
.bt-task-foot .bt-send{height:28px;font-size:12px}
.bt-task-off{align-items:center;gap:8px;padding:28px 20px;text-align:center}
.bt-task-off>*+*{border-top:0}
.bt-task-off-mark{width:44px;height:44px;border-radius:50%;background:var(--bt-hover);display:flex;align-items:center;justify-content:center;color:var(--bt-ink-2)}
.bt-task-off-mark svg{width:20px;height:20px}
.bt-task-off-title{font-size:14px;line-height:20px;font-weight:600}
.bt-task-off .bt-set-hint{max-width:380px}
.bt-task-list{display:flex;flex-direction:column;gap:2px}
.bt-task-line{display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:6px 8px;border:0;border-radius:8px;background:none;color:var(--bt-ink);font:inherit;font-size:13px;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-task-line:hover{background:var(--bt-hover)}
.bt-task-line svg{flex:none;color:var(--bt-ink-3)}
.bt-task-line-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-task-line-when{flex:none;font-size:12px;color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-task-form{animation:none}}
@container (max-width:440px){
  .bt-task-form .bt-bs-input:not(.bt-bs-area){flex:none;width:100%;min-width:0;max-width:100%}
  .bt-sel.bt-task-bot{min-width:0;max-width:100%;width:100%}
}
@media (max-width:768px){
  .bt-task-form .bt-bs-input:not(.bt-bs-area){flex:none;width:100%;min-width:0;max-width:100%}
  .bt-sel.bt-task-bot{min-width:0;max-width:100%;width:100%}
}
/* Phone-width viewports: the form's fixed minimums would overflow; let the
   fields wrap and share the row. */
@media (max-width:640px){
  .bt-task-time{min-width:0;flex:1 1 110px}
  .bt-task-count{width:auto!important;flex:1 1 72px}
}
`
