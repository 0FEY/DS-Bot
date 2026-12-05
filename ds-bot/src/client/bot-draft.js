// Plain helpers for the Create Bot form and the Runs on card, kept free of React so tests can load them.
import { agentAvatar, isLocalRoute, modelsFor, routeOf } from './agent-routes.js'

export { runModeNotes } from './run-mode-notes.js'

export function freshBotName(roster, base = 'New Bot') {
  const taken = new Set(roster.bots.map(bot => bot.name.toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  let index = 2
  while (taken.has(`${base.toLowerCase()} ${index}`)) index += 1
  return `${base} ${index}`
}

// The form starts on the team default model from settings when it is served, then
// the DSH default, else the first one. A local agent is never a start: it is chosen.
export function startModel(roster) {
  const usable = modelsFor(roster.models).filter(model => model.needsKey !== true)
  return (usable.find(model => model.ref === roster.prefs?.defaultBotModel) ?? usable.find(model => model.ref === roster.defaultModel) ?? usable[0])?.ref ?? ''
}

// A chosen model is always sent: the host fixes it on the Bot at creation.
// An omitted Agent preset inherits the team default; null opts out of inheritance.
export function createPayload({ name, look, image, model, effort, brief, role, instructions, agentPreset, ownLook = false, sectionId }) {
  // An abot with no character of its own starts with its engine's badge.
  const badge = !image && !ownLook && isLocalRoute(model) ? agentAvatar(String(model).split('/')[0]) : undefined
  const payload = { name, color: look.color, avatar: image ? { shape: look.shape, image } : badge !== undefined ? { shape: look.shape, image: badge.image } : { shape: look.shape } }
  if (model) payload.model = model
  if (effort !== undefined) payload.effort = effort
  if (brief) payload.brief = brief
  const cleanRole = String(role ?? '').trim()
  if (cleanRole) payload.role = cleanRole
  const cleanInstructions = String(instructions ?? '').trim()
  if (cleanInstructions) payload.instructions = cleanInstructions
  if (agentPreset !== undefined) payload.agentPreset = agentPreset
  if (sectionId) payload.sectionId = sectionId
  return payload
}

// A Bot that wears its old CLI's logo changes it along; a picture of its own stays.
export function avatarAfter(bot, target) {
  const worn = bot.engine === undefined ? undefined : agentAvatar(bot.engine)?.image
  if (worn === undefined || bot.avatar?.image !== worn) return {}
  const { image: _worn, ...rest } = bot.avatar
  const logo = isLocalRoute(target) ? agentAvatar(routeOf(target))?.image : undefined
  if (logo !== undefined) return { avatar: { ...rest, image: logo } }
  return { avatar: Object.keys(rest).length > 0 ? rest : null }
}
