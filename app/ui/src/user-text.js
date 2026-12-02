// User message text renderer for the desktop app's own window.
// Applies a deterministic, non-overlapping priority pipeline:
//   1. Markdown blockquote blocks (`> ...`) rendered as structured quote blocks
//   2. Credential masking (per-secret reveal toggle; masked by default)
//   3. Bot @mentions (when bots are provided)
//   4. File and folder references (`@path`, `@"quoted"`, explicit paths)
import { createElement as h, Fragment, useMemo, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { EyeIcon, HideIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { userTextParts } from '../../../ds-bot/src/client/user-message.js'
import { detectSecrets, maskSecrets, projectSecretsToSlice } from '../../../ds-bot/src/shared/secret-mask.js'
import { sliceMentionRefs } from '../../../ds-bot/src/shared/mentions.js'
import { extractUserFileRefs, FileRefChip } from './file-references.js'

const URL_HOST_TAIL_RE = /^@[^\s"'`<>()[\]{}]+/
const QUOTE_LINE_RE = /^>[ \t]?/
const QUOTE_CLAMP_LINES = 3
const QUOTE_CLAMP_CHARS = 180

function findSliceBaseOffset(source, slice) {
  if (typeof source !== 'string' || slice === source) return 0
  const strippedOffset = source.length - source.replace(/^(\s*\n)+/, '').length
  if (source.startsWith(slice, strippedOffset)) return strippedOffset
  const idx = source.indexOf(slice)
  return idx >= 0 ? idx : 0
}

function projectSpansToRange(fullSpans, source, sliceStart, sliceEnd) {
  if (!Array.isArray(fullSpans) || fullSpans.length === 0 || sliceEnd <= sliceStart) return []
  const projected = []
  for (const span of fullSpans) {
    if (span.end <= sliceStart || span.start >= sliceEnd) continue
    const visStart = Math.max(span.start, sliceStart)
    const visEnd = Math.min(span.end, sliceEnd)
    const start = visStart - sliceStart
    const end = visEnd - sliceStart
    if (visStart === span.start && visEnd === span.end) {
      projected.push({ ...span, start, end })
      continue
    }
    const raw = source.slice(visStart, visEnd)
    const relStart = visStart - span.start
    const masked = span.masked.slice(relStart, relStart + raw.length)
    projected.push({
      start,
      end,
      kind: span.kind,
      raw,
      masked: masked.length === raw.length ? masked : raw.replace(/[^\r\n]/g, '*'),
      key: span.key,
      clipped: true,
    })
  }
  return projected
}

/**
 * Splits `text` into ordered quote (`> ...`) and body blocks with exact source offsets.
 * Ordinary messages with no blockquote lines return a single `body` block.
 */
export function splitUserMessageBlocks(text) {
  if (typeof text !== 'string' || text === '') return []
  if (!/^>/m.test(text)) {
    return [{ kind: 'body', start: 0, end: text.length, text }]
  }

  const lines = []
  let pos = 0
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos)
    const end = nl === -1 ? text.length : nl
    const rawLine = text.slice(pos, end)
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const match = QUOTE_LINE_RE.exec(lineNoCr)
    lines.push({
      start: pos,
      end,
      nextStart: nl === -1 ? text.length : nl + 1,
      isQuote: match !== null,
      prefixLen: match ? match[0].length : 0,
      content: match ? lineNoCr.slice(match[0].length) : rawLine,
      contentEnd: pos + lineNoCr.length,
    })
    if (nl === -1) break
    pos = nl + 1
  }

  const blocks = []
  let i = 0
  while (i < lines.length) {
    if (lines[i].isQuote) {
      const quoteLines = []
      while (i < lines.length && lines[i].isQuote) {
        const ln = lines[i]
        quoteLines.push({
          contentStart: ln.start + ln.prefixLen,
          contentEnd: ln.contentEnd,
          text: ln.content,
        })
        i += 1
      }
      blocks.push({ kind: 'quote', lines: quoteLines })
      continue
    }
    const startIdx = i
    while (i < lines.length && !lines[i].isQuote) i += 1
    let bodyStart = lines[startIdx].start
    let bodyEnd = lines[i - 1].end
    // Trim blank separator lines adjacent to quote blocks without disturbing internal blank lines.
    const afterQuote = blocks.length > 0 && blocks.at(-1).kind === 'quote'
    const beforeQuote = i < lines.length && lines[i].isQuote
    if (afterQuote) {
      while (bodyStart < bodyEnd && (text[bodyStart] === '\r' || text[bodyStart] === '\n')) bodyStart += 1
    }
    if (beforeQuote) {
      while (bodyEnd > bodyStart && (text[bodyEnd - 1] === '\r' || text[bodyEnd - 1] === '\n')) bodyEnd -= 1
    }
    if (bodyEnd > bodyStart) {
      blocks.push({ kind: 'body', start: bodyStart, end: bodyEnd, text: text.slice(bodyStart, bodyEnd) })
    }
  }
  return blocks
}

function tokenizeSlice(text, { bots = [], detectFiles = true, secrets = [], time, mentionRefs } = {}) {
  if (typeof text !== 'string' || text === '') return []
  const segments = []
  let cursor = 0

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
    const offset = cursor + chunk.length - rest.length
    const mentionParts = bots.length > 0 ? userTextParts(rest, bots, undefined, time, sliceMentionRefs(mentionRefs, offset, offset + rest.length)) : [{ text: rest }]
    for (const part of mentionParts) {
      if (part.bot) {
        segments.push({ kind: 'mention', bot: part.bot, label: part.label })
        continue
      }
      if (!detectFiles) {
        if (part.text !== '') segments.push({ kind: 'text', text: part.text })
        continue
      }
      const refs = extractUserFileRefs(part.text)
      if (refs.length === 0) {
        if (part.text !== '') segments.push({ kind: 'text', text: part.text })
        continue
      }
      let refCursor = 0
      for (const ref of refs) {
        if (ref.start > refCursor) {
          segments.push({ kind: 'text', text: part.text.slice(refCursor, ref.start) })
        }
        segments.push({ kind: 'file', raw: ref.raw, target: ref.target })
        refCursor = ref.end
      }
      if (refCursor < part.text.length) {
        segments.push({ kind: 'text', text: part.text.slice(refCursor) })
      }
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
 * Splits `text` into ordered non-overlapping segments of kinds:
 * `'text' | 'secret' | 'mention' | 'file'`.
 * When `fullText` is provided (e.g. for folded messages), secret detection runs on `fullText`
 * and projects onto `text`, preventing fold cuts from unmasking credentials or changing keys.
 */
export function tokenizeUserText(text, { bots = [], detectFiles = true, fullText = null, time, mentionRefs } = {}) {
  if (typeof text !== 'string' || text === '') return []
  const secrets = typeof fullText === 'string' && fullText !== text
    ? projectSecretsToSlice(fullText, text)
    : detectSecrets(text)
  return tokenizeSlice(text, { bots, detectFiles, secrets, time, mentionRefs })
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

function renderSegments(segments, { interactive, revealedSecrets, onToggleSecret, onOpenBot, onOpenFile, onRevealFolder, keyPrefix = '' }) {
  return segments.map((seg, index) => {
    if (seg.kind === 'secret') {
      const revealed = interactive && revealedSecrets instanceof Set && revealedSecrets.has(seg.span.key)
      return h(SecretSpan, {
        key: `${keyPrefix}s:${seg.span.key}:${index}`,
        span: seg.span,
        revealed,
        interactive,
        onToggle: onToggleSecret,
      })
    }
    if (seg.kind === 'mention') {
      if (!interactive || typeof onOpenBot !== 'function') {
        return h('span', { key: `${keyPrefix}m:${index}`, className: 'bt-umention is-static' },
          h(BotMark, { bot: seg.bot, size: 16 }), seg.label)
      }
      return h('button', {
        key: `${keyPrefix}m:${index}`,
        type: 'button',
        className: 'bt-umention',
        title: `@${seg.bot.name}`,
        onClick: () => onOpenBot(seg.bot.id),
      }, h(BotMark, { bot: seg.bot, size: 16 }), seg.label)
    }
    if (seg.kind === 'file') {
      return h(FileRefChip, {
        key: `${keyPrefix}f:${index}`,
        target: seg.target,
        onOpenFile,
        onRevealFolder,
      })
    }
    return h(Fragment, { key: `${keyPrefix}t:${index}` }, seg.text)
  })
}

function UserQuoteBlock({ lines, renderOpts, interactive }) {
  const [expanded, setExpanded] = useState(false)
  const totalChars = lines.reduce((sum, ln) => sum + ln.text.length, 0)
  const canClamp = lines.length > QUOTE_CLAMP_LINES || totalChars > QUOTE_CLAMP_CHARS
  const clamped = canClamp && !expanded
  return h('blockquote', { className: 'dsb-uquote', 'data-clamped': clamped || undefined },
    h('span', { className: 'dsb-uquote-mark', 'aria-hidden': true }, '“'),
    h('div', { className: 'dsb-uquote-body' },
      h('div', { className: 'dsb-uquote-text' },
        lines.map((ln, idx) => h(Fragment, { key: `ql:${idx}` },
          idx > 0 ? '\n' : null,
          renderSegments(ln.segments, { ...renderOpts, keyPrefix: `ql${idx}:` })))),
      canClamp && interactive
        ? h('button', {
          type: 'button',
          className: 'dsb-uquote-toggle',
          'aria-expanded': expanded,
          onClick: (event) => {
            event.stopPropagation()
            setExpanded(v => !v)
          },
        }, expanded ? t('Collapse') : t('Expand'))
        : null))
}

/**
 * Renders user message text with structured blockquote cards, credential masking,
 * per-secret reveal toggles, Bot @mentions, and clickable file/folder references.
 */
export function UserMessageText({
  text,
  fullText = null,
  time,
  mentionRefs,
  bots = [],
  revealedSecrets = null,
  onToggleSecret,
  onOpenBot,
  onOpenFile,
  onRevealFolder,
  interactive = true,
}) {
  const canOpenFiles = interactive && (typeof onOpenFile === 'function' || typeof onRevealFolder === 'function')
  const raw = text ?? ''
  const blocks = useMemo(() => {
    const parsed = splitUserMessageBlocks(raw)
    if (parsed.length === 0) return []
    const hasQuotes = parsed.some(b => b.kind === 'quote')
    if (!hasQuotes) {
      return [{
        kind: 'flat',
        segments: tokenizeUserText(raw, { bots, detectFiles: canOpenFiles, fullText, time, mentionRefs }),
      }]
    }
    const source = typeof fullText === 'string' && fullText !== '' ? fullText : raw
    const fullSpans = detectSecrets(source)
    const baseOffset = findSliceBaseOffset(source, raw)
    return parsed.map((block) => {
      if (block.kind === 'quote') {
        return {
          kind: 'quote',
          lines: block.lines.map((ln) => {
            const secrets = projectSpansToRange(fullSpans, source, baseOffset + ln.contentStart, baseOffset + ln.contentEnd)
            const refs = sliceMentionRefs(mentionRefs, ln.contentStart, ln.contentEnd)
            return {
              text: ln.text,
              segments: tokenizeSlice(ln.text, { bots, detectFiles: canOpenFiles, secrets, time, mentionRefs: refs }),
            }
          }),
        }
      }
      const secrets = projectSpansToRange(fullSpans, source, baseOffset + block.start, baseOffset + block.end)
      const refs = sliceMentionRefs(mentionRefs, block.start, block.end)
      return {
        kind: 'body',
        segments: tokenizeSlice(block.text, { bots, detectFiles: canOpenFiles, secrets, time, mentionRefs: refs }),
      }
    })
  }, [raw, fullText, bots, canOpenFiles, time, mentionRefs])

  const renderOpts = { interactive, revealedSecrets, onToggleSecret, onOpenBot, onOpenFile, onRevealFolder }
  if (blocks.length === 1 && blocks[0].kind === 'flat') {
    return renderSegments(blocks[0].segments, renderOpts)
  }
  return h('div', { className: 'dsb-ublocks' }, blocks.map((block, index) => (
    block.kind === 'quote'
      ? h(UserQuoteBlock, { key: `q:${index}`, lines: block.lines, renderOpts, interactive })
      : h('div', { key: `b:${index}`, className: 'dsb-ubody-part' }, renderSegments(block.segments, { ...renderOpts, keyPrefix: `b${index}:` }))
  )))
}
