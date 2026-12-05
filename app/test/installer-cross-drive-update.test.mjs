import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LEGACY_PRODUCT_NAME } from '../src/legacy.mjs'

const installerNsh = readFileSync(new URL('../build/installer.nsh', import.meta.url), 'utf8')
const templateDir = new URL('../node_modules/app-builder-lib/templates/nsis/', import.meta.url)
const uninstallerTemplate = readFileSync(new URL('uninstaller.nsh', templateDir), 'utf8')
const installUtilTemplate = readFileSync(new URL('include/installUtil.nsh', templateDir), 'utf8')
const installerNsiTemplate = readFileSync(new URL('installer.nsi', templateDir), 'utf8')
const multiUserTemplate = readFileSync(new URL('multiUser.nsh', templateDir), 'utf8')

const DEFAULT_DEFINES = {
  APP_EXECUTABLE_FILENAME: 'DS Bot.exe',
  UNINSTALL_FILENAME: 'Uninstall DS Bot.exe',
  INSTALL_REGISTRY_KEY: 'Software\\32c46dfc-ed78-5d41-85a4-a3c7f083f2e0',
  LANG_ENGLISH: '1033',
  LANG_SIMPCHINESE: '2052',
}

/**
 * Preprocess NSIS `!define`, `!macro`/`!macroend`, `!insertmacro`, `!ifdef`/`!ifndef`/`!else`/`!endif`
 * faithfully for a given set of compile-time defines so tests inspect and execute the exact
 * Pass 1 (`BUILD_UNINSTALLER`) and Pass 2 (installer) expansions from `app/build/installer.nsh`.
 */
function preprocessNsis(source, extraDefines = {}) {
  const defines = { ...DEFAULT_DEFINES, ...extraDefines }
  const macros = new Map()
  const rawLines = source.split(/\r?\n/u)

  // First pass: collect top-level !define and !macro definitions.
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim()
    const defMatch = /^!define\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/u.exec(trimmed)
    if (defMatch) {
      defines[defMatch[1]] = stripQuotes(defMatch[2].trim())
      continue
    }
    const macroMatch = /^!macro\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/u.exec(trimmed)
    if (macroMatch) {
      const name = macroMatch[1]
      const params = macroMatch[2] ? macroMatch[2].trim().split(/\s+/u) : []
      const body = []
      i += 1
      while (i < rawLines.length && rawLines[i].trim() !== '!macroend') {
        body.push(rawLines[i])
        i += 1
      }
      assert.equal(rawLines[i]?.trim(), '!macroend', `unterminated !macro ${name}`)
      macros.set(name, { params, body })
    }
  }

  function expandLines(lines, localDefs = {}) {
    const out = []
    const condStack = []
    const isActive = () => condStack.every(frame => frame.active)

    for (const raw of lines) {
      const trimmed = raw.trim()
      if (trimmed === '' || trimmed.startsWith(';') || trimmed.startsWith('#')) continue

      const ifdefMatch = /^!ifdef\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(trimmed)
      if (ifdefMatch) {
        const cond = Object.hasOwn(defines, ifdefMatch[1]) || Object.hasOwn(localDefs, ifdefMatch[1])
        condStack.push({ parent: isActive(), taken: cond, active: isActive() && cond })
        continue
      }
      const ifndefMatch = /^!ifndef\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(trimmed)
      if (ifndefMatch) {
        const cond = !(Object.hasOwn(defines, ifndefMatch[1]) || Object.hasOwn(localDefs, ifndefMatch[1]))
        condStack.push({ parent: isActive(), taken: cond, active: isActive() && cond })
        continue
      }
      if (trimmed === '!else') {
        assert.ok(condStack.length > 0, 'unexpected !else')
        const top = condStack[condStack.length - 1]
        top.active = top.parent && !top.taken
        top.taken = true
        continue
      }
      if (trimmed === '!endif') {
        assert.ok(condStack.length > 0, 'unexpected !endif')
        condStack.pop()
        continue
      }
      if (!isActive()) continue

      const insertMatch = /^!insertmacro\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/u.exec(trimmed)
      if (insertMatch) {
        const macroName = insertMatch[1]
        const spec = macros.get(macroName)
        assert.ok(spec, `unknown macro ${macroName}`)
        const argTokens = insertMatch[2] ? tokenizeNsis(substituteDefines(insertMatch[2], { ...defines, ...localDefs })) : []
        const callDefs = { ...localDefs }
        spec.params.forEach((p, idx) => { callDefs[p] = argTokens[idx] ?? '' })
        out.push(...expandLines(spec.body, callDefs))
        continue
      }

      out.push(substituteDefines(trimmed, { ...defines, ...localDefs }))
    }

    assert.equal(condStack.length, 0, 'unclosed !ifdef/!ifndef block')
    return out
  }

  return { defines, macros, expandMacro: (name, args = []) => {
    const spec = macros.get(name)
    assert.ok(spec, `missing macro ${name}`)
    const callDefs = {}
    spec.params.forEach((p, idx) => { callDefs[p] = args[idx] ?? '' })
    return expandLines(spec.body, callDefs)
  } }
}

function substituteDefines(line, defs) {
  let prev
  let cur = line
  for (let pass = 0; pass < 6 && cur !== prev; pass += 1) {
    prev = cur
    cur = cur.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (full, key) => (Object.hasOwn(defs, key) ? defs[key] : full))
  }
  return cur
}

function stripQuotes(token) {
  if (token.length >= 2) {
    const first = token[0]
    const last = token[token.length - 1]
    if ((first === '"' && last === '"') || (first === '`' && last === '`') || (first === "'" && last === "'")) {
      return token.slice(1, -1)
    }
  }
  return token
}

function tokenizeNsis(line) {
  const tokens = []
  let i = 0
  while (i < line.length) {
    while (i < line.length && /\s/u.test(line[i])) i += 1
    if (i >= line.length) break
    const ch = line[i]
    if (ch === ';' || ch === '#') break
    if (ch === '"' || ch === '`' || ch === "'") {
      const quote = ch
      i += 1
      let buf = ''
      while (i < line.length && line[i] !== quote) {
        buf += line[i]
        i += 1
      }
      i += 1
      tokens.push(buf)
    } else {
      let buf = ''
      while (i < line.length && !/\s/u.test(line[i])) {
        buf += line[i]
        i += 1
      }
      tokens.push(buf)
    }
  }
  return tokens
}

function extractFunctions(lines) {
  const functions = new Map()
  const topLevel = []
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^Function\s+(?:"([^"]+)"|(\S+))$/u.exec(lines[i])
    if (m) {
      const name = m[1] ?? m[2]
      const body = []
      i += 1
      while (i < lines.length && lines[i] !== 'FunctionEnd') {
        assert.ok(!/^Function\s+/u.test(lines[i]), `nested Function inside ${name}`)
        body.push(lines[i])
        i += 1
      }
      assert.equal(lines[i], 'FunctionEnd', `unterminated Function ${name}`)
      functions.set(name, body)
    } else {
      topLevel.push(lines[i])
    }
  }
  return { functions, topLevel }
}

/**
 * Minimal faithful NSIS VM implementing the exact instructions used in `app/build/installer.nsh`
 * against a simulated Windows filesystem with cross-device Rename errors and locked-file tracking.
 */
