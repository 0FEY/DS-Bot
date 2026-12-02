// Private Bots. A private Bot reads the team like any Bot, but no other Bot reads it, and
// what it sends out waits for the user. DSH does not fence reads, so this closes the
// tools DS Bot owns and checks the paths that the file tools and the shell are given;
// a shell can still reach any file the account can (see docs/plans).
import { lstatSync, readlinkSync } from 'node:fs'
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
const SHELL_EXEC_FIELDS = {
  bash: ['command', 'cmd', 'script', 'args'],
  pwsh: ['command', 'cmd', 'script', 'args'],
  terminal_open: ['command', 'cmd', 'script', 'args'],
  terminal_send: ['text', 'input', 'command', 'cmd'],
  run_code: ['code', 'script'],
}
const SHELL_METADATA_FIELDS = new Set([
  'description', 'justification', 'title', 'name', 'label', 'reason',
  'sessionId', 'session_id', 'sandbox_permissions', 'type', 'cwd', 'workdir',
])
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

const SHELL_GLOB_RE = /[*?[{`$]/
const CD_COMMANDS = new Set(['cd', 'pushd', 'chdir', 'set-location', 'sl'])
const MAX_EXPAND_DEPTH = 8
const MAX_EXPAND_VARIANTS = 8
const MAX_GLOB_CELLS = 4096
const MAX_POSIX_SYMLINKS = 40
const MAX_POSIX_WALK_STEPS = 4096
const MAX_TERMINAL_STATES = 256
const MAX_TERMINAL_BUFFER = 8192
const SHELL_COMPOUND_PREFIX_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{'])
const SHELL_BRANCH_OPEN_KEYWORDS = new Set(['if', 'case', 'for', 'while', 'until', 'select'])
const SHELL_BRANCH_CLOSE_KEYWORDS = new Set(['fi', 'esac', 'done'])
const OPAQUE_CWD_COMMANDS = new Set(['popd', 'source', '.', 'eval', 'exec'])

function shellExecutableText(toolName, args) {
  if (!args || typeof args !== 'object') return ''
  const fields = SHELL_EXEC_FIELDS[toolName]
  if (fields !== undefined) {
    const parts = []
    for (const field of fields) {
      if (field in args) parts.push(...strings(args[field]))
    }
    return parts.join('\n')
  }
  const parts = []
  for (const [key, value] of Object.entries(args)) {
    if (SHELL_METADATA_FIELDS.has(key)) continue
    parts.push(...strings(value))
  }
  return parts.join('\n')
}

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

// Linear/two-pointer glob matcher for `*`, `?`, and `[...]` classes with zero RegExp
// construction and zero exponential backtracking.
function matchGlobSegment(pattern, text) {
  const tokens = []
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]
    if (ch === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({ kind: 'star' })
    } else if (ch === '?') {
      tokens.push({ kind: 'any' })
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end === -1) {
        tokens.push({ kind: 'lit', ch: '[' })
      } else {
        const raw = pattern.slice(i + 1, end)
        const negated = raw.startsWith('!') || raw.startsWith('^')
        tokens.push({ kind: 'class', negated, body: negated ? raw.slice(1) : raw })
        i = end
      }
    } else {
      tokens.push({ kind: 'lit', ch })
    }
  }
  const matchClass = (tok, ch) => {
    const code = ch.charCodeAt(0)
    let hit = false
    for (let j = 0; j < tok.body.length; j += 1) {
      if (j + 2 < tok.body.length && tok.body[j + 1] === '-') {
        const lo = tok.body.charCodeAt(j)
        const hi = tok.body.charCodeAt(j + 2)
        if (code >= Math.min(lo, hi) && code <= Math.max(lo, hi)) {
          hit = true
          break
        }
        j += 2
      } else if (tok.body[j] === ch) {
        hit = true
        break
      }
    }
    return tok.negated ? !hit : hit
  }
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = -1
  while (ti < text.length) {
    const tok = tokens[pi]
    if (tok !== undefined && (
      tok.kind === 'any'
      || (tok.kind === 'lit' && tok.ch === text[ti])
      || (tok.kind === 'class' && matchClass(tok, text[ti]))
    )) {
      pi += 1
      ti += 1
    } else if (tok !== undefined && tok.kind === 'star') {
      starPi = pi
      starTi = ti
      pi += 1
    } else if (starPi !== -1) {
      pi = starPi + 1
      starTi += 1
      ti = starTi
    } else {
      return false
    }
  }
  while (pi < tokens.length && tokens[pi].kind === 'star') pi += 1
  return pi === tokens.length
}

function globSegmentCouldMatch(pattern, value, { allowFileSuffix = false } = {}) {
  if (pattern === '' || pattern === '*' || pattern === '**') return true
  if (allowFileSuffix && (pattern.startsWith(`${value}.`) || pattern.startsWith(`${value}-`))) return true
  if (/[{$`]/.test(pattern)) {
    const idx = pattern.search(SHELL_GLOB_RE)
    const staticPrefix = idx === -1 ? pattern : pattern.slice(0, idx)
    return staticPrefix === '' || value.startsWith(staticPrefix) || staticPrefix.startsWith(value)
  }
  if (matchGlobSegment(pattern, value)) return true
  if (allowFileSuffix) {
    return matchGlobSegment(pattern, `${value}.tmp`) || matchGlobSegment(pattern, `${value}-wal`)
  }
  return false
}

// Iterative DP glob path matcher with an explicit cell cap (fails closed if exceeded).
function globPathCouldMatch(globSegs, targetSegs, { prefixDir = false, allowFileSuffix = false, matchAncestor = false } = {}) {
  const gLen = globSegs.length
  const tLen = targetSegs.length
  if ((gLen + 1) * (tLen + 1) > MAX_GLOB_CELLS) return true
  const stride = tLen + 1
  const dp = new Uint8Array((gLen + 1) * stride)
  for (let gi = 0; gi <= gLen; gi += 1) {
    dp[gi * stride + tLen] = (gi === gLen || prefixDir) ? 1 : 0
  }
  if (matchAncestor) {
    for (let ti = 0; ti <= tLen; ti += 1) {
      dp[gLen * stride + ti] = 1
    }
  }
  for (let gi = gLen - 1; gi >= 0; gi -= 1) {
    const g = globSegs[gi]
    const isDoubleStar = g === '**' || g.includes('**')
    if (isDoubleStar && dp[(gi + 1) * stride + tLen] === 1) {
      dp[gi * stride + tLen] = 1
    }
    for (let ti = tLen - 1; ti >= 0; ti -= 1) {
      if (isDoubleStar) {
        dp[gi * stride + ti] = (dp[(gi + 1) * stride + ti] || dp[gi * stride + (ti + 1)]) ? 1 : 0
      } else {
        const isLastTarget = ti === tLen - 1
        const segOk = globSegmentCouldMatch(g, targetSegs[ti], {
          allowFileSuffix: allowFileSuffix && isLastTarget && !prefixDir,
        })
        dp[gi * stride + ti] = (segOk && dp[(gi + 1) * stride + (ti + 1)] === 1) ? 1 : 0
      }
    }
  }
  return dp[0] === 1
}

function lookupShellVar(name, vars, pwd) {
  switch (name.toUpperCase()) {
    case 'HOME': return vars.home
    case 'USERPROFILE': return vars.userProfile
    case 'DSH_HOME': return vars.dshHome
    case 'DS_BOT_HOME': return vars.botHome
    case 'DS_BOT_USER_DSH_HOME': return vars.userDshHome
    case 'PWD': return pwd
    case 'USER':
    case 'USERNAME': return vars.username || undefined
    default: return undefined
  }
}

function resolveShellVarValues(name, vars, pwd, localVars, { caseInsensitive = false } = {}) {
  if (localVars && localVars.size > 0) {
    const direct = localVars.get(name)
    if (direct !== undefined && direct.length > 0) return direct
    if (caseInsensitive) {
      const upper = name.toUpperCase()
      for (const [key, values] of localVars) {
        if (key.toUpperCase() === upper && values.length > 0) return values
      }
    }
  }
  const builtin = lookupShellVar(name, vars, pwd)
  return builtin !== undefined ? [builtin] : undefined
}

function expandTildePrefixVariants(value, vars, pwd, localVars) {
  if (typeof value !== 'string' || !value.startsWith('~') || !vars) return [value]
  if (value === '~' || /^~[\\/]/.test(value)) {
    const homes = resolveShellVarValues('HOME', vars, pwd, localVars) ?? (vars.home ? [vars.home] : [])
    if (homes.length === 0) return [value]
    const tail = value === '~' ? '' : value.slice(2)
    return [...new Set(homes.map(h => (tail === '' ? h : join(h, tail))))]
  }
  if (vars.username && vars.home) {
    const named = `~${vars.username}`
    if (value === named) return [vars.home]
    if (value.startsWith(`${named}/`) || value.startsWith(`${named}\\`)) {
      return [join(vars.home, value.slice(named.length + 1))]
    }
  }
  return [value]
}

