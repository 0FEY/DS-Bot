// Structural closed-allowlist guard for every composer-adjacent mount surface
// across both Desktop (`app/ui/src/composer-area.js`, `app/ui/src/chat.js`) and
// the DSH plugin (`ds-bot/src/client/index.js`).
//
// Unlike name-based blacklists (which trivially break if a component is renamed),
// this guard lexes JavaScript (strings, nested template `${...}`, regex literals,
// comments) and extracts EVERY rendered child expression / registration inside
// the guarded mount containers, enforcing a closed allowlist in
// `ds-bot/test/composer-slot-allowlist.json`:
//
//   1. `dshInputDock`         — `shadow('conversation.input.dock', ...)` in `ds-bot/src/client/index.js`
//   2. `dshComposerDock`      — `shadow('conversation.composer.dock', ...)` in `ds-bot/src/client/index.js`
//   3. `desktopComposerRoot`  — direct children of `.dsb-composer-root` in `app/ui/src/composer-area.js`
//   4. `desktopCardDock`      — every child inside `CardDock` in `app/ui/src/composer-area.js`
//   5. `desktopComposerWrap`  — direct children of `.dsb-composer-wrap` in `app/ui/src/composer-area.js`
//   6. `desktopChatRoot`      — direct children of `.dsb-chat` in `app/ui/src/chat.js`
//   7. `desktopClassicConv`   — direct children of `.dsb-classic-conversation` in `app/ui/src/chat.js`
//
// Any newly added component, dock(), shadow() registration, helper call, or bare
// element — regardless of what it is named — fails CI immediately unless it is
// explicitly added to `composer-slot-allowlist.json` (which in turn is gated by
// `pr-merge-guard.yml` on `dev`).
//
// CLI:
//   node scripts/composer-slot-guard.mjs          prints current extracted slots
//   node scripts/composer-slot-guard.mjs --write  prunes removed `forbiddenLegacy` entries only
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = resolve(import.meta.dirname, '..')
const REPO = resolve(PLUGIN, '..')
export const ALLOWLIST_PATH = join(PLUGIN, 'test', 'composer-slot-allowlist.json')

const FILES = {
  clientIndex: join(PLUGIN, 'src', 'client', 'index.js'),
  composerArea: join(REPO, 'app', 'ui', 'src', 'composer-area.js'),
  chat: join(REPO, 'app', 'ui', 'src', 'chat.js'),
}

const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'case', 'throw', 'yield', 'await', 'of', 'else', 'do',
])

// Determine whether a `/` at `idx` in `src` begins a regex literal rather than division.
function isRegexStart(src, idx) {
  let j = idx - 1
  while (j >= 0 && /\s/.test(src[j])) j -= 1
  if (j < 0) return true
  const prev = src[j]
  if (prev === ')' || prev === ']' || prev === '}') return false
  if (/[0-9]/.test(prev)) return false
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let k = j
    while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k -= 1
    const word = src.slice(k + 1, j + 1)
    return REGEX_PRECEDING_KEYWORDS.has(word)
  }
  return true
}

function skipRegexLiteral(src, start) {
  let inClass = false
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) return i
    else if (ch === '\n' || ch === '\r') return start
    i += 1
  }
  return src.length - 1
}

function skipStringOrTemplate(src, start) {
  const quote = src[start]
  const n = src.length
  let i = start + 1
  while (i < n) {
    const ch = src[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (quote === '`' && ch === '$' && src[i + 1] === '{') {
      i = findMatchingClose(src, i + 1, '{', '}')
      if (i === -1) return n
      i += 1
      continue
    }
    if (ch === quote) return i
    i += 1
  }
  return n - 1
}

function findMatchingClose(src, openIdx, openChar, closeChar) {
  const n = src.length
  let depth = 0
  for (let i = openIdx; i < n; i += 1) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrTemplate(src, i)
      continue
    }
    if (ch === '/' && src[i + 1] !== '/' && src[i + 1] !== '*' && isRegexStart(src, i)) {
      i = skipRegexLiteral(src, i)
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

// Strip JS line and block comments while respecting strings, nested template `${...}`,
// and regex literals containing `//`, `/*`, quotes, or backticks.
export function stripJsComments(src) {
  let out = ''
  const n = src.length
  for (let i = 0; i < n; i += 1) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && src[i] !== '\n' && src[i] !== '\r') i += 1
      if (i < n) out += src[i]
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i += 1
      }
      out += ' '
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = skipStringOrTemplate(src, i)
      out += src.slice(i, end + 1)
      i = end
      continue
    }
    if (ch === '/' && isRegexStart(src, i)) {
      const end = skipRegexLiteral(src, i)
      out += src.slice(i, end + 1)
      i = end
      continue
    }
    out += ch
  }
  return out
}

