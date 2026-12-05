// The code boundaries used by host consumers that read Markdown prose.
// Keep the original characters, including delimiters and line endings.
function* inlineCodeRanges(text, start, end) {
  const paragraph = text.slice(start, end)
  const runs = Array.from(paragraph.matchAll(/`+/g), match => ({
    start: match.index,
    end: match.index + match[0].length,
    close: undefined,
  }))
  const nextByWidth = new Map()

  // Index the next matching run once, so many unmatched openers never rescan
  // the rest of the paragraph. A backslash only escapes an opening backtick.
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const run = runs[i]
    let slash = run.start
    while (slash > 0 && paragraph[slash - 1] === '\\') slash -= 1
    const escaped = (run.start - slash) % 2
    const width = run.end - run.start
    if (width > escaped) run.close = nextByWidth.get(width - escaped)
    nextByWidth.set(width, i)
    run.start += escaped
  }

  for (let i = 0; i < runs.length; i += 1) {
    const { start: open, close } = runs[i]
    if (close === undefined) continue
    yield [start + open, start + runs[close].end]
    i = close
  }
}

function* codeRanges(text) {
  let paragraph = 0
  let atBlockStart = true
  let fence
  let indent
  for (const { 0: line, 1: body, index } of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    if (line === '') break
    const end = index + line.length
    const marker = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(body)
    if (fence !== undefined) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length
        && /^[ \t]*$/.test(marker[2])) {
        yield [fence.start, end]
        fence = undefined
        paragraph = end
        atBlockStart = true
      }
      continue
    }

    const blank = /^[ \t]*$/.test(body)
    const indented = /^(?: {4}| {0,3}\t)/.test(body)
    if (indent !== undefined) {
      // Blank lines can continue a block without extending its last content line.
      if (blank) continue
      if (indented) {
        indent.end = index + body.length
        continue
      }
      yield [indent.start, indent.end]
      indent = undefined
      paragraph = index
      atBlockStart = true
    }

    // A fence may interrupt prose. Four spaces at a block start make
    // an indented code block, even when the line contains fence markers.
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      yield* inlineCodeRanges(text, paragraph, index)
      fence = { start: index, marker: marker[1] }
    } else if (blank) {
      yield* inlineCodeRanges(text, paragraph, index)
      paragraph = end
      atBlockStart = true
    } else if (atBlockStart && indented) {
      indent = { start: index, end: index + body.length }
    } else if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*$|(?:=+|-+)[ \t]*$)/.test(body)) {
      // A heading, thematic break or setext underline is a whole block,
      // so a stray backtick on either side cannot pair across it.
      yield* inlineCodeRanges(text, paragraph, index)
      yield* inlineCodeRanges(text, index, end)
      paragraph = end
      atBlockStart = false
    } else if (/^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(body)) {
      // Any indent, since nested items sit deeper than three spaces. A code span
      // still crosses lines inside one item.
      yield* inlineCodeRanges(text, paragraph, index)
      paragraph = index
      atBlockStart = false
    } else {
      atBlockStart = false
    }
  }
  if (fence !== undefined) yield [fence.start, text.length]
  else if (indent !== undefined) yield [indent.start, indent.end]
  else yield* inlineCodeRanges(text, paragraph, text.length)
}

// Like a split with a capture group: even entries are prose, odd entries code.
export function splitMarkdownCode(text) {
  const parts = []
  let start = 0
  for (const [open, close] of codeRanges(text)) {
    parts.push(text.slice(start, open), text.slice(open, close))
    start = close
  }
  parts.push(text.slice(start))
  return parts
}