function createNsisVm({ buildUninstaller = false, files = [], dirs = [], locked = [], contents = {}, registry = {}, vars = {}, flags = {}, strictWildcard = false } = {}) {
  const prep = preprocessNsis(installerNsh, buildUninstaller ? { BUILD_UNINSTALLER: '' } : {})
  const headerLines = prep.expandMacro('customHeader')
  const { functions } = extractFunctions(headerLines)

  const normPath = (p) => String(p).replace(/\//gu, '\\').replace(/\\+$/u, '')
  const keyOf = (p) => normPath(p).toLowerCase()
  const driveOf = (p) => {
    const m = /^([A-Za-z]:)(?:$|\\|\/)/u.exec(p)
    return m ? m[1].toUpperCase() : p.startsWith('\\\\') ? `UNC:${p.slice(2).split(/[\\/]/u).slice(0, 2).join('\\').toLowerCase()}` : ''
  }

  const fileSet = new Map() // lowerKey -> originalPath
  const dirSet = new Map()  // lowerKey -> originalPath
  const lockedSet = new Set(locked.map(keyOf))
  const contentMap = new Map() // lowerKey -> string
  for (const [k, v] of Object.entries(contents)) contentMap.set(keyOf(k), v)

  const ensureParentDirs = (p) => {
    const n = normPath(p)
    const parts = n.split('\\')
    let cur = n.startsWith('\\\\') ? `\\\\${parts[2]}\\${parts[3]}` : parts[0]
    const start = n.startsWith('\\\\') ? 4 : 1
    for (let i = start; i < parts.length; i += 1) {
      cur = `${cur}\\${parts[i]}`
      dirSet.set(keyOf(cur), cur)
    }
  }
  for (const d of dirs) ensureParentDirs(d)
  for (const f of files) {
    const n = normPath(f)
    const idx = n.lastIndexOf('\\')
    if (idx > 2) ensureParentDirs(n.slice(0, idx))
    fileSet.set(keyOf(n), n)
  }

  const regStore = new Map()
  for (const [k, v] of Object.entries(registry)) regStore.set(k.toLowerCase(), v)

  const state = {
    vars: {
      INSTDIR: '',
      PLUGINSDIR: 'C:\\Users\\alice\\AppData\\Local\\Temp\\nsA1.tmp',
      TEMP: 'C:\\Users\\alice\\AppData\\Local\\Temp',
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      OUTDIR: '',
      R0: '', R1: '', R2: '', R3: '', R4: '', R5: '', R6: '', R7: '', R8: '', R9: '',
      0: '', 1: '', 2: '', 3: '', 4: '', 5: '', 6: '', 7: '', 8: '', 9: '',
      dsbMoveSrc: '', dsbMoveDst: '', dsbMoveMode: '',
      ...vars,
    },
    flags: { Silent: false, isUpdated: false, ...flags },
    errors: Boolean(flags.Errors),
    stack: [],
    handles: new Map(),
    nextHandle: 1,
    aborted: null,
    quit: false,
    errorLevel: 0,
    logs: [],
    messages: [],
    calls: [],
    crossDeviceRenameAttempts: [],
    rmDirTargets: [],
  }

  const expandVars = (text) => String(text)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*|[0-9])/gu, (_, name) => (Object.hasOwn(state.vars, name) ? state.vars[name] : ''))
    .replace(/\$\(([^)]+)\)/gu, (_, name) => `[${name}]`)

  const varName = (token) => {
    assert.ok(token.startsWith('$'), `expected variable token, got ${token}`)
    return token.slice(1)
  }

  const hasEntry = (rawPath) => {
    if (rawPath.endsWith('\\*.*')) {
      const base = keyOf(rawPath.slice(0, -4))
      if (!dirSet.has(base)) return false
      if (!strictWildcard) return true
      const prefix = `${base}\\`
      return [...fileSet.keys(), ...dirSet.keys()].some(k => k.startsWith(prefix))
    }
    const k = keyOf(rawPath)
    return fileSet.has(k) || dirSet.has(k)
  }

  const listChildren = (dirPath) => {
    const base = keyOf(dirPath)
    if (!dirSet.has(base)) return []
    const prefix = `${base}\\`
    const names = new Map()
    for (const [k, orig] of [...dirSet.entries(), ...fileSet.entries()]) {
      if (!k.startsWith(prefix)) continue
      const rest = orig.slice(prefix.length)
      const seg = rest.split('\\')[0]
      if (seg && !names.has(seg.toLowerCase())) names.set(seg.toLowerCase(), seg)
    }
    return ['.', '..', ...[...names.values()].sort()]
  }

  // Built-in upstream uninstaller helpers when running Pass 1 tests.
  function runUpstreamAtomicRMDir() {
    state.calls.push('un.atomicRMDir')
    const rel = state.stack.pop()
    const baseDir = normPath(`${state.vars.INSTDIR}${rel}`)
    const dstBase = normPath(`${state.vars.PLUGINSDIR}\\old-install${rel}`)
    for (const entry of listChildren(baseDir)) {
      if (entry === '.' || entry === '..') continue
      const src = `${baseDir}\\${entry}`
      const dst = `${dstBase}\\${entry}`
      if (dirSet.has(keyOf(src))) {
        dirSet.set(keyOf(dst), dst)
        state.stack.push(`${rel}\\${entry}`)
        runUpstreamAtomicRMDir()
        const sub = state.stack.pop()
        if (sub !== '0') {
          state.stack.push(sub)
          return
        }
      } else {
        if (driveOf(src) !== driveOf(dst)) {
          state.crossDeviceRenameAttempts.push({ src, dst })
          state.stack.push(src)
          return
        }
        if (lockedSet.has(keyOf(src))) {
          state.stack.push(src)
          return
        }
        fileSet.delete(keyOf(src))
        fileSet.set(keyOf(dst), dst)
      }
    }
    state.stack.push('0')
  }

  function runUpstreamRestoreFiles() {
    state.calls.push('un.restoreFiles')
    const rel = state.stack.pop()
    const srcBase = normPath(`${state.vars.PLUGINSDIR}\\old-install${rel}`)
    const dstBase = normPath(`${state.vars.INSTDIR}${rel}`)
    for (const entry of listChildren(srcBase)) {
      if (entry === '.' || entry === '..') continue
      const src = `${srcBase}\\${entry}`
      const dst = `${dstBase}\\${entry}`
      if (dirSet.has(keyOf(src))) {
        dirSet.set(keyOf(dst), dst)
        state.stack.push(`${rel}\\${entry}`)
        runUpstreamRestoreFiles()
        state.stack.pop()
      } else {
        fileSet.delete(keyOf(src))
        fileSet.set(keyOf(dst), dst)
      }
    }
    state.stack.push('0')
  }

  function evalCond(exprTokens) {
    if (exprTokens[0] === '${Errors}') return state.errors
    if (exprTokens[0] === '${Silent}') return Boolean(state.flags.Silent)
    if (exprTokens[0] === '${isUpdated}') return Boolean(state.flags.isUpdated)
    if (exprTokens[0] === '${FileExists}') return hasEntry(expandVars(exprTokens[1]))
    assert.equal(exprTokens.length, 3, `unsupported condition: ${exprTokens.join(' ')}`)
    const left = expandVars(exprTokens[0])
    const op = exprTokens[1]
    const right = expandVars(exprTokens[2])
    if (op === '==') return left.toLowerCase() === right.toLowerCase()
    if (op === '!=') return left.toLowerCase() !== right.toLowerCase()
    if (op === '>') return Number(left) > Number(right)
    if (op === '>=') return Number(left) >= Number(right)
    if (op === '<') return Number(left) < Number(right)
    throw new Error(`unsupported operator ${op}`)
  }

  function compileBlock(lines) {
    // Parse structured ${If}/${ElseIf}/${Else}/${EndIf} and ${Do}/${Loop} into jump targets.
    const ops = []
    const labels = new Map()
    const ifStack = []
    const loopStack = []

    const emit = (op) => { ops.push(op); return ops.length - 1 }
    const addLabel = (name) => { labels.set(name, ops.length) }

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      if (/^[A-Za-z_][A-Za-z0-9_]*:$/u.test(line)) {
        addLabel(line.slice(0, -1))
        continue
      }
      const tokens = tokenizeNsis(line)
      if (tokens.length === 0) continue
      const cmd = tokens[0]

      if (cmd === '${If}' || cmd === '${IfNot}') {
        const clauses = [{ kind: cmd === '${IfNot}' ? 'not' : 'pos', expr: tokens.slice(1) }]
        while (i + 1 < lines.length) {
          const nextTokens = tokenizeNsis(lines[i + 1])
          if (['${AndIf}', '${AndIfNot}', '${OrIf}', '${OrIfNot}'].includes(nextTokens[0])) {
            clauses.push({ op: nextTokens[0], expr: nextTokens.slice(1) })
            i += 1
          } else {
            break
          }
        }
        const jumpIdx = emit({ type: 'jumpIfFalse', clauses, target: -1 })
        ifStack.push({ pendingFalse: jumpIdx, endJumps: [] })
      } else if (cmd === '${ElseIf}') {
        const frame = ifStack[ifStack.length - 1]
        frame.endJumps.push(emit({ type: 'jump', target: -1 }))
        ops[frame.pendingFalse].target = ops.length
        const clauses = [{ kind: 'pos', expr: tokens.slice(1) }]
        while (i + 1 < lines.length) {
          const nextTokens = tokenizeNsis(lines[i + 1])
          if (['${AndIf}', '${AndIfNot}', '${OrIf}', '${OrIfNot}'].includes(nextTokens[0])) {
            clauses.push({ op: nextTokens[0], expr: nextTokens.slice(1) })
            i += 1
          } else {
            break
          }
        }
        frame.pendingFalse = emit({ type: 'jumpIfFalse', clauses, target: -1 })
      } else if (cmd === '${Else}') {
        const frame = ifStack[ifStack.length - 1]
        frame.endJumps.push(emit({ type: 'jump', target: -1 }))
        ops[frame.pendingFalse].target = ops.length
        frame.pendingFalse = null
      } else if (cmd === '${EndIf}') {
        const frame = ifStack.pop()
        if (frame.pendingFalse !== null) ops[frame.pendingFalse].target = ops.length
        for (const j of frame.endJumps) ops[j].target = ops.length
      } else if (cmd === '${Do}') {
        loopStack.push({ start: ops.length, exitJumps: [] })
      } else if (cmd === '${ExitDo}') {
        loopStack[loopStack.length - 1].exitJumps.push(emit({ type: 'jump', target: -1 }))
      } else if (cmd === '${Loop}') {
        const loop = loopStack.pop()
        emit({ type: 'jump', target: loop.start })
        for (const j of loop.exitJumps) ops[j].target = ops.length
      } else {
        emit({ type: 'instr', cmd, args: tokens.slice(1) })
      }
    }

    assert.equal(ifStack.length, 0, 'unclosed ${If}')
    assert.equal(loopStack.length, 0, 'unclosed ${Do}')
    return { ops, labels }
  }

  function evalClauses(clauses) {
    let acc = evalCond(clauses[0].expr)
    if (clauses[0].kind === 'not') acc = !acc
    for (let i = 1; i < clauses.length; i += 1) {
      const c = clauses[i]
      if (c.op === '${AndIf}') acc = acc && evalCond(c.expr)
      else if (c.op === '${AndIfNot}') acc = acc && !evalCond(c.expr)
      else if (c.op === '${OrIf}') acc = acc || evalCond(c.expr)
      else if (c.op === '${OrIfNot}') acc = acc || !evalCond(c.expr)
      else throw new Error(`unexpected clause ${c.op}`)
    }
    return acc
  }

  function execute(lines) {
    const { ops, labels } = compileBlock(lines)
    let pc = 0
    let steps = 0
    while (pc < ops.length) {
      steps += 1
      assert.ok(steps < 50000, 'NSIS VM exceeded step limit (possible infinite loop)')
      const op = ops[pc]
      if (op.type === 'jump') {
        pc = op.target
        continue
      }
      if (op.type === 'jumpIfFalse') {
        pc = evalClauses(op.clauses) ? pc + 1 : op.target
        continue
      }

      const { cmd, args } = op
      switch (cmd) {
        case 'Push':
          state.stack.push(expandVars(args[0]))
          break
        case 'Pop':
          assert.ok(state.stack.length > 0, `Pop on empty stack at ${cmd} ${args.join(' ')}`)
          state.vars[varName(args[0])] = state.stack.pop()
          break
        case 'Exch': {
          assert.ok(state.stack.length > 0, `Exch on empty stack`)
          const name = varName(args[0])
          const top = state.stack[state.stack.length - 1]
          state.stack[state.stack.length - 1] = state.vars[name]
          state.vars[name] = top
          break
        }
        case 'StrCpy': {
          const dst = varName(args[0])
          const src = expandVars(args[1])
          const maxLenRaw = args[2] !== undefined && args[2] !== '' ? Number(expandVars(args[2])) : null
          const offsetRaw = args[3] !== undefined && args[3] !== '' ? Number(expandVars(args[3])) : 0
          let start = offsetRaw < 0 ? Math.max(0, src.length + offsetRaw) : Math.min(src.length, offsetRaw)
          let slice = src.slice(start)
          if (maxLenRaw !== null) {
            if (maxLenRaw < 0) slice = slice.slice(0, Math.max(0, slice.length + maxLenRaw))
            else slice = slice.slice(0, maxLenRaw)
          }
          state.vars[dst] = slice
          break
        }
        case 'StrLen':
          state.vars[varName(args[0])] = String(expandVars(args[1]).length)
          break
        case 'IntOp': {
          const dst = varName(args[0])
          const a = Number(expandVars(args[1]))
          const opSym = args[2]
          const b = Number(expandVars(args[3]))
          if (opSym === '+') state.vars[dst] = String(a + b)
          else if (opSym === '-') state.vars[dst] = String(a - b)
          else throw new Error(`unsupported IntOp ${opSym}`)
          break
        }
        case 'StrCmp': {
          const eq = expandVars(args[0]).toLowerCase() === expandVars(args[1]).toLowerCase()
          const target = eq ? args[2] : (args[3] ?? '0')
          if (target !== '0') {
            assert.ok(labels.has(target), `unknown label ${target}`)
            pc = labels.get(target)
            continue
          }
          break
        }
        case 'Goto': {
          assert.ok(labels.has(args[0]), `unknown label ${args[0]}`)
          pc = labels.get(args[0])
          continue
        }
        case 'ClearErrors':
          state.errors = false
          break
        case 'InitPluginsDir':
          ensureParentDirs(state.vars.PLUGINSDIR)
          break
        case 'SetOutPath': {
          const p = expandVars(args[0])
          state.vars.OUTDIR = p
          ensureParentDirs(p)
          break
        }
        case 'DetailPrint':
          state.logs.push(expandVars(args[0]))
          break
        case 'MessageBox':
          state.messages.push(args.map(expandVars).join(' '))
          break
        case 'SetErrorLevel':
          state.errorLevel = Number(expandVars(args[0]))
          break
        case 'Abort':
          state.aborted = expandVars(args[0] ?? '')
          state.errorLevel = 2
          return
        case 'Quit':
          state.quit = true
          return
        case 'Return':
          return
        case 'ReadRegStr': {
          const dst = varName(args[0])
          const root = args[1] === 'SHELL_CONTEXT' ? 'HKCU' : args[1]
          const lookup = `${root}\\${expandVars(args[2])}\\${expandVars(args[3])}`.toLowerCase()
          if (regStore.has(lookup)) {
            state.vars[dst] = regStore.get(lookup)
          } else {
            state.vars[dst] = ''
            state.errors = true
          }
          break
        }
        case 'IfFileExists': {
          const exists = hasEntry(expandVars(args[0]))
          const target = exists ? args[1] : (args[2] ?? '0')
          if (target !== '0') {
            assert.ok(labels.has(target), `unknown label ${target}`)
            pc = labels.get(target)
            continue
          }
          break
        }
        case 'FindFirst': {
          const handleVar = varName(args[0])
          const outVar = varName(args[1])
          const pattern = expandVars(args[2])
          assert.ok(pattern.endsWith('\\*.*'), `unsupported FindFirst pattern ${pattern}`)
          const entries = listChildren(pattern.slice(0, -4))
          const id = String(state.nextHandle++)
          state.handles.set(id, { entries, idx: 1 })
          state.vars[handleVar] = id
          state.vars[outVar] = entries[0] ?? ''
          break
        }
        case 'FindNext': {
          const h = state.handles.get(state.vars[varName(args[0])])
          const outVar = varName(args[1])
          if (h && h.idx < h.entries.length) {
            state.vars[outVar] = h.entries[h.idx++]
          } else {
            state.vars[outVar] = ''
          }
          break
        }
        case 'FindClose':
          state.handles.delete(state.vars[varName(args[0])])
          break
        case 'CreateDirectory': {
          const p = normPath(expandVars(args[0]))
          if (fileSet.has(keyOf(p)) || lockedSet.has(keyOf(p))) {
            state.errors = true
          } else {
            ensureParentDirs(p)
          }
          break
        }
        case 'Rename': {
          const src = normPath(expandVars(args[0]))
          const dst = normPath(expandVars(args[1]))
          const sk = keyOf(src)
          const dk = keyOf(dst)
          if (driveOf(src) !== driveOf(dst)) {
            state.crossDeviceRenameAttempts.push({ src, dst })
            state.errors = true
          } else if (!fileSet.has(sk) || lockedSet.has(sk) || fileSet.has(dk)) {
            state.errors = true
          } else {
            fileSet.delete(sk)
            fileSet.set(dk, dst)
            if (contentMap.has(sk)) {
              contentMap.set(dk, contentMap.get(sk))
              contentMap.delete(sk)
            }
          }
          break
        }
        case 'Delete': {
          const p = normPath(expandVars(args[0]))
          const pk = keyOf(p)
          if (lockedSet.has(pk) || !fileSet.has(pk)) {
            state.errors = true
          } else {
            fileSet.delete(pk)
            contentMap.delete(pk)
          }
          break
        }
        case 'RMDir': {
          const recursive = args[0] === '/r'
          const target = normPath(expandVars(recursive ? args[1] : args[0]))
          const tk = keyOf(target)
          state.rmDirTargets.push({ recursive, target })
          if (recursive) {
            const prefix = `${tk}\\`
            let hadLocked = false
            for (const k of fileSet.keys()) {
              if (k.startsWith(prefix)) {
                if (lockedSet.has(k)) hadLocked = true
                else {
                  fileSet.delete(k)
                  contentMap.delete(k)
                }
              }
            }
            if (!hadLocked) {
              for (const k of dirSet.keys()) {
                if (k === tk || k.startsWith(prefix)) dirSet.delete(k)
              }
            } else {
              state.errors = true
            }
          } else {
            const prefix = `${tk}\\`
            const nonEmpty = [...fileSet.keys(), ...dirSet.keys()].some(k => k.startsWith(prefix))
            if (nonEmpty || !dirSet.has(tk)) state.errors = true
            else dirSet.delete(tk)
          }
          break
        }
        case 'Call': {
          const fnName = args[0]
          state.calls.push(fnName)
          if (fnName === 'un.atomicRMDir') {
            runUpstreamAtomicRMDir()
          } else if (fnName === 'un.restoreFiles') {
            runUpstreamRestoreFiles()
          } else {
            const fnBody = functions.get(fnName)
            assert.ok(fnBody, `unknown Function ${fnName}`)
            execute(fnBody)
            if (state.aborted !== null || state.quit) return
          }
          break
        }
        default:
          throw new Error(`unhandled NSIS instruction: ${cmd} ${args.join(' ')}`)
      }
      pc += 1
    }
  }

  return {
    state,
    fileSet,
    dirSet,
    contentMap,
    callFunction(name, ...args) {
      const fnBody = functions.get(name)
      assert.ok(fnBody, `missing function ${name}`)
      const depthBefore = state.stack.length
      for (const a of args) state.stack.push(a)
      execute(fnBody)
      const result = state.stack.pop()
      assert.equal(state.stack.length, depthBefore, `stack imbalance after ${name}`)
      return result
    },
    runMacro(name) {
      const lines = prep.expandMacro(name)
      const depthBefore = state.stack.length
      execute(lines)
      assert.equal(state.stack.length, depthBefore, `stack imbalance after !macro ${name}`)
    },
  }
}

