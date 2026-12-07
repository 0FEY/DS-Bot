// Shared `/new-part` command model for Bot DM and group chats (both Desktop App and DSH plugin).
// Handles parsing (`/new-part`, Chinese aliases, and group `/new-part @Bot...`), validation
// (refusing unknown members, invalid arguments, and attachments without losing the draft),
// host invocation, and localized outcome formatting.
import { currentPart } from './text.js'
import { language, t } from './i18n.js'
import { mentionSpans } from '../shared/mentions.js'

export const NEW_PART_SOURCE = 'ds-bot-new-part'
export const NEW_PART_ALIASES = Object.freeze(['换段', '新的一段', '换到新的一段'])

const LOADING_REFUSAL = 'DS Bot is still loading this chat.'
const ATTACHMENT_REFUSAL = '/new-part does not take attachments.'
const OLDER_PART_REFUSAL = 'Open the current part to start a new part.'
const DM_ARGS_REFUSAL = 'Use /new-part with no arguments in a direct chat.'
const GROUP_ARGS_REFUSAL = 'Use /new-part for all idle Bots, or /new-part @Bot to pick specific members.'

const CJK_LIST_LOCALES = new Set(['zh', 'zh-TW', 'ja'])

function joinNames(entries) {
  const names = entries.map(entry => (typeof entry === 'string' ? entry : entry?.name)).filter(Boolean)
  const sep = CJK_LIST_LOCALES.has(language()) ? '、' : ', '
  return names.join(sep)
}

export function newPartSurface(roster, sessionId) {
  if (!roster?.ready) return 'unknown'
  if (roster.roomsById?.[sessionId]) return 'group'
  if (roster.byId?.[sessionId]) return 'bot'
  return 'other'
}

// Parses a leading `/new-part` (or localized alias) command line, or null when unrelated.
// `/new-partner` is ordinary text.
export function parseNewPartLine(line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed.startsWith('/')) return null
  const gap = trimmed.search(/\s/)
  const token = gap === -1 ? trimmed : trimmed.slice(0, gap)
  const rawName = token.slice(1)
  if (rawName === '') return null
  const lower = rawName.toLowerCase()
  const isCanonical = lower === 'new-part'
  const isAlias = !isCanonical && NEW_PART_ALIASES.some(alias => alias.toLowerCase() === lower)
  if (!isCanonical && !isAlias) return null
  const args = gap === -1 ? '' : trimmed.slice(gap + 1)
  return { token, args, bare: args.trim() === '', isAlias }
}

function stripSpans(text, spans) {
  if (spans.length === 0) return text
  let out = ''
  let cursor = 0
  for (const span of spans) {
    out += `${text.slice(cursor, span.start)} `
    cursor = span.end
  }
  return out + text.slice(cursor)
}

// Resolves group `/new-part` arguments against the room's members using the canonical mention rules.
// Empty args or `@all`/`@everyone`/`@所有人`/`@全体` target all idle members in the room.
export function parseGroupNewPartArgs(args, room, roster) {
  const trimmed = String(args ?? '').trim()
  if (trimmed === '') return { ok: true, botIds: undefined, all: true }
  const members = (room?.members ?? []).map(id => roster?.byId?.[id]).filter(Boolean)
  const spans = mentionSpans(trimmed, members)
  const remainder = stripSpans(trimmed, spans)
  const leftover = remainder.replace(/[\s,，、;；]+/g, ' ').trim()
  if (leftover !== '') {
    // Recognize `@Name` of a Bot outside this group (including names with spaces) so we report
    // an unknown group member instead of a generic syntax error.
    const externalSpans = mentionSpans(leftover, roster?.bots ?? [])
    const afterExternal = stripSpans(leftover, externalSpans).replace(/[\s,，、;；]+/g, ' ').trim()
    const extraTokens = afterExternal === '' ? [] : afterExternal.split(/\s+/).filter(Boolean)
    if (extraTokens.every(token => token.startsWith('@') && token.length > 1)) {
      const unknown = [
        ...externalSpans.map(span => span.bot?.name).filter(Boolean),
        ...extraTokens.map(token => token.slice(1)),
      ]
      if (unknown.length > 0) return { ok: false, error: 'unknown-member', unknown }
    }
    return { ok: false, error: 'invalid-args' }
  }
  if (spans.length === 0) return { ok: false, error: 'invalid-args' }
  if (spans.some(span => span.all === true)) return { ok: true, botIds: undefined, all: true }
  const botIds = []
  const seen = new Set()
  for (const span of spans) {
    if (!span.bot || seen.has(span.bot.id)) continue
    seen.add(span.bot.id)
    botIds.push(span.bot.id)
  }
  if (botIds.length === 0) return { ok: false, error: 'invalid-args' }
  return { ok: true, botIds, all: false }
}