function stripShellPrefix(value, pat, longest) {
  if (!pat) return value
  if (!/[*?[]/.test(pat)) return value.startsWith(pat) ? value.slice(pat.length) : value
  if (value.length > 512) return value
  if (longest) {
    for (let k = value.length; k >= 0; k -= 1) {
      if (matchGlobSegment(pat, value.slice(0, k))) return value.slice(k)
    }
  } else {
    for (let k = 0; k <= value.length; k += 1) {
      if (matchGlobSegment(pat, value.slice(0, k))) return value.slice(k)
    }
  }
  return value
}

function stripShellSuffix(value, pat, longest) {
  if (!pat) return value
  if (!/[*?[]/.test(pat)) return value.endsWith(pat) ? value.slice(0, value.length - pat.length) : value
  if (value.length > 512) return value
  if (longest) {
    for (let k = 0; k <= value.length; k += 1) {
      if (matchGlobSegment(pat, value.slice(k))) return value.slice(0, k)
    }
  } else {
    for (let k = value.length; k >= 0; k -= 1) {
      if (matchGlobSegment(pat, value.slice(k))) return value.slice(0, k)
    }
  }
  return value
}

function expandBracedShellParam(inner, vars, pwd, localVars, depth) {
  if (depth >= MAX_EXPAND_DEPTH || inner === '') return undefined
  const psMatch = /^env:([A-Za-z_][A-Za-z0-9_]*)$/i.exec(inner)
  if (psMatch !== null) {
    return resolveShellVarValues(psMatch[1], vars, pwd, localVars, { caseInsensitive: true })
  }
  const indirectMatch = /^!([A-Za-z_][A-Za-z0-9_]*)$/.exec(inner)
  if (indirectMatch !== null) {
    const targets = resolveShellVarValues(indirectMatch[1], vars, pwd, localVars)
    if (!targets) return undefined
    const out = []
    for (const target of targets) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) continue
      const resolved = resolveShellVarValues(target, vars, pwd, localVars)
      if (resolved) out.push(...resolved)
    }
    return out.length > 0 ? [...new Set(out)].slice(0, MAX_EXPAND_VARIANTS) : undefined
  }
  const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(inner)
  if (nameMatch === null) return undefined
  const [, name, rest] = nameMatch
  const vals = resolveShellVarValues(name, vars, pwd, localVars)
  if (rest === '') return vals

  const expandWord = word => expandShellExprVariants(word, vars, pwd, localVars, depth + 1)

  const defaultMatch = /^:?[-=?](.*)$/s.exec(rest)
  if (defaultMatch !== null) {
    const nonEmpty = vals?.filter(v => v !== '')
    if (nonEmpty && nonEmpty.length > 0) return nonEmpty
    if (vals && !rest.startsWith(':')) return vals
    const word = defaultMatch[1]
    if (word === '') return undefined
    const expanded = expandWord(word)
    if (expanded.some(v => v !== word) || /[/\\~]/.test(word)) return expanded
    return undefined
  }
  const altMatch = /^:?\+(.*)$/s.exec(rest)
  if (altMatch !== null) {
    const word = altMatch[1]
    const expanded = expandWord(word)
    if (vals !== undefined || expanded.some(v => v !== word)) return expanded
    return undefined
  }
  if (vals === undefined) return undefined

  const prefixMatch = /^(##?)(.*)$/s.exec(rest)
  if (prefixMatch !== null) {
    const isLongest = prefixMatch[1] === '##'
    const pat = expandWord(prefixMatch[2])[0] ?? prefixMatch[2]
    return [...new Set(vals.map(v => stripShellPrefix(v, pat, isLongest)))]
  }
  const suffixMatch = /^(%%?)(.*)$/s.exec(rest)
  if (suffixMatch !== null) {
    const isLongest = suffixMatch[1] === '%%'
    const pat = expandWord(suffixMatch[2])[0] ?? suffixMatch[2]
    return [...new Set(vals.map(v => stripShellSuffix(v, pat, isLongest)))]
  }
  const replaceMatch = /^(\/\/?)([^/]*)(?:\/(.*))?$/s.exec(rest)
  if (replaceMatch !== null) {
    const isGlobal = replaceMatch[1] === '//'
    const pat = expandWord(replaceMatch[2])[0] ?? replaceMatch[2]
    const rep = expandWord(replaceMatch[3] ?? '')[0] ?? (replaceMatch[3] ?? '')
    return [...new Set(vals.map((v) => {
      if (!pat) return v
      if (pat.startsWith('#')) {
        const p = pat.slice(1)
        return p && !/[*?[]/.test(p) && v.startsWith(p) ? rep + v.slice(p.length) : v
      }
      if (pat.startsWith('%')) {
        const p = pat.slice(1)
        return p && !/[*?[]/.test(p) && v.endsWith(p) ? v.slice(0, v.length - p.length) + rep : v
      }
      if (!/[*?[]/.test(pat)) return isGlobal ? v.replaceAll(pat, rep) : v.replace(pat, rep)
      return v
    }))]
  }
  const sliceMatch = /^:\s*(-?\d+)(?:\s*:\s*(-?\d+))?$/.exec(rest)
  if (sliceMatch !== null) {
    const offset = Number.parseInt(sliceMatch[1], 10)
    const length = sliceMatch[2] !== undefined ? Number.parseInt(sliceMatch[2], 10) : undefined
    return [...new Set(vals.map((v) => {
      const start = offset < 0 ? Math.max(0, v.length + offset) : offset
      if (length === undefined) return v.slice(start)
      if (length < 0) return v.slice(start, Math.max(start, v.length + length))
      return v.slice(start, start + length)
    }))]
  }
  if (/^(?:\^\^|@U)$/.test(rest)) return [...new Set(vals.map(v => v.toUpperCase()))]
  if (/^(?:,,|@L)$/.test(rest)) return [...new Set(vals.map(v => v.toLowerCase()))]
  // Conservatively keep the known base value for other POSIX/bash parameter operators.
  return vals
}

function expandShellExprVariants(text, vars, pwd, localVars, depth = 0) {
  if (typeof text !== 'string' || text === '' || !vars || depth >= MAX_EXPAND_DEPTH) return [text]
  let acc = ['']
  const appendChoices = (choices) => {
    const next = []
    for (const prefix of acc) {
      for (const piece of choices) {
        if (prefix.length + piece.length > 4096) continue
        next.push(prefix + piece)
        if (next.length >= MAX_EXPAND_VARIANTS) break
      }
      if (next.length >= MAX_EXPAND_VARIANTS) break
    }
    acc = next.length > 0 ? next : acc
  }
  let litStart = 0
  const flushLit = (end) => {
    if (end > litStart) appendChoices([text.slice(litStart, end)])
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '$') {
      if (text[i + 1] === '{') {
        let braceDepth = 1
        let j = i + 2
        while (j < text.length && braceDepth > 0) {
          if (text[j] === '\\' && j + 1 < text.length) { j += 2; continue }
          if (text[j] === '{') braceDepth += 1
          else if (text[j] === '}') braceDepth -= 1
          j += 1
        }
        if (braceDepth === 0) {
          const inner = text.slice(i + 2, j - 1)
          const vals = expandBracedShellParam(inner, vars, pwd, localVars, depth)
          flushLit(i)
          appendChoices(vals ?? [text.slice(i, j)])
          i = j - 1
          litStart = j
          continue
        }
      }
      const rest = text.slice(i + 1)
      const psVar = /^env:([A-Za-z_][A-Za-z0-9_]*)/i.exec(rest)
      if (psVar !== null) {
        const vals = resolveShellVarValues(psVar[1], vars, pwd, localVars, { caseInsensitive: true })
        flushLit(i)
        appendChoices(vals ?? [text.slice(i, i + 1 + psVar[0].length)])
        i += psVar[0].length
        litStart = i + 1
        continue
      }
      const bareVar = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest)
      if (bareVar !== null) {
        const vals = resolveShellVarValues(bareVar[1], vars, pwd, localVars)
        flushLit(i)
        appendChoices(vals ?? [text.slice(i, i + 1 + bareVar[0].length)])
        i += bareVar[0].length
        litStart = i + 1
        continue
      }
    } else if (ch === '%') {
      const winVar = /^%([A-Za-z_][A-Za-z0-9_]*)%/.exec(text.slice(i))
      if (winVar !== null) {
        const vals = resolveShellVarValues(winVar[1], vars, pwd, localVars, { caseInsensitive: true })
        flushLit(i)
        appendChoices(vals ?? [winVar[0]])
        i += winVar[0].length - 1
        litStart = i + 1
        continue
      }
    }
  }
  flushLit(text.length)
  return [...new Set(acc)]
}

function expandShellTokenVariants(token, vars, pwd, localVars, depth = 0) {
  if (typeof token !== 'string' || token === '' || !vars) return [token]
  const out = []
  for (const variant of expandShellExprVariants(token, vars, pwd, localVars, depth)) {
    for (const tilde of expandTildePrefixVariants(variant, vars, pwd, localVars)) {
      out.push(tilde)
      if (out.length >= MAX_EXPAND_VARIANTS * 2) break
    }
    if (out.length >= MAX_EXPAND_VARIANTS * 2) break
  }
  return [...new Set(out)]
}

function expandShellToken(token, vars, pwd, localVars) {
  return expandShellTokenVariants(token, vars, pwd, localVars)[0] ?? token
}

function expandShellText(text, vars, pwd, localVars) {
  if (typeof text !== 'string' || text === '' || !vars) return text
  const envExpanded = expandShellExprVariants(text, vars, pwd, localVars)[0] ?? text
  if (!vars.home || !envExpanded.includes('~')) return envExpanded
  const userPart = vars.username ? vars.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
  const tildeRe = userPart
    ? new RegExp(`(^|[\\s"'=:,;(|&\`<>])~(?:${userPart})?(?=[\\\\/]|$|[\\s"'\`;|&)><,])`, 'g')
    : /(^|[\s"'=:,;(|&`<>])~(?=[\\/]|$|[\s"'`;|&)><,])/g
  return envExpanded.replace(tildeRe, (_, prefix) => `${prefix}${vars.home}`)
}

const hasDotDotSegment = value => typeof value === 'string' && /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)

// Resolve a POSIX path component-by-component in OS order so symlinks are followed
// BEFORE applying `..` (matching kernel pathname resolution rather than lexical `path.resolve`).
// Protects against symlink loops and handles non-existent tail components gracefully.
function walkRealPosixSync(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || rawPath === '') return undefined
  if (process.platform === 'win32') {
    return baseDir === undefined ? resolve(rawPath) : resolve(baseDir, rawPath)
  }
  const combined = []
  if (!rawPath.startsWith('/')) {
    const absBase = typeof baseDir === 'string' && baseDir !== ''
      ? (baseDir.startsWith('/') ? baseDir : resolve(baseDir))
      : process.cwd()
    for (const seg of absBase.split('/')) {
      if (seg !== '' && seg !== '.') combined.push(seg)
    }
  }
  for (const seg of rawPath.split('/')) {
    if (seg !== '' && seg !== '.') combined.push(seg)
  }
  const stack = combined.reverse()
  let cur = '/'
  let symlinks = 0
  let steps = 0
  while (stack.length > 0 && steps < MAX_POSIX_WALK_STEPS) {
    steps += 1
    const seg = stack.pop()
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      cur = dirname(cur)
      continue
    }
    const next = cur === '/' ? `/${seg}` : `${cur}/${seg}`
    if (symlinks >= MAX_POSIX_SYMLINKS) {
      cur = next
      continue
    }
    let stat
    try {
      stat = lstatSync(next)
    } catch {
      cur = next
      continue
    }
    if (stat.isSymbolicLink()) {
      let target
      try {
        target = readlinkSync(next)
      } catch {
        cur = next
        continue
      }
      symlinks += 1
      if (target.startsWith('/')) cur = '/'
      const targetSegs = target.split('/')
      for (let i = targetSegs.length - 1; i >= 0; i -= 1) {
        const ts = targetSegs[i]
        if (ts !== '' && ts !== '.') stack.push(ts)
      }
    } else {
      cur = next
    }
  }
  while (stack.length > 0) {
    const seg = stack.pop()
    if (seg === '..') cur = dirname(cur)
    else if (seg !== '' && seg !== '.') cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`
  }
  return cur
}

function resolvePathVariants(raw, baseDir) {
  const variants = new Set()
  const add = (candidate) => {
    if (!candidate) return
    const slashed = process.platform === 'win32' ? candidate : candidate.replace(/\\/g, '/')
    variants.add(baseDir === undefined ? resolve(slashed) : resolve(baseDir, slashed))
    if (hasDotDotSegment(slashed) || hasDotDotSegment(baseDir)) {
      const walked = walkRealPosixSync(slashed, baseDir)
      if (walked) variants.add(walked)
    }
  }
  add(raw)
  if (raw.includes('/') && raw.includes('\\')) {
    add(raw.replace(/\\(.)/g, '$1'))
  }
  return [...variants]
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

const HOST_UNAMBIGUOUS_FILES = [
  'chat-index.sqlite', 'usage.sqlite', 'coordination.sqlite',
  '.credentials.yaml', 'api-tokens.json', 'api-token-usage.json',
  'api-endpoint.json', 'api-config.json', 'api-audit.jsonl', 'api-runs.json', 'api-uploads',
  'secrets.lock', 'state.lock', 'secret-refs', 'secret-files',
]
const HOME_GENERIC_FILES = ['secrets.json', 'state.json', '.env', 'mcp.json', 'telemetry.json']
const DSH_GENERIC_FILES = ['.env', 'credentials']
const HOST_GENERIC_FILES = [...new Set([...HOME_GENERIC_FILES, ...DSH_GENERIC_FILES])]
const BARE_KNOWN_HOST_DIRS = new Set(['credentials', 'secret-refs', 'secret-files', 'api-uploads'])

function resolveCodeHostExpr(expr, vars) {
  if (!vars) return undefined
  const trimmed = expr.trim()
  if (trimmed === '') return undefined
  const envKeyMatch = /^(?:os\.environ\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]|os\.environ\.get\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\3(?:\s*,[^)]*)?\)|os\.getenv\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\5(?:\s*,[^)]*)?\)|process\.env\.([A-Za-z_][A-Za-z0-9_]*)|process\.env\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\8\s*\]|ENV\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\10\s*\]|ENV\.fetch\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\12(?:\s*,[^)]*)?\)|\$ENV\s*\{\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\14\s*\}|(?:\$_ENV|\$_SERVER)\s*\[\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\16\s*\]|getenv\s*\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\18\s*\)|\$env:([A-Za-z_][A-Za-z0-9_]*)|\$\{env:([A-Za-z_][A-Za-z0-9_]*)\})$/i.exec(trimmed)
  if (envKeyMatch !== null) {
    const key = envKeyMatch[2] ?? envKeyMatch[4] ?? envKeyMatch[6] ?? envKeyMatch[7]
      ?? envKeyMatch[9] ?? envKeyMatch[11] ?? envKeyMatch[13] ?? envKeyMatch[15]
      ?? envKeyMatch[17] ?? envKeyMatch[19] ?? envKeyMatch[20] ?? envKeyMatch[21]
    return key ? lookupShellVar(key, vars, undefined) : undefined
  }
  if (/^(?:(?:os\.)?homedir\s*\(\s*\)|(?:pathlib\.)?Path\.home\s*\(\s*\)|Dir\.home(?:\s*\(\s*\))?|os\.path\.expanduser\s*\(\s*(['"])~\1\s*\)|File\.expand_path\s*\(\s*(['"])~\2\s*\))$/i.test(trimmed)) {
    return vars.home
  }
  return undefined
}

function unquoteCodeLiteral(expr, vars) {
  const trimmed = expr.trim()
  if (trimmed.length < 2) return undefined
  const q = trimmed[0]
  if ((q !== '\'' && q !== '"' && q !== '`') || trimmed[trimmed.length - 1] !== q) return undefined
  // Ensure no unescaped matching quote inside.
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    if (trimmed[i] === '\\') { i += 1; continue }
    if (trimmed[i] === q) return undefined
  }
  let inner = trimmed.slice(1, -1).replace(/\\([\\'"`])/g, '$1')
  if (q === '`' && vars && inner.includes('${')) {
    let out = ''
    let pos = 0
    while (pos < inner.length) {
      const start = inner.indexOf('${', pos)
      if (start === -1) {
        out += inner.slice(pos)
        break
      }
      const end = inner.indexOf('}', start + 2)
      if (end === -1) {
        out += inner.slice(pos)
        break
      }
      out += inner.slice(pos, start)
      const body = inner.slice(start + 2, end)
      out += resolveCodeHostExpr(body, vars) ?? inner.slice(start, end + 1)
      pos = end + 1
    }
    inner = out
  }
  return inner
}

function joinCodeSegments(segments, isResolve) {
  let acc = ''
  for (const seg of segments) {
    if (!seg) continue
    if (acc === '') {
      acc = seg
    } else if (isResolve && /^([a-z]:[\\/]|[\\/])/i.test(seg)) {
      acc = seg
    } else {
      acc = `${acc.replace(/[\\/]+$/, '')}/${seg.replace(/^[\\/]+/, '')}`
    }
  }
  return acc
}

// Single-pass O(n) tokenizer for codePathCandidates — never rescans unclosed delimiters.
function scanCodeTokens(text, vars) {
  const tokens = []
  const len = text.length
  let i = 0
  while (i < len) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i += 1
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const start = i
      i += 1
      let closed = false
      while (i < len) {
        const sc = text[i]
        if (sc === '\\' && i + 1 < len) {
          i += 2
          continue
        }
        if (sc === '\r' || sc === '\n') break
        if (sc === ch) {
          closed = true
          i += 1
          break
        }
        i += 1
      }
      if (closed) {
        const val = unquoteCodeLiteral(text.slice(start, i), vars)
        if (val !== undefined) tokens.push({ kind: 'str', value: val })
      }
      continue
    }
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
      const start = i
      i += 1
      while (i < len) {
        const ic = text[i]
        if ((ic >= 'A' && ic <= 'Z') || (ic >= 'a' && ic <= 'z') || (ic >= '0' && ic <= '9') || ic === '_') {
          i += 1
        } else {
          break
        }
      }
      tokens.push({ kind: 'id', value: text.slice(start, i) })
      continue
    }
    if (ch === '+' || ch === '/' || ch === ',' || ch === '(' || ch === ')'
      || ch === '[' || ch === ']' || ch === '{' || ch === '}'
      || ch === '.' || ch === ':' || ch === '$') {
      tokens.push({ kind: 'punct', value: ch })
      i += 1
      continue
    }
    tokens.push({ kind: 'other', value: ch })
    i += 1
  }
  return tokens
}

function skipBoundedParen(tokens, openIdx, maxTokens = 16) {
  let depth = 1
  const limit = Math.min(tokens.length, openIdx + 1 + maxTokens)
  for (let i = openIdx + 1; i < limit; i += 1) {
    if (tokens[i].kind === 'punct') {
      if (tokens[i].value === '(') depth += 1
      else if (tokens[i].value === ')') {
        depth -= 1
        if (depth === 0) return i + 1
      }
    }
  }
  return -1
}

function matchCodeHostExprAt(tokens, t, vars) {
  if (!vars) return null
  const tok = tokens[t]
  if (tok === undefined) return null
  const isId = (idx, name) => tokens[idx]?.kind === 'id' && tokens[idx].value.toLowerCase() === name
  const isPunct = (idx, p) => tokens[idx]?.kind === 'punct' && tokens[idx].value === p
  const strKey = (idx) => (tokens[idx]?.kind === 'str' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[idx].value) ? tokens[idx].value : null)

  // `os.environ['KEY']`, `os.environ.get('KEY'[, ...])`, `os.getenv('KEY'[, ...])`,
  // `os.homedir()`, `os.path.expanduser('~')`
  if (isId(t, 'os') && isPunct(t + 1, '.')) {
    if (isId(t + 2, 'environ')) {
      if (isPunct(t + 3, '[') && isPunct(t + 5, ']')) {
        const key = strKey(t + 4)
        const value = key ? lookupShellVar(key, vars, undefined) : undefined
        return value !== undefined ? { value, nextT: t + 6, isPathHome: false } : null
      }
      if (isPunct(t + 3, '.') && isId(t + 4, 'get') && isPunct(t + 5, '(')) {
        const key = strKey(t + 6)
        if (!key) return null
        const closeNext = skipBoundedParen(tokens, t + 5)
        if (closeNext === -1) return null
        const value = lookupShellVar(key, vars, undefined)
        return value !== undefined ? { value, nextT: closeNext, isPathHome: false } : null
      }
    }
    if (isId(t + 2, 'getenv') && isPunct(t + 3, '(')) {
      const key = strKey(t + 4)
      if (!key) return null
      const closeNext = skipBoundedParen(tokens, t + 3)
      if (closeNext === -1) return null
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: closeNext, isPathHome: false } : null
    }
    if (isId(t + 2, 'homedir') && isPunct(t + 3, '(') && isPunct(t + 4, ')')) {
      return vars.home !== undefined ? { value: vars.home, nextT: t + 5, isPathHome: false } : null
    }
    if (isId(t + 2, 'path') && isPunct(t + 3, '.') && isId(t + 4, 'expanduser')
      && isPunct(t + 5, '(') && tokens[t + 6]?.kind === 'str' && tokens[t + 6].value === '~' && isPunct(t + 7, ')')) {
      return vars.home !== undefined ? { value: vars.home, nextT: t + 8, isPathHome: false } : null
    }
  }

  // `process.env.KEY` or `process.env['KEY']`
  if (isId(t, 'process') && isPunct(t + 1, '.') && isId(t + 2, 'env')) {
    if (isPunct(t + 3, '.') && tokens[t + 4]?.kind === 'id') {
      const value = lookupShellVar(tokens[t + 4].value, vars, undefined)
      return value !== undefined ? { value, nextT: t + 5, isPathHome: false } : null
    }
    if (isPunct(t + 3, '[') && isPunct(t + 5, ']')) {
      const key = strKey(t + 4)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 6, isPathHome: false } : null
    }
  }

  // `homedir()`
  if (isId(t, 'homedir') && isPunct(t + 1, '(') && isPunct(t + 2, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 3, isPathHome: false } : null
  }

  // `Path.home()` or `pathlib.Path.home()`
  if (isId(t, 'pathlib') && isPunct(t + 1, '.') && isId(t + 2, 'path')
    && isPunct(t + 3, '.') && isId(t + 4, 'home') && isPunct(t + 5, '(') && isPunct(t + 6, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 7, isPathHome: true } : null
  }
  if (isId(t, 'path') && isPunct(t + 1, '.') && isId(t + 2, 'home') && isPunct(t + 3, '(') && isPunct(t + 4, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 5, isPathHome: true } : null
  }

  // `Dir.home` / `Dir.home()`
  if (isId(t, 'dir') && isPunct(t + 1, '.') && isId(t + 2, 'home')) {
    const nextT = isPunct(t + 3, '(') && isPunct(t + 4, ')') ? t + 5 : t + 3
    return vars.home !== undefined ? { value: vars.home, nextT, isPathHome: false } : null
  }

  // `File.expand_path('~')`
  if (isId(t, 'file') && isPunct(t + 1, '.') && isId(t + 2, 'expand_path')
    && isPunct(t + 3, '(') && tokens[t + 4]?.kind === 'str' && tokens[t + 4].value === '~' && isPunct(t + 5, ')')) {
    return vars.home !== undefined ? { value: vars.home, nextT: t + 6, isPathHome: false } : null
  }

  // `ENV['KEY']` or `ENV.fetch('KEY'[, ...])`
  if (isId(t, 'env')) {
    if (isPunct(t + 1, '[') && isPunct(t + 3, ']')) {
      const key = strKey(t + 2)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 4, isPathHome: false } : null
    }
    if (isPunct(t + 1, '.') && isId(t + 2, 'fetch') && isPunct(t + 3, '(')) {
      const key = strKey(t + 4)
      if (!key) return null
      const closeNext = skipBoundedParen(tokens, t + 3)
      if (closeNext === -1) return null
      const value = lookupShellVar(key, vars, undefined)
      return value !== undefined ? { value, nextT: closeNext, isPathHome: false } : null
    }
  }

  // `getenv('KEY')`
  if (isId(t, 'getenv') && isPunct(t + 1, '(') && isPunct(t + 3, ')')) {
    const key = strKey(t + 2)
    const value = key ? lookupShellVar(key, vars, undefined) : undefined
    return value !== undefined ? { value, nextT: t + 4, isPathHome: false } : null
  }

  // `$ENV{KEY}`, `$_ENV['KEY']`, `$_SERVER['KEY']`, `$env:KEY`, `${env:KEY}`
  if (isPunct(t, '$')) {
    if (isId(t + 1, 'env') && isPunct(t + 2, '{') && isPunct(t + 4, '}')) {
      const key = tokens[t + 3]?.kind === 'id' ? tokens[t + 3].value : strKey(t + 3)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 5, isPathHome: false } : null
    }
    if (isId(t + 1, 'env') && isPunct(t + 2, ':') && tokens[t + 3]?.kind === 'id') {
      const value = lookupShellVar(tokens[t + 3].value, vars, undefined)
      return value !== undefined ? { value, nextT: t + 4, isPathHome: false } : null
    }
    if (isPunct(t + 1, '{') && isId(t + 2, 'env') && isPunct(t + 3, ':') && tokens[t + 4]?.kind === 'id' && isPunct(t + 5, '}')) {
      const value = lookupShellVar(tokens[t + 4].value, vars, undefined)
      return value !== undefined ? { value, nextT: t + 6, isPathHome: false } : null
    }
    if ((isId(t + 1, '_env') || isId(t + 1, '_server')) && isPunct(t + 2, '[') && isPunct(t + 4, ']')) {
      const key = strKey(t + 3)
      const value = key ? lookupShellVar(key, vars, undefined) : undefined
      return value !== undefined ? { value, nextT: t + 5, isPathHome: false } : null
    }
  }
  return null
}

