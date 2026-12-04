// Static AST guard for the host `rt` service-locator contract (docs/plans/2026-12-04-architecture-hardening.md).
//
// Scans `ds-bot/index.js` and `ds-bot/src/host/**/*.js` with acorn to enforce:
//   1. Every `rt.<member>` read has a host provider or is registered as an external/test hook.
//   2. Multi-provider `rt.<member>` overwrites only shrink against `test/rt-contract-baseline.json`.
//   3. No stale entries remain in `externalHooks`.
//
// Usage:
//   node scripts/rt-contract.mjs               prints summary & any contract drift
//   node scripts/rt-contract.mjs --check       exits 1 if any invariant fails
//   node scripts/rt-contract.mjs --write       ratchets baseline down and updates src/host/rt-types.d.ts
//   node scripts/rt-contract.mjs --write-types regenerates src/host/rt-types.d.ts only
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(import.meta.dirname, '..')
export const BASELINE_PATH = join(PLUGIN_ROOT, 'test', 'rt-contract-baseline.json')
export const TYPES_PATH = join(PLUGIN_ROOT, 'src', 'host', 'rt-types.d.ts')

let cachedParsers = null

function findHarnessRoot(pluginDir = PLUGIN_ROOT) {
  const candidates = [
    process.env.DSH_HARNESS,
    join(pluginDir, 'dev', 'harness'),
    join(pluginDir, '..', 'deepseek-harness'),
  ]
  try {
    const common = execFileSync('git', ['-C', pluginDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim()
    candidates.push(join(dirname(common), 'deepseek-harness'))
  } catch {}
  return candidates.find(dir => dir && existsSync(join(dir, 'node_modules', 'acorn', 'package.json')))
}

function loadParsers(pluginDir = PLUGIN_ROOT) {
  if (cachedParsers !== null) return cachedParsers
  const harness = findHarnessRoot(pluginDir)
  if (!harness) {
    throw new Error('rt-contract: could not locate acorn in DSH_HARNESS or dev/harness; run `npm run harness` first')
  }
  const req = createRequire(join(harness, 'package.json'))
  cachedParsers = { acorn: req('acorn'), walk: req('acorn-walk') }
  return cachedParsers
}

function listJsFiles(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

function propKeyName(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null
  if (prop.key?.type === 'Identifier') return prop.key.name
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value
  return null
}

function collectObjectKeys(expr, out) {
  if (!expr) return
  if (expr.type === 'ObjectExpression') {
    for (const prop of expr.properties) {
      if (prop.type === 'Property') {
        const name = propKeyName(prop)
        if (name !== null) out.add(name)
      } else if (prop.type === 'SpreadElement') {
        collectObjectKeys(prop.argument, out)
      }
    }
    return
  }
  if (expr.type === 'ConditionalExpression') {
    collectObjectKeys(expr.consequent, out)
    collectObjectKeys(expr.alternate, out)
    return
  }
  if (expr.type === 'LogicalExpression') {
    collectObjectKeys(expr.left, out)
    collectObjectKeys(expr.right, out)
  }
}

function addSet(map, key, value) {
  let set = map.get(key)
  if (set === undefined) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

/**
 * Extract all `rt.*` provided and consumed member names from one source string.
 * @param {string} relPath - POSIX path relative to `ds-bot/` (e.g. `src/host/store.js`).
 * @param {string} source
 * @param {string} [pluginDir]
 */
export function scanSourceRtUsage(relPath, source, pluginDir = PLUGIN_ROOT) {
  const { acorn, walk } = loadParsers(pluginDir)
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const provided = new Set()
  const consumed = new Set()

  walk.ancestor(ast, {
    VariableDeclarator(node) {
      if (relPath === 'index.js' && node.id?.type === 'Identifier' && node.id.name === 'rt' && node.init?.type === 'ObjectExpression') {
        collectObjectKeys(node.init, provided)
      }
      if (node.id?.type === 'ObjectPattern' && node.init?.type === 'Identifier' && node.init.name === 'rt') {
        for (const prop of node.id.properties) {
          const name = propKeyName(prop)
          if (name !== null) consumed.add(name)
        }
      }
    },
    AssignmentExpression(node) {
      if (
        node.left?.type === 'MemberExpression'
        && !node.left.computed
        && node.left.object?.type === 'Identifier'
        && node.left.object.name === 'rt'
        && node.left.property?.type === 'Identifier'
      ) {
        provided.add(node.left.property.name)
      }
    },
    CallExpression(node) {
      if (node.callee?.type !== 'MemberExpression' || node.callee.object?.name !== 'Object') return
      const method = node.callee.property?.name
      const target = node.arguments[0]
      if (target?.type !== 'Identifier' || target.name !== 'rt') return

      if (method === 'assign') {
        for (const arg of node.arguments.slice(1)) collectObjectKeys(arg, provided)
      } else if (method === 'defineProperty') {
        const keyNode = node.arguments[1]
        if (keyNode?.type === 'Literal' && typeof keyNode.value === 'string') provided.add(keyNode.value)
      } else if (method === 'defineProperties') {
        collectObjectKeys(node.arguments[1], provided)
      }
    },
    MemberExpression(node, ancestors) {
      if (node.computed || node.object?.type !== 'Identifier' || node.object.name !== 'rt' || node.property?.type !== 'Identifier') return
      const parent = ancestors[ancestors.length - 2]
      // Plain `rt.x = ...` is a write; compound assignments (`rt.x += 1`, `rt.x ??= ...`) also read.
      if (parent?.type === 'AssignmentExpression' && parent.left === node && parent.operator === '=') return
      consumed.add(node.property.name)
    },
  })

  return { provided, consumed }
}

function toSortedObject(map) {
  const out = {}
  for (const key of [...map.keys()].sort((a, b) => a.localeCompare(b))) {
    out[key] = [...map.get(key)].sort((a, b) => a.localeCompare(b))
  }
  return out
}

export function scanRtContract(pluginDir = PLUGIN_ROOT) {
  const files = [join(pluginDir, 'index.js'), ...listJsFiles(join(pluginDir, 'src', 'host'))]
    .map(abs => ({ abs, rel: relative(pluginDir, abs).replaceAll('\\', '/') }))
    .sort((a, b) => a.rel.localeCompare(b.rel))

  const providesMap = new Map()
  const consumesMap = new Map()

  for (const { abs, rel } of files) {
    const { provided, consumed } = scanSourceRtUsage(rel, readFileSync(abs, 'utf8'), pluginDir)
    for (const key of provided) addSet(providesMap, key, rel)
    for (const key of consumed) addSet(consumesMap, key, rel)
  }

  const provides = toSortedObject(providesMap)
  const consumes = toSortedObject(consumesMap)
  const overwrites = {}
  for (const [key, owners] of Object.entries(provides)) {
    if (owners.length > 1) overwrites[key] = owners
  }
  const unprovided = {}
  for (const [key, readers] of Object.entries(consumes)) {
    if (!(key in provides)) unprovided[key] = readers
  }

  return { files: files.map(f => f.rel), provides, consumes, overwrites, unprovided }
}

export function readBaseline(baselinePath = BASELINE_PATH) {
  return JSON.parse(readFileSync(baselinePath, 'utf8'))
}

/**
 * Evaluate the live AST scan against the committed baseline.
 * Returns arrays of actionable violation messages per invariant.
 */
export function evaluateRtContract(scan, baseline) {
  const externalHooks = baseline?.externalHooks ?? {}
  const baselineOverwrites = baseline?.overwrites ?? {}

  const danglingReads = []
  for (const [key, readers] of Object.entries(scan.unprovided)) {
    if (!(key in externalHooks)) {
      danglingReads.push(`rt.${key} has no provider in src/host/ (read in: ${readers.join(', ')})`)
    }
  }

  const staleExternalHooks = []
  for (const key of Object.keys(externalHooks).sort((a, b) => a.localeCompare(b))) {
    if (key in scan.provides) {
      staleExternalHooks.push(`rt.${key} is now provided by ${scan.provides[key].join(', ')}; remove it from externalHooks`)
    } else if (!(key in scan.consumes)) {
      staleExternalHooks.push(`rt.${key} is listed in externalHooks but never read in src/host/; remove it`)
    }
  }

  const newOverwrites = []
  const resolvedOverwrites = []
  for (const key of new Set([...Object.keys(scan.overwrites), ...Object.keys(baselineOverwrites)])) {
    const liveOwners = scan.overwrites[key] ?? []
    const allowedOwners = baselineOverwrites[key] ?? []
    if (liveOwners.length === 0) {
      resolvedOverwrites.push(`rt.${key} is no longer overwritten; run \`node scripts/rt-contract.mjs --write\` to tighten baseline`)
      continue
    }
    const extra = liveOwners.filter(owner => !allowedOwners.includes(owner))
    if (allowedOwners.length === 0) {
      newOverwrites.push(`rt.${key} has multiple providers (${liveOwners.join(', ')}); do not add new rt overwrites`)
    } else if (extra.length > 0) {
      newOverwrites.push(`rt.${key} gained new provider(s) (${extra.join(', ')}); allowed baseline: ${allowedOwners.join(', ')}`)
    } else if (liveOwners.length < allowedOwners.length) {
      resolvedOverwrites.push(`rt.${key} reduced providers (${allowedOwners.join(', ')} -> ${liveOwners.join(', ')}); run \`node scripts/rt-contract.mjs --write\``)
    }
  }

  return {
    danglingReads: danglingReads.sort(),
    staleExternalHooks: staleExternalHooks.sort(),
    newOverwrites: newOverwrites.sort(),
    resolvedOverwrites: resolvedOverwrites.sort(),
  }
}

export function loweredBaseline(baseline, scan) {
  const nextOverwrites = {}
  for (const key of Object.keys(baseline.overwrites ?? {}).sort((a, b) => a.localeCompare(b))) {
    const live = scan.overwrites[key]
    if (!live) continue
    const kept = live.filter(owner => (baseline.overwrites[key] ?? []).includes(owner))
    if (kept.length > 1) nextOverwrites[key] = kept
  }
  const nextExternal = {}
  for (const key of Object.keys(baseline.externalHooks ?? {}).sort((a, b) => a.localeCompare(b))) {
    if (!(key in scan.provides) && (key in scan.consumes)) {
      nextExternal[key] = baseline.externalHooks[key]
    }
  }
  return {
    ...baseline,
    overwrites: nextOverwrites,
    externalHooks: nextExternal,
  }
}

export function generateRtTypes(scan, baseline) {
  const externalHooks = baseline?.externalHooks ?? {}
  const lines = [
    '// Generated by `node scripts/rt-contract.mjs --write-types`. Do not hand-edit.',
    '// Canonical ownership map for the host `rt` service-locator surface (#3140).',
    '',
    'export interface HostRuntime {',
  ]
  for (const key of Object.keys(scan.provides).sort((a, b) => a.localeCompare(b))) {
    const owners = scan.provides[key]
    const tag = owners.length > 1 ? `owners (legacy overwrite): ${owners.join(', ')}` : `owner: ${owners[0]}`
    lines.push(`  /** ${tag} */`)
    lines.push(`  ${key}: any`)
  }
  const externalKeys = Object.keys(externalHooks).sort((a, b) => a.localeCompare(b))
  if (externalKeys.length > 0) {
    lines.push('')
    lines.push('  // Documented external / host / test injection seams')
    for (const key of externalKeys) {
      const note = String(externalHooks[key] ?? '').replaceAll('*/', '* /')
      lines.push(`  /** external hook: ${note} */`)
      lines.push(`  ${key}?: any`)
    }
  }
  lines.push('}')
  lines.push('')
  return lines.join('\n')
}

function main() {
  const args = new Set(process.argv.slice(2))
  const scan = scanRtContract()
  const baseline = existsSync(BASELINE_PATH) ? readBaseline() : { overwrites: {}, externalHooks: {} }

  if (args.has('--write')) {
    const next = loweredBaseline(baseline, scan)
    writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`)
    writeFileSync(TYPES_PATH, generateRtTypes(scan, next))
    console.log(`rt-contract: updated ${relative(PLUGIN_ROOT, BASELINE_PATH)} and ${relative(PLUGIN_ROOT, TYPES_PATH)} (${Object.keys(scan.provides).length} members, ${Object.keys(next.overwrites).length} overwrites, ${Object.keys(next.externalHooks).length} external hooks)`)
    return
  }

  if (args.has('--write-types')) {
    writeFileSync(TYPES_PATH, generateRtTypes(scan, baseline))
    console.log(`rt-contract: wrote ${relative(PLUGIN_ROOT, TYPES_PATH)} (${Object.keys(scan.provides).length} members)`)
    return
  }

  const report = evaluateRtContract(scan, baseline)
  const problems = [
    ...report.danglingReads,
    ...report.staleExternalHooks,
    ...report.newOverwrites,
    ...report.resolvedOverwrites,
  ]

  console.log(`rt-contract: ${scan.files.length} files, ${Object.keys(scan.provides).length} provided members, ${Object.keys(scan.consumes).length} consumed, ${Object.keys(scan.overwrites).length} overwrites, ${Object.keys(scan.unprovided).length} external hooks`)
  for (const line of problems) console.log(`  - ${line}`)
  if (args.has('--check') && problems.length > 0) process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
