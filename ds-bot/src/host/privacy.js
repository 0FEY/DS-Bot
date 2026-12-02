// Private Bots. A private Bot reads the team like any Bot, but no other Bot reads it, and
// what it sends out waits for the user. DSH does not fence reads, so this closes the
// tools DS Bot owns and checks the paths that the file tools and the shell are given;
// a shell can still reach any file the account can (see docs/plans).
import { homedir, userInfo } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { manualDirectory } from './manual-skills.js'
import { within } from './folders.js'
import { unquote } from './text.js'
import { openSessions, retiredTaskSessionIds } from './threads.js'

// Older DSH releases lack @deepseek-ai/dsh-fs-patch; patchPathsOf also scans headers directly.
const { parsePatch } = await import('@deepseek-ai/dsh-fs-patch').catch(() => ({}))

const FILE_TOOLS = { read: 'file_path', write: 'file_path', edit: 'file_path', read_image: 'file_path', str_replace_editor: 'path', read_document: 'path' }
const WRITE_TOOLS = ['write', 'edit', 'str_replace_editor']
const SEARCH_TOOLS = ['glob', 'grep']
const SHELL_TOOLS = ['bash', 'pwsh', 'terminal_open', 'terminal_send', 'run_code']
const SESSION_TOOLS = ['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read']
const SECRET_GUARDED_TOOLS = new Set([
  ...Object.keys(FILE_TOOLS),
  'apply_patch',
  'present',
  ...SEARCH_TOOLS,
  ...SHELL_TOOLS,
  'subagent',
  'subagent_fork',
  'working_directory',
])
const SEARCH_SHELL_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'select-string', 'sls'])
const GREP_PATTERN_FLAGS = new Set(['-e', '--regexp'])
const GREP_VALUE_FLAGS = new Set([
  '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--context',
  '--after-context', '--before-context', '--glob', '--iglob',
  '--type', '--type-not', '--include', '--exclude',
  '--exclude-dir', '--exclude-from', '--ignore-file', '--color', '--colour',
  '-d', '--directories', '-D', '--devices', '--max-depth', '--max-filesize',
  '--threads', '--encoding', '--label', '--replace',
  '--max-columns', '--path-separator', '--sort', '--sortr',
])
const RG_ONLY_VALUE_FLAGS = new Set(['-g', '-t', '-T', '-r', '-M', '-j'])
const API_FILE_NAMES = ['api-endpoint.json', 'api-tokens.json', 'api-token-usage.json', 'api-audit.jsonl', 'api-config.json', 'api-runs.json', 'api-uploads']

function referencesApiFile(text) {
  // Shell expansions and string operations can extend or trim a filename.
  for (const [, suffix] of text.matchAll(/api-(?=([\w.-]*))/g)) {
    const name = `api-${suffix}`
    if (API_FILE_NAMES.some(file => file.startsWith(name) || name.startsWith(file))) return true
  }
  return false
}

// Windows and macOS file systems ignore case.
const fold = text => (process.platform === 'linux' ? text : text.toLowerCase())
const overlap = (a, b) => within(a, b) || within(b, a)
const expandHome = (path) => (path === '~' ? homedir() : /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path)
const strings = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(strings) : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])
// The same path as a shell writes it: collapsed forward slashes, and on Windows both drive forms.
const normalizeSlashes = text => text.replace(/[\\/]+/g, '/')
const asShell = (path) => {
  const slashed = normalizeSlashes(path)
  const drive = /^([a-z]):\//i.exec(slashed)
  return drive ? [slashed, `/${drive[1]}${slashed.slice(2)}`] : [slashed]
}

const SHELL_ENV_VAR_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:[:+-][^}]*)?\}|\$env:([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])|\$([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])|%([A-Za-z_][A-Za-z0-9_]*)%/gi
const SHELL_GLOB_RE = /[*?[{`$]/
const CD_COMMANDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl'])

function hasRootBoundary(text, at, len) {
  const before = at === 0 ? '' : text[at - 1]
  if (before !== '' && /[a-z0-9_.-]/i.test(before)) return false
  const after = at + len >= text.length ? '' : text[at + len]
  return after === '' || !/[a-z0-9_.-]/i.test(after)
}

function hasDirPathMatch(text, needle) {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (hasRootBoundary(text, at, needle.length)) return true
  }
  return false
}

function hasFilePrefixMatch(text, needle) {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : text[at - 1]
    if (before !== '' && /[a-z0-9_.-]/i.test(before)) continue
    const after = at + needle.length >= text.length ? '' : text[at + needle.length]
    if (after === '' || after === '.' || after === '-' || !/[a-z0-9_]/i.test(after)) return true
  }
  return false
}

function lookupShellVar(name, vars, pwd) {
  switch (name.toUpperCase()) {
    case 'HOME': return vars.home
    case 'USERPROFILE': return vars.userProfile
    case 'DSH_HOME': return vars.dshHome
    case 'DS_BOT_HOME': return vars.botHome
    case 'DS_BOT_USER_DSH_HOME': return vars.userDshHome
    case 'PWD': return pwd
    default: return undefined
  }
}

function expandTildePrefix(value, vars) {
  if (typeof value !== 'string' || !value.startsWith('~') || !vars?.home) return value
  if (value === '~') return vars.home
  if (/^~[\\/]/.test(value)) return join(vars.home, value.slice(2))
  if (vars.username) {
    const named = `~${vars.username}`
    if (value === named) return vars.home
    if (value.startsWith(`${named}/`) || value.startsWith(`${named}\\`)) {
      return join(vars.home, value.slice(named.length + 1))
    }
  }
  return value
}

function expandShellToken(token, vars, pwd) {
  if (typeof token !== 'string' || token === '' || !vars) return token
  const envExpanded = token.replace(SHELL_ENV_VAR_RE, (full, psBraced, braced, ps, bare, win) => {
    const val = lookupShellVar(psBraced ?? braced ?? ps ?? bare ?? win, vars, pwd)
    return val !== undefined ? val : full
  })
  return expandTildePrefix(envExpanded, vars)
}

function expandShellText(text, vars, pwd) {
  if (typeof text !== 'string' || text === '' || !vars) return text
  const envExpanded = text.replace(SHELL_ENV_VAR_RE, (full, psBraced, braced, ps, bare, win) => {
    const val = lookupShellVar(psBraced ?? braced ?? ps ?? bare ?? win, vars, pwd)
    return val !== undefined ? val : full
  })
  if (!vars.home || !envExpanded.includes('~')) return envExpanded
  const userPart = vars.username ? vars.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
  const tildeRe = userPart
    ? new RegExp(`(^|[\\s"'=:,;(|&\`<>])~(?:${userPart})?(?=[\\\\/]|$|[\\s"'\`;|&)><,])`, 'g')
    : /(^|[\s"'=:,;(|&`<>])~(?=[\\/]|$|[\s"'`;|&)><,])/g
  return envExpanded.replace(tildeRe, (_, prefix) => `${prefix}${vars.home}`)
}

function resolvePathVariants(raw, baseDir) {
  const variants = new Set()
  const add = (candidate) => {
    if (!candidate) return
    const slashed = process.platform === 'win32' ? candidate : candidate.replace(/\\/g, '/')
    variants.add(baseDir === undefined ? resolve(slashed) : resolve(baseDir, slashed))
  }
  add(raw)
  if (raw.includes('/') && raw.includes('\\')) {
    add(raw.replace(/\\(.)/g, '$1'))
  }
  return [...variants]
}

function globSegmentCouldMatch(pattern, value, { allowFileSuffix = false } = {}) {
  if (pattern === '' || pattern === '*' || pattern === '**') return true
  if (allowFileSuffix && (pattern.startsWith(`${value}.`) || pattern.startsWith(`${value}-`))) return true
  if (/[{$`]/.test(pattern)) {
    const idx = pattern.search(SHELL_GLOB_RE)
    const staticPrefix = idx === -1 ? pattern : pattern.slice(0, idx)
    return staticPrefix === '' || value.startsWith(staticPrefix) || staticPrefix.startsWith(value)
  }
  let re = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') re += '.*'
    else if (ch === '?') re += '.'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end === -1) {
        re += '\\['
      } else {
        let cls = pattern.slice(i + 1, end)
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
        re += `[${cls}]`
        i = end
      }
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  re += '$'
  try {
    const regex = new RegExp(re)
    if (regex.test(value)) return true
    if (allowFileSuffix) return regex.test(`${value}.tmp`) || regex.test(`${value}-wal`)
    return false
  } catch {
    return true
  }
}

function globPathCouldMatch(globSegs, targetSegs, { prefixDir = false, allowFileSuffix = false } = {}) {
  const match = (gi, ti) => {
    if (ti === targetSegs.length) {
      if (gi === globSegs.length) return true
      return prefixDir
    }
    if (gi === globSegs.length) return false
    const g = globSegs[gi]
    if (g === '**' || g.includes('**')) {
      for (let k = ti; k <= targetSegs.length; k += 1) {
        if (match(gi + 1, k)) return true
      }
      return false
    }
    const isLastTarget = ti === targetSegs.length - 1
    if (!globSegmentCouldMatch(g, targetSegs[ti], { allowFileSuffix: allowFileSuffix && isLastTarget && !prefixDir })) return false
    return match(gi + 1, ti + 1)
  }
  return match(0, 0)
}

// Extract every source and destination path from an apply_patch input.
function patchPathsOf(args) {
  const input = args?.input
  if (typeof input !== 'string' || input === '') return []
  const paths = new Set()
  if (typeof parsePatch === 'function') {
    try {
      for (const op of parsePatch(input)) {
        if (typeof op.path === 'string' && op.path !== '') paths.add(expandHome(op.path))
        if (typeof op.moveTo === 'string' && op.moveTo !== '') paths.add(expandHome(op.moveTo))
      }
      return [...paths]
    } catch {
      // Fall through to header scan so malformed or partial patches still cannot bypass fences.
    }
  }
  for (const line of input.split(/\r?\n/)) {
    const match = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line)
    if (match !== null && match[1] !== '') paths.add(expandHome(match[1]))
  }
  return [...paths]
}

const DIRECT_HOST_MODULES = new Set([
  'fs', 'node:fs', 'fs/promises', 'node:fs/promises',
  'child_process', 'node:child_process',
])
const DIRECT_HOST_EXPLICIT_MODULES = new Set([
  'node:fs', 'node:fs/promises', 'node:child_process',
])
const PROCESS_ESCAPE_PROPS = new Set(['binding', 'dlopen', 'getBuiltinModule'])

// Tokenize JS/TS code enough to detect direct host escape imports/calls (node:fs,
// child_process, process.binding/dlopen/getBuiltinModule) while ignoring comments and
// code embedded inside string/template payloads passed to tools.write/edit.
function hasDirectHostModuleAccess(code) {
  const tokens = []
  const templateBraceStack = []
  let i = 0
  const len = code.length
  const prevCanEndExpr = () => {
    const prev = tokens.at(-1)
    if (prev === undefined) return false
    if (prev.kind === 'id') return !['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'else', 'do'].includes(prev.value)
    return prev.kind === 'str' || prev.kind === 'num' || prev.value === ')' || prev.value === ']' || prev.value === '}'
  }
  const readTemplateChunk = () => {
    let val = ''
    let hasExpr = false
    while (i < len) {
      const ch = code[i]
      if (ch === '\\' && i + 1 < len) {
        val += code[i + 1]
        i += 2
        continue
      }
      if (ch === '`') {
        i += 1
        return { val, closed: true, hasExpr }
      }
      if (ch === '$' && code[i + 1] === '{') {
        i += 2
        templateBraceStack.push(0)
        hasExpr = true
        return { val, closed: false, hasExpr }
      }
      val += ch
      i += 1
    }
    return { val, closed: true, hasExpr }
  }

  while (i < len) {
    const ch = code[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2
      while (i < len && code[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === '/' && !prevCanEndExpr()) {
      i += 1
      let inClass = false
      while (i < len) {
        const rc = code[i]
        if (rc === '\\' && i + 1 < len) { i += 2; continue }
        if (rc === '[') inClass = true
        else if (rc === ']') inClass = false
        else if (rc === '/' && !inClass) { i += 1; break }
        else if (rc === '\n' || rc === '\r') break
        i += 1
      }
      tokens.push({ kind: 'regex', value: '' })
      continue
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch
      i += 1
      let val = ''
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\' && i + 1 < len) {
          val += code[i + 1]
          i += 2
          continue
        }
        if (code[i] === '\n' || code[i] === '\r') break
        val += code[i]
        i += 1
      }
      if (code[i] === quote) i += 1
      tokens.push({ kind: 'str', value: val })
      continue
    }
    if (ch === '`') {
      i += 1
      const chunk = readTemplateChunk()
      tokens.push({ kind: chunk.closed && !chunk.hasExpr ? 'str' : 'tpl', value: chunk.val })
      continue
    }
    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1
      tokens.push({ kind: 'punct', value: '{' })
      i += 1
      continue
    }
    if (ch === '}' && templateBraceStack.length > 0) {
      if (templateBraceStack[templateBraceStack.length - 1] === 0) {
        templateBraceStack.pop()
        i += 1
        readTemplateChunk()
        tokens.push({ kind: 'tpl', value: '' })
        continue
      }
      templateBraceStack[templateBraceStack.length - 1] -= 1
      tokens.push({ kind: 'punct', value: '}' })
      i += 1
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i
      i += 1
      while (i < len && /[\w$]/.test(code[i])) i += 1
      tokens.push({ kind: 'id', value: code.slice(start, i) })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      i += 1
      while (i < len && /[\w.]/.test(code[i])) i += 1
      tokens.push({ kind: 'num', value: code.slice(start, i) })
      continue
    }
    tokens.push({ kind: 'punct', value: ch })
    i += 1
  }

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]
    const next = tokens[t + 1]
    const next2 = tokens[t + 2]
    if (tok.kind === 'str' && DIRECT_HOST_EXPLICIT_MODULES.has(tok.value)) return true
    if (tok.kind === 'id' && tok.value === 'from' && next?.kind === 'str' && DIRECT_HOST_MODULES.has(next.value)) return true
    if (tok.kind === 'id' && tok.value === 'import' && next?.kind === 'str' && DIRECT_HOST_MODULES.has(next.value)) return true
    if (tok.kind === 'id' && (tok.value === 'import' || tok.value === 'require' || tok.value === 'getBuiltinModule')
      && next?.kind === 'punct' && next.value === '('
      && next2?.kind === 'str' && DIRECT_HOST_MODULES.has(next2.value)) return true
    if (tok.kind === 'id' && tok.value === 'process') {
      if (next?.kind === 'punct' && next.value === '.' && next2?.kind === 'id' && PROCESS_ESCAPE_PROPS.has(next2.value)) return true
      if (next?.kind === 'punct' && next.value === '?' && next2?.kind === 'punct' && next2.value === '.'
        && tokens[t + 3]?.kind === 'id' && PROCESS_ESCAPE_PROPS.has(tokens[t + 3].value)) return true
      if (next?.kind === 'punct' && next.value === '[' && next2?.kind === 'str' && PROCESS_ESCAPE_PROPS.has(next2.value)) return true
      if (next?.kind === 'punct' && next.value === '?' && next2?.kind === 'punct' && next2.value === '.'
        && tokens[t + 3]?.kind === 'punct' && tokens[t + 3].value === '['
        && tokens[t + 4]?.kind === 'str' && PROCESS_ESCAPE_PROPS.has(tokens[t + 4].value)) return true
    }
  }
  return false
}

// Extract quoted path-like literals from run_code or inline script text so relative
// traversals, env-var paths, and symlinks into closed folders are caught alongside literal paths.
function codePathCandidates(text, vars) {
  const found = new Set()
  for (const match of text.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g)) {
    const raw = match[2]
    if (raw === '') continue
    const unescaped = raw.replace(/\\([\\'"`])/g, '$1')
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(unescaped)) continue
    const expanded = vars ? expandShellToken(unescaped, vars) : expandHome(unescaped)
    if (expanded.includes('${')) continue
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(expanded) || /^([a-z]:|[\\/]|~)/i.test(expanded) || /[\\/]/.test(expanded)) {
      found.add(expanded)
    }
  }
  return [...found]
}

// Parses shell command text into a flow of simple-command token arrays plus subshell
// push/pop markers and trailing separators (`&&`, `||`, `|`, `;`, etc.) so callers can
// track `cd` / `pushd` / `Set-Location` across chains and subshells accurately.
function parseShellFlow(text) {
  const events = []
  let current = []
  let buf = ''
  let hasToken = false
  let tokenRedir = false
  let tokenQuoted = false
  let tokenUnquotedHash = false
  let nextRedir = false
  let quote = null
  let inBacktick = false
  const subshellQuotes = []

  const flushToken = () => {
    if (!hasToken) return
    current.push({ value: buf, redir: tokenRedir, quoted: tokenQuoted, unquotedHash: tokenUnquotedHash })
    buf = ''
    hasToken = false
    tokenRedir = false
    tokenQuoted = false
    tokenUnquotedHash = false
  }
  const flushSegment = (nextSep = '') => {
    flushToken()
    if (current.length > 0) {
      events.push({ kind: 'cmd', tokens: current, nextSep })
      current = []
    }
    nextRedir = false
  }
  const startToken = () => {
    if (!hasToken) {
      hasToken = true
      tokenRedir = nextRedir
      tokenQuoted = false
      tokenUnquotedHash = false
      nextRedir = false
    }
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        startToken()
        buf += ch
      }
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\' || text[i + 1] === '$' || text[i + 1] === '`')) {
        startToken()
        buf += text[i + 1]
        i += 1
      } else if (ch === '$' && text[i + 1] === '(') {
        subshellQuotes.push('"')
        quote = null
        flushSegment('$(')
        events.push({ kind: 'push' })
        i += 1
      } else if (ch === '`') {
        quote = null
        flushSegment('`')
        events.push({ kind: inBacktick ? 'pop' : 'push' })
        inBacktick = !inBacktick
      } else {
        startToken()
        buf += ch
      }
      continue
    }
    if (ch === "'" || ch === '"') {
      startToken()
      tokenQuoted = true
      quote = ch
      continue
    }
    if (ch === '$' && text[i + 1] === '(') {
      subshellQuotes.push(null)
      flushSegment('$(')
      events.push({ kind: 'push' })
      i += 1
      continue
    }
    if (ch === ')' && subshellQuotes.length > 0) {
      flushSegment(')')
      events.push({ kind: 'pop' })
      quote = subshellQuotes.pop()
      continue
    }
    if (ch === '(') {
      flushSegment('(')
      events.push({ kind: 'push' })
      continue
    }
    if (ch === ')') {
      flushSegment(')')
      events.push({ kind: 'pop' })
      continue
    }
    if (ch === '`') {
      flushSegment('`')
      events.push({ kind: inBacktick ? 'pop' : 'push' })
      inBacktick = !inBacktick
      continue
    }
    if (ch === '&' && text[i + 1] === '&') {
      flushSegment('&&')
      i += 1
      continue
    }
    if (ch === '|' && text[i + 1] === '|') {
      flushSegment('||')
      i += 1
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      flushSegment(ch)
      continue
    }
    if (ch === '<' || ch === '>') {
      if (hasToken && /^\d+$/.test(buf)) {
        buf = ''
        hasToken = false
        tokenRedir = false
      } else {
        flushToken()
      }
      if (text[i + 1] === ch || text[i + 1] === '&') i += 1
      nextRedir = true
      continue
    }
    if (/\s/.test(ch)) {
      flushToken()
      continue
    }
    startToken()
    if (ch === '#') tokenUnquotedHash = true
    buf += ch
  }
  flushSegment('')
  return events
}

