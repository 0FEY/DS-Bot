import { isLocalRoute } from './agent-route-ref.js'
import { t } from './i18n.js'

// What the change does to this Bot, in the words the confirmation shows.
export function runModeNotes({ bot, roster, target, agent }) {
  const groups = (roster.rooms ?? []).filter(room => room.members?.includes(bot.id)).length
  const notes = [groups === 0
    ? t('Its own chat starts a new part with a handoff before the next turn.')
    : t('Its own chat and {count} group chats each start a new part with a handoff before the next turn.', { count: groups })]
  notes.push(t('Earlier messages stay readable. Its memory and instructions stay the same.'))
  if (!isLocalRoute(target)) return notes
  if ((bot.capabilities ?? []).length > 0) notes.push(t('Its shared MCP servers and skills do not reach a local agent.'))
  if (agent?.signedIn === false) notes.push(t('{agent} is not signed in. Sign in first, or its turns fail.', { agent: agent.name }))
  if (bot.private === true) notes.push(t('The privacy rules of a private Bot do not cover the tools of a local agent.'))
  return notes
}
