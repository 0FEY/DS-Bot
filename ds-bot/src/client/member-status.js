import { createElement as h, Fragment, useState } from 'react'
import { BotMark, colorOf } from './mark.js'
import { inkText } from './inks.js'
import { ChevronDownIcon } from './icons.js'
import { Elapsed, Shimmer, workPhrase } from './cells.js'
import { SPRING_TAP, spring } from './motion.js'
import { AppAccessCard, ToolApprovalCard } from './approval-card.js'
import { t } from './i18n.js'
import { OPEN, STATUS_KEY, taskUrgency } from './task-board.js'
import { IslandPod } from './ui/island.js'
import { FACES_MAX, memberWork, NO_COMPUTER, NO_WORK } from './member-work.js'

export { botGroupWork, busyMembers, memberWork, memberWorkModel, roomApprovals, summaryText, workState } from './member-work.js'

// -------------------------------------------------------------------------
// What a group's members are doing: one status pod in the header island for the
// members at work or waiting for an approval; one in a Bot's own header for the
// groups it is at work in; and per member in the details panel, where the approvals
// their group turns wait on are answered.

// The member-work row inside DynamicIsland. It is not expandable: clicking keeps the
// capsule's old jump — live work opens its group activity, an approval opens the
// approval deck (unless that deck is already present), otherwise details or the group.
export function MemberWorkIslandPod({ model, roster, actions }) {
  if (!model) return null
  const faces = model.faces.map(face => ({ ...face, bot: roster.byId[face.id] })).filter(face => face.bot)
  const label = [model.waiting, model.doing].filter(Boolean).join(' · ')
  if (label === '') return null
  const open = () => (
    model.activity && actions.openGroupActivity ? actions.openGroupActivity(model.activity.roomId, model.activity.botId, model.activity.since, model.activity.switching)
      : model.open.approval && typeof actions.openApproval === 'function' ? actions.openApproval(model.open.approval)
        : model.open.details ? actions.showDetails(model.open.details)
          : actions.openSession(model.open.session)
  )
  return h(IslandPod, {
    dotTone: model.waiting ? 'star' : 'green',
    label: h(Fragment, null,
      model.waiting ? h('span', { className: 'bt-mw-ask' }, model.waiting) : null,
      model.waiting && model.doing ? h('span', null, ' · ') : null,
      model.doing ? h(Shimmer, null, model.doing) : null),
    faces: faces.length > 0 ? h('span', { className: 'bt-member-pod-faces', 'aria-hidden': true },
      faces.map(face => h('span', { key: face.id, className: 'bt-member-pod-face', 'data-ask': face.ask || undefined },
        h(BotMark, { bot: face.bot, size: 18, state: face.ask ? 'alert' : face.state })))) : null,
    expandable: false,
    onClick: open,
    barClassName: 'bt-member-pod',
    barAttrs: { 'aria-label': label, 'data-member-work': '' },
  })
}

// The clock, and a count after the text, stay whole at the end; only the text is cut.
const stateLine = (className, at, what, after = null) => h('span', { className },
  h('span', { className: 'bt-member-what' }, what),
  after,
  typeof at === 'number' ? h(Elapsed, { at, className: 'bt-member-time' }) : null)

// Island, member details and Inbox name the Bot on the card when several Bots mix.
const whoMeta = (bot, at) => h('span', { className: 'bt-mw-head' },
  h('span', { className: 'bt-mw-who', style: { color: inkText(colorOf(bot)) } }, bot.name),
  typeof at === 'number' ? h(Elapsed, { at, className: 'bt-mw-time' }) : null)

// Answering here resolves the request and withdraws the Bot's own DSH card,
// so group, task and own-chat approvals all get buttons.
export function ApprovalCard({ approval, bot, actions, showBot = false, readOnly = false }) {
  return h(ToolApprovalCard, {
    approval,
    actions,
    readOnly,
    className: 'bt-approval-fill',
    icon: showBot ? h(BotMark, { bot, size: 18, state: 'alert' }) : null,
    headMeta: showBot ? whoMeta(bot, approval.at) : null,
    ariaLabel: t('{name} is waiting for your approval', { name: bot.name }),
    onOpenChat: () => actions.openSession(bot.id),
    openChatLabel: t("Open {name}'s chat", { name: bot.name }),
  })
}

export function ComputerAppApprovalCard({ ask, bot, actions, showBot = false, readOnly = false }) {
  return h(AppAccessCard, {
    ask,
    botName: bot.name,
    actions,
    readOnly,
    wrap: false,
    as: 'div',
    className: 'bt-approval-fill',
    icon: showBot ? h(BotMark, { bot, size: 18, state: 'alert' }) : null,
    headMeta: showBot ? whoMeta(bot, ask.at) : null,
  })
}

