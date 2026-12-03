// User message text renderer for the desktop app's own window.
// Applies a deterministic, non-overlapping priority pipeline:
//   1. Credential masking (per-secret reveal toggle; masked by default)
//   2. Session references (`@[label](dsh-session:<base64url>)`)
//   3. Bot @mentions (when bots are provided)
//   4. File and folder references (`@path`, `@"quoted"`, explicit paths)
//   5. Skill tokens (`/skill`)
import { createElement as h, Fragment, useMemo } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { EyeIcon, HideIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { userTextParts } from '../../../ds-bot/src/client/user-message.js'
import { detectSecrets, maskSecrets, projectSecretsToSlice } from '../../../ds-bot/src/shared/secret-mask.js'
import { sliceMentionRefs } from '../../../ds-bot/src/shared/mentions.js'
import { extractUserFileRefs, FileRefChip } from './file-references.js'

const URL_HOST_TAIL_RE = /^@[^\s"'`<>()[\]{}]+/
const SESSION_REF_RE = /@\[((?:\\.|[^\]\\])*)\]\(dsh-session:([A-Za-z0-9_-]+)\)/g
const SKILL_BOUNDARY_BEFORE_RE = /(?:^|[\s([{"'「『（【《〈,:;，。！？、])/u
const SKILL_BOUNDARY_AFTER_RE = /^(?:$|[\s.,;:!?)\]}"'」』）】》〉，。；：！？、])/u
const STANDALONE_SKILL_RE = /\/([a-zA-Z][a-zA-Z0-9_-]{0,63})/g

export function decodeSessionRefPayload(payload) {
  if (typeof payload !== 'string' || payload === '') return null
  try {
    const base64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4))
    const binary = typeof atob === 'function'
      ? atob(base64 + pad)
      : Buffer.from(base64 + pad, 'base64').toString('binary')
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    const text = new TextDecoder().decode(bytes)
    const parsed = JSON.parse(text)
    if (typeof parsed === 'string' && parsed !== '') return parsed
    if (parsed && typeof parsed === 'object' && typeof parsed.sessionId === 'string' && parsed.sessionId !== '') {
      return parsed.sessionId
    }
    return null
  } catch {
    return null
  }
}

export function extractSessionRefs(text) {
  if (typeof text !== 'string' || !text.includes('(dsh-session:')) return []
  const refs = []
  SESSION_REF_RE.lastIndex = 0
  let match
  while ((match = SESSION_REF_RE.exec(text)) !== null) {
    const rawLabel = match[1].replace(/\\([\\\]])/g, '$1')
    const payload = match[2]
    const sessionId = decodeSessionRefPayload(payload)
    refs.push({
      start: match.index,
      end: match.index + match[0].length,
      raw: match[0],
      label: rawLabel || sessionId || payload,
      sessionId,
      payload,
    })
  }
  return refs
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractSkillTokens(text, skillNames) {
  if (typeof text !== 'string' || !text.includes('/')) return []
  const known = Array.isArray(skillNames)
    ? [...new Set(skillNames.filter(name => typeof name === 'string' && name.trim() !== '').map(name => name.trim()))]
      .sort((a, b) => b.length - a.length)
    : []
  const pattern = known.length > 0
    ? new RegExp(`/(${known.map(escapeRegExp).join('|')}|[a-zA-Z][a-zA-Z0-9_-]{0,63})`, 'g')
    : STANDALONE_SKILL_RE
  const tokens = []
  pattern.lastIndex = 0
  let match
  while ((match = pattern.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    const before = start > 0 ? text[start - 1] : ''
    const after = text.slice(end)
    if (start > 0 && !SKILL_BOUNDARY_BEFORE_RE.test(before)) continue
    if (after.startsWith('/')) continue
    if (!SKILL_BOUNDARY_AFTER_RE.test(after)) continue
    // Avoid mistaking file names like `/foo.txt` for an implicit skill unless explicitly in `skillNames`.
    if (after.startsWith('.') && !known.includes(match[1])) continue
    tokens.push({
      start,
      end,
      raw: match[0],
      name: match[1],
    })
  }
  return tokens
}

function pushTextWithSkills(segments, text, skillNames) {
  if (text === '') return
  const skills = extractSkillTokens(text, skillNames)
  if (skills.length === 0) {
    segments.push({ kind: 'text', text })
    return
  }
  let cursor = 0
  for (const skill of skills) {
    if (skill.start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, skill.start) })
    segments.push({ kind: 'skill', raw: skill.raw, name: skill.name })
    cursor = skill.end
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) })
}