export function formatGroupNewPartOutcome(result) {
  const switched = Array.isArray(result?.switched) ? result.switched : []
  const alreadyClean = Array.isArray(result?.alreadyClean) ? result.alreadyClean : []
  const skipped = Array.isArray(result?.skipped) ? result.skipped : []
  const busySkipped = skipped.filter(entry => entry?.reason !== 'failed')
  const failedSkipped = skipped.filter(entry => entry?.reason === 'failed')

  if (switched.length > 0 && skipped.length === 0) {
    return {
      tone: 'success',
      text: t('Started a clean part for {names}', { names: joinNames(switched) }),
    }
  }
  if (switched.length > 0 && skipped.length > 0) {
    if (busySkipped.length === 0) {
      return {
        tone: 'warn',
        text: t('Started a clean part for {switched}; could not switch: {failed}', {
          switched: joinNames(switched),
          failed: joinNames(failedSkipped),
        }),
      }
    }
    return {
      tone: 'warn',
      text: t('Started a clean part for {switched}; skipped busy: {busy}', {
        switched: joinNames(switched),
        busy: joinNames(busySkipped),
      }),
    }
  }
  if (alreadyClean.length > 0 && skipped.length > 0) {
    if (busySkipped.length === 0) {
      return {
        tone: 'warn',
        text: t('{clean} already in a clean part; could not switch: {failed}', {
          clean: joinNames(alreadyClean),
          failed: joinNames(failedSkipped),
        }),
      }
    }
    return {
      tone: 'warn',
      text: t('{clean} already in a clean part; skipped busy: {busy}', {
        clean: joinNames(alreadyClean),
        busy: joinNames(busySkipped),
      }),
    }
  }
  if (alreadyClean.length > 0) {
    if (alreadyClean.length === 1) {
      return {
        tone: 'info',
        text: t('{name} is already in a clean part', { name: alreadyClean[0].name }),
      }
    }
    return {
      tone: 'info',
      text: t('{names} are already in a clean part', { names: joinNames(alreadyClean) }),
    }
  }
  if (failedSkipped.length > 0 && busySkipped.length === 0) {
    return {
      tone: 'error',
      text: t('Could not start a new part for {names}', { names: joinNames(failedSkipped) }),
    }
  }
  if (busySkipped.length > 0) {
    if (busySkipped.length === 1) {
      return {
        tone: 'error',
        text: t('Wait for {name} to finish before starting a new part', { name: busySkipped[0].name }),
      }
    }
    return {
      tone: 'error',
      text: t('Wait for busy Bots to finish before starting a new part: {names}', { names: joinNames(busySkipped) }),
    }
  }
  return {
    tone: 'info',
    text: t('No Bots needed a new part'),
  }
}

export async function runGroupNewPart({ room, actions, botIds }) {
  if (!room || typeof actions?.groupNewPart !== 'function') return undefined
  const result = await actions.groupNewPart(room.id, botIds === undefined ? undefined : { botIds })
  const outcome = formatGroupNewPartOutcome(result)
  if (outcome.tone === 'error') {
    throw Object.assign(new Error(outcome.text), { code: 'bot/busy', result })
  }
  actions.notice?.(outcome.text, { tone: outcome.tone })
  return { result, outcome }
}

function liveRoster(roster) {
  if (typeof roster?.getSnapshot === 'function' && typeof roster?.subscribe === 'function') return roster
  return undefined
}

function readRoster(roster) {
  return typeof roster?.getSnapshot === 'function' ? roster.getSnapshot() : roster
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return new Error('slash adjudication aborted')
}

