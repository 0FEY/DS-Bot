// Local-agent routes and their badge marks, kept free of React so plain modules
// (the create-Bot payload, tests) can use them. An agent shows its own logo
// (agent-logos.js); the monogram is for agents without one.
import { INKS } from './inks.js'
import { AGENT_LOGOS } from './agent-logos.js'
import { AGENT_BADGES, cliOf, CUSTOM_PREFIX, isLocalRoute, routeOf } from './agent-route-ref.js'

export { AGENT_BADGES, isLocalRoute, routeOf, splitProfileRoute } from './agent-route-ref.js'

const CUSTOM = ['AC', 'rose']

export const logoOf = (engine) => {
  const cli = cliOf(engine)
  return cli !== undefined && Object.hasOwn(AGENT_LOGOS, cli) ? AGENT_LOGOS[cli] : undefined
}

export const badgeOf = (engine) => {
  if (typeof engine !== 'string') return undefined
  if (engine.startsWith(CUSTOM_PREFIX)) return CUSTOM
  const cli = cliOf(engine)
  return cli !== undefined && Object.hasOwn(AGENT_BADGES, cli) ? AGENT_BADGES[cli] : undefined
}

// The models a pick can go to from `ref`: a local agent lists only its own, and
// everything else lists DS Bot's models. What a Bot runs on changes in its settings.
export function modelsFor(models, ref) {
  const list = models ?? []
  return isLocalRoute(ref)
    ? list.filter(model => routeOf(model.ref) === routeOf(ref))
    : list.filter(model => !isLocalRoute(model.ref))
}

// A badge-style avatar image for a new abot: the monogram large on its ink.
export function agentAvatar(engine) {
  const logo = logoOf(engine)
  if (logo?.kind === 'image') return { image: logo.src }
  const badge = badgeOf(engine)
  if (badge === undefined) return undefined
  const [glyph, ink] = badge
  const mark = logo?.kind === 'path'
    ? `<rect width="64" height="64" rx="16" fill="${INKS.black[1]}"/><g transform="translate(14 14) scale(1.5)"><path d="${logo.d}" fill="#${logo.hex}"/></g>`
    : `<rect width="64" height="64" rx="16" fill="${INKS[ink][0]}"/><text x="32" y="41" text-anchor="middle" font-size="26" font-weight="700" fill="${INKS.black[1]}" font-family="system-ui,sans-serif">${glyph}</text>`
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${mark}</svg>`
  return { image: `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}` }
}
