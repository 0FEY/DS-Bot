// Diagnostics: what went wrong on this host, kept where the user can see it and report it.
// DSH mounts no exporter for ctx.logger once it has started, so warnings would otherwise
// reach only stderr. Entries are kept in memory and in <home>/logs/diagnostics.jsonl, so
// a report written after a restart still has them. Every text is cleaned of saved keys,
// credential-like strings and the home folder before it is kept and again before it is
// shown, because the report is meant for a public issue.
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { arch, homedir, platform, release } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { redactSecretsForLog } from '../shared/secret-mask.js'

export const KEEP = 200
const LOG_MAX_BYTES = 1 << 20
const STACK_LINES = 8
const TEXT_MAX = 2000
export const REPORT_ENTRIES = 20
export const DS_BOT_REPO = 'Fei-Craft/DS-Bot'
export const ISSUES_URL = `https://github.com/${DS_BOT_REPO}/issues/new`

// Shapes of credentials that are not saved keys: provider keys, bearer tokens, and
// token or key parameters in addresses (the Web login address carries one).
const CREDENTIALS = [
  [/\bsk-[A-Za-z0-9_*.-]{6,}/g, 'sk-[hidden]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[hidden]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[hidden]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[hidden]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[hidden]'],
  // JSON web tokens: three base64url parts, the first always starting eyJ.
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[hidden]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=*-]{8,}/gi, '$1 [hidden]'],
  [/([?&#](?:token|access_token|refresh_token|id_token|session_token|api_key|apikey|api-key|key|secret|client_secret|auth|password|x-api-key|sig|signature|x-amz-signature|x-amz-security-token|x-amz-credential|jwt)=)[^&\s"']+/gi, '$1[hidden]'],
  [/(["']?(?:api[_-]?key|authorization|x-api-key|password|secret)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, '$1[hidden]'],
]

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const EMITTED_LABEL = /\[(?:private Bot|private group|bot workspace|group workspace|extra folder|private archive|dsh-home|bot-home|dsh-profile|workspace|plugin|cwd|path|hidden)\]/.source
const ASCII_WORD = /^[A-Za-z0-9_]+$/
const replaceNamed = (text, named) => {
  if (named.length === 0) return text
  const labels = new Map(named)
  const alternatives = [EMITTED_LABEL]
  for (const [value] of named) {
    if (ASCII_WORD.test(value)) {
      // One or two ASCII letters are ordinary prose far too often; structured fields
      // still redact them exactly. Longer ASCII names need word boundaries.
      if (value.length <= 2) continue
      alternatives.push(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`)
    } else if ([...value].length >= 2) {
      alternatives.push(escapeRegExp(value))
    }
  }
  if (alternatives.length === 1) return text
  const pattern = new RegExp(alternatives.join('|'), 'g')
  return text.replace(pattern, match => labels.get(match) ?? match)
}

const URL_USERINFO = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/@?#]+@/gi
const PATH_BREAK = (char) => char === undefined || /[\s"'`()<>\]{}[]/.test(char)
const POSIX_PATH_ROOT = /^\/(?:Users|home|var|tmp|opt|etc|Volumes|mnt|media|srv|private|root|data|workspace|Applications)(?:\/|$)/
const API_ROUTE = /^\/(?:api(?:\/|$)|v\d+(?:\/|$))/
const HTTP_VERB_BEFORE = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+$/
const trimPathToken = (token) => {
  let end = token.length
  while (end > 0 && /[.,;!?]/.test(token[end - 1])) end -= 1
  if (end > 0 && token[end - 1] === ':' && !/:\d+(?::\d+)?$/.test(token.slice(0, end))) end -= 1
  return [token.slice(0, end), token.slice(end)]
}
const nodeModulesSuffix = (token) => {
  const index = token.replace(/\\/g, '/').indexOf('/node_modules/@deepseek-ai/')
  return index > 0 ? token.slice(index) : ''
}
const redactablePosix = (token, prefix) => {
  if (POSIX_PATH_ROOT.test(token)) return true
  if (API_ROUTE.test(token) || HTTP_VERB_BEFORE.test(prefix)) return false
  return token.split('/').filter(Boolean).length >= 2
}
const redactAbsolutePaths = (text) => {
  let out = ''
  let copied = 0
  let i = 0
  while (i < text.length) {
    const before = i === 0 ? undefined : text[i - 1]
    let bounded = i === 0 || /[\s"'`([=:,;]/.test(before)
    // A scheme colon in https:// (or another URI) is not a path boundary.
    if (bounded && before === ':' && text.startsWith('//', i) && /[A-Za-z][A-Za-z0-9+.-]*:$/.test(text.slice(0, i))) bounded = false
    let kind
    if (bounded && text.startsWith('file:///', i)) kind = 'file'
    else if (bounded && text[i] === '/') kind = 'posix'
    else if (bounded && text.startsWith('\\\\', i)) kind = 'unc'
    else if (bounded && /[A-Za-z]/.test(text[i]) && text[i + 1] === ':' && (text[i + 2] === '/' || text[i + 2] === '\\')) kind = 'windows'
    if (kind !== undefined) {
      let end = i + 1
      while (end < text.length && !PATH_BREAK(text[end])) end += 1
      const [raw, trailing] = trimPathToken(text.slice(i, end))
      if (raw.length > 1) {
        const posixPart = kind === 'file' ? raw.slice('file://'.length) : raw
        const redact = kind === 'windows'
          || (kind === 'unc' && /^\\\\[^\\/\s]+\\[^\\/\s]+/.test(raw))
          || ((kind === 'posix' || kind === 'file') && redactablePosix(posixPart, text.slice(0, i)))
        if (redact) {
          const suffix = nodeModulesSuffix(raw)
          const scrubbedLength = raw.length - suffix.length
          if (scrubbedLength > 1) {
            out += text.slice(copied, i) + '[path]' + suffix + trailing
            copied = end
            i = end
            continue
          }
        }
      }
    }
    i += 1
  }
  return copied === 0 ? text : out + text.slice(copied)
}


const cleanRoot = (value) => {
  if (typeof value !== 'string') return ''
  let root = value.trim()
  if (root === '') return ''
  if (root !== '/' && !/^[A-Za-z]:[\\/]?$/.test(root)) root = root.replace(/[\\/]+$/, '')
  return root === '/' || /^[A-Za-z]:$/.test(root) ? '' : root
}

const pathSpellings = (root) => {
  const spellings = new Set([root])
  const slashes = root.replace(/\\/g, '/')
  if (slashes !== root) spellings.add(slashes)
  const doubled = root.replace(/\\/g, '\\\\')
  if (doubled !== root) spellings.add(doubled)
  for (const spelling of [root, slashes, doubled]) {
    try {
      const encoded = encodeURI(spelling)
      if (encoded !== spelling) spellings.add(encoded)
    } catch {}
  }
  return [...spellings].sort((a, b) => b.length - a.length)
}

const pathEnd = (text, index) => index === text.length || /[\s"'`()\]{},;:.?#<>|[]/.test(text[index]) || text[index] === '/' || text[index] === '\\'
const windowsPath = value => /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
const replacePathSpelling = (text, needle, label) => {
  const foldCase = windowsPath(needle) || process.platform !== 'linux'
  const haystack = foldCase ? text.toLowerCase() : text
  const sought = foldCase ? needle.toLowerCase() : needle
  let out = ''
  let at = 0
  while (at <= text.length - needle.length) {
    const pos = haystack.indexOf(sought, at)
    if (pos === -1) break
    const end = pos + needle.length
    if (!pathEnd(text, end)) {
      out += text.slice(at, end)
      at = end
      continue
    }
    out += text.slice(at, pos) + label
    at = end
  }
  return at === 0 ? text : out + text.slice(at)
}

const replacePathRoot = (text, root, label) => {
  let out = text
  for (const spelling of pathSpellings(root)) {
    if (spelling.length > 1) out = replacePathSpelling(out, spelling, label)
  }
  return out
}

export function cleanText(text, { redact = value => value, home = homedir(), maxLength = TEXT_MAX, paths = [], replacements = [] } = {}) {
  let out = redactSecretsForLog(redact(String(text ?? '')))
  for (const [pattern, replacement] of CREDENTIALS) out = out.replace(pattern, replacement)
  out = out.replace(URL_USERINFO, '$1[hidden]@')
  const named = [...replacements]
    .map(item => Array.isArray(item) ? item : [item?.value, item?.label])
    .filter(([value, label]) => typeof value === 'string' && value !== '' && typeof label === 'string' && label !== '')
    .sort((a, b) => b[0].length - a[0].length)
  out = replaceNamed(out, named)
  const roots = []
  const addRoot = (value, label) => {
    const root = cleanRoot(value)
    if (root !== '') roots.push([root, label])
  }
  addRoot(home, '~')
  for (const item of paths) {
    if (typeof item === 'string') addRoot(item, '[path]')
    else if (Array.isArray(item)) addRoot(item[0], item[1] ?? '[path]')
    else if (item && typeof item === 'object') addRoot(item.path, item.label ?? '[path]')
  }
  roots.sort((a, b) => b[0].length - a[0].length)
  for (const [root, label] of roots) out = replacePathRoot(out, root, label)
  out = redactAbsolutePaths(out)
  return Number.isFinite(maxLength) && out.length > maxLength ? `${out.slice(0, maxLength)}…` : out
}

const errorText = error => `${error.name && error.name !== 'Error' ? `${error.name}: ` : ''}${error.message}`

// One log line, as the downloaded log and the report show it.
export function entryLine(entry) {
  const where = [entry.bot, entry.where].filter(Boolean).join(' · ')
  const code = entry.code ? ` [${entry.code}${entry.status ? ` ${entry.status}` : ''}]` : ''
  return `${new Date(entry.time).toISOString()} ${entry.level.toUpperCase()} ${entry.source}${where ? ` (${where})` : ''}${code} ${entry.text}`
}

// The Markdown block for an issue. `facts` come from this host, `client` from the
// browser that asked; `entries` are already cleaned.
export function reportMarkdown({ facts, client = {}, entries = [], clientEntries = [] }) {
  const row = (label, value) => (value === undefined || value === null || value === '' ? null : `| ${label} | ${String(value).replace(/\|/g, '\\|')} |`)
  const lines = [
    '| | |',
    '|---|---|',
    row('DS Bot', facts.botVersion),
    row('DSH', facts.dshVersion),
    row('Surface', client.surface),
    row('OS', facts.os),
    row('Node', facts.node),
    row('Browser', client.userAgent),
    row('Language', client.language),
    row('Team', facts.team),
    row('Models', facts.models),
    row('Read-only', facts.readOnly),
  ].filter(Boolean)
  const recent = entries.slice(-REPORT_ENTRIES)
  const out = [...lines, '']
  out.push(recent.length === 0 ? 'No host errors recorded.' : `Recent host errors (${recent.length} of ${entries.length}, oldest first):`)
  if (recent.length > 0) out.push('```', ...recent.map(entryLine), '```')
  const stacks = recent.filter(entry => entry.stack).slice(-3)
  for (const entry of stacks) out.push('', `<details><summary>Stack: ${entry.text.slice(0, 80).replace(/</g, '&lt;')}</summary>`, '', '```', entry.stack, '```', '</details>')
  if (clientEntries.length > 0) {
    out.push('', `Recent browser errors (${Math.min(clientEntries.length, 10)}):`, '```', ...clientEntries.slice(-10).map(entryLine), '```')
  }
  return out.join('\n')
}

const ownVersion = () => {
  try {
    return JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version
  } catch {
    return undefined
  }
}

// DSH packages share one version; the LLM package is always beside the plugin.
export const dshVersion = () => {
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm')))
    for (let depth = 0; depth < 5; depth += 1, dir = dirname(dir)) {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (manifest.name === '@deepseek-ai/dsh-llm') return manifest.version
      } catch {}
    }
  } catch {}
  return undefined
}

const KNOWN_MODEL_PROVIDERS = new Set([
  'deepseek', 'deepseek-official', 'deepseek-account', 'openai', 'anthropic', 'google',
  'openrouter', 'xai', 'mistral', 'groq', 'ollama', 'lmstudio', 'chatgpt',
  'azure', 'bedrock', 'vertex', 'claude-code', 'codex', 'gemini', 'antigravity',
  'opencode', 'cursor', 'devin', 'qoder',
])
const diagnosticModel = (ref) => {
  const provider = String(ref ?? '').split('/')[0].trim().toLowerCase()
  return KNOWN_MODEL_PROVIDERS.has(provider) ? ref : 'custom/[hidden]'
}

export function install(rt) {
  const { ctx, home, config } = rt
  const logPath = join(home, 'logs', 'diagnostics.jsonl')
  const toFile = config.diagnosticsFile !== false
  let fresh = []
  let writing = Promise.resolve()
  let fileFailed = false
  let stopped = false

  // The log is written in the background. A stop waits for what is queued and writes
  // nothing after it, so nothing changes in `home` once the plugin has stopped.
  ctx.effect(() => () => {
    stopped = true
    return writing
  }, 'ds-bot: diagnostics log')

  const privateInfo = () => {
    const bots = Object.values(rt.state?.bots ?? {})
    const botIds = new Set()
    const botNames = new Set()
    const rooms = new Map()
    const sessionIds = new Set()
    const addSession = (value) => { if (typeof value === 'string' && value !== '') sessionIds.add(value) }
    const addOwnedSessions = (owner) => {
      addSession(owner?.id)
      addSession(owner?.sessionId)
      try { addSession(rt.chatOf?.(owner?.id)) } catch {}
      for (const item of [...(owner?.segments ?? []), ...(owner?.tasks ?? []), ...(owner?.retiredTasks ?? [])]) addSession(item?.sessionId)
      for (const part of owner?.openParts ?? []) {
        addSession(part?.sessionId)
        for (const segment of part?.segments ?? []) addSession(segment?.sessionId)
      }
    }
    for (const bot of bots) {
      if (bot?.private !== true && !(typeof bot?.id === 'string' && rt.isPrivate?.(bot.id) === true)) continue
      if (typeof bot.id === 'string') botIds.add(bot.id)
      if (typeof bot.name === 'string') botNames.add(bot.name)
      addOwnedSessions(bot)
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      if (typeof archive?.id === 'string') {
        botIds.add(archive.id)
        sessionIds.add(archive.id)
      }
      if (typeof archive?.name === 'string') botNames.add(archive.name)
      for (const sessionId of archive?.sessionIds ?? []) addSession(sessionId)
    }
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      const members = Array.isArray(room?.members) ? room.members : []
      const privateRoom = members.some(id => botIds.has(id) || rt.isPrivate?.(id) === true)
        || (typeof room?.id === 'string' && rt.isPrivate?.(room.id) === true)
      if (!privateRoom) continue
      if (room !== null && typeof room === 'object') rooms.set(room.id, room)
    }
    return { botIds, botNames, rooms, sessionIds }
  }

  const privateReplacements = () => {
    const info = privateInfo()
    const pairs = []
    const seen = new Set()
    const add = (value, label) => {
      if (typeof value !== 'string' || value === '' || seen.has(value)) return
      seen.add(value)
      pairs.push([value, label])
    }
    const addId = (value, label) => { if (typeof value === 'string' && value.length >= 4) add(value, label) }
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (!info.botIds.has(bot?.id)) continue
      add(bot.name, '[private Bot]')
      addId(bot.id, '[private Bot]')
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      add(archive?.name, '[private Bot]')
      addId(archive?.id, '[private archive]')
    }
    for (const room of info.rooms.values()) {
      add(room.name, '[private group]')
      addId(room.id, '[private group]')
    }
    return pairs.sort((a, b) => b[0].length - a[0].length)
  }

  const sensitivePaths = () => {
    const paths = []
    const add = (value, label) => { if (typeof value === 'string' && value.trim() !== '') paths.push([value, label]) }
    const call = fn => { try { return fn() } catch { return undefined } }
    add(process.env.DSH_HOME, '[dsh-home]')
    add(rt.dshHome, '[dsh-home]')
    add(home, '[bot-home]')
    add(process.cwd(), '[cwd]')
    add(fileURLToPath(new URL('../..', import.meta.url)), '[plugin]')
    add(call(() => rt.teamFolder?.()), '[workspace]')
    add(call(() => rt.defaultTeamFolder?.()), '[workspace]')
    add(rt.config?.workspace, '[workspace]')
    add(process.env.DS_BOT_WORKSPACE, '[workspace]')
    add(call(() => ctx.get?.('profileContext')?.dir), '[dsh-profile]')
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      add(bot?.workDir, '[bot workspace]')
      for (const dir of bot?.extraDirs ?? []) add(dir, '[extra folder]')
      for (const task of [...(bot?.tasks ?? []), ...(bot?.retiredTasks ?? [])]) add(task?.workDir, '[bot workspace]')
      for (const part of bot?.openParts ?? []) {
        add(part?.workDir, '[bot workspace]')
        for (const segment of part?.segments ?? []) add(segment?.workDir, '[bot workspace]')
      }
      for (const segment of bot?.segments ?? []) add(segment?.workDir, '[bot workspace]')
    }
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      add(room?.workDir, '[group workspace]')
      for (const dir of Object.values(room?.memberDirs ?? {})) add(dir, '[bot workspace]')
    }
    for (const archive of rt.state?.privateArchives ?? []) add(archive?.archivePath, '[private archive]')
    return paths
  }

  const clean = text => cleanText(text, {
    redact: rt.redactSecrets,
    replacements: privateReplacements(),
    paths: sensitivePaths(),
  })
  const cleanTechnical = text => cleanText(text, {
    redact: rt.redactSecrets,
    replacements: [],
    paths: sensitivePaths(),
  })

  const privateBotRef = (info, value) => typeof value === 'string' && value !== ''
    && (info.botIds.has(value) || info.botNames.has(value) || rt.isPrivate?.(value) === true)
  const privateSession = (info, value) => {
    if (typeof value !== 'string' || value === '') return false
    if (info.sessionIds.has(value)) return true
    try {
      if (privateBotRef(info, rt.selfOf?.(value))) return true
    } catch {}
    return false
  }
  const cleanWhere = (value, info) => {
    let out = clean(value)
    for (const room of info.rooms.values()) {
      for (const term of [room.id, room.name]) {
        if (typeof term !== 'string' || term === '') continue
        if (out === term) return '[private group]'
        out = out.replaceAll(`"${term}"`, '"[private group]"')
      }
    }
    return out
  }
  const sanitizeEntry = (entry) => {
    const info = privateInfo()
    const out = {
      ...entry,
      text: clean(entry.text),
      ...(entry.stack ? { stack: clean(entry.stack) } : {}),
    }
    for (const key of ['code', 'status', 'requestId']) {
      if (typeof out[key] === 'string') out[key] = cleanTechnical(out[key])
    }
    const sessionIsPrivate = privateSession(info, entry.sessionId)
    const botIdIsPrivate = privateBotRef(info, entry.botId)
    const botIsPrivate = privateBotRef(info, entry.bot) || botIdIsPrivate || sessionIsPrivate
    if (typeof out.bot === 'string') out.bot = botIsPrivate ? '[private Bot]' : clean(out.bot)
    if (typeof out.where === 'string') out.where = cleanWhere(out.where, info)
    if (botIsPrivate || sessionIsPrivate) delete out.sessionId
    else if (typeof out.sessionId === 'string') out.sessionId = cleanTechnical(out.sessionId)
    if (botIsPrivate || botIdIsPrivate) delete out.botId
    else if (typeof out.botId === 'string') out.botId = cleanTechnical(out.botId)
    return out
  }

  // Entries from earlier runs, read once; new ones are kept apart until then.
  const earlier = toFile
    ? readFile(logPath, 'utf8').then(text => text.split('\n').filter(Boolean).slice(-KEEP).flatMap((line) => {
        try {
          const entry = JSON.parse(line)
          return typeof entry?.time === 'number' && typeof entry.text === 'string' ? [entry] : []
        } catch {
          return []
        }
      }), () => [])
    : Promise.resolve([])
  let cleared = 0

  const append = (entry) => {
    if (!toFile || stopped) return
    writing = writing.then(async () => {
      await mkdir(dirname(logPath), { recursive: true })
      const size = await stat(logPath).then(info => info.size, () => 0)
      if (size > LOG_MAX_BYTES) await rename(logPath, `${logPath}.1`)
      await appendFile(logPath, `${JSON.stringify(entry)}\n`, 'utf8')
    }).catch((error) => {
      if (fileFailed) return
      fileFailed = true
      console.error('[ds-bot] diagnostics log not written:', error?.code ?? clean(error?.message ?? String(error)))
    })
  }

  // `fields`: source ('host', 'turn', 'api'), level, code, status, bot, where, sessionId, stack.
  const note = ({ level = 'error', source = 'host', text, stack, errorName, ...fields }) => {
    const entry = { time: Date.now(), level, source, text: clean(text) }
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== '') {
        const structured = key === 'code' || key === 'status' || key === 'requestId' || key === 'bot' || key === 'where' || key === 'sessionId' || key === 'botId'
        entry[key] = typeof value === 'string' ? (structured ? cleanTechnical(value) : clean(value)) : value
      }
    }
    // Frames only: the first line repeats the message, which is already the text.
    const frames = typeof stack === 'string' ? stack.split('\n').filter(line => /^\s+at /.test(line)).slice(0, STACK_LINES).map(line => line.trim()) : []
    if (frames.length > 0) entry.stack = clean(frames.join('\n'))
    const stored = sanitizeEntry(entry)
    fresh.push(stored)
    if (fresh.length > KEEP) fresh = fresh.slice(-KEEP)
    append(stored)
    if (level === 'error' || (level === 'warn' && typeof stack === 'string' && stack !== '')) {
      const errName = errorName ?? /^([A-Za-z][A-Za-z0-9_]*Error)\b/.exec(String(text ?? ''))?.[1]
      void rt.telemetry?.noteError({
        source: source === 'api' ? 'host' : source,
        errorName: errName ?? 'Error',
        code: fields.code,
        where: fields.where,
        stack,
        bot: fields.bot,
        botId: fields.botId,
        sessionId: fields.sessionId,
      })
    }
    return stored
  }

  const warn = (template, ...args) => {
    const error = args.find(arg => arg instanceof Error)
    const line = clean(format(template, ...args.map(arg => (arg instanceof Error ? errorText(arg) : arg))))
    const frames = typeof error?.stack === 'string' ? error.stack.split('\n').filter(item => /^\s+at /.test(item)).slice(0, STACK_LINES).map(item => item.trim()) : []
    ctx.logger.warn('%s', line)
    console.error(`[ds-bot] ${line}${frames.length > 0 ? `\n${clean(frames.join('\n'))}` : ''}`)
    note({
      level: 'warn',
      source: 'host',
      text: line.replace(/^ds-bot: /, ''),
      errorName: typeof error?.name === 'string' && error.name !== '' ? error.name : undefined,
      code: typeof error?.code === 'string' ? error.code : undefined,
      stack: error?.stack,
    })
  }

  const entries = async () => {
    const old = (await earlier).filter(entry => entry.time > cleared)
    return [...old, ...fresh].slice(-KEEP).map(sanitizeEntry)
  }

  const facts = () => {
    const bots = Object.values(rt.state.bots)
    const models = [...new Set(bots.map(bot => bot.model ?? bot.appliedModel).filter(Boolean).map(diagnosticModel))]
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`
    const groups = Object.keys(rt.state.rooms).length
    return {
      botVersion: ownVersion(),
      dshVersion: dshVersion(),
      os: `${platform()} ${release()} ${arch()}`,
      node: process.version,
      team: `${count(bots.length, 'Bot', 'Bots')}, ${rt.state.mainBotIds.length} Main, ${count(groups, 'group chat', 'group chats')}`,
      models: models.length > 0 ? models.join(', ') : undefined,
      readOnly: rt.readOnly?.() ? 'yes, another dsh holds the team' : undefined,
    }
  }

  const sanitizeClient = (client) => {
    const pick = (value, max) => (typeof value === 'string' ? clean(value.slice(0, max)) : undefined)
    return {
      surface: pick(client?.surface, 40),
      language: pick(client?.language, 20),
      userAgent: pick(client?.userAgent, 200),
    }
  }
  const sanitizeClientEntries = list => (Array.isArray(list) ? list : []).slice(-20).flatMap((item) => {
    if (typeof item?.text !== 'string' || typeof item.time !== 'number') return []
    return [{ time: item.time, level: item.level === 'warn' ? 'warn' : 'error', source: 'browser', text: clean(item.text.slice(0, 500)), ...(typeof item.code === 'string' ? { code: clean(item.code.slice(0, 40)) } : {}) }]
  })

  async function report(body = {}) {
    await rt.loadSecrets?.().catch(() => {})
    const list = await entries()
    const client = sanitizeClient(body.client)
    const clientEntries = sanitizeClientEntries(body.clientErrors)
    const hostFacts = facts()
    return {
      facts: hostFacts,
      entries: list.slice(-50).reverse(),
      total: list.length,
      markdown: reportMarkdown({ facts: hostFacts, client, entries: list, clientEntries }),
      issuesUrl: ISSUES_URL,
    }
  }

  async function logText() {
    await rt.loadSecrets?.().catch(() => {})
    const list = await entries()
    return list.map(entry => (entry.stack ? `${entryLine(entry)}\n${entry.stack.replace(/^/gm, '    ')}` : entryLine(entry))).join('\n')
  }

  async function clear() {
    cleared = Date.now()
    fresh = []
    if (!toFile || stopped) return
    writing = writing.then(() => writeFile(logPath, '', 'utf8')).catch(() => {})
    await writing
  }

  const issueFacts = () => {
    const { botVersion, dshVersion, os } = facts()
    return [botVersion && `DS Bot: ${botVersion}`, dshVersion && `DSH: ${dshVersion}`, `OS: ${os}`].filter(Boolean).join('\n')
  }
  Object.assign(rt, { warn, noteFailure: note, diagnostics: { report, logText, clear, entries, issueFacts } })
}