/**
 * Splits `text` into ordered non-overlapping segments of kinds:
 * `'text' | 'secret' | 'session' | 'mention' | 'file' | 'skill'`.
 * When `fullText` is provided (e.g. for folded messages), secret detection runs on `fullText`
 * and projects onto `text`, preventing fold cuts from unmasking credentials or changing keys.
 */
export function tokenizeUserText(text, { bots = [], detectFiles = true, fullText = null, time, mentionRefs, skillNames } = {}) {
  if (typeof text !== 'string' || text === '') return []
  const secrets = typeof fullText === 'string' && fullText !== text
    ? projectSecretsToSlice(fullText, text)
    : detectSecrets(text)
  const segments = []
  let cursor = 0

  const pushPlainFragment = (chunk, baseOffset) => {
    if (chunk === '') return
    const mentionParts = bots.length > 0
      ? userTextParts(chunk, bots, undefined, time, sliceMentionRefs(mentionRefs, baseOffset, baseOffset + chunk.length))
      : [{ text: chunk }]
    for (const part of mentionParts) {
      if (part.bot) {
        segments.push({ kind: 'mention', bot: part.bot, label: part.label })
        continue
      }
      if (!detectFiles) {
        pushTextWithSkills(segments, part.text, skillNames)
        continue
      }
      const refs = extractUserFileRefs(part.text)
      if (refs.length === 0) {
        pushTextWithSkills(segments, part.text, skillNames)
        continue
      }
      let refCursor = 0
      for (const ref of refs) {
        if (ref.start > refCursor) {
          pushTextWithSkills(segments, part.text.slice(refCursor, ref.start), skillNames)
        }
        segments.push({ kind: 'file', raw: ref.raw, target: ref.target })
        refCursor = ref.end
      }
      if (refCursor < part.text.length) {
        pushTextWithSkills(segments, part.text.slice(refCursor), skillNames)
      }
    }
  }

  const pushNonSecret = (chunk, { afterUrlPassword = false } = {}) => {
    if (chunk === '') return
    let rest = chunk
    if (afterUrlPassword && rest.startsWith('@')) {
      const tail = URL_HOST_TAIL_RE.exec(rest)
      if (tail) {
        segments.push({ kind: 'text', text: tail[0] })
        rest = rest.slice(tail[0].length)
        if (rest === '') return
      }
    }
    const baseOffset = cursor + chunk.length - rest.length
    const sessionRefs = extractSessionRefs(rest)
    if (sessionRefs.length === 0) {
      pushPlainFragment(rest, baseOffset)
      return
    }
    let sCursor = 0
    for (const ref of sessionRefs) {
      if (ref.start > sCursor) {
        pushPlainFragment(rest.slice(sCursor, ref.start), baseOffset + sCursor)
      }
      segments.push({ kind: 'session', raw: ref.raw, label: ref.label, sessionId: ref.sessionId })
      sCursor = ref.end
    }
    if (sCursor < rest.length) {
      pushPlainFragment(rest.slice(sCursor), baseOffset + sCursor)
    }
  }

  let prevKind = null
  for (const span of secrets) {
    if (span.start > cursor) {
      pushNonSecret(text.slice(cursor, span.start), { afterUrlPassword: prevKind === 'url-password' })
    }
    segments.push({ kind: 'secret', span })
    cursor = span.end
    prevKind = span.kind
  }
  if (cursor < text.length) {
    pushNonSecret(text.slice(cursor), { afterUrlPassword: prevKind === 'url-password' })
  }
  return segments
}

/**
 * Returns the text that Copy should put on the clipboard: keeps unrevealed credentials
 * masked and copies revealed credentials as raw text.
 */
export function copyableUserText(text, revealedKeys) {
  return maskSecrets(text ?? '', revealedKeys)
}