export function splitTopLevel(src, sep = ',') {
  const parts = []
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let start = 0
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrTemplate(src, i)
      continue
    }
    if (ch === '/' && isRegexStart(src, i)) {
      i = skipRegexLiteral(src, i)
      continue
    }
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen -= 1
    else if (ch === '{') depthBrace += 1
    else if (ch === '}') depthBrace -= 1
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket -= 1
    else if (ch === sep && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      const piece = src.slice(start, i).trim()
      if (piece !== '') parts.push(piece)
      start = i + 1
    }
  }
  const tail = src.slice(start).trim()
  if (tail !== '') parts.push(tail)
  return parts
}

function findTopLevelTernary(expr) {
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let qIdx = -1
  let ternaryDepth = 0
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrTemplate(expr, i)
      continue
    }
    if (ch === '/' && isRegexStart(expr, i)) {
      i = skipRegexLiteral(expr, i)
      continue
    }
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen -= 1
    else if (ch === '{') depthBrace += 1
    else if (ch === '}') depthBrace -= 1
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket -= 1
    else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      if (ch === '?') {
        const next = expr[i + 1]
        if (next === '.' || next === '?') {
          i += 1
          continue
        }
        if (qIdx === -1) qIdx = i
        ternaryDepth += 1
      } else if (ch === ':' && qIdx !== -1) {
        ternaryDepth -= 1
        if (ternaryDepth === 0) {
          return {
            consequent: expr.slice(qIdx + 1, i).trim(),
            alternate: expr.slice(i + 1).trim(),
          }
        }
      }
    }
  }
  return null
}

function findTopLevelLogicalRight(expr, op) {
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let lastIdx = -1
  for (let i = 0; i < expr.length - 1; i += 1) {
    const ch = expr[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrTemplate(expr, i)
      continue
    }
    if (ch === '/' && isRegexStart(expr, i)) {
      i = skipRegexLiteral(expr, i)
      continue
    }
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen -= 1
    else if (ch === '{') depthBrace += 1
    else if (ch === '}') depthBrace -= 1
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket -= 1
    else if (depthParen === 0 && depthBrace === 0 && depthBracket === 0 && expr.slice(i, i + 2) === op) {
      lastIdx = i
      i += 1
    }
  }
  if (lastIdx === -1) return null
  return {
    left: expr.slice(0, lastIdx).trim(),
    right: expr.slice(lastIdx + 2).trim(),
  }
}

function stripOuterParens(expr) {
  let cur = expr.trim()
  while (cur.startsWith('(') && cur.endsWith(')')) {
    const close = findMatchingClose(cur, 0, '(', ')')
    if (close === cur.length - 1) cur = cur.slice(1, -1).trim()
    else break
  }
  return cur
}

function parseStringLiteral(expr) {
  const s = stripOuterParens(expr)
  if (s.length < 2) return null
  const q = s[0]
  if ((q === "'" || q === '"') && s[s.length - 1] === q) {
    if (skipStringOrTemplate(s, 0) === s.length - 1) return s.slice(1, -1)
  }
  return null
}