// Splits shell command text into simple-command token arrays. Breaks on unquoted
// `;`, `\n`, `|`, `&`, `(`, `)`, `` ` ``, and `$(` (even inside double quotes) so
// subshells and command substitutions are inspected independently.
const splitShellCommands = text => parseShellFlow(text).filter(event => event.kind === 'cmd').map(event => event.tokens)

function extractCdTarget(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return null
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = tok.value.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
    if (base === 'builtin' || base === 'command') {
      idx += 1
      continue
    }
    break
  }
  if (idx >= tokens.length) return null
  const cmd = tokens[idx].value.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
  if (!CD_COMMANDS.has(cmd)) return null
  idx += 1
  let sawDoubleDash = false
  for (let i = idx; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const val = tok.value
    const lower = val.toLowerCase()
    if (!sawDoubleDash && val === '--') {
      sawDoubleDash = true
      continue
    }
    if (!sawDoubleDash && (lower === '-path' || lower === '-literalpath')) {
      if (i + 1 < tokens.length && !tokens[i + 1].redir) return { isCd: true, target: tokens[i + 1].value }
      continue
    }
    if (!sawDoubleDash && (lower.startsWith('-path:') || lower.startsWith('-literalpath:'))) {
      return { isCd: true, target: val.slice(val.indexOf(':') + 1) }
    }
    if (!sawDoubleDash && val.startsWith('-') && val.length > 1) continue
    if (val === '-') return { isCd: true, isDash: true }
    return { isCd: true, target: val }
  }
  return { isCd: true, target: undefined }
}