function whenRosterReady(roster, signal) {
  const current = readRoster(roster)
  if (current?.ready) return Promise.resolve(current)
  const live = liveRoster(roster)
  if (!live) return Promise.reject(new Error(t(LOADING_REFUSAL)))
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }
    let gate = true
    let off = () => {}
    const stop = () => {
      off()
      off = () => {}
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      const next = live.getSnapshot()
      if (!next?.ready) return
      stop()
      resolve(next)
    }
    const onAbort = () => {
      stop()
      reject(abortError(signal))
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    off = live.subscribe(() => {
      if (!gate) finish()
    })
    gate = false
    finish()
  })
}

export function resolveNewPartCommand(roster, sessionId, parsed, envelope = {}) {
  const surface = newPartSurface(roster, sessionId)
  if (surface === 'other') return undefined
  if (surface !== 'bot' && surface !== 'group') throw new Error(t(LOADING_REFUSAL))
  if ((envelope.attachments ?? 0) > 0 || (envelope.quotes ?? 0) > 0) {
    throw new Error(t(ATTACHMENT_REFUSAL))
  }
  if (surface === 'bot') {
    const bot = roster.byId?.[sessionId]
    if (!bot || currentPart(bot) !== sessionId) throw new Error(t(OLDER_PART_REFUSAL))
    if (!parsed.bare) throw new Error(t(DM_ARGS_REFUSAL))
    return { kind: 'bot', bot, sessionId }
  }
  const room = roster.roomsById?.[sessionId]
  if (!room || currentPart(room) !== sessionId) throw new Error(t(OLDER_PART_REFUSAL))
  const parsedArgs = parseGroupNewPartArgs(parsed.args, room, roster)
  if (!parsedArgs.ok) {
    if (parsedArgs.error === 'unknown-member') {
      throw new Error(t('Unknown group member: {names}', { names: joinNames(parsedArgs.unknown) }))
    }
    throw new Error(t(GROUP_ARGS_REFUSAL))
  }
  return { kind: 'group', room, sessionId, botIds: parsedArgs.botIds }
}

// Adjudicates Enter on `/new-part ...` (and localized aliases) for both Desktop App and DSH plugin.
// When `argsOrAliasOnly` is true (DSH plugin `inputTriggers`), a bare canonical `/new-part`
// without attachments yields `undefined` so DSH's `commandUi` action runs without double-claiming.
export async function matchNewPartEnter(roster, sessionId, line, envelope, signal, { argsOrAliasOnly = false } = {}) {
  const parsed = parseNewPartLine(line)
  if (!parsed) return undefined
  const attachments = envelope?.attachments ?? 0
  const quotes = envelope?.quotes ?? 0
  if (argsOrAliasOnly && parsed.bare && !parsed.isAlias && attachments === 0 && quotes === 0) {
    return undefined
  }
  const snap = readRoster(roster)?.ready ? readRoster(roster) : await whenRosterReady(roster, signal)
  const resolved = resolveNewPartCommand(snap, sessionId, parsed, { attachments, quotes })
  if (resolved === undefined) return undefined
  return { claim: true, resolved }
}

export async function submitNewPart({ roster, sessionId, line, args, attachments = [], quotes = 0, actions }) {
  const parsed = line !== undefined
    ? parseNewPartLine(line)
    : { token: '/new-part', args: String(args ?? ''), bare: String(args ?? '').trim() === '', isAlias: false }
  if (!parsed) return undefined
  const snap = readRoster(roster)
  const resolved = resolveNewPartCommand(snap, sessionId, parsed, {
    attachments: Array.isArray(attachments) ? attachments.length : Number(attachments) || 0,
    quotes,
  })
  if (resolved === undefined) return undefined
  if (resolved.kind === 'bot') {
    if (typeof actions?.newPart !== 'function') return undefined
    await actions.newPart(resolved.bot.id, sessionId, { manual: true, clean: true })
    return { kind: 'success' }
  }
  await runGroupNewPart({ room: resolved.room, actions, botIds: resolved.botIds })
  return { kind: 'success' }
}