function parseCall(expr) {
  const s = stripOuterParens(expr)
  const m = /^([A-Za-z_$][A-Za-z0-9_$.]*)\s*\(/.exec(s)
  if (!m) return null
  const openIdx = s.indexOf('(', m[1].length)
  const closeIdx = findMatchingClose(s, openIdx, '(', ')')
  if (closeIdx !== s.length - 1) return null
  return {
    callee: m[1],
    args: splitTopLevel(s.slice(openIdx + 1, closeIdx), ','),
  }
}

function findAllCalls(src, calleeNames) {
  const targetSet = new Set(calleeNames)
  const results = []
  const n = src.length
  for (let i = 0; i < n; i += 1) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrTemplate(src, i)
      continue
    }
    if (ch === '/' && isRegexStart(src, i)) {
      i = skipRegexLiteral(src, i)
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const prev = i > 0 ? src[i - 1] : ''
      if (/[A-Za-z0-9_$.]/.test(prev)) continue
      let j = i + 1
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j += 1
      const name = src.slice(i, j)
      if (!targetSet.has(name)) {
        i = j - 1
        continue
      }
      let k = j
      while (k < n && /\s/.test(src[k])) k += 1
      if (src[k] === '(') {
        const close = findMatchingClose(src, k, '(', ')')
        if (close !== -1) {
          results.push({
            callee: name,
            start: i,
            end: close + 1,
            args: splitTopLevel(src.slice(k + 1, close), ','),
          })
        }
      }
      i = j - 1
    }
  }
  return results
}

function extractPropsField(propsExpr, key) {
  const s = stripOuterParens(propsExpr ?? '')
  if (!s.startsWith('{') || !s.endsWith('}')) return null
  const entries = splitTopLevel(s.slice(1, -1), ',')
  for (const entry of entries) {
    const colon = entry.indexOf(':')
    if (colon === -1) continue
    const rawKey = entry.slice(0, colon).trim()
    const cleanKey = parseStringLiteral(rawKey) ?? rawKey
    if (cleanKey === key) return entry.slice(colon + 1).trim()
  }
  return null
}

function extractClassNames(propsExpr) {
  const val = extractPropsField(propsExpr, 'className')
  if (!val) return []
  const lit = parseStringLiteral(val)
  if (lit !== null) return lit.split(/\s+/).filter(Boolean)
  const classes = []
  for (const m of val.matchAll(/['"]([^'"]+)['"]/g)) {
    for (const token of m[1].split(/\s+/)) {
      if (token) classes.push(token)
    }
  }
  return classes
}

// Flatten conditional expressions (`? :`, `&&`, `||`) and `Fragment` into
// every concrete leaf expression that can render in a slot.
export function unwrapBranches(expr) {
  const s = stripOuterParens(expr)
  if (s === '' || s === 'null' || s === 'undefined' || s === 'false' || s === 'true') return []

  const ternary = findTopLevelTernary(s)
  if (ternary) {
    return [...unwrapBranches(ternary.consequent), ...unwrapBranches(ternary.alternate)]
  }

  const andSplit = findTopLevelLogicalRight(s, '&&')
  if (andSplit) {
    return unwrapBranches(andSplit.right)
  }

  const orSplit = findTopLevelLogicalRight(s, '||')
  if (orSplit) {
    return [...unwrapBranches(orSplit.left), ...unwrapBranches(orSplit.right)]
  }

  const call = parseCall(s)
  if (call && (call.callee === 'h' || call.callee === 'createElement')) {
    const typeArg = stripOuterParens(call.args[0] ?? '')
    if (typeArg === 'Fragment' || typeArg === 'React.Fragment') {
      return call.args.slice(2).flatMap(unwrapBranches)
    }
  }

  return [s]
}

export function describeLeaf(expr) {
  const s = stripOuterParens(expr)
  if (IDENT_RE.test(s)) return `ident:${s}`

  const call = parseCall(s)
  if (call) {
    if (call.callee === 'dock') {
      const name = parseStringLiteral(call.args[0] ?? '') ?? '<dynamic>'
      const innerLeaves = unwrapBranches(call.args[1] ?? '')
      if (innerLeaves.length === 1) return `dock:${name}:${describeLeaf(innerLeaves[0])}`
      return `dock:${name}:<multi:${innerLeaves.map(describeLeaf).join('|')}>`
    }
    if (call.callee === 'h' || call.callee === 'createElement') {
      const rawType = stripOuterParens(call.args[0] ?? '')
      const tag = parseStringLiteral(rawType)
      if (tag !== null) {
        const classes = extractClassNames(call.args[1] ?? '')
        const cls = classes[0] ?? '(unnamed)'
        return `tag:${tag}.${cls}`
      }
      if (IDENT_RE.test(rawType)) return `component:${rawType}`
      return `component:<dynamic:${rawType.slice(0, 32)}>`
    }
  }

  return `expr:${s.replace(/\s+/g, ' ').slice(0, 48)}`
}