function matchCodeAtomAt(tokens, t, vars) {
  const tok = tokens[t]
  if (tok === undefined) return null
  if (tok.kind === 'str') return { value: tok.value, nextT: t + 1, isPathHome: false }
  return matchCodeHostExprAt(tokens, t, vars)
}

function matchCodeAtomChainAt(tokens, t, vars) {
  const first = matchCodeAtomAt(tokens, t, vars)
  if (first === null) return null
  let acc = first.value
  let cur = first.nextT
  let pieces = 1
  while (pieces < 32 && tokens[cur]?.kind === 'punct' && tokens[cur].value === '+') {
    const rhs = matchCodeAtomAt(tokens, cur + 1, vars)
    if (rhs === null || acc.length + rhs.value.length > 4096) break
    acc += rhs.value
    cur = rhs.nextT
    pieces += 1
  }
  return { value: acc, nextT: cur, pieces, isPathHome: first.isPathHome }
}

// Extract quoted path-like literals and statically foldable path joins / concatenations
// from run_code or inline script text in a single linear O(n) pass so relative traversals,
// env-var paths, dynamic joins, and symlinks into closed folders are caught without
// quadratic regex scanning on adversarial unclosed inputs.
function codePathCandidates(text, vars, { includeBareFilenames = false } = {}) {
  const found = new Set()
  const addRaw = (raw) => {
    if (!raw || raw.length > 4096) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return
    const variants = vars ? expandShellTokenVariants(raw, vars) : [expandHome(raw)]
    for (const expanded of variants) {
      if (!expanded || expanded.includes('${')) continue
      const hasPathShape = /(?:^|[\\/])\.\.(?:$|[\\/])/.test(expanded)
        || /^([a-z]:|[\\/]|~)/i.test(expanded)
        || /[\\/]/.test(expanded)
      if (hasPathShape) {
        found.add(expanded)
      } else if (includeBareFilenames && expanded.length <= 255
        && /^[A-Za-z0-9._-]+$/.test(expanded)
        && (expanded.includes('.') || BARE_KNOWN_HOST_DIRS.has(expanded.toLowerCase()))) {
        found.add(expanded)
      }
    }
  }

  const tokens = scanCodeTokens(text, vars)
  let lastPlusEnd = -1
  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t]
    if (tok.kind === 'str' && tok.value !== '') {
      addRaw(tok.value)
    }

    if (t >= lastPlusEnd) {
      const chain = matchCodeAtomChainAt(tokens, t, vars)
      if (chain !== null) {
        if (chain.pieces > 1) {
          if (chain.value !== '') addRaw(chain.value)
          lastPlusEnd = chain.nextT
        }
        if (chain.isPathHome && chain.pieces === 1 && vars?.home
          && tokens[chain.nextT]?.kind === 'punct' && tokens[chain.nextT].value === '/') {
          const segs = [vars.home]
          let cur = chain.nextT
          while (segs.length < 32 && tokens[cur]?.kind === 'punct' && tokens[cur].value === '/' && tokens[cur + 1]?.kind === 'str') {
            segs.push(tokens[cur + 1].value)
            cur += 2
          }
          if (segs.length > 1) addRaw(joinCodeSegments(segs, false))
        }
      }
    }

    if (tok.kind === 'id'
      && (tok.value === 'join' || tok.value === 'resolve' || tok.value === 'Path' || tok.value === 'catfile')
      && tokens[t + 1]?.kind === 'punct' && tokens[t + 1].value === '(') {
      const resolvedArgs = []
      let cur = t + 2
      const limit = Math.min(tokens.length, cur + 64)
      let ok = false
      while (cur < limit) {
        if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ')') {
          ok = resolvedArgs.length > 0
          break
        }
        const arg = matchCodeAtomChainAt(tokens, cur, vars)
        if (arg === null) break
        resolvedArgs.push(arg.value)
        cur = arg.nextT
        if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ',') {
          cur += 1
          continue
        }
        if (tokens[cur]?.kind === 'punct' && tokens[cur].value === ')') {
          ok = true
          break
        }
        break
      }
      if (ok && resolvedArgs.length > 0) {
        const joined = joinCodeSegments(resolvedArgs, tok.value === 'resolve')
        if (joined) addRaw(joined)
      }
    }
  }

  return [...found]
}

function hasHostTargetName(foldedCode, names) {
  for (const name of names) {
    const folded = fold(name)
    for (let at = foldedCode.indexOf(folded); at !== -1; at = foldedCode.indexOf(folded, at + 1)) {
      if (hasRootBoundary(foldedCode, at, folded.length)) return true
    }
  }
  return false
}