describe('app-builder-lib NSIS template alignment and makensis -WX hygiene', () => {
  test('installed app-builder-lib exposes the exact hooks and include order relied on by installer.nsh', () => {
    assert.match(uninstallerTemplate, /!ifmacrodef customRemoveFiles\r?\n\s*!insertmacro customRemoveFiles/)
    assert.match(uninstallerTemplate, /^Function un\.atomicRMDir\b/m)
    assert.match(uninstallerTemplate, /^Function un\.restoreFiles\b/m)

    assert.match(installUtilTemplate, /Function handleUninstallResult[\s\S]*?!ifmacrodef customUnInstallCheck\r?\n\s*!insertmacro customUnInstallCheck\r?\n\s*Return/)
    assert.match(installUtilTemplate, /Function handleUninstallResult[\s\S]*?!ifmacrodef customUnInstallCheckCurrentUser\r?\n\s*!insertmacro customUnInstallCheckCurrentUser\r?\n\s*Return/)

    // customHeader runs before installUtil.nsh and uninstaller.nsh in installer.nsi.
    const headerIdx = installerNsiTemplate.indexOf('!insertmacro customHeader')
    const installUtilIdx = installerNsiTemplate.indexOf('!include "installUtil.nsh"')
    const uninstallerIdx = installerNsiTemplate.indexOf('!include "uninstaller.nsh"')
    assert.ok(headerIdx > 0 && headerIdx < installUtilIdx && installUtilIdx < uninstallerIdx)

    // Guard against referencing variables declared later in installUtil.nsh / installSection.nsh.
    assert.doesNotMatch(installerNsh, /\$installationDir\b/)
    assert.doesNotMatch(installerNsh, /\$keepShortcuts\b/)

    // multiUser.nsh's GetDParameter captures trailing quotes when /D= contains spaces (e.g. "DS Bot").
    assert.match(multiUserTemplate, /!macro GetDParameter\b/)
  })

  test('Pass 1 (BUILD_UNINSTALLER) and Pass 2 (installer) have zero unused functions/vars and no nested Functions', () => {
    // Pass 1: BUILD_UNINSTALLER
    const pass1 = preprocessNsis(installerNsh, { BUILD_UNINSTALLER: '' })
    const pass1Header = pass1.expandMacro('customHeader')
    const pass1Remove = pass1.expandMacro('customRemoveFiles')
    const { functions: pass1Fns, topLevel: pass1Top } = extractFunctions(pass1Header)

    // No Function definitions allowed inside Section/Function hooks.
    assert.equal(pass1Remove.some(l => /^Function\s+/u.test(l)), false)

    const pass1All = [...pass1Header, ...pass1Remove].join('\n')
    for (const fnName of pass1Fns.keys()) {
      assert.ok(fnName.startsWith('un.'), `Pass 1 function must have un. prefix: ${fnName}`)
      assert.ok(pass1All.includes(`Call "${fnName}"`) || pass1All.includes(`Call ${fnName}`), `Pass 1 function unreferenced: ${fnName}`)
    }
    // Upstream un.atomicRMDir and un.restoreFiles must remain referenced to avoid makensis -WX warning 6010.
    assert.ok(pass1All.includes('Call un.atomicRMDir'))
    assert.ok(pass1All.includes('Call un.restoreFiles'))

    for (const line of pass1Top) {
      const m = /^Var\s+\/GLOBAL\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(line)
      if (m) assert.ok(pass1All.includes(`$${m[1]}`), `Pass 1 global var unreferenced: $${m[1]}`)
    }

    // Pass 2: Installer
    const pass2 = preprocessNsis(installerNsh, {})
    const pass2Header = pass2.expandMacro('customHeader')
    const pass2Check = pass2.expandMacro('customUnInstallCheck')
    const pass2CheckUser = pass2.expandMacro('customUnInstallCheckCurrentUser')
    const { functions: pass2Fns, topLevel: pass2Top } = extractFunctions(pass2Header)

    assert.equal(pass2Check.some(l => /^Function\s+/u.test(l)), false)
    assert.equal(pass2CheckUser.some(l => /^Function\s+/u.test(l)), false)

    const pass2All = [...pass2Header, ...pass2Check, ...pass2CheckUser].join('\n')
    for (const fnName of pass2Fns.keys()) {
      assert.ok(!fnName.startsWith('un.'), `Pass 2 must not define un.* function: ${fnName}`)
      assert.ok(pass2All.includes(`Call "${fnName}"`) || pass2All.includes(`Call ${fnName}`), `Pass 2 function unreferenced: ${fnName}`)
    }
    for (const line of pass2Top) {
      const m = /^Var\s+\/GLOBAL\s+([A-Za-z_][A-Za-z0-9_]*)$/u.exec(line)
      if (m) assert.ok(pass2All.includes(`$${m[1]}`), `Pass 2 global var unreferenced: $${m[1]}`)
    }
  })

  test('makensis -WX compiles both BUILD_UNINSTALLER and installer passes when makensis is installed', (t) => {
    try {
      execFileSync('makensis', ['-VERSION'], { stdio: 'ignore' })
    } catch {
      t.skip('makensis not installed in this environment')
      return
    }
    const workDir = mkdtempSync(join(tmpdir(), 'dsb-nsis-check-'))
    const includePath = fileURLToPath(new URL('../build/installer.nsh', import.meta.url))
    try {
      const pass1Nsi = join(workDir, 'pass1.nsi')
      writeFileSync(pass1Nsi, [
        'Name "DS Bot Test"',
        `OutFile "${join(workDir, 'uninst-gen.exe')}"`,
        '!include "LogicLib.nsh"',
        '!define APP_EXECUTABLE_FILENAME "DS Bot.exe"',
        '!define UNINSTALL_FILENAME "Uninstall DS Bot.exe"',
        '!define INSTALL_REGISTRY_KEY "Software\\test-dsbot"',
        '!define isUpdated `"" == ""`',
        '!define BUILD_UNINSTALLER',
        `!include "${includePath}"`,
        '!insertmacro customHeader',
        'Function un.atomicRMDir',
        '  Exch $R0',
        '  StrCpy $R0 "0"',
        '  Exch $R0',
        'FunctionEnd',
        'Function un.restoreFiles',
        '  Exch $R0',
        '  StrCpy $R0 "0"',
        '  Exch $R0',
        'FunctionEnd',
        'Section',
        `  WriteUninstaller "${join(workDir, 'un.exe')}"`,
        'SectionEnd',
        'Section "Uninstall"',
        '  !insertmacro customRemoveFiles',
        'SectionEnd',
      ].join('\n'))
      execFileSync('makensis', ['-WX', '-INPUTCHARSET', 'UTF8', pass1Nsi], { stdio: 'pipe' })

      const pass2Nsi = join(workDir, 'pass2.nsi')
      writeFileSync(pass2Nsi, [
        'Name "DS Bot Test"',
        `OutFile "${join(workDir, 'inst-gen.exe')}"`,
        '!include "LogicLib.nsh"',
        '!define APP_EXECUTABLE_FILENAME "DS Bot.exe"',
        '!define UNINSTALL_FILENAME "Uninstall DS Bot.exe"',
        '!define INSTALL_REGISTRY_KEY "Software\\test-dsbot"',
        '!define isUpdated `"" == ""`',
        'LangString uninstallFailed 0 "Uninstall failed"',
        `!include "${includePath}"`,
        '!insertmacro customHeader',
        'Function .onInit',
        '  !insertmacro customInit',
        'FunctionEnd',
        'Function handleUninstallCheck',
        '  !insertmacro customUnInstallCheck',
        '  !insertmacro customUnInstallCheckCurrentUser',
        'FunctionEnd',
        'Section',
        '  Call handleUninstallCheck',
        '  !insertmacro customInstall',
        'SectionEnd',
      ].join('\n'))
      execFileSync('makensis', ['-WX', '-INPUTCHARSET', 'UTF8', pass2Nsi], { stdio: 'pipe' })
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})

describe('NSIS path-safety and drive helpers', () => {
  test('dsbStripTrailingSlash normalizes trailing slashes', () => {
    const vm = createNsisVm()
    assert.equal(vm.callFunction('dsbStripTrailingSlash', ''), '')
    assert.equal(vm.callFunction('dsbStripTrailingSlash', '\\'), '')
    assert.equal(vm.callFunction('dsbStripTrailingSlash', 'D:\\'), 'D:')
    assert.equal(vm.callFunction('dsbStripTrailingSlash', 'D:\\\\\\'), 'D:')
    assert.equal(vm.callFunction('dsbStripTrailingSlash', 'D:\\Apps\\DS Bot\\'), 'D:\\Apps\\DS Bot')
    assert.equal(vm.callFunction('dsbStripTrailingSlash', 'D:/Apps/DS Bot//'), 'D:/Apps/DS Bot')
    assert.equal(vm.callFunction('dsbStripTrailingSlash', '\\\\server\\share\\'), '\\\\server\\share')
  })

  test('dsbGetDriveLetter extracts canonical uppercase X: only for local drive paths', () => {
    const vm = createNsisVm()
    assert.equal(vm.callFunction('dsbGetDriveLetter', 'D:\\Apps\\DS Bot'), 'D:')
    assert.equal(vm.callFunction('dsbGetDriveLetter', 'd:\\apps\\ds bot'), 'D:')
    assert.equal(vm.callFunction('dsbGetDriveLetter', 'c:/Users/test'), 'C:')
    assert.equal(vm.callFunction('dsbGetDriveLetter', 'E:'), 'E:')
    assert.equal(vm.callFunction('dsbGetDriveLetter', ''), '')
    assert.equal(vm.callFunction('dsbGetDriveLetter', '\\\\server\\share\\DS Bot'), '')
    assert.equal(vm.callFunction('dsbGetDriveLetter', '1:\\bad'), '')
    assert.equal(vm.callFunction('dsbGetDriveLetter', 'D:relative'), '')
    assert.equal(vm.callFunction('dsbGetDriveLetter', ':\\weird'), '')
  })

  test('dsbIsValidNonRootPath rejects roots, relative paths, UNC roots, and dot segments', () => {
    const vm = createNsisVm()
    for (const unsafe of [
      '',
      '\\',
      'C:',
      'C:\\',
      'D:\\\\\\',
      'D:/',
      'D:\\.',
      'D:\\..',
      'D:\\Apps\\..',
      'D:\\Apps\\.',
      'D:\\x\\..\\..',
      'D:\\a\\..\\b',
      'D:/a/../b',
      'D:\\a\\../b',
      'D:/a/..\\b',
      'D:\\a\\.\\b',
      'D:\\.\\.',
      'D:DS Bot',
      'relative\\DS Bot',
      '\\\\server',
      '\\\\server\\share',
      '\\\\server\\share\\',
      '\\\\server\\share\\a\\..\\..',
      '\\\\server\\.\\share',
      '\\\\.\\C:\\DS Bot',
      '\\\\?\\C:\\',
      '\\\\\\a\\b',
    ]) {
      assert.equal(vm.callFunction('dsbIsValidNonRootPath', unsafe), '0', `must reject ${JSON.stringify(unsafe)}`)
    }
    for (const safe of [
      'D:\\DS Bot',
      'D:\\Apps\\DS Bot',
      'D:\\Apps\\DS Bot\\',
      'D:\\Apps\\.dsbot',
      'D:\\Apps\\..hidden',
      'D:\\Apps\\v1..2\\DS Bot',
      'c:\\Users\\alice\\AppData\\Local\\Programs\\DS Bot',
      '\\\\fileserver\\apps\\DS Bot',
      '\\\\fileserver\\apps\\team\\DS Bot\\',
    ]) {
      assert.equal(vm.callFunction('dsbIsValidNonRootPath', safe), '1', `must accept ${JSON.stringify(safe)}`)
    }
  })
})

describe('customRemoveFiles (future uninstallers)', () => {
  test('same-drive --updated uses un.atomicRMDir and removes $INSTDIR cleanly', () => {
    const instDir = 'C:\\Users\\alice\\AppData\\Local\\Programs\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir, R0: 'keep0', R1: 'keep1', R2: 'keep2', R3: 'keep3' },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\Uninstall DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
      ],
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.ok(vm.state.calls.includes('un.atomicRMDir'))
    assert.equal(vm.state.crossDeviceRenameAttempts.length, 0)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), false)
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
    assert.equal(vm.state.vars.R0, 'keep0')
    assert.equal(vm.state.vars.R1, 'keep1')
    assert.equal(vm.state.vars.R2, 'keep2')
    assert.equal(vm.state.vars.R3, 'keep3')
  })

  test('same-drive --updated restores files via un.restoreFiles and Aborts on a locked file', () => {
    const instDir = 'C:\\Users\\alice\\AppData\\Local\\Programs\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
      ],
      locked: [`${instDir}\\resources\\app.asar`],
    })
    vm.runMacro('customRemoveFiles')
    assert.notEqual(vm.state.aborted, null)
    assert.ok(vm.state.calls.includes('un.restoreFiles'))
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), true)
  })

  test('cross-drive --updated stages on the same volume without cross-device Rename and removes $INSTDIR', () => {
    const instDir = 'd:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir, PLUGINSDIR: 'C:\\Users\\alice\\AppData\\Local\\Temp\\ns1.tmp' },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\Uninstall DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
        `${instDir}\\resources\\extra\\tool.dll`,
        `${instDir}\\.dsb-old\\stale.tmp`,
      ],
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.equal(vm.state.calls.includes('un.atomicRMDir'), false)
    assert.equal(vm.state.crossDeviceRenameAttempts.length, 0)
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
    assert.equal([...vm.fileSet.keys()].some(k => k.startsWith('d:\\apps\\ds bot\\')), false)
  })

  test('cross-drive --updated restores all moved files and Aborts when a file on D: is locked', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\Uninstall DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
      ],
      locked: [`${instDir}\\resources\\app.asar`],
    })
    vm.runMacro('customRemoveFiles')
    assert.notEqual(vm.state.aborted, null)
    assert.equal(vm.state.crossDeviceRenameAttempts.length, 0)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), true)
    assert.equal(vm.dirSet.has(`${instDir}\\.dsb-old`.toLowerCase()), false)
  })

  test('cross-drive --updated tolerates an in-place locked Uninstall DS Bot.exe', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\Uninstall DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
      ],
      locked: [`${instDir}\\Uninstall DS Bot.exe`],
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), false)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), false)
  })

  test('UNC install directory --updated stages on the UNC volume without cross-device Rename', () => {
    const instDir = '\\\\fileserver\\apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
      ],
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.equal(vm.state.crossDeviceRenameAttempts.length, 0)
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
  })

  test('refuses to RMDir /r on drive roots, empty paths, UNC roots, or non-DS-Bot directories', () => {
    for (const badDir of ['', 'D:\\', 'C:\\', '\\\\server\\share', 'D:\\MyDocs']) {
      const vm = createNsisVm({
        buildUninstaller: true,
        vars: { INSTDIR: badDir },
        flags: { isUpdated: true },
        files: ['D:\\MyDocs\\important.txt', 'D:\\keep.txt'],
      })
      vm.runMacro('customRemoveFiles')
      assert.notEqual(vm.state.aborted, null, `must abort for ${JSON.stringify(badDir)}`)
      assert.equal(vm.state.rmDirTargets.length, 0, `must not call RMDir for ${JSON.stringify(badDir)}`)
      assert.equal(vm.fileSet.has('d:\\mydocs\\important.txt'), true)
      assert.equal(vm.fileSet.has('d:\\keep.txt'), true)
    }
  })

  test('allows clean no-op when a valid install directory was already removed', () => {
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: 'D:\\Apps\\DS Bot' },
      flags: { isUpdated: true },
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.equal(vm.state.rmDirTargets.length, 0)
  })

  test('manual user uninstall (non-updated) removes a validated cross-drive install directly', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: false },
      files: [`${instDir}\\DS Bot.exe`, `${instDir}\\Uninstall DS Bot.exe`],
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
  })

  test('cross-drive --updated clears a pre-existing empty .dsb-old directory (even when wildcard match on empty dir is false)', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    for (const strictWildcard of [false, true]) {
      const vm = createNsisVm({
        buildUninstaller: true,
        strictWildcard,
        vars: { INSTDIR: instDir },
        flags: { isUpdated: true },
        dirs: [`${instDir}\\.dsb-old`],
        files: [
          `${instDir}\\DS Bot.exe`,
          `${instDir}\\resources\\app.asar`,
        ],
      })
      vm.runMacro('customRemoveFiles')
      assert.equal(vm.state.aborted, null, `must succeed with strictWildcard=${strictWildcard}`)
      assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
      assert.equal(vm.dirSet.has(`${instDir}\\.dsb-old`.toLowerCase()), false)
    }
  })

  test('cross-drive --updated clears a pre-existing regular file named .dsb-old', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
        `${instDir}\\.dsb-old`,
      ],
    })
    vm.runMacro('customRemoveFiles')
    assert.equal(vm.state.aborted, null)
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
  })

  test('cross-drive --updated rescues non-empty .dsb-old leftovers without clobbering existing files before aborting on lock', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\resources\\app.asar`,
        `${instDir}\\.dsb-old\\DS Bot.exe`,
        `${instDir}\\.dsb-old\\resources\\extra.dll`,
        `${instDir}\\.dsb-old\\resources\\app.asar`,
      ],
      contents: {
        [`${instDir}\\resources\\app.asar`]: 'live-asar',
        [`${instDir}\\.dsb-old\\DS Bot.exe`]: 'rescued-exe',
        [`${instDir}\\.dsb-old\\resources\\extra.dll`]: 'rescued-dll',
        [`${instDir}\\.dsb-old\\resources\\app.asar`]: 'stale-duplicate',
      },
      locked: [`${instDir}\\resources\\app.asar`],
    })
    vm.runMacro('customRemoveFiles')
    assert.notEqual(vm.state.aborted, null)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\extra.dll`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), true)
    assert.equal(vm.contentMap.get(`${instDir}\\resources\\app.asar`.toLowerCase()), 'live-asar')
    assert.equal(vm.contentMap.get(`${instDir}\\DS Bot.exe`.toLowerCase()), 'rescued-exe')
    assert.equal(vm.contentMap.get(`${instDir}\\resources\\extra.dll`.toLowerCase()), 'rescued-dll')
    assert.equal(vm.dirSet.has(`${instDir}\\.dsb-old`.toLowerCase()), false)
  })

  test('cross-drive --updated aborts safely if a leftover file inside .dsb-old is locked', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      buildUninstaller: true,
      vars: { INSTDIR: instDir },
      flags: { isUpdated: true },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
        `${instDir}\\.dsb-old\\stuck.dll`,
      ],
      locked: [`${instDir}\\.dsb-old\\stuck.dll`],
    })
    vm.runMacro('customRemoveFiles')
    assert.notEqual(vm.state.aborted, null)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\.dsb-old\\stuck.dll`.toLowerCase()), true)
  })
})

describe('customUnInstallCheck / customUnInstallCheckCurrentUser (legacy v0.4.2-0.4.7 uninstaller recovery)', () => {
  const rollbackAsar = 'C:\\Users\\alice\\AppData\\Local\\dsbot-updater\\rollback\\resources\\app.asar'
  const rollbackExe = 'C:\\Users\\alice\\AppData\\Local\\dsbot-updater\\rollback\\DS Bot.exe'
  const rollbackLegacyExe = `C:\\Users\\alice\\AppData\\Local\\dsbot-updater\\rollback\\${LEGACY_PRODUCT_NAME}.exe`
  const regKey = `HKCU\\${DEFAULT_DEFINES.INSTALL_REGISTRY_KEY}\\InstallLocation`

  test('recovers when old uninstaller exits 2 across drives during silent --updated with rollback backup', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      vars: { INSTDIR: instDir, R0: '2', R1: 'preserveR1' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: instDir },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\Uninstall DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
        rollbackAsar,
        rollbackExe,
      ],
    })
    vm.runMacro('customUnInstallCheck')
    assert.equal(vm.state.quit, false)
    assert.equal(vm.state.vars.R0, '0')
    assert.equal(vm.state.vars.R1, 'preserveR1')
    assert.equal(vm.state.errors, false)
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
    assert.equal(vm.fileSet.has(rollbackAsar.toLowerCase()), true)
  })

  test('recovers legacy executable installation on a non-system drive', () => {
    const instDir = `E:\\Tools\\${LEGACY_PRODUCT_NAME}`
    const vm = createNsisVm({
      vars: { INSTDIR: instDir, R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: instDir },
      files: [
        `${instDir}\\${LEGACY_PRODUCT_NAME}.exe`,
        `${instDir}\\resources\\app.asar`,
        rollbackAsar,
        rollbackLegacyExe,
      ],
    })
    vm.runMacro('customUnInstallCheckCurrentUser')
    assert.equal(vm.state.quit, false)
    assert.equal(vm.state.vars.R0, '0')
    assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
  })

  test('does NOT swallow same-drive exit code 2 (including case-insensitive c: vs C:)', () => {
    for (const instDir of [
      'C:\\Users\\alice\\AppData\\Local\\Programs\\DS Bot',
      'c:\\Apps\\DS Bot',
    ]) {
      const vm = createNsisVm({
        vars: { INSTDIR: instDir, R0: '2' },
        flags: { Silent: true, isUpdated: true },
        registry: { [regKey]: instDir },
        files: [
          `${instDir}\\DS Bot.exe`,
          `${instDir}\\resources\\app.asar`,
          rollbackAsar,
          rollbackExe,
        ],
      })
      vm.runMacro('customUnInstallCheck')
      assert.equal(vm.state.quit, true, `must Quit on same-drive failure for ${instDir}`)
      assert.equal(vm.state.errorLevel, 2)
      assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    }
  })

  test('does NOT recover when non-silent, non-updated, exit code != 2, missing rollback, or mismatched registry', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const baseFiles = [
      `${instDir}\\DS Bot.exe`,
      `${instDir}\\resources\\app.asar`,
      rollbackAsar,
      rollbackExe,
    ]
    const cases = [
      { label: 'non-silent', flags: { Silent: false, isUpdated: true }, r0: '2', files: baseFiles, reg: instDir },
      { label: 'non-updated', flags: { Silent: true, isUpdated: false }, r0: '2', files: baseFiles, reg: instDir },
      { label: 'exit code 1', flags: { Silent: true, isUpdated: true }, r0: '1', files: baseFiles, reg: instDir },
      { label: 'missing rollback', flags: { Silent: true, isUpdated: true }, r0: '2', files: baseFiles.slice(0, 2), reg: instDir },
      { label: 'mismatched InstallLocation', flags: { Silent: true, isUpdated: true }, r0: '2', files: baseFiles, reg: 'D:\\Other\\DS Bot' },
      { label: 'missing app.asar marker', flags: { Silent: true, isUpdated: true }, r0: '2', files: [`${instDir}\\DS Bot.exe`, rollbackAsar, rollbackExe], reg: instDir },
      { label: 'missing exe marker', flags: { Silent: true, isUpdated: true }, r0: '2', files: [`${instDir}\\resources\\app.asar`, rollbackAsar, rollbackExe], reg: instDir },
    ]
    for (const c of cases) {
      const vm = createNsisVm({
        vars: { INSTDIR: instDir, R0: c.r0 },
        flags: c.flags,
        registry: { [regKey]: c.reg },
        files: c.files,
      })
      vm.runMacro('customUnInstallCheck')
      assert.equal(vm.state.quit, true, `must Quit for ${c.label}`)
      assert.equal(vm.state.errorLevel, 2, `errorLevel must be 2 for ${c.label}`)
      assert.equal(vm.state.rmDirTargets.length, 0, `must not remove files for ${c.label}`)
    }
  })

  test('does NOT recover on drive root D:\\ even if markers existed there', () => {
    const vm = createNsisVm({
      vars: { INSTDIR: 'D:\\', R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: 'D:\\' },
      files: ['D:\\DS Bot.exe', 'D:\\resources\\app.asar', rollbackAsar, rollbackExe],
    })
    vm.runMacro('customUnInstallCheck')
    assert.equal(vm.state.quit, true)
    assert.equal(vm.state.rmDirTargets.length, 0)
    assert.equal(vm.fileSet.has('d:\\ds bot.exe'), true)
  })

  test('restores files and Quits if a file on D: is genuinely locked during cross-drive recovery', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      vars: { INSTDIR: instDir, R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: instDir },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
        rollbackAsar,
        rollbackExe,
      ],
      locked: [`${instDir}\\resources\\app.asar`],
    })
    vm.runMacro('customUnInstallCheck')
    assert.equal(vm.state.quit, true)
    assert.equal(vm.state.errorLevel, 2)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), true)
    assert.equal(vm.dirSet.has(`${instDir}\\.dsb-old`.toLowerCase()), false)
  })

  test('preserves upstream launch-error and exit-0 semantics', () => {
    const vmErr = createNsisVm({
      vars: { INSTDIR: 'D:\\Apps\\DS Bot', R0: '2' },
      flags: { Errors: true, Silent: true, isUpdated: true },
    })
    vmErr.runMacro('customUnInstallCheck')
    assert.equal(vmErr.state.quit, false)
    assert.ok(vmErr.state.logs.some(l => l.includes('Not able to launch uninstaller!')))

    const vmOk = createNsisVm({
      vars: { INSTDIR: 'D:\\Apps\\DS Bot', R0: '0' },
      flags: { Silent: true, isUpdated: true },
      files: ['D:\\Apps\\DS Bot\\DS Bot.exe'],
    })
    vmOk.runMacro('customUnInstallCheck')
    assert.equal(vmOk.state.quit, false)
    assert.equal(vmOk.fileSet.has('d:\\apps\\ds bot\\ds bot.exe'), true)
  })

  test('recovers cleanly when an empty .dsb-old directory already exists in $INSTDIR', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    for (const strictWildcard of [false, true]) {
      const vm = createNsisVm({
        strictWildcard,
        vars: { INSTDIR: instDir, R0: '2' },
        flags: { Silent: true, isUpdated: true },
        registry: { [regKey]: instDir },
        dirs: [`${instDir}\\.dsb-old`],
        files: [
          `${instDir}\\DS Bot.exe`,
          `${instDir}\\resources\\app.asar`,
          rollbackAsar,
          rollbackExe,
        ],
      })
      vm.runMacro('customUnInstallCheck')
      assert.equal(vm.state.quit, false, `must recover with strictWildcard=${strictWildcard}`)
      assert.equal(vm.state.vars.R0, '0')
      assert.equal(vm.dirSet.has(instDir.toLowerCase()), false)
    }
  })

  test('rescues non-empty .dsb-old leftovers during cross-drive recovery when retry hits a locked file', () => {
    const instDir = 'D:\\Apps\\DS Bot'
    const vm = createNsisVm({
      vars: { INSTDIR: instDir, R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: instDir },
      files: [
        `${instDir}\\DS Bot.exe`,
        `${instDir}\\resources\\app.asar`,
        `${instDir}\\.dsb-old\\resources\\extra.dll`,
        rollbackAsar,
        rollbackExe,
      ],
      locked: [`${instDir}\\resources\\app.asar`],
    })
    vm.runMacro('customUnInstallCheck')
    assert.equal(vm.state.quit, true)
    assert.equal(vm.state.errorLevel, 2)
    assert.equal(vm.fileSet.has(`${instDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\app.asar`.toLowerCase()), true)
    assert.equal(vm.fileSet.has(`${instDir}\\resources\\extra.dll`.toLowerCase()), true)
    assert.equal(vm.dirSet.has(`${instDir}\\.dsb-old`.toLowerCase()), false)
  })

  test('recovers UNC $INSTDIR vs local $PLUGINSDIR (and local $INSTDIR vs UNC $PLUGINSDIR) while rejecting same-UNC or empty $PLUGINSDIR', () => {
    const uncInstDir = '\\\\fileserver\\apps\\DS Bot'
    const vmUncInst = createNsisVm({
      vars: { INSTDIR: uncInstDir, R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: uncInstDir },
      files: [
        `${uncInstDir}\\DS Bot.exe`,
        `${uncInstDir}\\resources\\app.asar`,
        rollbackAsar,
        rollbackExe,
      ],
    })
    vmUncInst.runMacro('customUnInstallCheck')
    assert.equal(vmUncInst.state.quit, false)
    assert.equal(vmUncInst.state.vars.R0, '0')
    assert.equal(vmUncInst.state.crossDeviceRenameAttempts.length, 0)
    assert.equal(vmUncInst.dirSet.has(uncInstDir.toLowerCase()), false)

    // Locked file on UNC share must still restore and Quit.
    const vmUncLocked = createNsisVm({
      vars: { INSTDIR: uncInstDir, R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: uncInstDir },
      files: [
        `${uncInstDir}\\DS Bot.exe`,
        `${uncInstDir}\\resources\\app.asar`,
        rollbackAsar,
        rollbackExe,
      ],
      locked: [`${uncInstDir}\\resources\\app.asar`],
    })
    vmUncLocked.runMacro('customUnInstallCheck')
    assert.equal(vmUncLocked.state.quit, true)
    assert.equal(vmUncLocked.state.errorLevel, 2)
    assert.equal(vmUncLocked.fileSet.has(`${uncInstDir}\\DS Bot.exe`.toLowerCase()), true)
    assert.equal(vmUncLocked.fileSet.has(`${uncInstDir}\\resources\\app.asar`.toLowerCase()), true)

    // Local $INSTDIR vs UNC $PLUGINSDIR is also cross-volume.
    const localInstDir = 'D:\\Apps\\DS Bot'
    const vmUncPlugins = createNsisVm({
      vars: { INSTDIR: localInstDir, PLUGINSDIR: '\\\\nas\\temp\\ns1.tmp', R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: localInstDir },
      files: [
        `${localInstDir}\\DS Bot.exe`,
        `${localInstDir}\\resources\\app.asar`,
        rollbackAsar,
        rollbackExe,
      ],
    })
    vmUncPlugins.runMacro('customUnInstallCheck')
    assert.equal(vmUncPlugins.state.quit, false)
    assert.equal(vmUncPlugins.state.vars.R0, '0')
    assert.equal(vmUncPlugins.dirSet.has(localInstDir.toLowerCase()), false)

    // Empty $PLUGINSDIR or both-UNC must NOT recover.
    for (const badCase of [
      { label: 'empty PLUGINSDIR', instDir: localInstDir, pluginsDir: '' },
      { label: 'both UNC', instDir: uncInstDir, pluginsDir: '\\\\fileserver\\apps\\temp' },
    ]) {
      const vm = createNsisVm({
        vars: { INSTDIR: badCase.instDir, PLUGINSDIR: badCase.pluginsDir, R0: '2' },
        flags: { Silent: true, isUpdated: true },
        registry: { [regKey]: badCase.instDir },
        files: [
          `${badCase.instDir}\\DS Bot.exe`,
          `${badCase.instDir}\\resources\\app.asar`,
          rollbackAsar,
          rollbackExe,
        ],
      })
      vm.runMacro('customUnInstallCheck')
      assert.equal(vm.state.quit, true, `must Quit for ${badCase.label}`)
      assert.equal(vm.state.errorLevel, 2)
      assert.equal(vm.state.rmDirTargets.length, 0)
    }
  })

  test('rejects mid-path traversal during cross-drive recovery', () => {
    const badDir = 'D:\\Apps\\..\\..'
    const vm = createNsisVm({
      vars: { INSTDIR: badDir, R0: '2' },
      flags: { Silent: true, isUpdated: true },
      registry: { [regKey]: badDir },
      files: [`${badDir}\\DS Bot.exe`, `${badDir}\\resources\\app.asar`, rollbackAsar, rollbackExe],
    })
    vm.runMacro('customUnInstallCheck')
    assert.equal(vm.state.quit, true)
    assert.equal(vm.state.rmDirTargets.length, 0)
  })
})