function collectShellPathCandidates(rawText, initialBase, vars) {
  const candidates = []
  const seen = new Set()
  const addCandidate = (raw, baseDir, isGlob, isCdTarget) => {
    if (!raw || raw.length > 4096) return
    const key = `${raw}\0${baseDir ?? ''}\0${isGlob ? 1 : 0}\0${isCdTarget ? 1 : 0}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ raw, baseDir, isGlob, isCdTarget })
  }

  let cwdSet = new Set(initialBase !== undefined ? [initialBase] : [])
  let prevCwdSet = new Set(cwdSet)
  const cwdStack = []

  const pushSubCands = (rawVal, baseDir) => {
    if (!rawVal || rawVal.length > 4096) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawVal)) return
    if (/^-[A-Za-z0-9-]+$/.test(rawVal)) return
    const expanded = expandShellToken(rawVal, vars, baseDir)
    const isGlob = SHELL_GLOB_RE.test(expanded)
    addCandidate(expanded, baseDir, isGlob, false)
  }

  for (const event of parseShellFlow(rawText)) {
    if (event.kind === 'push') {
      cwdStack.push(new Set(cwdSet))
      continue
    }
    if (event.kind === 'pop') {
      if (cwdStack.length > 0) cwdSet = cwdStack.pop()
      continue
    }
    const { tokens, nextSep } = event
    const bases = cwdSet.size > 0 ? [...cwdSet] : [undefined]
    const exempt = searchPatternTokenIndices(tokens)
    const cdInfo = extractCdTarget(tokens)

    if (cdInfo !== null) {
      if (cdInfo.isDash) {
        if (nextSep !== '|') {
          for (const prev of prevCwdSet) {
            if (cwdSet.size < 16) cwdSet.add(prev)
          }
        }
      } else {
        const nextCwds = new Set()
        for (const baseDir of bases) {
          const targetRaw = cdInfo.target === undefined ? (vars?.home ?? '') : cdInfo.target
          if (!targetRaw) continue
          const expanded = expandShellToken(targetRaw, vars, baseDir)
          const isGlob = SHELL_GLOB_RE.test(expanded)
          addCandidate(expanded, baseDir, isGlob, true)
          if (!isGlob) {
            for (const resolved of resolvePathVariants(expanded, baseDir)) {
              if (nextCwds.size < 16) nextCwds.add(resolved)
            }
          }
        }
        if (nextCwds.size > 0 && nextSep !== '|') {
          prevCwdSet = new Set(cwdSet)
          if (nextSep === '&&') {
            cwdSet = nextCwds
          } else {
            for (const nextDir of nextCwds) {
              if (cwdSet.size < 16) cwdSet.add(nextDir)
            }
          }
        }
      }
    }

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (cdInfo !== null && !tok.redir) continue
      const val = tok.value
      if (!val || val.length > 4096) continue
      const isCmdVerb = i === 0 && !tok.redir
      if (isCmdVerb && !/[/\\~%$=]|\.\./.test(val)) continue
      if (exempt.has(i) && !tok.redir && !/[/\\~%$]|\.\./.test(val)) continue

      const pieces = [val]
      const eqAt = val.indexOf('=')
      if (eqAt !== -1 && eqAt + 1 < val.length) pieces.push(val.slice(eqAt + 1))
      if (/^-(?:literal)?path:/i.test(val)) pieces.push(val.slice(val.indexOf(':') + 1))
      if (val.includes(',')) {
        for (const part of val.split(',')) {
          if (part !== '') pieces.push(part)
        }
      }
      if (/^-[A-Za-z][^A-Za-z0-9-]/.test(val) && /[/\\~%$.]/.test(val.slice(2))) {
        pieces.push(val.slice(2))
      }
      for (const inlinePath of codePathCandidates(val, vars)) {
        pieces.push(inlinePath)
      }
      for (const baseDir of bases) {
        for (const piece of pieces) pushSubCands(piece, baseDir)
      }
    }
  }
  return candidates
}

// Returns token indices that hold content-search pattern arguments (not file paths)
// for standard read-only text search commands (`grep`, `rg`, `git grep`, `Select-String`).
function searchPatternTokenIndices(tokens) {
  const exempt = new Set()
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return exempt
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = tok.value.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
    if (base === 'command' || base === 'env' || base === 'time' || base === 'nice' || base === 'nohup') {
      idx += 1
      continue
    }
    break
  }
  if (idx >= tokens.length) return exempt
  let cmd = tokens[idx].value.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
  idx += 1
  if (cmd === 'git') {
    if (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.toLowerCase() === 'grep') {
      cmd = 'grep'
      idx += 1
    } else {
      return exempt
    }
  }
  if (!SEARCH_SHELL_COMMANDS.has(cmd)) return exempt

  if (cmd === 'select-string' || cmd === 'sls') {
    let explicit = false
    let gotPositional = false
    for (let i = idx; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const lower = tok.value.toLowerCase()
      if (lower === '-pattern') {
        explicit = true
        if (i + 1 < tokens.length && !tokens[i + 1].redir) {
          exempt.add(i + 1)
          i += 1
        }
        continue
      }
      if (lower.startsWith('-pattern:')) {
        explicit = true
        exempt.add(i)
        continue
      }
      if (lower.startsWith('-')) {
        if (lower === '-path' || lower === '-literalpath' || lower === '-exclude' || lower === '-include' || lower === '-encoding' || lower === '-context') {
          i += 1
        }
        continue
      }
      if (!explicit && !gotPositional) {
        gotPositional = true
        exempt.add(i)
      }
    }
    return exempt
  }

  const isRg = cmd === 'rg'
  let sawDoubleDash = false
  let sawExplicitPattern = false
  let gotPositional = false
  for (let i = idx; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const value = tok.value
    if (!sawDoubleDash && value === '--') {
      sawDoubleDash = true
      continue
    }
    if (!sawDoubleDash && value.startsWith('-') && value.length > 1) {
      if (GREP_PATTERN_FLAGS.has(value)) {
        sawExplicitPattern = true
        if (i + 1 < tokens.length && !tokens[i + 1].redir) {
          exempt.add(i + 1)
          i += 1
        }
        continue
      }
      if (value.startsWith('--regexp=') || (value.startsWith('-e') && value.length > 2 && !value.startsWith('--'))) {
        sawExplicitPattern = true
        exempt.add(i)
        continue
      }
      if (value === '-f' || value === '--file' || value.startsWith('--file=') || (value.startsWith('-f') && value.length > 2 && !value.startsWith('--'))) {
        sawExplicitPattern = true
        if (value === '-f' || value === '--file') i += 1
        continue
      }
      if (GREP_VALUE_FLAGS.has(value) || (isRg && RG_ONLY_VALUE_FLAGS.has(value))) {
        i += 1
        continue
      }
      continue
    }
    if (!sawExplicitPattern && !gotPositional) {
      gotPositional = true
      exempt.add(i)
    }
  }
  return exempt
}

export function install(rt) {
  const { ctx, state } = rt

  const isPrivate = id => rt.botOf(id)?.private === true
  const privateBots = () => Object.values(state.bots).filter(bot => bot.private === true)
  // Deleting a private Bot does not make the files and memory it leaves behind public.
  const protectedBots = () => [...new Map([...(state.privateArchives ?? []), ...privateBots()].map(bot => [bot.id, bot])).values()]
  const existingCoordDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : (rt.coordDb && !rt.coordDb.isClosed?.() ? rt.coordDb : null))
  const coordSessionsOf = (botId) => {
    const db = existingCoordDb()
    if (!db) return []
    try {
      return db.listWorks({ botId, limit: 200 }).map(work => work.sessionId).filter(Boolean)
    } catch {
      return []
    }
  }
  // Every Session a private Bot speaks from: its own chat, the parts it opened while it
  // was busy (a background part reads and writes in that Bot's name), its earlier parts
  // and its groups. A deleted Bot's archive lists them itself.
  const sessionsOf = bot => [...new Set([bot.id, ...(bot.sessionIds ?? [
    rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId),
    ...openSessions(bot), ...retiredTaskSessionIds(bot), ...rt.groupSessionsOf(bot.id),
    ...coordSessionsOf(bot.id),
  ])])]
  const dataRoots = () => [rt.dshHome, rt.home, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)

  // A path as it is and as the file system resolves it, folded for comparing. realBeyond
  // also resolves a link above a file that does not exist yet. A per-call memo deduplicates
  // repeated paths within one guard check without caching symlink targets across calls.
  const spellings = (path, memo) => {
    const resolved = resolve(path)
    if (memo?.has(resolved)) return memo.get(resolved)
    const pending = rt.realBeyond(resolved).then(
      real => [...new Set([fold(resolved), fold(real)])],
      (error) => {
        if (memo?.get(resolved) === pending) memo.delete(resolved)
        throw error
      },
    )
    memo?.set(resolved, pending)
    return pending
  }

  // The Bot a call speaks for. A subagent speaks for the Bot at the root of its
  // parent chain, however many subagents sit between them.
  const callerOf = async (exec) => {
    const own = rt.selfOf(exec.agent?.id) ?? rt.selfOf(exec.agent?.session?.id)
    if (own !== undefined) return own
    let parent = exec.agent?.session?.header?.parentSession
    const seen = new Set()
    while (parent !== undefined && !seen.has(parent)) {
      seen.add(parent)
      const owner = rt.selfOf(parent)
      if (owner !== undefined) return owner
      const header = rt.readSessionHeader !== undefined
        ? await rt.readSessionHeader(parent).catch(() => undefined)
        : (await rt.resolveAgent(parent).catch(() => undefined))?.session?.header
      parent = header?.parentSession
    }
    return undefined
  }

  const teamFolder = () => rt.teamFolder() ?? resolve(rt.defaultTeamFolder())
  const teamMemory = join(rt.home, 'memory', 'team')
  // The memory of deleted Bots and groups. What a private Bot left there is a region of
  // its own (archivePath) and is checked first; the rest was never closed, and the
  // memory of a Bot whose protection the user lifted is in it.
  const memoryArchive = join(rt.home, 'memory', 'archive')

  const DATA_ROOTS_TTL_MS = 1_000
  let dataRootsMemo
  let secretRootsMemo
  const clearDataRootsMemo = () => {
    dataRootsMemo = undefined
    secretRootsMemo = undefined
  }
  const offAdopted = rt.onAdopted?.(clearDataRootsMemo)
  ctx.effect?.(() => () => {
    offAdopted?.()
    clearDataRootsMemo()
  }, 'ds-bot: privacy cache')

  const spelledSecretRoots = (memo) => {
    const now = Date.now()
    if (secretRootsMemo !== undefined && now - secretRootsMemo.at < DATA_ROOTS_TTL_MS) {
      return secretRootsMemo.value
    }
    const pending = Promise.all([
      spellings(join(rt.home, 'secret-refs'), memo),
      spellings(join(rt.home, 'secret-files'), memo),
    ]).then(([refsRoot, filesRoot]) => ({ refsRoot, filesRoot }), (error) => {
      if (secretRootsMemo?.value === pending) secretRootsMemo = undefined
      throw error
    })
    secretRootsMemo = { at: now, value: pending }
    return pending
  }

  // Where a private Bot keeps what must stay closed: its folder and its memory. Its
  // Sessions and its id are in file names under DSH's and the team's data.
  const regionsOf = (bot, memo) => Promise.all([
    bot.workDir,
    join(rt.home, 'memory', 'bots', bot.id),
    join(rt.home, 'browser-profiles', bot.id),
    join(rt.home, 'browser-downloads', bot.id),
    join(rt.home, 'side', `${bot.id}.json`),
    join(rt.home, 'btw', bot.id),
    bot.archivePath,
  ].filter(Boolean).map(dir => spellings(dir, memo))).then(list => list.flat())

  const sharedFiles = memo => Promise.all([
    rt.statePath,
    join(rt.home, 'state.json'),
    join(rt.home, 'state.lock'),
    join(rt.home, 'chat-index.sqlite'),
    join(rt.home, 'chat-index.sqlite-wal'),
    join(rt.home, 'chat-index.sqlite-shm'),
    join(rt.home, 'chat-index.sqlite-journal'),
    join(rt.home, 'usage.sqlite'),
    join(rt.home, 'usage.sqlite-wal'),
    join(rt.home, 'usage.sqlite-shm'),
    join(rt.home, 'usage.sqlite-journal'),
    join(rt.home, 'coordination.sqlite'),
    join(rt.home, 'coordination.sqlite-wal'),
    join(rt.home, 'coordination.sqlite-shm'),
    join(rt.home, 'coordination.sqlite-journal'),
    join(rt.home, 'inflight.json'),
    join(rt.home, 'learning', 'state.json'),
    join(rt.home, 'ocr.json'),
    join(rt.home, 'secrets.json'),
    join(rt.home, 'secrets.lock'),
    join(rt.home, 'api-tokens.json'),
    // The lastUsedAt sidecar carries token IDs and usage timestamps, so it gets
    // exactly the same file/search/shell protection as api-tokens.json itself
    // (its atomic-write *.tmp variants ride the same prefix rules).
    join(rt.home, 'api-token-usage.json'),
    join(rt.home, 'mcp.json'),
    join(rt.home, 'api-config.json'),
    join(rt.home, 'api-audit.jsonl'),
    join(rt.home, 'api-runs.json'),
    join(rt.home, 'api-endpoint.json'),
    join(rt.home, 'memory', 'journal.jsonl'),
    join(rt.home, 'memory', 'journal.torn'),
    join(rt.home, 'memory', 'pending.json'),
    join(rt.home, 'logs', 'diagnostics.jsonl'),
    join(rt.home, 'telemetry.json'),
  ].filter(Boolean).map(file => spellings(file, memo))).then(list => list.flat())

  // Cross-Bot host directories whose entries may not carry a Bot/Session id in their filename.
  const sharedDirs = memo => Promise.all([
    join(rt.home, 'api-uploads'),
    join(rt.home, 'task-reports'),
    join(rt.home, 'reports'),
    join(rt.home, 'transfer-wal'),
    join(rt.home, 'im'),
    join(rt.home, 'group-lines'),
    join(rt.home, 'group-logs'),
    join(rt.home, 'handoff-results'),
    join(rt.home, 'segment-notes'),
    join(rt.home, 'ledger'),
    join(rt.home, 'logs'),
  ].filter(Boolean).map(dir => spellings(dir, memo))).then(list => list.flat())

  const shellPathVars = () => {
    const home = homedir()
    let username = ''
    try { username = userInfo().username } catch { /* ignore */ }
    return {
      home,
      userProfile: process.env.USERPROFILE?.trim() || home,
      dshHome: rt.dshHome || process.env.DSH_HOME?.trim() || undefined,
      botHome: rt.home || process.env.DS_BOT_HOME?.trim() || undefined,
      userDshHome: process.env.DS_BOT_USER_DSH_HOME?.trim() || undefined,
      username,
    }
  }

  const expandedShellTexts = async (rawText, effectiveBase, vars) => {
    const forms = new Set()
    const add = (text) => {
      if (text) forms.add(fold(normalizeSlashes(text)))
    }
    add(rawText)
    add(expandShellText(rawText, vars, effectiveBase))
    if (vars.home) {
      const realHome = await rt.realBeyond(resolve(vars.home)).catch(() => vars.home)
      if (realHome && realHome !== vars.home) {
        add(expandShellText(rawText, { ...vars, home: realHome, userProfile: vars.userProfile === vars.home ? realHome : vars.userProfile }, effectiveBase))
      }
    }
    for (const seg of splitShellCommands(rawText)) {
      for (const tok of seg) {
        if (!tok.value) continue
        const expanded = expandShellToken(tok.value, vars, effectiveBase)
        if (expanded !== tok.value) add(expanded)
      }
    }
    return [...forms]
  }

  const spelledDataRoots = (memo) => {
    const roots = dataRoots()
    const key = `${state.revision ?? 0}\0${roots.join('\0')}`
    const now = Date.now()
    if (dataRootsMemo !== undefined && dataRootsMemo.key === key && now - dataRootsMemo.at < DATA_ROOTS_TTL_MS) {
      return dataRootsMemo.value
    }
    const pending = Promise.all(roots.map(root => spellings(root, memo))).then(list => list.flat(), (error) => {
      if (dataRootsMemo?.value === pending) dataRootsMemo = undefined
      throw error
    })
    dataRootsMemo = { key, at: now, value: pending }
    return pending
  }

  const openFoldersOf = async (self, ownBot, moving, memo) => {
    const ownRegions = ownBot === undefined ? [] : await regionsOf(ownBot, memo)
    const ownSecretFiles = typeof self === 'string' && self !== '' ? join(rt.home, 'secret-files', self) : undefined
    const open = [rt.workDirOf({ botId: self }), teamFolder(), teamMemory, moving ? undefined : memoryArchive, dirname(manualDirectory()), ownSecretFiles].filter(Boolean)
    return [...(await Promise.all(open.map(dir => spellings(dir, memo)))).flat(), ...ownRegions]
  }

  const matchesOwnIdUnderRoot = (key, root, ownIds) => {
    if (!within(key, root)) return false
    const rel = normalizeSlashes(key.slice(root.length))
    return ownIds.some((id) => {
      for (let at = rel.indexOf(id); at !== -1; at = rel.indexOf(id, at + 1)) {
        const before = at === 0 ? '' : rel[at - 1]
        const after = at + id.length >= rel.length ? '' : rel[at + id.length]
        if ((before === '' || !/[a-z0-9]/i.test(before)) && (after === '' || !/[a-z0-9]/i.test(after))) return true
      }
      return false
    })
  }

  // The private Bot that `path` belongs to, other than `self`; undefined when it is open.
  // `search` is for tools that walk a folder: a folder that holds a closed one is closed
  // too, and so are the data folders, where the walk cannot be told which files to skip.
  async function ownerOfPath(path, { self, search = false, globDir = false, base, memo = new Map() } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const expanded = expandHome(path)
    const keys = await spellings(base === undefined ? expanded : resolve(base, expanded), memo)
    for (const bot of bots) {
      if (bot.id === self) continue
      const needles = sessionsOf(bot).map(fold)
      const regions = await regionsOf(bot, memo)
      for (const key of keys) {
        if (regions.some(region => within(key, region) || (search && within(region, key)))) return bot
        if (needles.some(needle => key.includes(needle))) return bot
      }
    }
    const other = bots.find(bot => bot.id !== self)
    if (other !== undefined) {
      const [files, dirs] = await Promise.all([sharedFiles(memo), sharedDirs(memo)])
      for (const file of files) {
        if (keys.some(key => key === file || key.startsWith(`${file}.`) || key.startsWith(`${file}-`) || (search && within(file, key)))) return other
      }
      for (const dir of dirs) {
        if (keys.some(key => within(key, dir) || (search && within(dir, key)))) return other
      }
      const ownBot = rt.botOf(self)
      const ownIds = ownBot === undefined ? [] : sessionsOf(ownBot).map(fold)
      // A walk of the archive stays closed while a private Bot's memory is on its way
      // there: until the path is known, the walk cannot be told which folder to skip.
      const moving = (search || globDir) && bots.some(bot => bot.archiving === true)
      const folders = await openFoldersOf(self, ownBot, moving, memo)
      const roots = await spelledDataRoots(memo)
      for (const key of keys) {
        if (folders.some(folder => within(key, folder))) continue
        // Direct reads are closed too, not only walks: an index, pending record or log
        // can hold the same private text without naming the Session in its file name.
        for (const root of roots) {
          if (within(key, root)) {
            if (!search && !globDir && matchesOwnIdUnderRoot(key, root, ownIds)) continue
            return other
          }
          if (search && within(root, key)) return other
        }
      }
    }
    return undefined
  }

  async function ownerOfShellGlob(raw, { self, base, memo = new Map() } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const normalized = raw.replace(/\\/g, '/')
    const metaAt = normalized.search(SHELL_GLOB_RE)
    if (metaAt === -1) return undefined
    const prefix = normalized.slice(0, metaAt)
    const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalized)
    if (hasTraversal && (prefix === '' || /[*?[{`$].*\.\./.test(normalized))) {
      const parentBot = await ownerOfPath('..', { self, search: true, base, memo })
      if (parentBot) return parentBot
    }
    let dirPart = '.'
    let patternTail = normalized
    if (prefix.endsWith('/')) {
      dirPart = prefix
      patternTail = normalized.slice(prefix.length)
    } else {
      const lastSlash = prefix.lastIndexOf('/')
      if (lastSlash !== -1) {
        dirPart = prefix.slice(0, lastSlash + 1)
        patternTail = normalized.slice(lastSlash + 1)
      }
    }
    const dirBot = await ownerOfPath(dirPart, { self, search: false, globDir: true, base, memo })
    if (dirBot) return dirBot
    const resolvedDir = base === undefined ? resolve(dirPart) : resolve(base, dirPart)
    const dirKeys = await spellings(resolvedDir, memo)
    const globSegs = fold(patternTail).split('/').filter(Boolean)
    if (globSegs.length === 0) return undefined

    for (const bot of bots) {
      if (bot.id === self) continue
      const regions = await regionsOf(bot, memo)
      for (const region of regions) {
        for (const dk of dirKeys) {
          if (!within(region, dk) || dk === region) continue
          const targetSegs = normalizeSlashes(region.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true })) return bot
        }
      }
    }
    const other = bots.find(bot => bot.id !== self)
    if (other !== undefined) {
      const [files, dirs, roots] = await Promise.all([sharedFiles(memo), sharedDirs(memo), spelledDataRoots(memo)])
      for (const file of files) {
        for (const dk of dirKeys) {
          if (!within(file, dk) || dk === file) continue
          const targetSegs = normalizeSlashes(file.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { allowFileSuffix: true })) return other
        }
      }
      for (const dir of [...dirs, ...roots]) {
        for (const dk of dirKeys) {
          if (!within(dir, dk) || dk === dir) continue
          const targetSegs = normalizeSlashes(dir.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true })) return other
        }
      }
    }
    return undefined
  }

  // Text a shell runs: a closed path anywhere in it closes the command, including
  // `~`, `$HOME`, `${HOME}`, `%USERPROFILE%`, `$DSH_HOME`, `$DS_BOT_HOME`, and relative/cd paths.
  async function ownerInText(text, self, memo = new Map(), { base, vars = shellPathVars() } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const flats = await expandedShellTexts(text, base, vars, memo)
    for (const bot of bots) {
      if (bot.id === self) continue
      const spelled = (await regionsOf(bot, memo)).flatMap(asShell)
      const sessionIds = sessionsOf(bot).map(fold)
      for (const flat of flats) {
        if (spelled.some(region => flat.includes(region)) || sessionIds.some(id => flat.includes(id))) return bot
      }
    }
    const other = bots.find(bot => bot.id !== self)
    if (other !== undefined) {
      const [files, dirs] = await Promise.all([sharedFiles(memo), sharedDirs(memo)])
      const spelledFiles = files.flatMap(asShell)
      const spelledDirs = dirs.flatMap(asShell)
      for (const flat of flats) {
        if (spelledFiles.some(spelled => hasFilePrefixMatch(flat, spelled))) return other
        if (spelledDirs.some(spelled => hasDirPathMatch(flat, spelled))) return other
      }
    }
    return undefined
  }

  const closed = (bot, what) => new Error(`${bot.name} is a private Bot, and other Bots cannot reach its ${what}. Ask the user if ${bot.name} should share something.`)
  function checkBotSettingsAccess(bot, actorId) {
    if (actorId !== undefined && bot?.private === true && bot.id !== actorId) throw closed(bot, 'settings')
  }

  // What a private Bot sends out is shown to the user first, as the user sees it.
  async function approve(exec, { en, zh }, evidence = {}) {
    const approval = ctx.get?.('approval')
    if (approval === undefined || exec.agent?.session === undefined) throw new Error('A private Bot needs the user\'s approval for this, and there is no way to ask for it here, so it was not done.')
    const outcome = await (rt.requestActionApproval ?? (request => approval.request(request)))({
      agent: exec.agent,
      toolName: exec.name,
      privacy: true,
      ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
      reason: en,
      displayReason: { en, zh },
      ...(exec.signal ? { signal: exec.signal } : {}),
    }, { kind: 'privacy', arguments: exec.arguments, ...evidence })
    if (outcome === 'allowed-once') return
    throw new Error(outcome === 'rejected' ? 'The user did not allow it, so it was not done.'
      : outcome === 'cancelled' ? 'The approval was cancelled, so it was not done.'
        : 'The approval could not be answered, so it was not done.')
  }

  // The Bot a tool argument names, as the tools and the memory scopes read it.
  const botNamed = ref => (typeof ref === 'string' && ref !== '' ? rt.findBot(ref) ?? rt.findBot(unquote(ref)) : undefined)

  // Read-only lookup against coordination.sqlite for privacy checks on works & calls.
  const coordWorkFor = (refOrSessionId) => {
    const db = existingCoordDb()
    if (!db || typeof refOrSessionId !== 'string' || refOrSessionId === '') return undefined
    try {
      const clean = refOrSessionId.replace(/^#/, '')
      return db.getWork(clean)
        ?? db.getWorkByRef(clean)
        ?? db.getWork(`handoff:${clean}`)
        ?? db.getWork(`task:${clean}`)
        ?? db.getWorkBySessionId(refOrSessionId)
    } catch {
      return undefined
    }
  }
  const coordCallsOf = (workId) => {
    const db = existingCoordDb()
    if (!db || !workId) return { incoming: [], outgoing: [] }
    try {
      return {
        incoming: db.listCalls({ childWorkId: workId, limit: 50 }),
        outgoing: db.listCalls({ parentWorkId: workId, limit: 50 }),
      }
    } catch {
      return { incoming: [], outgoing: [] }
    }
  }
  const isPrivacyScopedWork = (work) => work !== undefined && (work.privacyScoped === true || work.visibility === 'private' || isPrivate(work.botId))

  // Privacy-scoped work can never implicitly escalate its visible scope to a group room;
  // only an explicit publish/approval flow may cross into room visibility.
  function checkWorkVisibility(workOrId, visibleScope, { explicitPublish = false } = {}) {
    if (visibleScope !== 'room' || explicitPublish === true) return
    const work = typeof workOrId === 'string' ? coordWorkFor(workOrId) : workOrId
    if (isPrivacyScopedWork(work)) {
      throw new Error('Privacy-scoped work cannot be shared to a group chat without explicit user approval.')
    }
  }

  // Tools between Bots. Other Bots may not reach a private Bot; what a private Bot sends
  // to them is the user's to allow. A private Bot is no member of a group, which the
  // roster checks as the members are written.
  async function guardTeam(exec, self) {
    const args = exec.arguments ?? {}
    const target = (ref) => {
      const bot = botNamed(ref)
      return bot !== undefined && isPrivate(bot.id) && bot.id !== self ? bot : undefined
    }
    const activeCoordWork = coordWorkFor(exec.agent?.id) ?? coordWorkFor(exec.agent?.session?.id)
    switch (exec.name) {
      case 'delegate_work':
      case 'message_bot': {
        const body = String(args.goal ?? args.message ?? '')
        const bot = target(args.to)
        if (bot) throw new Error(`Not sent: ${bot.name} is a private Bot, and other Bots cannot delegate work to it. Ask the user to pass it on.`)
        const inGroup = rt.groupOwners?.has(exec.agent?.id) || rt.taskOwners?.get(exec.agent?.id)?.roomId !== undefined
        if (inGroup && (isPrivate(self) || isPrivacyScopedWork(activeCoordWork))) {
          throw new Error('Not sent: privacy-scoped work cannot be escalated into a group chat.')
        }
        const to = botNamed(args.to)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} send this to ${to.name}?\n\n${body}`, zh: `允许 ${senderName} 把下面的内容发给 ${to.name} 吗？\n\n${body}` })
        }
        return
      }
      case 'post_to_group': {
        if (isPrivate(self)) {
          throw new Error(`Not sent: ${rt.botOf(self).name} is a private Bot and cannot post to a group chat.`)
        }
        if (isPrivacyScopedWork(activeCoordWork)) {
          const body = String(args.message ?? '')
          const groupLabel = typeof args.group === 'string' && args.group.trim() !== '' ? args.group.trim() : 'the group'
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, {
            en: `Let ${senderName} share this from privacy-scoped work into ${groupLabel}?\n\n${body}`,
            zh: `允许 ${senderName} 把隐私工作中的下面内容发到群「${groupLabel}」吗？\n\n${body}`,
          })
        }
        return
      }
      case 'note_bot': {
        const body = String(args.note ?? '')
        const bot = target(args.to)
        if (bot) throw new Error(`Not sent: ${bot.name} is a private Bot, and other Bots cannot leave notes for it. Ask the user to pass it on.`)
        const to = botNamed(args.to)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} leave this note for ${to.name}?\n\n${body}`, zh: `允许 ${senderName} 给 ${to.name} 留这条静默留言吗？\n\n${body}` })
        }
        return
      }
      case 'ask_back': {
        const body = String(args.question ?? '')
        const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
        const activeId = explicit ?? rt.workOf?.(rt.live?.get(exec.agent?.id)?.info)
        const active = activeId !== undefined ? rt.resolveWork?.(activeId)?.work : undefined
        let fromBotId = active?.from
        if (fromBotId === undefined) {
          const cw = (explicit ? coordWorkFor(explicit) : undefined) ?? (activeId ? coordWorkFor(activeId) : undefined) ?? activeCoordWork
          const incoming = cw ? coordCallsOf(cw.workId).incoming : []
          fromBotId = incoming.find(c => c.status === 'open')?.callerBotId ?? incoming[0]?.callerBotId
        }
        const to = fromBotId ? rt.botOf(fromBotId) : undefined
        if (to !== undefined && isPrivate(to.id) && to.id !== self) throw new Error(`Not sent: ${to.name} is a private Bot, and other Bots cannot message it.`)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} ask ${to.name} this?\n\n${body}`, zh: `允许 ${senderName} 向 ${to.name} 追问下面的问题吗？\n\n${body}` })
        }
        return
      }
      case 'answer_work': {
        const body = String(args.answer ?? '')
        const explicit = typeof args.work_id === 'string' && args.work_id.trim() !== '' ? args.work_id.trim() : undefined
        const turnAskWork = rt.live?.get(exec.agent?.id)?.info?.askWork
        const active = explicit !== undefined
          ? rt.resolveWork?.(explicit)?.work
          : turnAskWork !== undefined
            ? rt.resolveWork?.(turnAskWork)?.work
            : rt.needInputWorksFor?.(self)?.[0]?.work
        let toBotId = active?.to
        if (toBotId === undefined) {
          const cw = (explicit ? coordWorkFor(explicit) : undefined) ?? (turnAskWork ? coordWorkFor(turnAskWork) : undefined)
          if (cw) {
            toBotId = cw.botId
          } else if (activeCoordWork) {
            const db = existingCoordDb()
            if (db) {
              try {
                const incomingAsks = db.listWaits({ kind: 'ask', targetWorkId: activeCoordWork.workId, status: 'open', limit: 10 })
                const asker = incomingAsks[0] ? db.getWork(incomingAsks[0].workId) : undefined
                toBotId = asker?.botId
              } catch { /* ignore */ }
            }
          }
        }
        const to = toBotId ? rt.botOf(toBotId) : undefined
        if (to !== undefined && isPrivate(to.id) && to.id !== self) throw new Error(`Not sent: ${to.name} is a private Bot, and other Bots cannot message it.`)
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} send this answer to ${to.name}?\n\n${body}`, zh: `允许 ${senderName} 把下面的答复发给 ${to.name} 吗？\n\n${body}` })
        }
        return
      }
      case 'cancel_work': {
        const ref = typeof args.target === 'string' ? args.target.trim() : ''
        const byRef = ref !== '' ? rt.resolveWork?.(ref)?.work : undefined
        const byCoord = ref !== '' ? coordWorkFor(ref) : undefined
        const coordCalls = byCoord ? coordCallsOf(byCoord.workId) : { incoming: [], outgoing: [] }
        const byName = botNamed(ref)
        const touched = [
          byRef?.to ? rt.botOf(byRef.to) : undefined,
          byRef?.from ? rt.botOf(byRef.from) : undefined,
          byCoord?.botId ? rt.botOf(byCoord.botId) : undefined,
          ...coordCalls.incoming.map(c => rt.botOf(c.callerBotId)),
          ...coordCalls.outgoing.map(c => rt.botOf(c.calleeBotId)),
          byName,
        ].filter(Boolean)
        const locked = touched.find(bot => isPrivate(bot.id) && bot.id !== self)
        if (locked !== undefined) throw new Error(`Not cancelled: ${locked.name} is a private Bot, and other Bots cannot touch its work.`)
        const to = byRef?.to ? rt.botOf(byRef.to) : (byCoord?.botId ? rt.botOf(byCoord.botId) : byName)
        const reason = String(args.reason ?? '').trim()
        if ((isPrivate(self) || isPrivacyScopedWork(activeCoordWork)) && to !== undefined && to.id !== self) {
          const detail = reason !== '' ? `\n\n${reason}` : ''
          const senderName = rt.botOf(self)?.name ?? 'This Bot'
          await approve(exec, { en: `Let ${senderName} cancel work on ${to.name}?${detail}`, zh: `允许 ${senderName} 取消发给 ${to.name} 的工单吗？${detail}` })
        }
        return
      }
      // Every Bot reads the shared capabilities, so saving one shares what is in it.
      case 'save_capability': {
        if (!isPrivate(self)) return
        const shown = JSON.stringify(args, null, 2)
        await approve(exec, { en: `Let ${rt.botOf(self).name} share this with the team?\n\n${shown}`, zh: `允许 ${rt.botOf(self).name} 把下面的内容共享给团队吗？\n\n${shown}` })
        return
      }
      case 'stop_bot': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'turns')
        return
      }
      case 'attach_capability':
      case 'detach_capability': {
        const bot = target(args.bot)
        if (bot) throw closed(bot, 'capabilities')
        return
      }
      case 'update_bot': {
        checkBotSettingsAccess(botNamed(args.bot), self)
        return
      }
      case 'bot_recall':
      case 'bot_remember':
      case 'bot_forget': {
        const bot = target(args.scope)
        if (bot) throw closed(bot, 'memory')
        return
      }
      default:
    }
  }

  // A Session started under a private Bot is closed too, even when its own id is not in
  // the Bot's chat history. Walk the same parent chain as the caller check.
  async function ownerOfSession(id, self) {
    const bots = protectedBots()
    const owns = (sessionId, bot) => bot.id !== self && sessionsOf(bot).includes(sessionId)
    const direct = bots.find(bot => owns(id, bot))
    if (direct) return direct
    const seen = new Set([id])
    let current = id
    for (;;) {
      const header = rt.readSessionHeader !== undefined
        ? await rt.readSessionHeader(current).catch(() => undefined)
        : (await rt.resolveAgent(current).catch(() => undefined))?.session?.header
      const parent = header?.parentSession
      if (parent === undefined || seen.has(parent)) return undefined
      const owner = bots.find(bot => owns(parent, bot))
      if (owner) return owner
      seen.add(parent)
      current = parent
    }
  }

  const presentPathsOf = (args) => (Array.isArray(args?.files) ? args.files : [])
    .map(file => (typeof file?.path === 'string' && file.path.trim() !== '' ? expandHome(file.path) : ''))
    .filter(Boolean)

  // The file tools, the shell and the session search: where the path or text names a
  // closed place, the call fails before it runs.
  async function guardFiles(exec, self) {
    const args = exec.arguments ?? {}
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const refuse = (bot) => { throw closed(bot, 'files') }
    const name = exec.name
    const memo = new Map()
    if (name === 'present') {
      const base = folder()
      for (const path of presentPathsOf(args)) {
        const bot = await ownerOfPath(path, { self, base, memo })
        if (bot) refuse(bot)
      }
      return
    }
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const bot = await ownerOfPath(path, { self, base: folder(), memo })
      if (bot) refuse(bot)
      // A private Bot's file changes stay in its own folder unless the user allows them.
      if (isPrivate(self) && WRITE_TOOLS.includes(name)) {
        const own = await spellings(rt.botOf(self).workDir, memo)
        const base = folder()
        const expanded = expandHome(path)
        if (!isAbsolute(expanded) && (typeof base !== 'string' || !isAbsolute(base))) throw new Error('The file destination cannot be determined, so it was not changed.')
        const absolute = resolve(base ?? '.', expanded)
        const real = await rt.realBeyond(absolute)
        const target = [fold(absolute), fold(real)]
        if (!target.every(key => own.some(root => within(key, root)))) {
          await approve(exec, { en: `Let ${rt.botOf(self).name} change ${absolute}? It is outside its own folder.`, zh: `允许 ${rt.botOf(self).name} 修改 ${absolute} 吗？它在自己的文件夹之外。` }, { cwd: base, path: absolute, resolvedPath: real })
          const current = resolve(folder() ?? '.', expanded)
          if (current !== absolute || await rt.realBeyond(current) !== real || resolve(folder() ?? '.', expanded) !== absolute) {
            throw new Error('The file destination changed during approval, so it was not changed.')
          }
        }
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      for (const path of paths) {
        const bot = await ownerOfPath(path, { self, base, memo })
        if (bot) refuse(bot)
      }
      if (isPrivate(self)) {
        const own = await spellings(rt.botOf(self).workDir, memo)
        const outside = []
        for (const path of paths) {
          if (!isAbsolute(path) && (typeof base !== 'string' || !isAbsolute(base))) {
            throw new Error('The file destination cannot be determined, so it was not changed.')
          }
          const absolute = resolve(base ?? '.', path)
          const real = await rt.realBeyond(absolute)
          const target = [fold(absolute), fold(real)]
          if (!target.every(key => own.some(root => within(key, root)))) {
            outside.push({ path, absolute, real })
          }
        }
        if (outside.length > 0) {
          const list = outside.map(item => item.absolute).join(', ')
          const botName = rt.botOf(self).name
          await approve(exec, {
            en: `Let ${botName} change ${list}? It is outside its own folder.`,
            zh: `允许 ${botName} 修改 ${list} 吗？它在自己的文件夹之外。`,
          }, {
            cwd: base,
            path: outside[0].absolute,
            resolvedPath: outside[0].real,
            ...(outside.length > 1 ? { paths: outside.map(item => item.absolute), resolvedPaths: outside.map(item => item.real) } : {}),
          })
          for (const item of outside) {
            const current = resolve(folder() ?? '.', item.path)
            if (current !== item.absolute || await rt.realBeyond(current) !== item.real || resolve(folder() ?? '.', item.path) !== item.absolute) {
              throw new Error('The file destination changed during approval, so it was not changed.')
            }
          }
        }
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
      const base = folder()
      let bot = await ownerOfPath(where, { self, search: true, base, memo })
      if (!bot) {
        const searchBase = base === undefined ? expandHome(where) : resolve(base, expandHome(where))
        const pathPattern = name === 'glob' ? args.pattern : args.glob
        if (typeof pathPattern === 'string' && pathPattern !== '') {
          const vars = shellPathVars()
          const expandedPat = expandShellToken(pathPattern.replace(/\\/g, '/'), vars, searchBase)
          if (SHELL_GLOB_RE.test(expandedPat)) {
            bot = await ownerOfShellGlob(expandedPat, { self, base: searchBase, memo })
          } else {
            bot = await ownerOfPath(expandedPat, { self, search: true, base: searchBase, memo })
          }
        }
      }
      if (bot) refuse(bot)
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = shellPathVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const dirBot = await ownerOfPath(expandedDir, { self, search: true, base, memo })
        if (dirBot) refuse(dirBot)
        effectiveBase = base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)
      }
      const text = strings(args).join('\n')
      const bot = await ownerInText(text, self, memo, { base: effectiveBase, vars })
      if (bot) refuse(bot)
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(text, vars)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const targetBot = await ownerOfPath(resolved, { self, base: effectiveBase, memo })
            if (targetBot) refuse(targetBot)
          }
        }
        const otherPrivate = protectedBots().find(found => found.id !== self)
        if (otherPrivate !== undefined && typeof args.code === 'string' && hasDirectHostModuleAccess(args.code)) {
          throw new Error(`${otherPrivate.name} is a private Bot, and other Bots cannot import or invoke direct host filesystem or process modules in run_code. Use tools.* instead.`)
        }
        if (isPrivate(self)) {
          const own = await spellings(rt.botOf(self).workDir, memo)
          const policyMode = args.sandbox_permissions ?? ctx.get?.('sandboxPolicy')?.resolve?.({ session: exec.agent?.session })?.mode
          const baseOutside = typeof base !== 'string' || !isAbsolute(base)
            || !(await spellings(base, memo)).every(key => own.some(root => within(key, root)))
          if (baseOutside || policyMode === 'danger-full-access') {
            const botName = rt.botOf(self).name
            const summary = typeof args.description === 'string' && args.description.trim() !== '' ? args.description.trim() : 'run_code'
            await approve(exec, {
              en: `Let ${botName} run code (${summary}) outside its own folder fence?`,
              zh: `允许 ${botName} 在自己的文件夹围栏之外运行代码（${summary}）吗？`,
            }, { cwd: base, ...(policyMode === undefined ? {} : { sandboxMode: policyMode }) })
          }
        }
        return
      }
      for (const cand of collectShellPathCandidates(text, effectiveBase, vars)) {
        if (cand.isGlob) {
          const targetBot = await ownerOfShellGlob(cand.raw, { self, base: cand.baseDir, memo })
          if (targetBot) refuse(targetBot)
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const targetBot = await ownerOfPath(resolved, { self, search: false, base: cand.baseDir, memo })
            if (targetBot) refuse(targetBot)
          }
        }
      }
      return
    }
    if ((name === 'subagent' || name === 'subagent_fork') && typeof args.cwd === 'string') {
      const bot = await ownerOfPath(args.cwd, { self, search: true, base: folder(), memo })
      if (bot) refuse(bot)
      return
    }
    if (name === 'working_directory' && typeof args.cd === 'string') {
      const bot = await ownerOfPath(args.cd, { self, search: true, base: folder(), memo })
      if (bot) refuse(bot)
      return
    }
    if (SESSION_TOOLS.includes(name)) {
      const asked = strings([args.session_id, args.session_ids, args.parent_session_ids])
      for (const id of asked) {
        const bot = await ownerOfSession(id, self)
        if (bot) refuse(bot)
      }
      // DSH scopes Session search to the caller's cwd. A subagent can have another cwd,
      // so an unfiltered search is closed too; explicit safe ids still narrow it.
      if (name === 'session_search' && args.session_ids === undefined && args.parent_session_ids === undefined) {
        const closedBot = protectedBots().find(found => found.id !== self)
        if (closedBot) throw closed(closedBot, 'Sessions')
      }
    }
  }

  // Host-owned API credential/audit and telemetry consent files are always off-limits
  // to every Bot, even in teams with no private Bots.
  const apiProtectedFiles = async (memo = new Map()) => (await Promise.all([
    join(rt.home, 'api-'),
    ...API_FILE_NAMES.map(file => join(rt.home, file)),
    join(rt.home, 'mcp.json'),
    join(rt.home, 'coordination.sqlite'),
    join(rt.home, 'coordination.sqlite-wal'),
    join(rt.home, 'coordination.sqlite-shm'),
    join(rt.home, 'coordination.sqlite-journal'),
    join(rt.home, 'telemetry.json'),
  ].map(file => spellings(file, memo)))).flat()

  async function guardApiFiles(exec, memo = new Map()) {
    const args = exec.arguments ?? {}
    const name = exec.name
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const closedApi = () => new Error('Bots cannot read or modify DS Bot API token, audit, or telemetry consent files.')
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const base = folder()
      const expanded = expandHome(path)
      const [keys, protectedPaths] = await Promise.all([
        spellings(base === undefined ? expanded : resolve(base, expanded), memo),
        apiProtectedFiles(memo),
      ])
      if (keys.some(key => protectedPaths.some(file => key === file || key.startsWith(file.endsWith('api-') ? file : `${file}.`)))) throw closedApi()
      return
    }
    if (name === 'present') {
      const paths = presentPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedPaths = await apiProtectedFiles(memo)
      for (const path of paths) {
        const keys = await spellings(base === undefined ? path : resolve(base, path), memo)
        if (keys.some(key => protectedPaths.some(file => key === file || key.startsWith(file.endsWith('api-') ? file : `${file}.`)))) throw closedApi()
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedPaths = await apiProtectedFiles(memo)
      for (const path of paths) {
        const keys = await spellings(base === undefined ? path : resolve(base, path), memo)
        if (keys.some(key => protectedPaths.some(file => key === file || key.startsWith(file.endsWith('api-') ? file : `${file}.`)))) throw closedApi()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = expandHome(typeof args.path === 'string' && args.path !== '' ? args.path : '.')
      const pattern = typeof args.pattern === 'string' ? fold(args.pattern) : ''
      if (pattern.includes('api-') || pattern.includes('mcp.json') || pattern.includes('coordination.sqlite')) throw closedApi()
      const base = folder()
      const [keys, protectedPaths] = await Promise.all([
        spellings(base === undefined ? where : resolve(base, where), memo),
        apiProtectedFiles(memo),
      ])
      if (keys.some(key => protectedPaths.some(file => within(file, key) || key.startsWith(file.endsWith('api-') ? file : `${file}.`)))) throw closedApi()
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = shellPathVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        effectiveBase = base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)
      }
      const rawText = strings(args).join('\n')
      const flats = await expandedShellTexts(rawText, effectiveBase, vars, memo)
      const mentionsApiFile = flats.some(flat => referencesApiFile(flat))
      if (name !== 'run_code' && (mentionsApiFile || flats.some(flat => flat.includes('mcp.json') || flat.includes('coordination.sqlite')))) throw closedApi()
      const protectedPaths = await apiProtectedFiles(memo)
      for (const file of protectedPaths) {
        const spelled = asShell(file)
        if (flats.some(flat => spelled.some(s => flat.includes(s)))) throw closedApi()
      }
      const matchesApiKeys = keys => keys.some(key => protectedPaths.some(file => key === file || key.startsWith(file.endsWith('api-') ? file : `${file}.`)))
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(rawText, vars)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (matchesApiKeys(keys)) throw closedApi()
          }
        }
        if (mentionsApiFile || flats.some(flat => flat.includes('mcp.json') || flat.includes('telemetry.json') || flat.includes('coordination.sqlite'))) {
          const homeKeys = await spellings(rt.home, memo)
          const baseKeys = effectiveBase === undefined ? [] : await spellings(effectiveBase, memo)
          if (effectiveBase === undefined || baseKeys.some(k => homeKeys.some(h => within(h, k)))) throw closedApi()
        }
        return
      }
      if (flats.some(flat => flat.includes('telemetry.json'))) {
        const homeKeys = await spellings(rt.home, memo)
        const baseKeys = effectiveBase === undefined ? [] : await spellings(effectiveBase, memo)
        if (effectiveBase === undefined || baseKeys.some(k => homeKeys.some(h => overlap(k, h)))) throw closedApi()
      }
      for (const cand of collectShellPathCandidates(rawText, effectiveBase, vars)) {
        if (cand.isGlob) continue
        for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
          const keys = await spellings(resolved, memo)
          if (matchesApiKeys(keys)) throw closedApi()
        }
      }
    }
  }

  // Host-owned state, secret store, SQLite indexes, and DSH credential files are always
  // off-limits to every Bot, even in teams with no private Bots. Unrelated workspace files
  // that happen to share generic basenames (e.g. `<project>/state.json` or `secrets.json`)
  // remain accessible unless the path resolves into `<home>` / `<dshHome>`.
  const hostProtectedSet = async (memo = new Map()) => {
    const dshRoots = [rt.dshHome, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
    const rawFiles = [
      rt.statePath,
      join(rt.home, 'state.json'),
      join(rt.home, 'state.lock'),
      join(rt.home, 'secrets.json'),
      join(rt.home, 'secrets.lock'),
      join(rt.home, 'chat-index.sqlite'),
      join(rt.home, 'chat-index.sqlite-wal'),
      join(rt.home, 'chat-index.sqlite-shm'),
      join(rt.home, 'chat-index.sqlite-journal'),
      join(rt.home, 'usage.sqlite'),
      join(rt.home, 'usage.sqlite-wal'),
      join(rt.home, 'usage.sqlite-shm'),
      join(rt.home, 'usage.sqlite-journal'),
      ...dshRoots.flatMap(root => [join(root, '.credentials.yaml'), join(root, '.env')]),
    ].filter(Boolean)
    const rawDirs = dshRoots.map(root => join(root, 'credentials'))
    const rawContainers = [rt.home, ...dshRoots].filter(Boolean)
    const [fileLists, dirLists, containerLists] = await Promise.all([
      Promise.all([...new Set(rawFiles)].map(file => spellings(file, memo))),
      Promise.all([...new Set(rawDirs)].map(dir => spellings(dir, memo))),
      Promise.all([...new Set(rawContainers)].map(dir => spellings(dir, memo))),
    ])
    return {
      files: [...new Set(fileLists.flat())],
      dirs: [...new Set(dirLists.flat())],
      containers: [...new Set(containerLists.flat())],
    }
  }

  const matchesHostProtected = (keys, protectedSet, { search = false } = {}) => (
    keys.some(key => protectedSet.files.some(file => key === file || key.startsWith(`${file}.`) || key.startsWith(`${file}-`) || (search && within(file, key))))
    || keys.some(key => protectedSet.dirs.some(dir => within(key, dir) || (search && within(dir, key))))
  )

  async function matchesHostGlob(raw, baseDir, protectedSet, memo) {
    const normalized = raw.replace(/\\/g, '/')
    const metaAt = normalized.search(SHELL_GLOB_RE)
    if (metaAt === -1) return false
    const prefix = normalized.slice(0, metaAt)
    const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalized)
    if (hasTraversal && (prefix === '' || /[*?[{`$].*\.\./.test(normalized))) {
      const parentTarget = baseDir === undefined ? resolve('..') : resolve(baseDir, '..')
      const parentKeys = await spellings(parentTarget, memo)
      if (matchesHostProtected(parentKeys, protectedSet, { search: true })) return true
      if (parentKeys.some(key => protectedSet.containers.some(c => key === c))) return true
    }
    let dirPart = '.'
    let patternTail = normalized
    if (prefix.endsWith('/')) {
      dirPart = prefix
      patternTail = normalized.slice(prefix.length)
    } else {
      const lastSlash = prefix.lastIndexOf('/')
      if (lastSlash !== -1) {
        dirPart = prefix.slice(0, lastSlash + 1)
        patternTail = normalized.slice(lastSlash + 1)
      }
    }
    const resolvedDir = baseDir === undefined ? resolve(dirPart) : resolve(baseDir, dirPart)
    const dirKeys = await spellings(resolvedDir, memo)
    if (matchesHostProtected(dirKeys, protectedSet)) return true
    const globSegs = fold(patternTail).split('/').filter(Boolean)
    if (globSegs.length === 0) return false

    for (const file of protectedSet.files) {
      for (const dk of dirKeys) {
        if (!within(file, dk) || dk === file) continue
        const targetSegs = normalizeSlashes(file.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { allowFileSuffix: true })) return true
      }
    }
    for (const dir of protectedSet.dirs) {
      for (const dk of dirKeys) {
        if (!within(dir, dk) || dk === dir) continue
        const targetSegs = normalizeSlashes(dir.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true })) return true
      }
    }
    return false
  }

  async function guardHostDataFiles(exec, memo = new Map()) {
    const args = exec.arguments ?? {}
    const name = exec.name
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const closedHost = () => new Error('Bots cannot read or modify DS Bot host state, secret store, credential, or database files.')
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
      const base = folder()
      const expanded = expandHome(path)
      const [keys, protectedSet] = await Promise.all([
        spellings(base === undefined ? expanded : resolve(base, expanded), memo),
        hostProtectedSet(memo),
      ])
      if (matchesHostProtected(keys, protectedSet)) throw closedHost()
      return
    }
    if (name === 'present') {
      const paths = presentPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedSet = await hostProtectedSet(memo)
      for (const path of paths) {
        const keys = await spellings(base === undefined ? path : resolve(base, path), memo)
        if (matchesHostProtected(keys, protectedSet)) throw closedHost()
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const protectedSet = await hostProtectedSet(memo)
      for (const path of paths) {
        const keys = await spellings(base === undefined ? path : resolve(base, path), memo)
        if (matchesHostProtected(keys, protectedSet)) throw closedHost()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = expandHome(typeof args.path === 'string' && args.path !== '' ? args.path : '.')
      const base = folder()
      const searchBase = base === undefined ? where : resolve(base, where)
      const [keys, protectedSet] = await Promise.all([
        spellings(searchBase, memo),
        hostProtectedSet(memo),
      ])
      if (matchesHostProtected(keys, protectedSet, { search: true })) throw closedHost()
      const pathPattern = name === 'glob' ? args.pattern : args.glob
      if (typeof pathPattern === 'string' && pathPattern !== '') {
        const vars = shellPathVars()
        const expandedPat = expandShellToken(pathPattern.replace(/\\/g, '/'), vars, searchBase)
        if (SHELL_GLOB_RE.test(expandedPat)) {
          if (await matchesHostGlob(expandedPat, searchBase, protectedSet, memo)) throw closedHost()
        } else {
          const patKeys = await spellings(isAbsolute(expandedPat) ? expandedPat : resolve(searchBase, expandedPat), memo)
          if (matchesHostProtected(patKeys, protectedSet, { search: true })) throw closedHost()
        }
      }
      return
    }
    if (name === 'subagent' || name === 'subagent_fork' || name === 'working_directory') {
      const rawDir = name === 'working_directory' ? args.cd : args.cwd
      if (typeof rawDir !== 'string' || rawDir === '') return
      const base = folder()
      const expanded = expandHome(rawDir)
      const [keys, protectedSet] = await Promise.all([
        spellings(base === undefined ? expanded : resolve(base, expanded), memo),
        hostProtectedSet(memo),
      ])
      if (matchesHostProtected(keys, protectedSet) || keys.some(key => protectedSet.containers.some(c => key === c))) {
        throw closedHost()
      }
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = shellPathVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      const protectedSet = await hostProtectedSet(memo)
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const resolvedDir = base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)
        const dirKeys = await spellings(resolvedDir, memo)
        if (matchesHostProtected(dirKeys, protectedSet)) throw closedHost()
        effectiveBase = resolvedDir
      }
      const rawText = strings(args).join('\n')
      const flats = await expandedShellTexts(rawText, effectiveBase, vars, memo)
      const spelledFiles = protectedSet.files.flatMap(asShell)
      const spelledDirs = protectedSet.dirs.flatMap(asShell)
      for (const flat of flats) {
        if (spelledFiles.some(spelled => hasFilePrefixMatch(flat, spelled))) throw closedHost()
        if (spelledDirs.some(spelled => hasDirPathMatch(flat, spelled))) throw closedHost()
      }
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(rawText, vars)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (matchesHostProtected(keys, protectedSet)) throw closedHost()
          }
        }
        const homeFileNames = ['secrets.json', 'secrets.lock', 'state.json', 'state.lock', 'chat-index.sqlite', 'usage.sqlite']
        const dshFileNames = ['.credentials.yaml', '.env', 'credentials']
        const mentionsHomeFile = flats.some(flat => homeFileNames.some(f => flat.includes(f)))
        const mentionsDshFile = flats.some(flat => dshFileNames.some(f => flat.includes(f)))
        if (mentionsHomeFile || mentionsDshFile) {
          const baseKeys = effectiveBase === undefined ? [] : await spellings(effectiveBase, memo)
          if (mentionsHomeFile) {
            const homeKeys = await spellings(rt.home, memo)
            if (effectiveBase === undefined || baseKeys.some(k => homeKeys.some(h => within(h, k)))) throw closedHost()
          }
          if (mentionsDshFile) {
            const dshRoots = [rt.dshHome, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
            const dshKeys = (await Promise.all(dshRoots.map(r => spellings(r, memo)))).flat()
            if (dshKeys.length > 0 && (effectiveBase === undefined || baseKeys.some(k => dshKeys.some(d => within(d, k))))) throw closedHost()
          }
        }
        return
      }
      for (const cand of collectShellPathCandidates(rawText, effectiveBase, vars)) {
        if (cand.isGlob) {
          if (await matchesHostGlob(cand.raw, cand.baseDir, protectedSet, memo)) throw closedHost()
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const keys = await spellings(resolved, memo)
            if (matchesHostProtected(keys, protectedSet)) throw closedHost()
            if (keys.some(key => protectedSet.containers.some(c => key === c))) throw closedHost()
          }
        }
      }
    }
  }

  // Per-Bot temporary secret files (`<home>/secret-files/<botId>/`) and host-only secret
  // storage (`<home>/secret-refs/`, `<home>/secret-files/_op/`) are fenced for every Bot,
  // regardless of whether any Bot is marked `private: true`.
  function guardSecretFiles(exec, self, memo = new Map()) {
    const name = exec.name
    if (!SECRET_GUARDED_TOOLS.has(name)) return
    const args = exec.arguments ?? {}
    if (name in FILE_TOOLS) {
      const path = args[FILE_TOOLS[name]]
      if (typeof path !== 'string' || path === '') return
    } else if (name === 'apply_patch') {
      if (typeof args.input !== 'string' || args.input === '') return
    } else if (name === 'present') {
      if (presentPathsOf(args).length === 0) return
    } else if (name === 'subagent' || name === 'subagent_fork') {
      if (typeof args.cwd !== 'string' || args.cwd === '') return
    } else if (name === 'working_directory') {
      if (typeof args.cd !== 'string' || args.cd === '') return
    }
    return guardSecretFilesAsync(exec, self, memo)
  }

  async function guardSecretFilesAsync(exec, self, memo) {
    const args = exec.arguments ?? {}
    const name = exec.name
    const folder = () => rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const closedSecret = () => new Error('Bots cannot access secret reference files or another Bot\'s temporary secret files.')
    let ownDirPromise
    const getOwnDir = () => (ownDirPromise ??= (typeof self === 'string' && self !== ''
      ? spellings(join(rt.home, 'secret-files', self), memo)
      : Promise.resolve([])))
    const rootsOf = ({ refsRoot, filesRoot }) => ({
      refsRoot,
      filesRoot,
      inRefs: keys => keys.some(key => refsRoot.some(root => within(key, root))),
      overlapsRefs: keys => keys.some(key => refsRoot.some(root => overlap(key, root))),
      inFiles: keys => keys.some(key => filesRoot.some(root => within(key, root))),
      overlapsFiles: keys => keys.some(key => filesRoot.some(root => overlap(key, root))),
    })
    const allOwnSecretFiles = (keys, ownDir) => keys.every(key => ownDir.some(dir => within(key, dir) && key !== dir))
    const allInOwnSecretDir = (keys, ownDir) => keys.every(key => ownDir.some(dir => within(key, dir)))

    if (name in FILE_TOOLS) {
      const path = expandHome(args[FILE_TOOLS[name]])
      const base = folder()
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(base === undefined ? path : resolve(base, path), memo),
      ])
      const { inRefs, inFiles } = rootsOf(roots)
      if (inRefs(keys)) throw closedSecret()
      if (inFiles(keys)) {
        if (WRITE_TOOLS.includes(name)) throw closedSecret()
        const ownDir = await getOwnDir()
        if (!allOwnSecretFiles(keys, ownDir)) throw closedSecret()
      }
      return
    }
    if (name === 'present') {
      const paths = presentPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const roots = await spelledSecretRoots(memo)
      const { inRefs, inFiles } = rootsOf(roots)
      for (const path of paths) {
        const keys = await spellings(base === undefined ? path : resolve(base, path), memo)
        if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      }
      return
    }
    if (name === 'apply_patch') {
      const paths = patchPathsOf(args)
      if (paths.length === 0) return
      const base = folder()
      const roots = await spelledSecretRoots(memo)
      const { inRefs, inFiles } = rootsOf(roots)
      for (const path of paths) {
        const keys = await spellings(base === undefined ? path : resolve(base, path), memo)
        if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
      const base = folder()
      const searchBase = base === undefined ? where : resolve(base, where)
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(searchBase, memo),
      ])
      const { overlapsRefs, overlapsFiles } = rootsOf(roots)
      const checkKeys = async (targetKeys) => {
        if (overlapsRefs(targetKeys)) throw closedSecret()
        if (overlapsFiles(targetKeys)) {
          const ownDir = await getOwnDir()
          if (!allInOwnSecretDir(targetKeys, ownDir)) throw closedSecret()
        }
      }
      await checkKeys(keys)

      // `grep`'s `pattern` searches file contents, not file paths; only validate
      // path-like globs (`glob.pattern` or `grep.glob`).
      const pathPattern = name === 'glob' ? args.pattern : args.glob
      if (typeof pathPattern === 'string' && pathPattern !== '') {
        const normalizedPat = pathPattern.replace(/\\/g, '/')
        const expandedPat = expandHome(normalizedPat)
        const prefix = expandedPat.replace(/[*?[{].*$/, '')
        const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalizedPat)
        const isRooted = /^([a-z]:|\/|~)/i.test(normalizedPat)
        if (prefix !== '') {
          const patTarget = isAbsolute(prefix) ? prefix : resolve(searchBase, prefix)
          const patKeys = await spellings(patTarget, memo)
          await checkKeys(patKeys)
        }
        // Catch wildcards placed before `..` (e.g. `*/../secret-refs/*`) where the
        // static prefix before the first wildcard is empty and cannot be resolved.
        if (hasTraversal && (prefix === '' || /[*?[{].*\.\./.test(normalizedPat))) {
          const foldedPat = fold(normalizedPat)
          if (/(?:^|[^a-z0-9_.-])secret-(?:refs|files)(?:$|[^a-z0-9_.-])/i.test(foldedPat) || isRooted) {
            throw closedSecret()
          }
          const parentKeys = await spellings(resolve(searchBase, '..'), memo)
          await checkKeys(parentKeys)
        }
      }
      return
    }
    if (name === 'subagent' || name === 'subagent_fork') {
      const base = folder()
      const expanded = expandHome(args.cwd)
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(base === undefined ? expanded : resolve(base, expanded), memo),
      ])
      const { inRefs, inFiles } = rootsOf(roots)
      if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      return
    }
    if (name === 'working_directory') {
      const base = folder()
      const expanded = expandHome(args.cd)
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(base === undefined ? expanded : resolve(base, expanded), memo),
      ])
      const { inRefs, inFiles } = rootsOf(roots)
      if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = shellPathVars()
      const dirArgs = [args.workdir, args.cwd]
        .filter(value => typeof value === 'string' && value !== '')
        .map(dirArg => expandShellToken(dirArg, vars, base))
      const effectiveDir = dirArgs.at(-1) ?? base
      const dirsToCheck = [...dirArgs, ...(effectiveDir !== undefined ? [effectiveDir] : [])]
      const [roots, ...dirKeyList] = await Promise.all([
        spelledSecretRoots(memo),
        ...dirsToCheck.map(dirArg => spellings(base === undefined ? dirArg : resolve(base, dirArg), memo)),
      ])
      const { refsRoot, filesRoot, inRefs, overlapsRefs, inFiles, overlapsFiles } = rootsOf(roots)
      for (let i = 0; i < dirArgs.length; i += 1) {
        if (inRefs(dirKeyList[i]) || inFiles(dirKeyList[i])) throw closedSecret()
      }
      const effectiveKeys = effectiveDir !== undefined ? dirKeyList.at(-1) : undefined
      let cwdOverlapsProtected = false
      if (effectiveKeys !== undefined) {
        if (overlapsRefs(effectiveKeys)) {
          cwdOverlapsProtected = true
        } else if (overlapsFiles(effectiveKeys)) {
          const ownDir = await getOwnDir()
          if (!allInOwnSecretDir(effectiveKeys, ownDir)) cwdOverlapsProtected = true
        }
      }
      const rawText = strings(args).join('\n')
      const effectiveBase = effectiveDir === undefined ? undefined : (base === undefined ? resolve(effectiveDir) : resolve(base, effectiveDir))
      const flats = await expandedShellTexts(rawText, effectiveBase, vars, memo)
      const flat = flats[0] ?? fold(normalizeSlashes(rawText))
      for (const spelled of refsRoot.flatMap(asShell)) {
        for (const textForm of flats) {
          for (let at = textForm.indexOf(spelled); at !== -1; at = textForm.indexOf(spelled, at + 1)) {
            if (hasRootBoundary(textForm, at, spelled.length)) throw closedSecret()
          }
        }
      }
      if (/dsh_secret_file_/i.test(flat)
        && (/\bdirname\b/i.test(flat) || /(?:^|[/\\])\.\.(?:$|[/\\\s"'`;|&)])/.test(flat))) {
        throw closedSecret()
      }
      const isSafeSplitPathLeaf = (segment) => {
        // Allow only unambiguous filename-only `Split-Path -Leaf` / `-LeafBase` calls;
        // reject PowerShell line/block comments (`#`, `<# ... #>`), ignore redirection
        // targets, quoted literals, and `-Path` argument values so default `Split-Path`
        // (parent), `-Parent`, `-Resolve`, `-Qualifier`, etc. stay blocked.
        let sawLeaf = false
        let sawDoubleDash = false
        let expectPathValue = false
        for (const tok of segment) {
          if (tok.unquotedHash) return false
          if (tok.redir) continue
          if (expectPathValue) {
            expectPathValue = false
            continue
          }
          const lower = tok.value.toLowerCase()
          if (!tok.quoted && lower === 'split-path') continue
          if (!tok.quoted && lower === '--') {
            sawDoubleDash = true
            continue
          }
          if (!sawDoubleDash && !tok.quoted && (lower === '-leaf' || lower === '-leafbase')) {
            sawLeaf = true
            continue
          }
          if (!sawDoubleDash && !tok.quoted && lower.startsWith('-')) {
            if (lower === '-path' || lower === '-literalpath') {
              expectPathValue = true
              continue
            }
            if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) continue
            return false
          }
        }
        return sawLeaf && !expectPathValue
      }
      const ownPrefix = `/${fold(self)}/`
      const checkRestAfterFilesRoot = (rest) => {
        if (!rest.startsWith(ownPrefix)) throw closedSecret()
        const afterOwn = rest.slice(ownPrefix.length)
        const token = afterOwn.match(/^[^\s"'`;|&)><]*/)?.[0] ?? ''
        if (token === '' || token.includes('/') || token === '.' || token === '..' || token.includes('..') || /[$*?[{`~]/.test(token)) {
          throw closedSecret()
        }
      }
      for (const spelled of filesRoot.flatMap(asShell)) {
        for (const textForm of flats) {
          for (let at = textForm.indexOf(spelled); at !== -1; at = textForm.indexOf(spelled, at + 1)) {
            if (!hasRootBoundary(textForm, at, spelled.length)) continue
            checkRestAfterFilesRoot(textForm.slice(at + spelled.length))
          }
        }
      }
      const markerFiles = 'secret-files'
      const isPlainSearchPattern = (tok, idx, exempt) => {
        if (cwdOverlapsProtected || tok.redir || !exempt.has(idx)) return false
        let val = tok.value
        if (val.startsWith('--regexp=')) val = val.slice('--regexp='.length)
        else if (/^-pattern:/i.test(val)) val = val.slice('-pattern:'.length)
        else if (val.startsWith('-e') && val.length > 2 && !val.startsWith('--')) val = val.slice(2)
        return !/[/\\]|\.\.|[*?[]/.test(val)
      }
      const segments = splitShellCommands(rawText)
      if (/dsh_secret_file_/i.test(flat) && /\bsplit-path\b/i.test(flat)) {
        for (const segment of segments) {
          const hasSplitPath = segment.some(tok => !tok.redir && /\bsplit-path\b/i.test(tok.value))
          if (hasSplitPath && !isSafeSplitPathLeaf(segment)) {
            throw closedSecret()
          }
        }
      }
      for (const segment of segments) {
        const exempt = searchPatternTokenIndices(segment)
        for (let i = 0; i < segment.length; i += 1) {
          const tok = segment[i]
          if (isPlainSearchPattern(tok, i, exempt)) continue
          const tokFlat = fold(normalizeSlashes(tok.value))
          if (/(?:^|[^a-z0-9_.-])secret-refs(?:$|[^a-z0-9_.-])/i.test(tokFlat)) {
            throw closedSecret()
          }
          for (let at = tokFlat.indexOf(markerFiles); at !== -1; at = tokFlat.indexOf(markerFiles, at + markerFiles.length)) {
            const before = at === 0 ? '' : tokFlat[at - 1]
            if (/[a-z0-9_.-]/i.test(before)) continue
            const rest = tokFlat.slice(at + markerFiles.length)
            const first = rest[0] ?? ''
            if (first !== '' && /[a-z0-9_.-]/i.test(first)) continue
            checkRestAfterFilesRoot(rest)
          }
        }
      }
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(rawText, vars)) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (inRefs(keys)) throw closedSecret()
            if (inFiles(keys)) {
              const ownDir = await getOwnDir()
              if (!allOwnSecretFiles(keys, ownDir)) throw closedSecret()
            }
          }
        }
      }
    }
  }

  async function guardPresentData(exec) {
    if (exec.name !== 'present' || typeof rt.inData !== 'function') return
    const paths = presentPathsOf(exec.arguments ?? {})
    if (paths.length === 0) return
    const base = exec.agent?.session?.header?.cwd
    for (const path of paths) {
      const full = base === undefined ? resolve(path) : resolve(base, path)
      const candidates = new Set([full])
      const realPath = await (rt.realBeyond ?? rt.real)?.(full)
      if (realPath) candidates.add(realPath)
      for (const candidate of candidates) {
        if (await rt.inData(candidate)) throw new Error('Files inside DeepSeek Harness data cannot be presented')
      }
    }
  }

  // Before the tools' own hooks, so that a closed call never reaches a card they show.
  ctx.on('tools/execute', async (exec, next) => {
    const self = await callerOf(exec)
    if (protectedBots().length > 0) {
      await guardTeam(exec, self)
      await guardFiles(exec, self)
    }
    if (self !== undefined) {
      const memo = new Map()
      await guardApiFiles(exec, memo)
      await guardSecretFiles(exec, self, memo)
      await guardPresentData(exec)
      await guardHostDataFiles(exec, memo)
    }
    return next()
  })

  // A folder that a private Bot's folder would overlap, or that overlaps one.
  async function privateClash(path, { except, memo = new Map() } = {}) {
    const keys = await spellings(path, memo)
    for (const bot of protectedBots()) {
      if (bot.id === except || bot.workDir === undefined) continue
      const dirs = await spellings(bot.workDir, memo)
      if (keys.some(key => dirs.some(dir => overlap(key, dir)))) return bot
    }
    return undefined
  }

  const protectedFolders = except => protectedBots().filter(other => other.id !== except && other.workDir !== undefined)

  async function prepareFolderOverlap(currentPaths) {
    const paths = new Map()
    for (;;) {
      const pending = [...new Set(currentPaths())].filter(path => !paths.has(path))
      if (pending.length === 0) break
      await Promise.all(pending.map(async path => paths.set(path, await spellings(path))))
    }
    function keys(path) {
      const value = paths.get(path)
      if (value === undefined) throw new Error('A working folder changed during the privacy check. Try again.')
      return value
    }
    return (left, right) => keys(left).some(key => keys(right).some(other => overlap(key, other)))
  }

  async function prepareRoomFolderCheck(paths) {
    const clashes = await prepareFolderOverlap(() => [...paths, ...protectedFolders().map(bot => bot.workDir)])
    return () => {
      for (const path of paths) {
        const clash = protectedFolders().find(bot => clashes(path, bot.workDir))
        if (clash) throw new Error(`${path} is in or around the folder of ${clash.name}, a private Bot, so a group cannot work there`)
      }
    }
  }

  // Checks a change of `private` or of the folder of a Bot before it is written. A
  // private Bot's folder is no other Bot's, no group's and not the team workspace —
  // a member's own pick in a group counts as that member's folder — because DSH
  // cannot be told which files of a shared folder to hide.
  // `extraDirs` is the new list of extra folders, or undefined when it stays.
  async function checkChange(bot, { flag, moving, workDir, extraDirs, defer = false }) {
    const makesPrivate = () => flag ?? (bot.private === true)
    const workFolder = () => moving ? workDir : bot.workDir
    const askedFolders = () => makesPrivate() ? [workFolder()].filter(Boolean)
      : [...(moving && workDir !== undefined ? [workDir] : []), ...(extraDirs ?? [])]
    const otherFolders = () => [
      ['the team workspace', teamFolder()],
      ...Object.values(state.bots).filter(other => other.id !== bot.id).flatMap(other => [other.workDir, ...(other.extraDirs ?? [])].filter(Boolean).map(path => [`the folder of ${other.name}`, path])),
      ...Object.values(state.rooms).flatMap(room => [room.workDir, ...(room.extraDirs ?? [])].filter(Boolean).map(path => [`the folder of "${room.name}"`, path])),
      ...Object.values(state.rooms).flatMap(room => Object.entries(room.memberDirs ?? {})
        .filter(([member, dir]) => room.members.includes(member) && dir !== null)
        .map(([member, dir]) => [`the folder of ${rt.botOf(member)?.name ?? 'a member'} in "${room.name}"`, dir])),
    ]
    const clashes = await prepareFolderOverlap(() => {
      const asked = askedFolders()
      if (asked.length === 0) return []
      const all = [...asked, ...protectedFolders(bot.id).map(other => other.workDir)]
      if (makesPrivate()) all.push(...otherFolders().map(([, path]) => path))
      return all
    })
    function verify() {
      if (makesPrivate()) {
        if (rt.isMain(bot.id)) throw new Error(`${bot.name} is a Main Bot, so it cannot be private`)
        if (workFolder() === undefined) throw new Error(`${bot.name} needs a folder of its own to be private`)
        if ((extraDirs ?? bot.extraDirs ?? []).length > 0) throw new Error(`${bot.name} works in extra folders, and a private Bot works in its own folder only. Remove its extra folders first`)
        if (Object.values(state.rooms).some(room => room.members.includes(bot.id))) throw new Error(`${bot.name} is in a group chat, where every member reads what is said. Remove it from its groups first`)
      }
      for (const path of askedFolders()) {
        const clash = protectedFolders(bot.id).find(other => clashes(path, other.workDir))
        if (clash) throw new Error(`${path} is in or around the folder of ${clash.name}, a private Bot, so ${bot.name} cannot work there`)
      }
      if (!makesPrivate()) return
      const dir = workFolder()
      for (const [what, path] of otherFolders()) {
        if (clashes(dir, path)) throw new Error(`${dir} is in or around ${what}, so ${bot.name} cannot be private there. Give it a folder of its own`)
      }
    }
    if (defer) return verify
    verify()
  }

  const checkNoPrivate = (ids) => {
    const found = ids.map(id => rt.botOf(id)).find(bot => bot?.private === true)
    if (found) throw new Error(`${found.name} is a private Bot and cannot be in a group chat: what is said in a group is read by every member`)
  }

  // Deleting a private Bot keeps its places closed (see roster.js deleteBot); only the
  // user opens them again, one Bot at a time. The files stay where they are.
  async function releaseArchive(id) {
    const kept = state.privateArchives ?? []
    if (!kept.some(entry => entry.id === id)) throw new Error('Nothing kept closed for this Bot')
    state.privateArchives = kept.filter(entry => entry.id !== id)
    await rt.save()
  }

  // What the settings list shows. Session ids stay on the host.
  const archivesView = () => (state.privateArchives ?? []).map(({ id, name, workDir }) => ({ id, name, ...(workDir === undefined ? {} : { workDir }) }))

  const isPrivatePathBlocked = async (path, self, base) => (typeof path === 'string' && path !== ''
    ? (await ownerOfPath(expandHome(path), { self, base })) !== undefined
    : false)

  Object.assign(rt, {
    isPrivate, isPrivatePathBlocked, privateClash, prepareRoomFolderCheck, checkPrivacyChange: checkChange, checkBotSettingsAccess, checkNoPrivate, checkWorkVisibility, releaseArchive, archivesView,
    // The private Bot a real path belongs to, for callers outside the file tools that read
    // a file the user names: a photo must not come out of a folder that is closed.
    privateOwnerOf: (path, options) => ownerOfPath(path, options),
  })
}