// Compute the full relative path segment sequences of protected roots under `$HOME`,
// matching both lexical and symlink-resolved `$HOME`/root forms so unrelated sibling
// projects sharing a top-level folder under `$HOME` (e.g. `~/Work/myproj/.env` vs
// `~/Work/dsh/.env`) are never false-positived.
function hostAnchorPaths(vars, roots) {
  if (!vars?.home) return { segmentLists: [], directRoot: false }
  const homeForms = new Set()
  const addForm = (set, raw) => {
    if (!raw) return
    set.add(fold(normalizeSlashes(resolve(raw))).replace(/\/+$/, ''))
    const walked = walkRealPosixSync(raw)
    if (walked) set.add(fold(normalizeSlashes(walked)).replace(/\/+$/, ''))
  }
  addForm(homeForms, vars.home)

  const seen = new Set()
  const segmentLists = []
  let directRoot = false
  for (const root of roots) {
    if (!root) continue
    const rootForms = new Set()
    addForm(rootForms, root)
    for (const rootKey of rootForms) {
      for (const homeKey of homeForms) {
        if (rootKey === homeKey) {
          directRoot = true
        } else if (rootKey.startsWith(`${homeKey}/`)) {
          const rel = rootKey.slice(homeKey.length + 1)
          if (!seen.has(rel)) {
            seen.add(rel)
            const segs = rel.split('/').filter(Boolean)
            if (segs.length > 0) segmentLists.push(segs)
          }
        }
      }
    }
  }
  return { segmentLists, directRoot }
}

function matchesAnchorRoot(foldedCode, { segmentLists, directRoot }) {
  if (directRoot) return true
  return segmentLists.some(segs => segs.every(seg => hasDirPathMatch(foldedCode, seg)))
}

// Conservative detector for inline interpreter (`python3 -c`, `node -e`, `ruby -e`, `perl -e`,
// `pwsh -c`, `run_code`) dynamic path construction combining host env/home lookups with
// protected host filenames or full host-root relative path components, without flagging
// ordinary project paths sharing a parent folder under `$HOME`.
function detectInlineInterpreterHostAccess(code, vars, { homeRoot, dshRoots = [] } = {}) {
  if (typeof code !== 'string' || code === '') return false
  const folded = fold(normalizeSlashes(code))
  const hasExplicitHostEnv = /\b(?:dsh_home|ds_bot_home|ds_bot_user_dsh_home)\b/i.test(code)
  if (hasExplicitHostEnv) {
    if (hasHostTargetName(folded, HOST_UNAMBIGUOUS_FILES) || hasHostTargetName(folded, HOST_GENERIC_FILES)) {
      return true
    }
  }
  const hasEnvApi = /\b(?:os\.environ|os\.getenv|process\.env|getenv|Sys\.getenv)\b|\bENV\s*\[|\bENV\.fetch\b|\$(?:ENV\s*\{|_ENV\s*\[|_SERVER\s*\[|env:)|\$\{env:/i.test(code)
  const hasHomeVarName = /\b(?:HOME|USERPROFILE)\b/i.test(code)
  const hasHomeApi = /\b(?:os\.homedir|homedir|expanduser|Path\.home|Dir\.home|GetFolderPath)\b/i.test(code)
  if (!((hasEnvApi && hasHomeVarName) || hasHomeApi)) return false

  if (hasHostTargetName(folded, HOST_UNAMBIGUOUS_FILES)) return true

  if (hasHostTargetName(folded, HOME_GENERIC_FILES)) {
    if (matchesAnchorRoot(folded, hostAnchorPaths(vars, [homeRoot]))) return true
  }
  if (hasHostTargetName(folded, DSH_GENERIC_FILES)) {
    if (matchesAnchorRoot(folded, hostAnchorPaths(vars, dshRoots))) return true
  }
  return false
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

function normalizeCommandName(raw) {
  return raw.replace(/\\/g, '/').replace(/^.*\//, '').replace(/\.exe$/i, '').toLowerCase()
}

function skipCommandWrappers(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return -1
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = normalizeCommandName(tok.value)
    if (base === 'command' || base === 'builtin' || base === 'time' || base === 'nohup' || base === 'doas') {
      idx += 1
      continue
    }
    if (base === 'env') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir) {
        const v = tokens[idx].value
        if (v === '-u' || v === '--unset' || v === '-C' || v === '--chdir') { idx += 2; continue }
        if (v.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(v)) { idx += 1; continue }
        break
      }
      continue
    }
    if (base === 'nice' || base === 'ionice' || base === 'stdbuf') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-n' || v === '-c' || v === '-i' || v === '-o' || v === '-e') ? 2 : 1
      }
      continue
    }
    if (base === 'sudo') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-u' || v === '-g' || v === '-C' || v === '-h' || v === '-p' || v === '-r' || v === '-t') ? 2 : 1
      }
      continue
    }
    if (base === 'timeout') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-k' || v === '-s') ? 2 : 1
      }
      if (idx < tokens.length && !tokens[idx].redir) idx += 1
      continue
    }
    if (base === 'xargs') {
      idx += 1
      while (idx < tokens.length && !tokens[idx].redir && tokens[idx].value.startsWith('-')) {
        const v = tokens[idx].value
        idx += (v === '-I' || v === '-J' || v === '-L' || v === '-n' || v === '-P' || v === '-s' || v === '-d' || v === '-a' || v === '-E') ? 2 : 1
      }
      continue
    }
    break
  }
  return idx < tokens.length ? idx : -1
}

function recordLocalVar(map, name, values, { append = false, conditional = false, defaultValues } = {}) {
  if (!name) return
  if (!map.has(name) && map.size >= 64) return
  const clean = values.filter(v => typeof v === 'string' && v.length <= 4096)
  if (clean.length === 0) return
  const existing = map.get(name)
  const prev = existing !== undefined
    ? existing
    : (defaultValues !== undefined ? defaultValues.filter(v => typeof v === 'string' && v.length <= 4096) : [])
  let next
  if (append) {
    const base = prev.length > 0 ? prev : ['']
    next = []
    for (const p of base) {
      for (const c of clean) {
        if (p.length + c.length <= 4096) next.push(p + c)
      }
    }
    if (conditional) next = [...prev, ...next]
  } else if (conditional) {
    next = [...prev, ...clean]
  } else {
    next = clean
  }
  map.set(name, [...new Set(next)].slice(0, MAX_EXPAND_VARIANTS))
}

function stripShellCompoundKeywords(tokens, branchDepth) {
  let depth = branchDepth
  let start = 0
  while (start < tokens.length) {
    const tok = tokens[start]
    if (tok.redir || tok.quoted) break
    const lower = tok.value.toLowerCase()
    if (SHELL_BRANCH_OPEN_KEYWORDS.has(lower)) {
      depth += 1
      start += 1
      continue
    }
    if (SHELL_BRANCH_CLOSE_KEYWORDS.has(lower)) {
      depth = Math.max(0, depth - 1)
      start += 1
      continue
    }
    if (SHELL_COMPOUND_PREFIX_KEYWORDS.has(lower) || lower === '}') {
      start += 1
      continue
    }
    break
  }
  let end = tokens.length
  while (end > start) {
    const tok = tokens[end - 1]
    if (tok.redir || tok.quoted) break
    const lower = tok.value.toLowerCase()
    if (SHELL_BRANCH_CLOSE_KEYWORDS.has(lower)) {
      depth = Math.max(0, depth - 1)
      end -= 1
      continue
    }
    if (lower === '}') {
      end -= 1
      continue
    }
    break
  }
  return { tokens: tokens.slice(start, end), branchDepth: depth }
}

function applyShellAssignments(tokens, vars, bases, localVars, { conditional = false } = {}) {
  const expandRhs = (raw, sourceVars = localVars) => {
    const out = []
    for (const baseDir of bases) {
      out.push(...expandShellTokenVariants(raw, vars, baseDir, sourceVars))
    }
    return [...new Set(out)].slice(0, MAX_EXPAND_VARIANTS)
  }
  const defaultsFor = (name) => {
    const out = []
    for (const baseDir of bases) {
      const def = lookupShellVar(name, vars, baseDir)
      if (def !== undefined) out.push(def)
    }
    return out.length > 0 ? [...new Set(out)] : undefined
  }

  if (tokens.length === 0) return { persistent: false, cmdVars: localVars }

  // PowerShell `$H = VALUE`, `$env:HOME = VALUE`, `$H += VALUE`
  if (tokens.length >= 3 && !tokens[0].redir && !tokens[1].redir && !tokens[2].redir
    && /^\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*$/i.test(tokens[0].value)
    && (tokens[1].value === '=' || tokens[1].value === '+=')) {
    const name = tokens[0].value.replace(/^\$(?:env:)?/i, '')
    const rhs = tokens.slice(2).filter(t => !t.redir).map(t => t.value).join(' ')
    const isAppend = tokens[1].value === '+='
    recordLocalVar(localVars, name, expandRhs(rhs), {
      append: isAppend,
      conditional,
      defaultValues: (conditional || isAppend) ? defaultsFor(name) : undefined,
    })
    return { persistent: true, cmdVars: localVars }
  }
  // PowerShell `$H=VALUE`, `$env:HOME=VALUE`, or `$H+=VALUE`
  if (tokens.length >= 1 && !tokens[0].redir) {
    const psInline = /^\$(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/is.exec(tokens[0].value)
    if (psInline !== null) {
      const isAppend = psInline[2] === '+='
      recordLocalVar(localVars, psInline[1], expandRhs(psInline[3]), {
        append: isAppend,
        conditional,
        defaultValues: (conditional || isAppend) ? defaultsFor(psInline[1]) : undefined,
      })
      return { persistent: true, cmdVars: localVars }
    }
  }

  // Leading POSIX assignments: `H=$HOME` (standalone) or `H=$HOME cmd ...` (prefix).
  const leading = []
  let idx = 0
  while (idx < tokens.length && !tokens[idx].redir) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/s.exec(tokens[idx].value)
    if (m === null) break
    leading.push({ name: m[1], append: m[2] === '+=', raw: m[3] })
    idx += 1
  }
  if (leading.length > 0) {
    const hasCommand = idx < tokens.length && !tokens[idx].redir
    const targetMap = hasCommand ? new Map(localVars) : localVars
    // Command-prefix assignments (`HOME=/safe cmd "$HOME"`) retain prior values in `cmdVars`
    // because the outer shell expands unquoted args with the old value while the child sees the new one.
    const retainPrev = hasCommand || conditional
    for (const assign of leading) {
      const expanded = expandRhs(assign.raw, targetMap)
      recordLocalVar(targetMap, assign.name, expanded, {
        append: assign.append,
        conditional: retainPrev,
        defaultValues: (retainPrev || assign.append) ? defaultsFor(assign.name) : undefined,
      })
    }
    return { persistent: !hasCommand, cmdVars: targetMap }
  }

  // `env NAME=VALUE ... cmd ...` wrapper prefix assignments.
  const first = tokens[0]
  if (!first || first.redir) return { persistent: false, cmdVars: localVars }
  const cmd = normalizeCommandName(first.value)
  if (cmd === 'env') {
    const envAssigns = []
    for (let i = 1; i < tokens.length && !tokens[i].redir; i += 1) {
      const v = tokens[i].value
      if (v === '-u' || v === '--unset' || v === '-C' || v === '--chdir') { i += 1; continue }
      if (v.startsWith('-')) continue
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(v)
      if (m === null) break
      envAssigns.push({ name: m[1], raw: m[2] })
    }
    if (envAssigns.length > 0) {
      const targetMap = new Map(localVars)
      for (const assign of envAssigns) {
        recordLocalVar(targetMap, assign.name, expandRhs(assign.raw, targetMap), {
          conditional: true,
          defaultValues: defaultsFor(assign.name),
        })
      }
      return { persistent: false, cmdVars: targetMap }
    }
  }

  // Declaration builtins: `export`, `local`, `readonly`, `declare`, `typeset`, `set`, `set-variable`
  if (cmd === 'export' || cmd === 'local' || cmd === 'readonly' || cmd === 'declare' || cmd === 'typeset' || cmd === 'set') {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      if (tok.value.startsWith('-') || (cmd === 'set' && /^\/[ap]$/i.test(tok.value))) continue
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)(.*)$/s.exec(tok.value)
      if (m !== null) {
        const isAppend = m[2] === '+='
        recordLocalVar(localVars, m[1], expandRhs(m[3]), {
          append: isAppend,
          conditional,
          defaultValues: (conditional || isAppend) ? defaultsFor(m[1]) : undefined,
        })
      }
    }
    return { persistent: true, cmdVars: localVars }
  }
  if (cmd === 'set-variable' || cmd === 'sv') {
    let varName
    let varVal
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const lower = tok.value.toLowerCase()
      if (lower === '-name' && i + 1 < tokens.length) { varName = tokens[i + 1].value; i += 1; continue }
      if (lower === '-value' && i + 1 < tokens.length) { varVal = tokens[i + 1].value; i += 1; continue }
      if (lower.startsWith('-')) continue
      if (varName === undefined) varName = tok.value
      else if (varVal === undefined) varVal = tok.value
    }
    if (varName && varVal !== undefined) {
      recordLocalVar(localVars, varName, expandRhs(varVal), {
        conditional,
        defaultValues: conditional ? defaultsFor(varName) : undefined,
      })
    }
    return { persistent: true, cmdVars: localVars }
  }
  return { persistent: false, cmdVars: localVars }
}