function SecretSpan({ span, revealed, interactive, onToggle }) {
  const toggleLabel = revealed ? t('Hide secret') : t('Reveal secret')
  const shown = revealed ? span.raw : span.masked
  return h('span', {
    className: `dsb-secret${revealed ? ' is-revealed' : ''}`,
    'data-secret-masked': revealed ? undefined : '',
    'data-secret-kind': span.kind,
  },
  h('span', { className: 'dsb-secret-val' }, shown),
  interactive
    ? h('button', {
      type: 'button',
      className: 'dsb-secret-toggle',
      'aria-pressed': revealed,
      'aria-label': toggleLabel,
      title: toggleLabel,
      onClick: (event) => {
        event.stopPropagation()
        onToggle?.(span.key)
      },
    }, revealed ? h(HideIcon) : h(EyeIcon))
    : null)
}

/**
 * Renders user message text with credential masking, per-secret reveal toggles,
 * session references (`@[label](dsh-session:...)`), Bot @mentions,
 * clickable file/folder references, and `/skill` chips.
 */
export function UserMessageText({
  text,
  fullText = null,
  time,
  mentionRefs,
  skillNames,
  bots = [],
  revealedSecrets = null,
  onToggleSecret,
  onOpenBot,
  onOpenSession,
  onOpenSkill,
  onOpenFile,
  onRevealFolder,
  interactive = true,
}) {
  const canOpenFiles = interactive && (typeof onOpenFile === 'function' || typeof onRevealFolder === 'function')
  const openSession = onOpenSession ?? onOpenBot
  const segments = useMemo(
    () => tokenizeUserText(text ?? '', { bots, detectFiles: canOpenFiles, fullText, time, mentionRefs, skillNames }),
    [text, fullText, bots, canOpenFiles, time, mentionRefs, skillNames],
  )
  return segments.map((seg, index) => {
    if (seg.kind === 'secret') {
      const revealed = interactive && revealedSecrets instanceof Set && revealedSecrets.has(seg.span.key)
      return h(SecretSpan, {
        key: `s:${seg.span.key}:${index}`,
        span: seg.span,
        revealed,
        interactive,
        onToggle: onToggleSecret,
      })
    }
    if (seg.kind === 'session') {
      const chipLabel = `@${seg.label}`
      if (interactive && typeof openSession === 'function' && seg.sessionId) {
        return h('button', {
          key: `sr:${index}`,
          type: 'button',
          className: 'dsb-sref-chip',
          'data-session-ref': seg.sessionId,
          title: seg.label,
          onClick: () => openSession(seg.sessionId),
        }, chipLabel)
      }
      return h('span', {
        key: `sr:${index}`,
        className: 'dsb-sref-chip is-static',
        'data-session-ref': seg.sessionId || undefined,
        title: seg.label,
      }, chipLabel)
    }
    if (seg.kind === 'mention') {
      if (!interactive || typeof onOpenBot !== 'function') {
        return h('span', { key: `m:${index}`, className: 'bt-umention is-static' },
          h(BotMark, { bot: seg.bot, size: 16 }), seg.label)
      }
      return h('button', {
        key: `m:${index}`,
        type: 'button',
        className: 'bt-umention',
        title: `@${seg.bot.name}`,
        onClick: () => onOpenBot(seg.bot.id),
      }, h(BotMark, { bot: seg.bot, size: 16 }), seg.label)
    }
    if (seg.kind === 'file') {
      return h(FileRefChip, {
        key: `f:${index}`,
        target: seg.target,
        onOpenFile,
        onRevealFolder,
      })
    }
    if (seg.kind === 'skill') {
      if (interactive && typeof onOpenSkill === 'function') {
        return h('button', {
          key: `sk:${index}`,
          type: 'button',
          className: 'dsb-skill-chip',
          'data-skill': seg.name,
          title: seg.raw,
          onClick: () => onOpenSkill(seg.name),
        }, seg.raw)
      }
      return h('span', {
        key: `sk:${index}`,
        className: 'dsb-skill-chip is-static',
        'data-skill': seg.name,
        title: seg.raw,
      }, seg.raw)
    }
    return h(Fragment, { key: `t:${index}` }, seg.text)
  })
}
