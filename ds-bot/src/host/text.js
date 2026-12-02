// Pure text helpers shared by the host modules: message text, names, model refs,
// cutting and estimating text, and the clock format of chat anchors.
import { COLORS, EXTRA_COLORS, LEGACY_COLORS, OWN_CHAT_LINE_MAX } from './constants.js'

// A color id saved under its legacy name reads as the current one.
export const currentColor = color => (typeof color === 'string' && Object.hasOwn(LEGACY_COLORS, color) ? LEGACY_COLORS[color] : color)
export const isColor = color => typeof color === 'string' && (COLORS.includes(color) || EXTRA_COLORS.includes(color) || /^#[0-9a-f]{6}$/i.test(color))

export const splitRef = (ref) => {
  const index = typeof ref === 'string' ? ref.indexOf('/') : -1
  return index > 0 ? { provider: ref.slice(0, index), model: ref.slice(index + 1) } : undefined
}

export const textOf = content => (Array.isArray(content) ? content : [])
  .filter(block => block?.type === 'text' && typeof block.text === 'string')
  .map(block => block.text)
  .join('\n')
  .trim()

export const normalize = value => String(value ?? '').trim().toLowerCase()

// Some OpenAI-compatible gateways inline the model's reasoning into the visible text
// stream as `<think>…</think>` / `<thinking>…</thinking>` markup instead of a separate
// reasoning part. That markup is never user-facing: a reply published from it keeps
// only the answer. This is a linear scanner, not a regex loop: the text is walked once
// per half (protected-region mapping, then copy/strip), so adversarial input cannot
// backtrack.
//
// Shielded from stripping (literal content — the answer may well discuss the tag):
// - Fenced code blocks. Any indentation is accepted for the fence line itself (fences
//   nested in Markdown lists sit deeper than the 3 spaces CommonMark grants at top
//   level, and an indented chunk of raw backticks is code either way). A fence is a
//   run of 3+ backticks or tildes; a backtick fence's info string must not contain a
//   backtick. The closer is a line of the same fence char whose run is AT LEAST as
//   long as the opener, with only spaces/tabs around it. An unclosed fence shields
//   through the end of the text.
// - Inline code spans: a backtick run of length k opened outside a fence, closed by a
//   later run of exactly length k. Inner runs inside an open span never close it and
//   never open spans of their own; spans cannot cross blank lines or fences; a span
//   still open at the end of the text is literal text and shields nothing.
//
// Stripped: nested `<think>`/`<thinking>` spans (case-insensitive, optional
// whitespace/attributes like `<think …>` or `</think >`, self-closing forms dropped
// bare), an unclosed trailing span through the end of the text (the stream was cut
// mid-reasoning), and dangling closers outside any span. Inside an open reasoning
// span shielding is ignored — a stray backtick inside the reasoning must not keep the
// reasoning (or what follows it) alive.
//
// Only the join points of actually-stripped regions are normalized: whitespace
// around a strip collapses to at most one blank line (or one space when no line
// break was involved), leading/trailing whitespace of a strip at the text edge is
// dropped. Text nothing was stripped from is returned byte for byte.
const lower = text => text.toLowerCase()
const isWsChar = ch => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'

// Maps the protected regions (fenced blocks and closed inline code spans) as
// half-open ranges, merged and sorted by start. Linear: every position advances the
// scan, inline spans match through a per-length earliest-opener table whose entries
// are dropped once each, and ranges are recorded in non-decreasing end order so a
// tail merge needs no sort.
const protectedCodeRanges = (text) => {
  const n = text.length
  const merged = []
  // length -> position of the earliest unmatched inline opener of that length
  const inlineOpeners = new Map()
  const closeSpan = (openPos, closeEnd) => {
    const tail = merged.at(-1)
    if (tail !== undefined && tail.end >= openPos) {
      if (closeEnd > tail.end) tail.end = closeEnd
    } else {
      merged.push({ start: openPos, end: closeEnd })
    }
    for (const [len, pos] of inlineOpeners) if (pos >= openPos) inlineOpeners.delete(len)
  }
  const clearInline = () => inlineOpeners.clear()
  let pos = 0
  let atLineStart = true
  let lineBlank = true
  while (pos < n) {
    if (atLineStart) {
      // Indentation is consumed in one jump: spaces can never open or close anything,
      // and re-measuring them per character would be quadratic on long padded lines.
      let p = pos
      while (p < n && (text[p] === ' ' || text[p] === '\t')) p += 1
      pos = p
      // Fence opener: optional indentation, then 3+ backticks or tildes.
      if ((text[p] === '`' || text[p] === '~') && p + 2 < n && text[p + 1] === text[p] && text[p + 2] === text[p]) {
        const ch = text[p]
        let runEnd = p
        while (runEnd < n && text[runEnd] === ch) runEnd += 1
        const openLen = runEnd - p
        const lineEnd = text.indexOf('\n', runEnd)
        const infoEnd = lineEnd === -1 ? n : lineEnd
        const info = text.slice(runEnd, infoEnd)
        if (ch !== '`' || !info.includes('`')) {
          clearInline()
          // Inside the fence: scan line by line for a closing fence, the same char in
          // a run at least as long as the opener with nothing but space around it.
          let cur = lineEnd === -1 ? n : lineEnd + 1
          let end = n
          for (;;) {
            if (cur >= n) { end = n; break }
            const bodyLineEnd = text.indexOf('\n', cur)
            const lineStop = bodyLineEnd === -1 ? n : bodyLineEnd
            let q = cur
            while (q < lineStop && (text[q] === ' ' || text[q] === '\t')) q += 1
            if (text[q] === ch) {
              let closeRunEnd = q
              while (closeRunEnd < lineStop && text[closeRunEnd] === ch) closeRunEnd += 1
              let rest = closeRunEnd
              while (rest < lineStop && (text[rest] === ' ' || text[rest] === '\t')) rest += 1
              if (closeRunEnd - q >= openLen && rest >= lineStop) {
                end = bodyLineEnd === -1 ? n : bodyLineEnd + 1
                break
              }
            }
            if (bodyLineEnd === -1) { end = n; break }
            cur = bodyLineEnd + 1
          }
          closeSpan(pos, end)
          pos = end
          atLineStart = true
          lineBlank = true
          continue
        }
      }
    }
    const ch = text[pos]
    if (ch === '\n') {
      if (lineBlank) clearInline()
      atLineStart = true
      lineBlank = true
      pos += 1
      continue
    }
    if (!isWsChar(ch)) lineBlank = false
    if (ch !== '`') {
      atLineStart = false
      pos += 1
      continue
    }
    // A maximal backtick run outside any fence: closes the earliest unmatched opener
    // of the exact same length, otherwise opens a span of its own.
    let runEnd = pos
    while (runEnd < n && text[runEnd] === '`') runEnd += 1
    const length = runEnd - pos
    const openPos = inlineOpeners.get(length)
    if (openPos !== undefined) closeSpan(openPos, runEnd)
    else inlineOpeners.set(length, pos)
    atLineStart = false
    pos = runEnd
  }
  return merged
}

// Reads `<think…>`-family markup at `at` (which must be '<'): openers allow
// attributes and whitespace before '>', closers only whitespace. Returns
// { kind: 'open' | 'close', end } one past '>', or undefined when this is not one
// of the tags — unknown angle brackets are literal text.
const parseThinkTag = (text, at) => {
  const n = text.length
  let p = at + 1
  let closing = false
  if (text[p] === '/') { closing = true; p += 1 }
  if (p >= n || (text[p] !== 't' && text[p] !== 'T')) return undefined
  const rest = lower(text.slice(p, p + 8))
  const len = rest.startsWith('thinking') ? 8 : rest.startsWith('think') ? 5 : 0
  if (len === 0) return undefined
  const boundary = text.charCodeAt(p + len)
  if (!(Number.isNaN(boundary) || boundary <= 32 || text[p + len] === '>' || text[p + len] === '/')) return undefined
  p += len
  const gt = text.indexOf('>', p)
  if (gt === -1) return undefined
  if (closing) {
    for (let q = p; q < gt; q += 1) if (!isWsChar(text[q])) return undefined
    return { kind: 'close', end: gt + 1 }
  }
  // An opener: anything but newlines up to the closing '>' is attributes; a trailing
  // '/' (before whitespace) makes it self-closing.
  let selfClosing = false
  for (let q = gt - 1; q >= p; q -= 1) {
    if (isWsChar(text[q])) continue
    selfClosing = text[q] === '/'
    break
  }
  return { kind: 'open', selfClosing, end: gt + 1 }
}

export const stripReasoning = (input) => {
  const text = String(input ?? '')
  if (!/<\/?think/i.test(text)) return text
  const n = text.length
  const ranges = protectedCodeRanges(text)
  let rangeIndex = 0
  // Monotone over merged ranges: whether position `at` starts inside a protected span.
  const shielded = (at) => {
    while (rangeIndex < ranges.length && ranges[rangeIndex].end <= at) rangeIndex += 1
    const range = ranges[rangeIndex]
    return range !== undefined && range.start <= at && at < range.end
  }
  let out = ''
  let depth = 0
  // Joins the text across a stripped region: leading/trailing edge whitespace of the
  // strip goes entirely, an inner join keeps at most one blank line (or one space
  // where neither side broke a line), and untouched text is never renormalized.
  const joinAt = (from) => {
    let tailNL = 0
    while (out !== '' && isWsChar(out[out.length - 1])) {
      if (out[out.length - 1] === '\n') tailNL += 1
      out = out.slice(0, -1)
    }
    let p = from
    let headNL = 0
    while (p < n && isWsChar(text[p]) && !shielded(p)) {
      if (text[p] === '\n') headNL += 1
      p += 1
    }
    if (out !== '' && p < n) {
      const newlines = tailNL + headNL
      out += newlines === 0 ? ' ' : `\n${newlines >= 2 ? '\n' : ''}`
    }
    return p
  }
  let pos = 0
  for (;;) {
    const lt = text.indexOf('<', pos)
    if (lt === -1) {
      if (depth === 0) out += text.slice(pos)
      else pos = joinAt(n)
      break
    }
    if (depth === 0) out += text.slice(pos, lt)
    if (shielded(lt) && depth === 0) {
      out += text[lt]
      pos = lt + 1
      continue
    }
    const tag = parseThinkTag(text, lt)
    if (tag === undefined) {
      if (depth === 0) out += text[lt]
      pos = lt + 1
      continue
    }
    if (tag.kind === 'open') {
      if (tag.selfClosing) {
        if (depth === 0) pos = joinAt(tag.end)
        else pos = tag.end
      } else {
        depth += 1
        pos = tag.end
      }
      continue
    }
    if (depth === 0) {
      // A dangling closer drops like any other stray reasoning markup.
      pos = joinAt(tag.end)
      continue
    }
    depth -= 1
    pos = tag.end
    if (depth === 0) pos = joinAt(pos)
  }
  return out
}

export const unquote = text => String(text ?? '').trim().replace(/^["'“”「『《]+|["'“”」』》]+$/g, '').trim()

export const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The part of a long message around the first match, so a search hit stays visible.
// Both ends are snapped to a character boundary: an offset can land between the two
// halves of an astral character, and slicing there puts a lone surrogate into the chat
// line, which every platform renders as a replacement character.
export const excerpt = (text, wanted, max = OWN_CHAT_LINE_MAX) => {
  if (text.length <= max) return text
  const found = wanted === '' ? -1 : text.toLowerCase().indexOf(wanted)
  let start = found === -1 ? 0 : Math.max(0, found - 120)
  if (isLowSurrogate(text.charCodeAt(start))) start += 1
  const end = startOfCut(text, Math.min(text.length, start + max))
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}…`
}

const isHighSurrogate = code => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = code => code >= 0xdc00 && code <= 0xdfff
// The offset to stop at so the slice never ends on the high half of a pair.
const startOfCut = (text, at) => (at > 0 && at < text.length && isHighSurrogate(text.charCodeAt(at - 1)) ? at - 1 : at)

// An upper bound: a CJK character is about one token, other text about a third.
export const estimateTokens = (text) => {
  let tokens = 0
  for (const char of text) tokens += char.codePointAt(0) > 0x2e7f ? 1 : 0.34
  return Math.ceil(tokens)
}
export const clip = (text, max, rest) => (text.length > max ? `${text.slice(0, max)}… (cut; ${rest})` : text)
// The first `max` UTF-16 units of a text, never half of a character.
export const headOf = (text, max) => (text.length <= max ? text : text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1]) ? max - 1 : max))

export const createClock = (timeZone) => {
  const clockFormat = new Intl.DateTimeFormat('en-CA', {
    ...(timeZone ? { timeZone } : {}),
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  return time => (Number.isFinite(time) ? clockFormat.format(time).replace(',', '') : '?')
}

// The prompts in a due scheduled task's message. DSH frames it for the model: one
// task as `reminder_prompt_json: "…"`, several as `reminders_json: [{reminder_prompt}]`.
export function reminderPrompts(text) {
  const one = /^reminder_prompt_json: (.*)$/m.exec(String(text ?? ''))
  const batch = /^reminders_json: (.*)$/m.exec(String(text ?? ''))
  try {
    const prompts = [...(one ? [JSON.parse(one[1])] : []), ...(batch ? JSON.parse(batch[1]).map(entry => entry?.reminder_prompt) : [])]
    return prompts.filter(prompt => typeof prompt === 'string' && prompt.trim() !== '')
  } catch {
    return []
  }
}