const INLINE_SHELL_CMDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'pwsh', 'powershell', 'cmd'])
const INLINE_INTERPRETER_RE = /^(?:python(?:2|3(?:\.\d+)?)?|py|node|nodejs|deno|bun|ruby|perl|php|pwsh|powershell|osascript|lua)$/i

function extractInlineShellScripts(tokens) {
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return []
  const cmd = normalizeCommandName(tokens[cmdIdx].value)
  if (!INLINE_SHELL_CMDS.has(cmd)) return []
  const scripts = []
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const lower = tok.value.toLowerCase()
    if (cmd === 'cmd' && (lower === '/c' || lower === '/k')) {
      if (i + 1 < tokens.length) scripts.push(tokens.slice(i + 1).filter(t => !t.redir).map(t => t.value).join(' '))
      break
    }
    if ((cmd === 'pwsh' || cmd === 'powershell') && (lower === '-c' || lower === '-command')) {
      if (i + 1 < tokens.length) scripts.push(tokens[i + 1].value)
      break
    }
    if (/^-[a-z]*c[a-z]*$/i.test(tok.value) && tok.value.length <= 4) {
      if (i + 1 < tokens.length && !tokens[i + 1].redir) scripts.push(tokens[i + 1].value)
      break
    }
  }
  return scripts
}

function extractInlineInterpreterScripts(tokens) {
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return []
  const cmd = normalizeCommandName(tokens[cmdIdx].value)
  if (!INLINE_INTERPRETER_RE.test(cmd)) return []
  const scripts = []
  for (let i = cmdIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.redir) continue
    const val = tok.value
    const lower = val.toLowerCase()
    if (val === '--') break
    if (/^python|^py$/i.test(cmd)) {
      if (val === '-c' && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        break
      }
      if (val.startsWith('-c') && val.length > 2) {
        scripts.push(val.slice(2))
        break
      }
    } else if (cmd === 'node' || cmd === 'nodejs' || cmd === 'deno' || cmd === 'bun') {
      if ((val === '-e' || val === '--eval' || val === '-p' || val === '--print') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        i += 1
      } else if (val.startsWith('--eval=')) {
        scripts.push(val.slice('--eval='.length))
      }
    } else if (cmd === 'ruby' || cmd === 'perl' || cmd === 'osascript' || cmd === 'lua') {
      if ((val === '-e' || (cmd === 'perl' && val === '-E')) && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        i += 1
      } else if ((val.startsWith('-e') || (cmd === 'perl' && val.startsWith('-E'))) && val.length > 2) {
        scripts.push(val.slice(2))
      }
    } else if (cmd === 'php') {
      if (val === '-r' && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        i += 1
      }
    } else if (cmd === 'pwsh' || cmd === 'powershell') {
      if ((lower === '-c' || lower === '-command') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        scripts.push(tokens[i + 1].value)
        break
      }
    }
  }
  return scripts
}

const ALWAYS_RECURSIVE_CMDS = new Set(['rg', 'ag', 'ack', 'fd', 'fdfind', 'find', 'tree', 'du', 'tar', 'rsync'])
const FD_VALUE_FLAGS = new Set([
  '-d', '--max-depth', '--min-depth', '-t', '--type', '-e', '--extension',
  '-E', '--exclude', '-c', '--color', '-j', '--threads', '-S', '--size',
  '--changed-within', '--changed-before', '--base-directory', '-x', '--exec',
  '-X', '--exec-batch', '--format', '--max-results',
])
const DU_VALUE_FLAGS = new Set(['-d', '--max-depth', '-B', '--block-size', '-t', '--threshold', '--exclude', '-X', '--exclude-from'])
const TREE_VALUE_FLAGS = new Set(['-L', '-P', '-I', '--charset', '-o'])
const LS_VALUE_FLAGS = new Set(['-I', '--ignore', '-T', '-w', '--format', '--sort', '--time', '--time-style', '--color', '--block-size'])

function analyzeRecursiveCommand(tokens, exempt) {
  const empty = { recursive: false, targetIndices: new Set(), implicitDot: false }
  const cmdIdx = skipCommandWrappers(tokens)
  if (cmdIdx === -1) return empty
  const cmd = normalizeCommandName(tokens[cmdIdx].value)
  const start = cmdIdx + 1

  const isGrep = cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep'
  const isSearchCmd = isGrep || cmd === 'rg' || cmd === 'ag' || cmd === 'ack'

  if (isSearchCmd) {
    let recursive = cmd !== 'grep' && cmd !== 'egrep' && cmd !== 'fgrep'
    const isRg = cmd === 'rg'
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (!sawDoubleDash && val === '--') {
        sawDoubleDash = true
        continue
      }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (GREP_PATTERN_FLAGS.has(val) || val === '-f' || val === '--file'
          || GREP_VALUE_FLAGS.has(val) || (isRg && RG_ONLY_VALUE_FLAGS.has(val))) {
          if (isGrep && (val === '-d' || val === '--directories') && i + 1 < tokens.length && tokens[i + 1].value === 'recurse') {
            recursive = true
          }
          i += 1
          continue
        }
        if (isGrep) {
          if (val === '--recursive' || val === '--dereference-recursive' || val === '--directories=recurse') {
            recursive = true
          } else if (!val.startsWith('--') && !val.startsWith('-e') && !val.startsWith('-f') && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(val)) {
            recursive = true
          }
        }
        continue
      }
      if (exempt.has(i)) continue
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'find') {
    const targets = new Set()
    let i = start
    while (i < tokens.length) {
      const tok = tokens[i]
      if (tok.redir) { i += 1; continue }
      const val = tok.value
      if (val === '-H' || val === '-L' || val === '-P' || /^-O\d/.test(val)) { i += 1; continue }
      if (val === '-D') { i += 2; continue }
      break
    }
    for (; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (val.startsWith('-') || val === '!' || val === '(' || val === ')') break
      targets.add(i)
    }
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'fd' || cmd === 'fdfind') {
    const targets = new Set()
    let sawDoubleDash = false
    let sawPattern = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (val === '--search-path' && i + 1 < tokens.length && !tokens[i + 1].redir) {
          targets.add(i + 1)
          i += 1
          continue
        }
        if (val.startsWith('--search-path=')) {
          targets.add(i)
          continue
        }
        if (FD_VALUE_FLAGS.has(val)) { i += 1; continue }
        continue
      }
      if (!sawPattern) { sawPattern = true; continue }
      targets.add(i)
    }
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'du' || cmd === 'tree' || cmd === 'ls' || cmd === 'dir') {
    const valueFlags = cmd === 'du' ? DU_VALUE_FLAGS : cmd === 'tree' ? TREE_VALUE_FLAGS : LS_VALUE_FLAGS
    let recursive = cmd === 'du' || cmd === 'tree'
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      const lower = val.toLowerCase()
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && cmd === 'dir' && (lower === '/s' || lower === '-recurse' || lower === '-r' || lower === '-rec')) {
        recursive = true
        continue
      }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (cmd === 'ls' && (val === '--recursive' || (!val.startsWith('--') && /^-[A-Za-z]*R[A-Za-z]*$/.test(val)))) {
          recursive = true
        }
        if (valueFlags.has(val)) i += 1
        continue
      }
      if (!sawDoubleDash && cmd === 'dir' && val.startsWith('/')) continue
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'get-childitem' || cmd === 'gci') {
    let recursive = false
    const targets = new Set()
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const lower = tok.value.toLowerCase()
      if (lower === '-recurse' || lower === '-r' || lower === '-rec') { recursive = true; continue }
      if ((lower === '-path' || lower === '-literalpath') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        targets.add(i + 1)
        i += 1
        continue
      }
      if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) {
        targets.add(i)
        continue
      }
      if (lower.startsWith('-')) continue
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: targets.size === 0 }
  }

  if (cmd === 'tar') {
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && (val === '-C' || val === '--directory') && i + 1 < tokens.length && !tokens[i + 1].redir) {
        targets.add(i + 1)
        i += 1
        continue
      }
      if (!sawDoubleDash && val.startsWith('--directory=')) {
        targets.add(i)
        continue
      }
      if (!sawDoubleDash && (val === '-f' || val === '--file' || val === '-T' || val === '--files-from' || val === '-X' || val === '--exclude-from')) {
        i += 1
        continue
      }
      // First short flag cluster like `cf` without leading `-` (BSD/GNU tar syntax)
      if (!sawDoubleDash && i === start && /^[A-Za-z]+$/.test(val) && /[cxtur]/.test(val)) {
        if (val.includes('f')) i += 1
        continue
      }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (!val.startsWith('--') && val.endsWith('f')) i += 1
        continue
      }
      targets.add(i)
    }
    return { recursive: true, targetIndices: targets, implicitDot: false }
  }

  if (cmd === 'rsync' || cmd === 'cp' || cmd === 'zip' || cmd === 'scp' || cmd === 'rm' || cmd === 'chmod' || cmd === 'chown' || cmd === 'chgrp' || cmd === 'copy-item' || cmd === 'cpi') {
    let recursive = ALWAYS_RECURSIVE_CMDS.has(cmd)
    const targets = new Set()
    let sawDoubleDash = false
    for (let i = start; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.redir) continue
      const val = tok.value
      const lower = val.toLowerCase()
      if (!sawDoubleDash && val === '--') { sawDoubleDash = true; continue }
      if (!sawDoubleDash && val.startsWith('-') && val.length > 1) {
        if (cmd === 'cp') {
          if (val === '--recursive' || val === '--archive' || (!val.startsWith('--') && /^-[A-Za-z]*[rRa][A-Za-z]*$/.test(val))) {
            recursive = true
          }
        } else if (cmd === 'zip') {
          if (val === '--recurse-paths' || (!val.startsWith('--') && /^-[A-Za-z]*r[A-Za-z]*$/.test(val))) {
            recursive = true
          }
        } else if (cmd === 'copy-item' || cmd === 'cpi') {
          if (lower === '-recurse' || lower === '-r' || lower === '-rec') recursive = true
        } else if (val === '--recursive' || (!val.startsWith('--') && /^-[A-Za-z]*[rR][A-Za-z]*$/.test(val))) {
          recursive = true
        }
        continue
      }
      targets.add(i)
    }
    if (!recursive) return empty
    return { recursive: true, targetIndices: targets, implicitDot: false }
  }

  return empty
}

function extractCdTarget(tokens) {
  let idx = 0
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (tok.redir) return null
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx += 1
      continue
    }
    const base = normalizeCommandName(tok.value)
    if (base === 'builtin' || base === 'command') {
      idx += 1
      continue
    }
    break
  }
  if (idx >= tokens.length) return null
  const cmd = normalizeCommandName(tokens[idx].value)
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

function hasTrailingUnescapedBackslash(text) {
  let count = 0
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i -= 1) count += 1
  return count % 2 === 1
}

function processTerminalInput(pendingInput, incomingText, submit) {
  let buf = pendingInput
  const completedLines = []
  for (let i = 0; i < incomingText.length; i += 1) {
    const ch = incomingText[i]
    if (ch === '\x7f' || ch === '\x08') {
      if (buf.length > 0) buf = buf.slice(0, -1)
    } else if (ch === '\x15' || ch === '\x03') {
      buf = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && incomingText[i + 1] === '\n') i += 1
      if (hasTrailingUnescapedBackslash(buf)) {
        buf = buf.slice(0, -1)
      } else {
        if (buf !== '') completedLines.push(buf)
        buf = ''
      }
    } else if (buf.length < MAX_TERMINAL_BUFFER) {
      buf += ch
    }
  }
  if (submit) {
    if (hasTrailingUnescapedBackslash(buf)) {
      buf = buf.slice(0, -1)
    } else {
      if (buf !== '') completedLines.push(buf)
      buf = ''
    }
  }
  const allLines = buf !== '' ? [...completedLines, buf] : completedLines
  return {
    checkText: allLines.join('\n'),
    submittedText: completedLines.join('\n'),
    nextPendingInput: buf.length > MAX_TERMINAL_BUFFER ? buf.slice(-MAX_TERMINAL_BUFFER) : buf,
  }
}

function cloneLocalVars(map) {
  const copy = new Map()
  if (!map) return copy
  for (const [k, v] of map) copy.set(k, [...v])
  return copy
}