// A block the Bot reported itself has no task.blocked; updatedAt is not used, since
// every note refreshes it.
const taskSince = task => (task.status === 'blocked' && typeof task.blocked?.at === 'number' ? task.blocked.at : task.startedAt)

// A member's open board tasks in this group alone (#473), the most urgent first.
// Tasks of one status keep the board's order: by startedAt, the task's creation,
// oldest first.
export function memberTasks(room, botId) {
  const open = Object.values(room?.tasks ?? {})
    .filter(task => task.botId === botId && OPEN.includes(task.status))
    .sort((a, b) => taskUrgency(a.status) - taskUrgency(b.status) || a.startedAt - b.startedAt)
  if (open.length === 0) return null
  return { top: open[0], more: open.length - 1 }
}

// A member's second line in the group's details: what it is doing here, its most
// urgent open task here, or its role.
export function MemberState({ entry, bot, room }) {
  if (entry?.state === 'ask') {
    const at = entry.approvals?.[0]?.at ?? entry.computerAsks?.[0]?.at
    return stateLine('bt-member-state bt-mw-ask', at, t('Waiting for your approval'))
  }
  if (entry?.state !== 'work') {
    const tasks = memberTasks(room, bot.id)
    if (tasks) {
      const { top, more } = tasks
      return stateLine(top.status === 'blocked' ? 'bt-member-state bt-mw-ask' : 'bt-member-state', taskSince(top),
        `${t(STATUS_KEY[top.status] ?? top.status)} · ${top.goal}`,
        more > 0 ? h('span', { className: 'bt-member-more' }, `+${more}`) : null)
    }
    return bot.role ? stateLine('bt-member-state', undefined, bot.role) : null
  }
  return stateLine('bt-member-state', entry.doing.since, h(Shimmer, null, `${workPhrase(entry.doing)}…`))
}

// Work in this group can be stopped from its details, since the user cannot reach the
// member's group Session otherwise; a turn waiting for an approval still holds its work.
export function StopMemberWork({ entry, bot, room, actions }) {
  const [stopping, setStopping] = useState(false)
  if (!entry?.here || (entry.state !== 'work' && entry.state !== 'ask')) return null
  const stop = () => {
    setStopping(true)
    void Promise.resolve(actions.stopMemberWork(room.id, bot.id))
      .catch(error => actions.reportError(error, 'stop'))
      .finally(() => setStopping(false))
  }
  return h('button', { type: 'button', className: 'bt-member-stop', disabled: stopping, 'aria-label': `${t('Stop')} · ${bot.name}`, onClick: stop }, t('Stop'))
}

// The group's work stops all at once from its details: DSH's own stop reaches only the
// round, and a member the round moved on from keeps working.
export function StopRoomWork({ room, entries, actions }) {
  const [stopping, setStopping] = useState(false)
  if (!entries.some(entry => entry.here)) return null
  const stop = () => {
    setStopping(true)
    void Promise.resolve(actions.stopRoomWork(room.id))
      .catch(error => actions.reportError(error, 'stop'))
      .finally(() => setStopping(false))
  }
  const label = t('Stop all work in this group')
  return h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: stopping, 'aria-label': label, title: label, onClick: stop }, t('Stop all'))
}

export function MemberApprovals({ entry, bot, actions, readOnly = false }) {
  if (entry?.state !== 'ask') return null
  return h('div', { className: 'bt-member-cards' },
    (entry.approvals ?? []).map(approval => h(ApprovalCard, { key: `t:${approval.id}`, approval, bot, actions, readOnly })),
    (entry.computerAsks ?? []).map(ask => h(ComputerAppApprovalCard, { key: `c:${ask.id}`, ask, bot, actions, readOnly })))
}

function approvalSummary(approvals) {
  const seen = new Set()
  const bots = []
  for (const item of approvals) {
    if (!item.bot || seen.has(item.bot.id)) continue
    seen.add(item.bot.id)
    bots.push(item.bot)
  }
  const label = bots.length === 0 ? t('Waiting for your approval')
    : bots.length === 1 ? t('{name} is waiting for your approval', { name: bots[0].name })
      : bots.length === 2 ? t('{first} and {second} are waiting for your approval', { first: bots[0].name, second: bots[1].name })
        : t('{first}, {second} and {count} more are waiting for your approval', { first: bots[0].name, second: bots[1].name, count: bots.length - 2, total: bots.length })
  return { bots, label }
}

