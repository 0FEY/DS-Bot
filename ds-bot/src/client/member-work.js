import { toolState } from './mark.js'
import { workPhrase } from './cells.js'
import { t } from './i18n.js'

// What the Bots are doing, as plain data. It is separate from member-status.js so the
// header can ask whether there is anything to show without loading the cards.

export const NO_WORK = { bots: {}, rooms: {}, approvals: [] }
export const NO_COMPUTER = { asks: {} }
export const FACES_MAX = 3

// Pending approvals belonging to this group alone: DSH tool approvals and computer
// app-access consents raised from members' hidden group Sessions, oldest first.
export function roomApprovals(room, work = NO_WORK, computer = NO_COMPUTER, roster = { byId: {} }) {
  if (!room) return []
  const byId = roster?.byId ?? {}
  const members = new Set(room.members ?? [])
  const tools = (work?.approvals ?? [])
    .filter(entry => entry.roomId === room.id && entry.answerable && byId[entry.botId] && members.has(entry.botId))
    .map(entry => ({ kind: 'tool', id: entry.id, botId: entry.botId, bot: byId[entry.botId], at: entry.at ?? 0, approval: entry }))
  const apps = Object.values(computer?.asks ?? {})
    .filter(ask => ask.roomId === room.id && byId[ask.botId] && members.has(ask.botId))
    .map(ask => ({ kind: 'computer-app', id: ask.id, botId: ask.botId, bot: byId[ask.botId], at: ask.at ?? 0, ask }))
  return [...tools, ...apps].sort((a, b) => a.at - b.at)
}

// Only work in this group counts here; work elsewhere shows on the Bot's own chat
// (its 'in {group}' pod and sidebar group tag), not in every group it is in (#473).
export function memberWork(room, work = NO_WORK, computer = NO_COMPUTER) {
  const here = work.rooms?.[room.id] ?? []
  const asks = Object.values(computer?.asks ?? {})
  return room.members.map((id) => {
    const approvals = (work.approvals ?? []).filter(entry => entry.botId === id && (entry.roomId === undefined || entry.roomId === room.id))
    const computerAsks = asks.filter(ask => ask.botId === id && ask.roomId === room.id)
    const local = here.find(entry => entry.botId === id)
    const doing = local ? { ...local, roomId: room.id } : undefined
    const waiting = approvals.length > 0 || computerAsks.length > 0
    return { id, approvals, computerAsks, doing, here: local !== undefined, state: waiting ? 'ask' : doing ? 'work' : 'idle' }
  })
}

// The busy members, those waiting for an approval first.
export function busyMembers(room, work, roster, computer = NO_COMPUTER) {
  const busy = memberWork(room, work, computer).filter(entry => entry.state !== 'idle' && roster.byId[entry.id])
  return [...busy.filter(entry => entry.state === 'ask'), ...busy.filter(entry => entry.state === 'work')]
    .map(entry => ({ ...entry, bot: roster.byId[entry.id] }))
}

// The pod leaves out the round's current speaker, which its round shows.
const statusMembers = busy => busy.filter(entry => !(entry.state === 'work' && entry.here && entry.doing.speaking === true))

export const workState = doing => (doing?.switching ? 'thinking' : toolState(doing?.tool ?? ''))

// The groups a Bot is at work in.
export function botGroupWork(botId, work, roster) {
  return Object.entries(work.rooms ?? {}).flatMap(([roomId, entries]) => {
    const entry = entries.find(item => item.botId === botId)
    const room = roster.roomsById[roomId]
    return entry && room ? [{ room, doing: entry, since: entry.since }] : []
  })
}

export function summaryText(busy) {
  const asks = busy.filter(entry => entry.state === 'ask')
  const workers = busy.filter(entry => entry.state === 'work')
  const names = asks.slice(0, 2).map(entry => entry.bot.name)
  const waiting = asks.length === 0 ? ''
    : asks.length === 1 ? t('{name} is waiting for your approval', { name: names[0] })
      : asks.length === 2 ? t('{first} and {second} are waiting for your approval', { first: names[0], second: names[1] })
        : t('{first}, {second} and {count} more are waiting for your approval', { first: names[0], second: names[1], count: asks.length - 2, total: asks.length })
  const first = workers[0]
  const doing = first ? `${first.bot.name} · ${workPhrase(first.doing)}…${workers.length > 1 ? ` +${workers.length - 1}` : ''}` : ''
  return { waiting, doing }
}

// What the member-work pod shows, as plain data. `approvalsMerged` means the
// island already carries this room's approval pod, so the work pod leaves those
// waiting members and the approval jump to it. `coveredFaces` only removes avatar
// duplication (the goal island already shows those faces); the text keeps the live
// action and the click target, which the goal island does not carry.
export function memberWorkModel(sessionId, roster, work = NO_WORK, computer = NO_COMPUTER, { approvalsMerged = false, coveredFaces = [] } = {}) {
  const room = roster.roomsById[sessionId]
  if (room) {
    let busy = statusMembers(busyMembers(room, work, roster, computer))
    if (approvalsMerged) busy = busy.filter(entry => entry.state !== 'ask')
    if (busy.length === 0) return null
    const { waiting, doing } = summaryText(busy)
    const hasRoomApproval = !approvalsMerged && roomApprovals(room, work, computer, roster).length > 0
    const covered = new Set(coveredFaces)
    const shown = covered.size === 0 ? busy : busy.filter(entry => !covered.has(entry.id))
    return {
      open: hasRoomApproval ? { approval: room.id, details: room.id } : { details: room.id },
      activity: !hasRoomApproval && busy.length === 1 && busy[0].here
        ? { roomId: room.id, botId: busy[0].bot.id, since: busy[0].doing?.since, switching: busy[0].doing?.switching === true } : undefined,
      faces: shown.slice(0, FACES_MAX).map(entry => ({ id: entry.id, ask: entry.state === 'ask', state: workState(entry.doing) })),
      waiting, doing,
    }
  }
  const bot = roster.byId[sessionId]
  // A running own chat has its activity row.
  if (!bot || (work.bots?.[bot.id] !== undefined && work.bots[bot.id].roomId === undefined)) return null
  const groups = botGroupWork(bot.id, work, roster)
  if (groups.length === 0) return null
  const [first] = groups
  return {
    open: { session: first.room.id },
    faces: [{ id: bot.id, ask: false, state: workState(first.doing) }],
    waiting: '',
    doing: `${t('in {name}', { name: first.room.name })} · ${workPhrase(first.doing)}…${groups.length > 1 ? ` +${groups.length - 1}` : ''}`,
  }
}