function analyzeShellFlow(rawText, initialBase, vars, {
  initialBases,
  initialPrevBases,
  initialLocalVars = new Map(),
  initialUncertain = false,
  depth = 0,
} = {}) {
  const candidates = []
  const seen = new Set()
  const addCandidate = (raw, baseDir, isGlob, isCdTarget, search = false) => {
    if (!raw || raw.length > 4096) return
    const key = `${raw}\0${baseDir ?? ''}\0${isGlob ? 1 : 0}\0${isCdTarget ? 1 : 0}\0${search ? 1 : 0}`
    if (seen.has(key)) return
    seen.add(key)
    candidates.push({ raw, baseDir, isGlob, isCdTarget, search })
  }

  let cwdSet = new Set(initialBases !== undefined
    ? [...initialBases].filter(Boolean)
    : (initialBase !== undefined ? [initialBase] : []))
  let prevCwdSet = new Set(initialPrevBases !== undefined ? [...initialPrevBases].filter(Boolean) : cwdSet)
  const cwdStack = []
  let localVars = cloneLocalVars(initialLocalVars)
  const varStack = []
  let branchDepth = 0
  const branchStack = []
  let prevSep = ''
  let cwdUncertain = initialUncertain

  const pushSubCands = (rawVal, baseDir, activeVars, search = false) => {
    if (!rawVal || rawVal.length > 4096) return
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawVal)) return
    if (/^-[A-Za-z0-9-]+$/.test(rawVal)) return
    for (const expanded of expandShellTokenVariants(rawVal, vars, baseDir, activeVars)) {
      const isGlob = SHELL_GLOB_RE.test(expanded)
      addCandidate(expanded, baseDir, isGlob, false, search)
    }
  }

  for (const event of parseShellFlow(rawText)) {
    if (event.kind === 'push') {
      cwdStack.push(new Set(cwdSet))
      varStack.push(cloneLocalVars(localVars))
      branchStack.push(branchDepth)
      prevSep = ''
      continue
    }
    if (event.kind === 'pop') {
      if (cwdStack.length > 0) cwdSet = cwdStack.pop()
      if (varStack.length > 0) localVars = varStack.pop()
      if (branchStack.length > 0) branchDepth = branchStack.pop()
      prevSep = ''
      continue
    }
    const { tokens: rawTokens, nextSep } = event
    const stripped = stripShellCompoundKeywords(rawTokens, branchDepth)
    const tokens = stripped.tokens
    branchDepth = stripped.branchDepth
    const bases = cwdSet.size > 0 ? [...cwdSet] : [undefined]
    const conditional = prevSep === '&&' || prevSep === '||' || branchDepth > 0

    // Handle `for VAR in W1 W2 ...` iteration bindings across all candidate words.
    if (rawTokens.length >= 4 && !rawTokens[0].quoted && !rawTokens[0].redir
      && rawTokens[0].value.toLowerCase() === 'for'
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTokens[1].value)
      && !rawTokens[2].quoted && rawTokens[2].value.toLowerCase() === 'in') {
      const loopVar = rawTokens[1].value
      const expandedWords = []
      for (let wi = 3; wi < rawTokens.length; wi += 1) {
        if (rawTokens[wi].redir) continue
        for (const baseDir of bases) {
          expandedWords.push(...expandShellTokenVariants(rawTokens[wi].value, vars, baseDir, localVars))
        }
      }
      recordLocalVar(localVars, loopVar, expandedWords, { conditional: true })
    }

    const { cmdVars } = applyShellAssignments(tokens, vars, bases, localVars, { conditional })
    const exempt = searchPatternTokenIndices(tokens)
    const recursiveInfo = analyzeRecursiveCommand(tokens, exempt)
    const cdInfo = extractCdTarget(tokens)

    // Detect commands that can mutate the persistent shell's cwd opaquely.
    const cmdIdx = skipCommandWrappers(tokens)
    if (cmdIdx !== -1 && cwdStack.length === 0 && nextSep !== '|') {
      const cmdName = normalizeCommandName(tokens[cmdIdx].value)
      if (OPAQUE_CWD_COMMANDS.has(cmdName)) cwdUncertain = true
    }

    if (cdInfo !== null) {
      if (cdInfo.isDash) {
        if (nextSep !== '|') {
          if (prevCwdSet.size === 0) {
            if (cwdStack.length === 0) cwdUncertain = true
          } else {
            for (const prev of prevCwdSet) {
              if (cwdSet.size < 16) cwdSet.add(prev)
            }
          }
        }
      } else {
        const nextCwds = new Set()
        let sawOpaqueTarget = false
        let allAbsolute = true
        for (const baseDir of bases) {
          const targetRaw = cdInfo.target === undefined ? '$HOME' : cdInfo.target
          if (!targetRaw) continue
          for (const expanded of expandShellTokenVariants(targetRaw, vars, baseDir, cmdVars)) {
            const isGlob = SHELL_GLOB_RE.test(expanded)
            addCandidate(expanded, baseDir, isGlob, true, false)
            if (isGlob) {
              sawOpaqueTarget = true
            } else {
              if (!isAbsolute(expanded)) allAbsolute = false
              for (const resolved of resolvePathVariants(expanded, baseDir)) {
                if (nextCwds.size < 16) nextCwds.add(resolved)
              }
            }
          }
        }
        if (sawOpaqueTarget && cwdStack.length === 0 && nextSep !== '|') {
          cwdUncertain = true
        }
        if (nextCwds.size > 0 && nextSep !== '|') {
          prevCwdSet = new Set(cwdSet)
          const unconditionalReplace = !conditional && !sawOpaqueTarget && (nextSep === '&&' || nextSep === '' || nextSep === '\n')
          if (unconditionalReplace) {
            const existingTarget = [...nextCwds].some((dir) => {
              try { return lstatSync(dir).isDirectory() } catch { return false }
            })
            if (nextSep === '&&' || existingTarget) {
              cwdSet = nextCwds
              localVars.delete('PWD')
              if (allAbsolute && cwdStack.length === 0) cwdUncertain = false
            } else {
              for (const nextDir of nextCwds) {
                if (cwdSet.size < 16) cwdSet.add(nextDir)
              }
            }
          } else {
            for (const nextDir of nextCwds) {
              if (cwdSet.size < 16) cwdSet.add(nextDir)
            }
          }
        }
      }
    }

    if (recursiveInfo.recursive && recursiveInfo.implicitDot) {
      for (const baseDir of bases) {
        addCandidate('.', baseDir, false, false, true)
      }
    }

    if (depth < 3) {
      for (const nestedScript of extractInlineShellScripts(tokens)) {
        for (const baseDir of bases) {
          for (const nested of collectShellPathCandidates(nestedScript, baseDir, vars, { initialLocalVars: cmdVars, depth: depth + 1 })) {
            addCandidate(nested.raw, nested.baseDir, nested.isGlob, nested.isCdTarget, nested.search)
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
      const isRecursiveTarget = recursiveInfo.recursive && recursiveInfo.targetIndices.has(i)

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
      for (const inlinePath of codePathCandidates(val, vars, { includeBareFilenames: false })) {
        pieces.push(inlinePath)
      }
      for (const baseDir of bases) {
        for (const piece of pieces) pushSubCands(piece, baseDir, cmdVars, isRecursiveTarget)
      }
    }
    prevSep = nextSep
  }
  return {
    candidates,
    endState: {
      cwds: cwdSet,
      prevCwds: prevCwdSet,
      localVars,
      cwdUncertain,
    },
  }
}

function collectShellPathCandidates(rawText, initialBase, vars, options = {}) {
  return analyzeShellFlow(rawText, initialBase, vars, options).candidates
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
  // also resolves a link above a file that does not exist yet. When the raw path or base
  // contains `..`, walkRealPosixSync resolves symlinks component-by-component BEFORE `..`
  // so POSIX `symlink/..` cannot collapse lexically. A per-call memo deduplicates repeated
  // paths within one guard check without caching symlink targets across calls.
  const spellings = (path, memo, baseDir) => {
    const hasDotDot = hasDotDotSegment(path) || hasDotDotSegment(baseDir)
    const resolved = baseDir === undefined ? resolve(path) : resolve(baseDir, path)
    const cacheKey = hasDotDot ? `${baseDir ?? ''}\0${path}` : resolved
    if (memo?.has(cacheKey)) return memo.get(cacheKey)
    const pending = rt.realBeyond(resolved).then(
      (real) => {
        const out = [fold(resolved), fold(real)]
        if (hasDotDot) {
          const walked = walkRealPosixSync(path, baseDir)
          if (walked) out.push(fold(walked))
        }
        return [...new Set(out)]
      },
      (error) => {
        if (memo?.get(cacheKey) === pending) memo.delete(cacheKey)
        throw error
      },
    )
    memo?.set(cacheKey, pending)
    return pending
  }

  // Persistent terminal session tracking for `terminal_open` / `terminal_send` /
  // `terminal_close` / `terminal_signal` so guards evaluate commands against the
  // terminal's real tracked cwd, env assignments, and buffered partial input rather
  // than assuming the Bot's session cwd.
  const terminalStates = new Map()
  const terminalSessionIdOf = (args) => {
    const raw = args?.sessionId ?? args?.session_id
    return typeof raw === 'string' && raw !== '' ? raw : undefined
  }
  const terminalStateKey = (exec, self, sessionId) => `${exec.agent?.id ?? self ?? ''}\0${sessionId}`
  const extractOpenedTerminal = (result) => {
    const val = result?.value
    if (val && typeof val === 'object' && typeof val.sessionId === 'string' && val.sessionId !== '') {
      return { sessionId: val.sessionId, pid: typeof val.pid === 'number' ? val.pid : undefined }
    }
    if (result && typeof result === 'object' && typeof result.sessionId === 'string' && result.sessionId !== '') {
      return { sessionId: result.sessionId, pid: typeof result.pid === 'number' ? result.pid : undefined }
    }
    const text = Array.isArray(result?.content) ? result.content.find(c => c?.type === 'text')?.text : undefined
    if (typeof text === 'string') {
      const m = /^started terminal session ([^\s(]+)/.exec(text)
      if (m) return { sessionId: m[1], pid: undefined }
    }
    return null
  }
  const liveTerminalPid = (exec, sessionId, trackedPid) => {
    if (typeof trackedPid === 'number' && Number.isInteger(trackedPid) && trackedPid > 0) return trackedPid
    if (!sessionId || !exec.agent) return undefined
    try {
      const list = ctx.get?.('terminals')?.list?.(exec.agent)
      const hit = Array.isArray(list) ? list.find(s => s?.sessionId === sessionId) : undefined
      return typeof hit?.pid === 'number' && Number.isInteger(hit.pid) && hit.pid > 0 ? hit.pid : undefined
    } catch {
      return undefined
    }
  }
  const readLiveProcessCwd = (pid) => {
    if (process.platform !== 'linux' || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`)
      return typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
    } catch {
      return undefined
    }
  }
  const setTerminalState = (key, entry) => {
    if (!terminalStates.has(key) && terminalStates.size >= MAX_TERMINAL_STATES) {
      const oldest = terminalStates.keys().next().value
      if (oldest !== undefined) terminalStates.delete(oldest)
    }
    terminalStates.delete(key)
    terminalStates.set(key, entry)
  }
  const prepareTerminalSendContext = (exec, self, vars) => {
    const args = exec.arguments ?? {}
    const sessionId = terminalSessionIdOf(args)
    const key = sessionId !== undefined ? terminalStateKey(exec, self, sessionId) : undefined
    const existing = key !== undefined ? terminalStates.get(key) : undefined
    const sessionBase = rt.sessionFolder(exec.agent?.session ?? exec.agent)
    const pid = liveTerminalPid(exec, sessionId, existing?.pid)
    const liveCwd = readLiveProcessCwd(pid)

    const activeCwds = new Set()
    if (liveCwd !== undefined) activeCwds.add(liveCwd)
    if (existing !== undefined) {
      for (const dir of existing.cwds) activeCwds.add(dir)
    } else if (liveCwd === undefined && sessionBase !== undefined) {
      activeCwds.add(sessionBase)
    }
    const prevCwds = new Set(existing?.prevCwds ?? activeCwds)
    const localVars = cloneLocalVars(existing?.localVars)
    const cwdUncertain = existing !== undefined
      ? (existing.cwdUncertain && liveCwd === undefined)
      : (liveCwd === undefined)

    const incomingText = shellExecutableText('terminal_send', args)
    const submit = args.submit !== false
    const { checkText, submittedText, nextPendingInput } = processTerminalInput(
      existing?.pendingInput ?? '',
      incomingText,
      submit,
    )

    const nextFlow = submittedText !== ''
      ? analyzeShellFlow(submittedText, undefined, vars, {
        initialBases: activeCwds,
        initialPrevBases: prevCwds,
        initialLocalVars: localVars,
        initialUncertain: cwdUncertain,
      }).endState
      : {
        cwds: new Set(activeCwds),
        prevCwds: new Set(prevCwds),
        localVars: cloneLocalVars(localVars),
        cwdUncertain,
      }

    return {
      key,
      checkText: checkText !== '' ? checkText : incomingText,
      cwds: [...activeCwds],
      prevCwds: [...prevCwds],
      localVars,
      cwdUncertain,
      nextState: {
        cwds: nextFlow.cwds,
        prevCwds: nextFlow.prevCwds,
        localVars: nextFlow.localVars,
        pendingInput: nextPendingInput,
        cwdUncertain: nextFlow.cwdUncertain,
        pid,
      },
    }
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
    terminalStates.clear()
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

  const expandedShellTexts = async (rawText, effectiveBase, vars, _memo, { initialBases, initialLocalVars } = {}) => {
    const forms = new Set()
    const add = (text) => {
      if (text) forms.add(fold(normalizeSlashes(text)))
    }
    const baseList = initialBases !== undefined && initialBases.length > 0
      ? initialBases
      : [effectiveBase]
    const expandWithVars = (activeVars) => {
      for (const baseDir of baseList) {
        add(expandShellText(rawText, activeVars, baseDir, initialLocalVars))
      }
      let localVars = cloneLocalVars(initialLocalVars)
      const varStack = []
      let branchDepth = 0
      const branchStack = []
      let prevSep = ''
      for (const event of parseShellFlow(rawText)) {
        if (event.kind === 'push') {
          varStack.push(cloneLocalVars(localVars))
          branchStack.push(branchDepth)
          prevSep = ''
          continue
        }
        if (event.kind === 'pop') {
          if (varStack.length > 0) localVars = varStack.pop()
          if (branchStack.length > 0) branchDepth = branchStack.pop()
          prevSep = ''
          continue
        }
        const { tokens: rawTokens, nextSep } = event
        const stripped = stripShellCompoundKeywords(rawTokens, branchDepth)
        const tokens = stripped.tokens
        branchDepth = stripped.branchDepth
        const conditional = prevSep === '&&' || prevSep === '||' || branchDepth > 0
        if (rawTokens.length >= 4 && !rawTokens[0].quoted && !rawTokens[0].redir
          && rawTokens[0].value.toLowerCase() === 'for'
          && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawTokens[1].value)
          && !rawTokens[2].quoted && rawTokens[2].value.toLowerCase() === 'in') {
          const loopVar = rawTokens[1].value
          const expandedWords = []
          for (let wi = 3; wi < rawTokens.length; wi += 1) {
            if (rawTokens[wi].redir) continue
            for (const baseDir of baseList) {
              expandedWords.push(...expandShellTokenVariants(rawTokens[wi].value, activeVars, baseDir, localVars))
            }
          }
          recordLocalVar(localVars, loopVar, expandedWords, { conditional: true })
        }
        const { cmdVars } = applyShellAssignments(tokens, activeVars, baseList, localVars, { conditional })
        for (const baseDir of baseList) {
          const expandedLine = []
          for (const tok of tokens) {
            if (!tok.value) continue
            const variants = expandShellTokenVariants(tok.value, activeVars, baseDir, cmdVars)
            for (const variant of variants) {
              if (variant !== tok.value) add(variant)
            }
            expandedLine.push(variants[0] ?? tok.value)
          }
          if (expandedLine.length > 0) add(expandedLine.join(' '))
        }
        prevSep = nextSep
      }
    }
    add(rawText)
    expandWithVars(vars)
    if (vars.home) {
      const realHome = await rt.realBeyond(resolve(vars.home)).catch(() => vars.home)
      if (realHome && realHome !== vars.home) {
        expandWithVars({ ...vars, home: realHome, userProfile: vars.userProfile === vars.home ? realHome : vars.userProfile })
      }
    }
    return [...forms]
  }

  const collectInlineInterpreterScripts = (rawText, depth = 0) => {
    if (depth > 3 || typeof rawText !== 'string' || rawText === '') return []
    const scripts = []
    for (const seg of splitShellCommands(rawText)) {
      scripts.push(...extractInlineInterpreterScripts(seg))
      if (depth < 3) {
        for (const nestedShell of extractInlineShellScripts(seg)) {
          scripts.push(...collectInlineInterpreterScripts(nestedShell, depth + 1))
        }
      }
    }
    return scripts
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
    const keys = await spellings(expanded, memo, base)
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

  async function ownerOfShellGlob(raw, { self, base, search = false, memo = new Map() } = {}) {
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
    const dirKeys = await spellings(dirPart, memo, base)
    const globSegs = fold(patternTail).split('/').filter(Boolean)
    if (globSegs.length === 0) return undefined

    for (const bot of bots) {
      if (bot.id === self) continue
      const regions = await regionsOf(bot, memo)
      for (const region of regions) {
        for (const dk of dirKeys) {
          if (!within(region, dk) || dk === region) continue
          const targetSegs = normalizeSlashes(region.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true, matchAncestor: search })) return bot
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
          if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { allowFileSuffix: true, matchAncestor: search })) return other
        }
      }
      for (const dir of [...dirs, ...roots]) {
        for (const dk of dirKeys) {
          if (!within(dir, dk) || dk === dir) continue
          const targetSegs = normalizeSlashes(dir.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
          if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true, matchAncestor: search })) return other
        }
      }
    }
    return undefined
  }

  // Text a shell runs: a closed path anywhere in it closes the command, including
  // `~`, `$HOME`, `${HOME}`, `%USERPROFILE%`, `$DSH_HOME`, `$DS_BOT_HOME`, and relative/cd paths.
  async function ownerInText(text, self, memo = new Map(), { base, bases, localVars, vars = shellPathVars() } = {}) {
    const bots = protectedBots()
    if (bots.length === 0) return undefined
    const flats = await expandedShellTexts(text, base, vars, memo, { initialBases: bases, initialLocalVars: localVars })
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
  async function guardFiles(exec, self, termCtx) {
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
        const walked = (hasDotDotSegment(expanded) || hasDotDotSegment(base)) ? walkRealPosixSync(expanded, base) : undefined
        const target = [...new Set([fold(absolute), fold(real), ...(walked ? [fold(walked)] : [])])]
        if (!target.every(key => own.some(root => within(key, root)))) {
          const effectiveReal = walked && walked !== real ? walked : real
          await approve(exec, { en: `Let ${rt.botOf(self).name} change ${absolute}? It is outside its own folder.`, zh: `允许 ${rt.botOf(self).name} 修改 ${absolute} 吗？它在自己的文件夹之外。` }, { cwd: base, path: absolute, resolvedPath: effectiveReal })
          const currentBase = folder()
          const current = resolve(currentBase ?? '.', expanded)
          const currentWalked = (hasDotDotSegment(expanded) || hasDotDotSegment(currentBase)) ? walkRealPosixSync(expanded, currentBase) : undefined
          if (current !== absolute || await rt.realBeyond(current) !== real || currentWalked !== walked || resolve(folder() ?? '.', expanded) !== absolute) {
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
          const walked = (hasDotDotSegment(path) || hasDotDotSegment(base)) ? walkRealPosixSync(path, base) : undefined
          const target = [...new Set([fold(absolute), fold(real), ...(walked ? [fold(walked)] : [])])]
          if (!target.every(key => own.some(root => within(key, root)))) {
            outside.push({ path, absolute, real, walked, effectiveReal: walked && walked !== real ? walked : real })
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
            resolvedPath: outside[0].effectiveReal,
            ...(outside.length > 1 ? { paths: outside.map(item => item.absolute), resolvedPaths: outside.map(item => item.effectiveReal) } : {}),
          })
          for (const item of outside) {
            const currentBase = folder()
            const current = resolve(currentBase ?? '.', item.path)
            const currentWalked = (hasDotDotSegment(item.path) || hasDotDotSegment(currentBase)) ? walkRealPosixSync(item.path, currentBase) : undefined
            if (current !== item.absolute || await rt.realBeyond(current) !== item.real || currentWalked !== item.walked || resolve(folder() ?? '.', item.path) !== item.absolute) {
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
        const expandedWhere = expandHome(where)
        const searchBase = (hasDotDotSegment(expandedWhere) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedWhere, base) ?? (base === undefined ? resolve(expandedWhere) : resolve(base, expandedWhere)))
          : (base === undefined ? expandedWhere : resolve(base, expandedWhere))
        const pathPattern = name === 'glob' ? args.pattern : args.glob
        if (typeof pathPattern === 'string' && pathPattern !== '') {
          const vars = shellPathVars()
          const expandedPat = expandShellToken(pathPattern.replace(/\\/g, '/'), vars, searchBase)
          if (SHELL_GLOB_RE.test(expandedPat)) {
            bot = await ownerOfShellGlob(expandedPat, { self, base: searchBase, search: true, memo })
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
        effectiveBase = (hasDotDotSegment(expandedDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedDir, base) ?? (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)))
          : (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir))
      }
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const text = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const openParentOf = (dir, closedRoots) => {
        let cur = dirname(resolve(dir))
        while (closedRoots.some(root => within(cur, root))) {
          const next = dirname(cur)
          if (next === cur) return undefined
          cur = next
        }
        return cur
      }
      const closedForParents = [
        ...dataRoots().map(dir => resolve(dir)),
        ...protectedBots().filter(b => b.id !== self && b.workDir).map(b => resolve(b.workDir)),
      ]
      const initialBases = isTerminalSend
        ? [...new Set([
          ...termCtx.cwds,
          ...(termCtx.cwdUncertain ? [
            ...(vars.home && !closedForParents.some(root => within(resolve(vars.home), root)) ? [vars.home] : []),
            ...closedForParents.map(dir => openParentOf(dir, closedForParents)),
          ] : []),
        ].filter(Boolean))]
        : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const bot = await ownerInText(text, self, memo, {
        base: effectiveBase,
        bases: initialBases,
        localVars: initialLocalVars,
        vars,
      })
      if (bot) refuse(bot)
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(text, vars, { includeBareFilenames: true })) {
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
      for (const cand of collectShellPathCandidates(text, effectiveBase, vars, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
        if (cand.isGlob) {
          const targetBot = await ownerOfShellGlob(cand.raw, { self, base: cand.baseDir, search: cand.search, memo })
          if (targetBot) refuse(targetBot)
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const targetBot = await ownerOfPath(resolved, { self, search: cand.search, base: cand.baseDir, memo })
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

  async function guardApiFiles(exec, memo = new Map(), termCtx) {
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
        spellings(expanded, memo, base),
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
        const keys = await spellings(path, memo, base)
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
        const keys = await spellings(path, memo, base)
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
        spellings(where, memo, base),
        apiProtectedFiles(memo),
      ])
      if (keys.some(key => protectedPaths.some(file => within(file, key) || key.startsWith(file.endsWith('api-') ? file : `${file}.`)))) throw closedApi()
      return
    }
    if (SHELL_TOOLS.includes(name)) {
      const base = folder()
      const vars = shellPathVars()
      const dirArgs = [args.workdir, args.cwd].filter(value => typeof value === 'string' && value !== '')
      const protectedPaths = await apiProtectedFiles(memo)
      const matchesApiKeys = keys => keys.some(key => protectedPaths.some(file => (
        key === file
        || key.startsWith(file.endsWith('api-') ? file : `${file}.`)
      )))
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const dirKeys = await spellings(expandedDir, memo, base)
        if (matchesApiKeys(dirKeys)) throw closedApi()
        effectiveBase = (hasDotDotSegment(expandedDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedDir, base) ?? (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)))
          : (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir))
      }
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const rawText = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const initialBases = isTerminalSend
        ? [...new Set([
          ...termCtx.cwds,
          ...(termCtx.cwdUncertain ? [vars.home, rt.home, dirname(resolve(rt.home))] : []),
        ].filter(Boolean))]
        : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flats = await expandedShellTexts(rawText, effectiveBase, vars, memo, {
        initialBases,
        initialLocalVars,
      })
      const mentionsApiFile = flats.some(flat => referencesApiFile(flat))
      if (name !== 'run_code' && (mentionsApiFile || flats.some(flat => flat.includes('mcp.json') || flat.includes('coordination.sqlite')))) throw closedApi()
      for (const file of protectedPaths) {
        const spelled = asShell(file)
        if (flats.some(flat => spelled.some(s => flat.includes(s)))) throw closedApi()
      }
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(rawText, vars, { includeBareFilenames: true })) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (matchesApiKeys(keys)) throw closedApi()
          }
        }
        if (mentionsApiFile || flats.some(flat => flat.includes('mcp.json') || flat.includes('telemetry.json') || flat.includes('coordination.sqlite'))) {
          const homeKeys = await spellings(rt.home, memo)
          const baseKeys = effectiveBase === undefined ? [] : await spellings(effectiveBase, memo)
          if (effectiveBase === undefined || baseKeys.some(k => homeKeys.some(h => k === h))) throw closedApi()
        }
        return
      }
      if (flats.some(flat => flat.includes('telemetry.json'))) {
        const homeKeys = await spellings(rt.home, memo)
        const baseKeysList = initialBases.length === 0
          ? []
          : (await Promise.all(initialBases.map(b => spellings(b, memo)))).flat()
        if (initialBases.length === 0 || baseKeysList.some(k => homeKeys.some(h => overlap(k, h)))) throw closedApi()
      }
      for (const cand of collectShellPathCandidates(rawText, effectiveBase, vars, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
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
      join(rt.home, '.env'),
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

  async function matchesHostGlob(raw, baseDir, protectedSet, memo, { search = false } = {}) {
    const normalized = raw.replace(/\\/g, '/')
    const metaAt = normalized.search(SHELL_GLOB_RE)
    if (metaAt === -1) return false
    const prefix = normalized.slice(0, metaAt)
    const hasTraversal = /(?:^|\/)\.\.(?:$|\/)/.test(normalized)
    if (hasTraversal && (prefix === '' || /[*?[{`$].*\.\./.test(normalized))) {
      const parentKeys = await spellings('..', memo, baseDir)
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
    const dirKeys = await spellings(dirPart, memo, baseDir)
    if (matchesHostProtected(dirKeys, protectedSet)) return true
    const globSegs = fold(patternTail).split('/').filter(Boolean)
    if (globSegs.length === 0) return false

    for (const file of protectedSet.files) {
      for (const dk of dirKeys) {
        if (!within(file, dk) || dk === file) continue
        const targetSegs = normalizeSlashes(file.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { allowFileSuffix: true, matchAncestor: search })) return true
      }
    }
    for (const dir of protectedSet.dirs) {
      for (const dk of dirKeys) {
        if (!within(dir, dk) || dk === dir) continue
        const targetSegs = normalizeSlashes(dir.slice(dk.length)).replace(/^\/+/, '').split('/').filter(Boolean)
        if (targetSegs.length > 0 && globPathCouldMatch(globSegs, targetSegs, { prefixDir: true, matchAncestor: search })) return true
      }
    }
    return false
  }

  async function guardHostDataFiles(exec, memo = new Map(), termCtx) {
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
        spellings(expanded, memo, base),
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
        const keys = await spellings(path, memo, base)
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
        const keys = await spellings(path, memo, base)
        if (matchesHostProtected(keys, protectedSet)) throw closedHost()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = expandHome(typeof args.path === 'string' && args.path !== '' ? args.path : '.')
      const base = folder()
      const [keys, protectedSet] = await Promise.all([
        spellings(where, memo, base),
        hostProtectedSet(memo),
      ])
      if (matchesHostProtected(keys, protectedSet, { search: true })) throw closedHost()
      const searchBase = (hasDotDotSegment(where) || hasDotDotSegment(base))
        ? (walkRealPosixSync(where, base) ?? (base === undefined ? resolve(where) : resolve(base, where)))
        : (base === undefined ? where : resolve(base, where))
      const pathPattern = name === 'glob' ? args.pattern : args.glob
      if (typeof pathPattern === 'string' && pathPattern !== '') {
        const vars = shellPathVars()
        const expandedPat = expandShellToken(pathPattern.replace(/\\/g, '/'), vars, searchBase)
        if (SHELL_GLOB_RE.test(expandedPat)) {
          if (await matchesHostGlob(expandedPat, searchBase, protectedSet, memo, { search: true })) throw closedHost()
        } else {
          const patKeys = await spellings(expandedPat, memo, isAbsolute(expandedPat) ? undefined : searchBase)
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
        spellings(expanded, memo, base),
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
      const dshRoots = [rt.dshHome, process.env.DS_BOT_USER_DSH_HOME?.trim()].filter(Boolean)
      let effectiveBase = base
      for (const dirArg of dirArgs) {
        const expandedDir = expandShellToken(dirArg, vars, base)
        const dirKeys = await spellings(expandedDir, memo, base)
        if (matchesHostProtected(dirKeys, protectedSet) || dirKeys.some(key => protectedSet.containers.some(c => key === c))) {
          throw closedHost()
        }
        effectiveBase = (hasDotDotSegment(expandedDir) || hasDotDotSegment(base))
          ? (walkRealPosixSync(expandedDir, base) ?? (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir)))
          : (base === undefined ? resolve(expandedDir) : resolve(base, expandedDir))
      }
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const rawText = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const containerRoots = [rt.home, ...dshRoots].filter(Boolean)
      const initialBases = isTerminalSend
        ? [...new Set([
          ...termCtx.cwds,
          ...(termCtx.cwdUncertain ? [
            vars.home,
            ...containerRoots,
            ...containerRoots.map(dir => dirname(resolve(dir))),
          ] : []),
        ].filter(Boolean))]
        : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flats = await expandedShellTexts(rawText, effectiveBase, vars, memo, {
        initialBases,
        initialLocalVars,
      })
      const spelledFiles = protectedSet.files.flatMap(asShell)
      const spelledDirs = protectedSet.dirs.flatMap(asShell)
      for (const flat of flats) {
        if (spelledFiles.some(spelled => hasFilePrefixMatch(flat, spelled))) throw closedHost()
        if (spelledDirs.some(spelled => hasDirPathMatch(flat, spelled))) throw closedHost()
      }
      if (name === 'run_code') {
        for (const candidate of codePathCandidates(rawText, vars, { includeBareFilenames: true })) {
          for (const resolved of resolvePathVariants(candidate, effectiveBase)) {
            const keys = await spellings(resolved, memo)
            if (matchesHostProtected(keys, protectedSet)) throw closedHost()
          }
        }
        if (detectInlineInterpreterHostAccess(rawText, vars, { homeRoot: rt.home, dshRoots })) {
          throw closedHost()
        }
        // Only apply bare-filename substring fallback when cwd is the exact protected root
        // itself (never an ancestor like `$HOME`), and never for generic `.env` prose strings.
        const homeFileNames = ['secrets.json', 'secrets.lock', 'state.json', 'state.lock', 'chat-index.sqlite', 'usage.sqlite']
        const dshFileNames = ['.credentials.yaml', 'credentials']
        const mentionsHomeFile = flats.some(flat => homeFileNames.some(f => flat.includes(f)))
        const mentionsDshFile = flats.some(flat => dshFileNames.some(f => flat.includes(f)))
        if ((mentionsHomeFile || mentionsDshFile) && effectiveBase !== undefined) {
          const baseKeys = await spellings(effectiveBase, memo)
          if (mentionsHomeFile) {
            const homeKeys = await spellings(rt.home, memo)
            if (baseKeys.some(k => homeKeys.some(h => k === h))) throw closedHost()
          }
          if (mentionsDshFile && dshRoots.length > 0) {
            const dshKeys = (await Promise.all(dshRoots.map(r => spellings(r, memo)))).flat()
            if (baseKeys.some(k => dshKeys.some(d => k === d))) throw closedHost()
          }
        }
        return
      }
      for (const script of collectInlineInterpreterScripts(rawText)) {
        if (detectInlineInterpreterHostAccess(script, vars, { homeRoot: rt.home, dshRoots })) {
          throw closedHost()
        }
      }
      for (const cand of collectShellPathCandidates(rawText, effectiveBase, vars, {
        initialBases: initialBases.length > 0 ? initialBases : undefined,
        initialPrevBases: isTerminalSend ? termCtx.prevCwds : undefined,
        initialLocalVars,
      })) {
        if (cand.isGlob) {
          if (await matchesHostGlob(cand.raw, cand.baseDir, protectedSet, memo, { search: cand.search })) throw closedHost()
        } else {
          for (const resolved of resolvePathVariants(cand.raw, cand.baseDir)) {
            const keys = await spellings(resolved, memo)
            if (matchesHostProtected(keys, protectedSet, { search: cand.search })) throw closedHost()
            if (keys.some(key => protectedSet.containers.some(c => key === c))) throw closedHost()
          }
        }
      }
    }
  }

  // Per-Bot temporary secret files (`<home>/secret-files/<botId>/`) and host-only secret
  // storage (`<home>/secret-refs/`, `<home>/secret-files/_op/`) are fenced for every Bot,
  // regardless of whether any Bot is marked `private: true`.
  function guardSecretFiles(exec, self, memo = new Map(), termCtx) {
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
    return guardSecretFilesAsync(exec, self, memo, termCtx)
  }

  async function guardSecretFilesAsync(exec, self, memo, termCtx) {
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
        spellings(path, memo, base),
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
        const keys = await spellings(path, memo, base)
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
        const keys = await spellings(path, memo, base)
        if (inRefs(keys) || inFiles(keys)) throw closedSecret()
      }
      return
    }
    if (SEARCH_TOOLS.includes(name)) {
      const where = typeof args.path === 'string' && args.path !== '' ? args.path : '.'
      const base = folder()
      const [roots, keys] = await Promise.all([
        spelledSecretRoots(memo),
        spellings(where, memo, base),
      ])
      const searchBase = (hasDotDotSegment(where) || hasDotDotSegment(base))
        ? (walkRealPosixSync(where, base) ?? (base === undefined ? resolve(where) : resolve(base, where)))
        : (base === undefined ? where : resolve(base, where))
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
          const patKeys = await spellings(prefix, memo, isAbsolute(prefix) ? undefined : searchBase)
          await checkKeys(patKeys)
        }
        // Catch wildcards placed before `..` (e.g. `*/../secret-refs/*`) where the
        // static prefix before the first wildcard is empty and cannot be resolved.
        if (hasTraversal && (prefix === '' || /[*?[{].*\.\./.test(normalizedPat))) {
          const foldedPat = fold(normalizedPat)
          if (/(?:^|[^a-z0-9_.-])secret-(?:refs|files)(?:$|[^a-z0-9_.-])/i.test(foldedPat) || isRooted) {
            throw closedSecret()
          }
          const parentKeys = await spellings('..', memo, searchBase)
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
        spellings(expanded, memo, base),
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
        spellings(expanded, memo, base),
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
      const isTerminalSend = name === 'terminal_send' && termCtx !== undefined
      const effectiveDir = dirArgs.at(-1) ?? (isTerminalSend ? termCtx.cwds[0] : base)
      const dirsToCheck = [...dirArgs, ...(effectiveDir !== undefined ? [effectiveDir] : [])]
      const [roots, ...dirKeyList] = await Promise.all([
        spelledSecretRoots(memo),
        ...dirsToCheck.map(dirArg => spellings(dirArg, memo, base)),
      ])
      const { refsRoot, filesRoot, inRefs, overlapsRefs, inFiles, overlapsFiles } = rootsOf(roots)
      for (let i = 0; i < dirArgs.length; i += 1) {
        if (inRefs(dirKeyList[i]) || inFiles(dirKeyList[i])) throw closedSecret()
      }
      const effectiveKeys = effectiveDir !== undefined ? dirKeyList.at(-1) : undefined
      let cwdOverlapsProtected = isTerminalSend && termCtx.cwdUncertain
      if (effectiveKeys !== undefined) {
        if (overlapsRefs(effectiveKeys)) {
          cwdOverlapsProtected = true
        } else if (overlapsFiles(effectiveKeys)) {
          const ownDir = await getOwnDir()
          if (!allInOwnSecretDir(effectiveKeys, ownDir)) cwdOverlapsProtected = true
        }
      }
      const rawText = isTerminalSend ? termCtx.checkText : shellExecutableText(name, args)
      const effectiveBase = effectiveDir === undefined ? undefined : (base === undefined ? resolve(effectiveDir) : resolve(base, effectiveDir))
      const initialBases = isTerminalSend ? termCtx.cwds : (effectiveBase !== undefined ? [effectiveBase] : [])
      const initialLocalVars = isTerminalSend ? termCtx.localVars : undefined
      const flats = await expandedShellTexts(rawText, effectiveBase, vars, memo, {
        initialBases,
        initialLocalVars,
      })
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
        for (const candidate of codePathCandidates(rawText, vars, { includeBareFilenames: true })) {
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
      if (hasDotDotSegment(path) || hasDotDotSegment(base)) {
        const walked = walkRealPosixSync(path, base)
        if (walked) candidates.add(walked)
      }
      for (const candidate of candidates) {
        if (await rt.inData(candidate)) throw new Error('Files inside DeepSeek Harness data cannot be presented')
      }
    }
  }

  // Before the tools' own hooks, so that a closed call never reaches a card they show.
  ctx.on('tools/execute', async (exec, next) => {
    const self = await callerOf(exec)
    const termCtx = exec.name === 'terminal_send'
      ? prepareTerminalSendContext(exec, self, shellPathVars())
      : undefined
    let openInitialCwds
    if (exec.name === 'terminal_open') {
      const base = rt.sessionFolder(exec.agent?.session ?? exec.agent)
      const vars = shellPathVars()
      const rawCwd = typeof exec.arguments?.cwd === 'string' && exec.arguments.cwd !== '' ? exec.arguments.cwd : undefined
      openInitialCwds = new Set()
      if (rawCwd !== undefined) {
        const expanded = expandShellToken(rawCwd, vars, base)
        for (const resolved of resolvePathVariants(expanded, base)) openInitialCwds.add(resolved)
      } else if (base !== undefined) {
        openInitialCwds.add(resolve(base))
      }
    }

    if (protectedBots().length > 0) {
      await guardTeam(exec, self)
      await guardFiles(exec, self, termCtx)
    }
    if (self !== undefined) {
      const memo = new Map()
      await guardApiFiles(exec, memo, termCtx)
      await guardSecretFiles(exec, self, memo, termCtx)
      await guardPresentData(exec)
      await guardHostDataFiles(exec, memo, termCtx)
    }

    const result = await next()
    if (!result?.isError) {
      if (exec.name === 'terminal_open') {
        const opened = extractOpenedTerminal(result)
        if (opened !== null) {
          const key = terminalStateKey(exec, self, opened.sessionId)
          const cwds = openInitialCwds ?? new Set()
          setTerminalState(key, {
            cwds: new Set(cwds),
            prevCwds: new Set(cwds),
            localVars: new Map(),
            pendingInput: '',
            cwdUncertain: cwds.size === 0,
            pid: opened.pid,
          })
        }
      } else if (exec.name === 'terminal_send' && termCtx?.key !== undefined) {
        setTerminalState(termCtx.key, termCtx.nextState)
      } else if (exec.name === 'terminal_close') {
        const sid = terminalSessionIdOf(exec.arguments)
        if (sid !== undefined) terminalStates.delete(terminalStateKey(exec, self, sid))
      } else if (exec.name === 'terminal_signal' && exec.arguments?.signal === 'SIGINT') {
        const sid = terminalSessionIdOf(exec.arguments)
        if (sid !== undefined) {
          const entry = terminalStates.get(terminalStateKey(exec, self, sid))
          if (entry !== undefined) entry.pendingInput = ''
        }
      }
    }
    return result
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