// The approval row and expandable cards rendered inside the top header island
// (for a group chat or a Bot with background-task approvals).
export function ApprovalIslandPod({ approvals, open, room, targetId = room?.id, actions, readOnly = false }) {
  if (!approvals || approvals.length === 0) return null
  const { bots, label } = approvalSummary(approvals)
  return h(Fragment, null,
    h('button', {
      type: 'button', className: 'bt-apv-bar', 'aria-expanded': open,
      onClick: () => actions.toggleApproval?.(targetId),
    },
    h('span', { className: 'bt-apv-dot', 'aria-hidden': true }),
    h('span', { className: 'bt-apv-label' }, label),
    approvals.length > 1 ? h('span', { className: 'bt-apv-count' }, approvals.length) : null,
    bots.length > 0 ? h('span', { className: 'bt-goal-faces', 'aria-hidden': true },
      bots.slice(0, FACES_MAX).map(bot => h('span', { key: bot.id, className: 'bt-goal-face' },
        h(BotMark, { bot, size: 18, state: 'alert' }))),
      bots.length > FACES_MAX ? h('span', { className: 'bt-goal-more' }, `+${bots.length - FACES_MAX}`) : null) : null,
    h('span', { className: 'bt-goal-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
    open ? h('div', { className: 'bt-apv-panel', role: 'region', 'aria-label': t('Waiting for your approval') },
      approvals.map(item => (item.kind === 'computer-app'
        ? h(ComputerAppApprovalCard, { key: `c:${item.id}`, ask: item.ask, bot: item.bot, actions, showBot: true, readOnly })
        : h(ApprovalCard, { key: `t:${item.id}`, approval: item.approval, bot: item.bot, actions, showBot: true, readOnly })))) : null)
}

export function useMemberWork(room, useWork, useComputer) {
  const work = useWork?.(value => value) ?? NO_WORK
  const computer = useComputer?.(value => value) ?? NO_COMPUTER
  return { entries: room ? memberWork(room, work, computer) : [] }
}

export const MEMBER_CSS = `
.bt-member-pod-faces{display:inline-flex;align-items:center;flex:none;line-height:0}
.bt-member-pod-face{position:relative;display:inline-flex;flex:none;border-radius:50%;corner-shape:round;background:var(--bt-main);box-shadow:0 0 0 2px var(--bt-main)}
.bt-member-pod-face+.bt-member-pod-face{margin-left:-5px}
.bt-member-pod .bt-mw-ask{color:var(--bt-warn)}
.bt-member-pod-face[data-ask]::after{content:"";position:absolute;right:-1px;bottom:-1px;width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-star);box-shadow:0 0 0 1.5px var(--bt-main)}
.bt-members{display:flex;flex-direction:column;gap:2px;margin:0 -8px}
.bt-members-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.bt-members-head>.bt-section-title{margin:0}
/* The button hangs over the title's line, so the list below does not move when it appears. */
.bt-members-head>.bt-soft-sm{margin:-6px 0}
.bt-members-head>.bt-soft-sm:disabled{opacity:.5;cursor:default}
.bt-member{display:flex;flex-direction:column;border-radius:12px;animation:bt-rise .18s ease-out backwards}
.bt-member-row{position:relative;display:flex;align-items:center;gap:8px;min-height:48px;padding:0 8px;border-radius:12px;transition:background-color .12s ease}
.bt-member-row:hover{background:var(--bt-hover)}
.bt-member-open{flex:1;min-width:0;display:flex;align-items:center;gap:10px;padding:8px 0;border:0;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer}
.bt-member-open>.bt-mark{flex:none}
.bt-member-text{display:flex;flex-direction:column;min-width:0;gap:1px}
.bt-member-line{display:flex;align-items:center;gap:6px;min-width:0}
.bt-member-name{min-width:0;font-size:14px;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-member-line>.bt-tag{font-size:11px;line-height:15px;padding:0 5px}
.bt-member-state{display:flex;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap}
.bt-member-what{min-width:0;overflow:hidden;text-overflow:ellipsis}
.bt-member-more{flex:none;margin-left:.3em}
.bt-member-time{flex:none;margin-left:.3em;font-variant-numeric:tabular-nums}
.bt-member-state.bt-mw-ask{color:var(--bt-warn)}
.bt-member-stop{flex:none;height:28px;padding:0 11px;border:0;border-radius:999px;background:var(--bt-main);box-shadow:inset 0 0 0 .5px var(--bt-line-2);color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;white-space:nowrap;cursor:pointer;touch-action:manipulation;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-member-stop:hover:not(:disabled){background:color-mix(in srgb,var(--bt-ink) 12%,var(--bt-main));color:var(--bt-ink)}
.bt-member-stop:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-member-stop:active:not(:disabled){scale:.94}
.bt-member-stop:disabled{opacity:.5;cursor:default}
.bt-member-cards{display:flex;flex-direction:column;gap:6px;padding:2px 8px 8px 50px}
.bt-mw-head{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px}
.bt-mw-who{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-approval .bt-mw-head{gap:4px}
.bt-approval .bt-mw-time{margin-left:0}
.bt-mw-time{flex:none;margin-left:auto;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
@media (prefers-reduced-motion:reduce){.bt-member{animation:none}.bt-member-stop{transition:opacity .12s ease,background-color .12s ease,color .12s ease}}
`