function addCount(map, key) {
  map[key] = (map[key] ?? 0) + 1
}

export function extractDshDocks(source) {
  const clean = stripJsComments(source)
  const dshInputDock = {}
  const dshComposerDock = {}

  for (const call of findAllCalls(clean, ['shadow'])) {
    const slot = parseStringLiteral(call.args[0] ?? '')
    if (slot !== 'conversation.input.dock' && slot !== 'conversation.composer.dock') continue
    const opts = call.args[1] ?? ''
    const idRaw = extractPropsField(opts, 'id')
    const id = parseStringLiteral(idRaw ?? '') ?? '<dynamic>'
    const compRaw = stripOuterParens(call.args[2] ?? '')
    const comp = IDENT_RE.test(compRaw) ? compRaw : `<dynamic:${compRaw.slice(0, 32)}>`
    const sig = `${id}:${comp}`
    if (slot === 'conversation.input.dock') addCount(dshInputDock, sig)
    else addCount(dshComposerDock, sig)
  }

  // Catch any direct non-shadow registration targeting conversation.input.dock or conversation.composer.dock.
  for (const call of findAllCalls(clean, ['register'])) {
    const slot = parseStringLiteral(call.args[0] ?? '')
    if (slot === 'conversation.input.dock') addCount(dshInputDock, `<direct-register>:${call.args.slice(1).join(',').slice(0, 40)}`)
    if (slot === 'conversation.composer.dock') addCount(dshComposerDock, `<direct-register>:${call.args.slice(1).join(',').slice(0, 40)}`)
  }

  return {
    dshInputDock,
    dshComposerDock,
    anchors: {
      dshInputDock: Object.keys(dshInputDock).length,
      dshComposerDock: Object.keys(dshComposerDock).length,
    },
  }
}

export function extractComposerAreaSlots(source) {
  const clean = stripJsComments(source)
  const desktopComposerRoot = {}
  const desktopCardDock = {}
  const desktopComposerWrap = {}
  let rootAnchors = 0
  let wrapAnchors = 0

  for (const call of findAllCalls(clean, ['h', 'createElement'])) {
    const tag = parseStringLiteral(call.args[0] ?? '')
    if (tag !== 'div') continue
    const classes = extractClassNames(call.args[1] ?? '')

    if (classes.includes('dsb-composer-root')) {
      rootAnchors += 1
      for (const childExpr of call.args.slice(2)) {
        for (const leaf of unwrapBranches(childExpr)) {
          const leafCall = parseCall(leaf)
          const leafType = leafCall && (leafCall.callee === 'h' || leafCall.callee === 'createElement')
            ? stripOuterParens(leafCall.args[0] ?? '')
            : null
          if (leafType === 'CardDock') {
            addCount(desktopComposerRoot, 'component:CardDock')
            for (const dockChild of leafCall.args.slice(2)) {
              for (const dockLeaf of unwrapBranches(dockChild)) {
                addCount(desktopCardDock, describeLeaf(dockLeaf))
              }
            }
          } else {
            addCount(desktopComposerRoot, describeLeaf(leaf))
          }
        }
      }
    }

    if (classes.includes('dsb-composer-wrap')) {
      wrapAnchors += 1
      for (const childExpr of call.args.slice(2)) {
        for (const leaf of unwrapBranches(childExpr)) {
          addCount(desktopComposerWrap, describeLeaf(leaf))
        }
      }
    }
  }

  return {
    desktopComposerRoot,
    desktopCardDock,
    desktopComposerWrap,
    anchors: { desktopComposerRoot: rootAnchors, desktopComposerWrap: wrapAnchors },
  }
}

export function extractChatSlots(source) {
  const clean = stripJsComments(source)
  const desktopChatRoot = {}
  const desktopClassicConv = {}
  let chatAnchors = 0
  let classicConvAnchors = 0

  for (const call of findAllCalls(clean, ['h', 'createElement'])) {
    const tag = parseStringLiteral(call.args[0] ?? '')
    const classes = extractClassNames(call.args[1] ?? '')

    if (tag === 'div' && classes.includes('dsb-chat')) {
      chatAnchors += 1
      for (const childExpr of call.args.slice(2)) {
        for (const leaf of unwrapBranches(childExpr)) {
          addCount(desktopChatRoot, describeLeaf(leaf))
        }
      }
    }

    if (tag === 'section' && classes.includes('dsb-classic-conversation')) {
      classicConvAnchors += 1
      for (const childExpr of call.args.slice(2)) {
        for (const leaf of unwrapBranches(childExpr)) {
          addCount(desktopClassicConv, describeLeaf(leaf))
        }
      }
    }
  }

  return {
    desktopChatRoot,
    desktopClassicConv,
    anchors: { desktopChatRoot: chatAnchors, desktopClassicConv: classicConvAnchors },
  }
}

export function scanComposerSlots(files = FILES) {
  const dsh = extractDshDocks(readFileSync(files.clientIndex, 'utf8'))
  const composer = extractComposerAreaSlots(readFileSync(files.composerArea, 'utf8'))
  const chat = extractChatSlots(readFileSync(files.chat, 'utf8'))
  return {
    surfaces: {
      dshInputDock: dsh.dshInputDock,
      dshComposerDock: dsh.dshComposerDock,
      desktopComposerRoot: composer.desktopComposerRoot,
      desktopCardDock: composer.desktopCardDock,
      desktopComposerWrap: composer.desktopComposerWrap,
      desktopChatRoot: chat.desktopChatRoot,
      desktopClassicConv: chat.desktopClassicConv,
    },
    anchors: {
      ...dsh.anchors,
      ...composer.anchors,
      ...chat.anchors,
    },
  }
}

export function readAllowlist(path = ALLOWLIST_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function evaluateComposerSlots(allowlist, scanned) {
  const violations = []
  const allowed = allowlist.allowed ?? {}
  const legacy = allowlist.forbiddenLegacy ?? {}

  for (const [anchorName, count] of Object.entries(scanned.anchors ?? {})) {
    if (count < 1) {
      violations.push(`missing anchor container for ${anchorName} (found ${count}); container className or dock registrations cannot be dropped/renamed to bypass composer-slot-guard`)
    }
  }

  for (const [surface, foundMap] of Object.entries(scanned.surfaces ?? {})) {
    const allowedSet = new Set(allowed[surface] ?? [])
    const legacyMap = legacy[surface] ?? {}
    for (const [slot, count] of Object.entries(foundMap)) {
      if (allowedSet.has(slot)) continue
      if (Object.prototype.hasOwnProperty.call(legacyMap, slot)) {
        if (count > legacyMap[slot]) {
          violations.push(`${surface}: forbiddenLegacy slot "${slot}" increased (${legacyMap[slot]} -> ${count})`)
        }
        continue
      }
      violations.push(`${surface}: unapproved slot "${slot}" (${count} found) — persistent status belongs in DynamicIsland, request cards in ViewCard; do NOT expand composer-slot-allowlist.json without explicit maintainer approval`)
    }
  }

  return violations
}

// `--write` ONLY lowers/prunes removed `forbiddenLegacy` entries. It NEVER adds new allowed slots.
export function pruneLegacy(allowlist, scanned) {
  const nextLegacy = {}
  for (const [surface, legacyMap] of Object.entries(allowlist.forbiddenLegacy ?? {})) {
    const foundMap = scanned.surfaces?.[surface] ?? {}
    const kept = {}
    for (const [slot, maxCount] of Object.entries(legacyMap).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const next = Math.min(maxCount, foundMap[slot] ?? 0)
      if (next > 0) kept[slot] = next
    }
    if (Object.keys(kept).length > 0) nextLegacy[surface] = kept
  }
  return {
    ...allowlist,
    forbiddenLegacy: nextLegacy,
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scanned = scanComposerSlots()
  if (process.argv.includes('--write')) {
    const pruned = pruneLegacy(readAllowlist(), scanned)
    writeFileSync(ALLOWLIST_PATH, `${JSON.stringify(pruned, null, 2)}\n`)
  } else {
    process.stdout.write(`${JSON.stringify(scanned, null, 2)}\n`)
  }
}
