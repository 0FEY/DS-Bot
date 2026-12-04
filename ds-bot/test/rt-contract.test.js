import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installPrivacy } from '../src/host/privacy.js'
import {
  evaluateRtContract,
  loweredBaseline,
  readBaseline,
  scanRtContract,
  scanSourceRtUsage,
} from '../scripts/rt-contract.mjs'

const scan = scanRtContract()
const baseline = readBaseline()
const report = evaluateRtContract(scan, baseline)

test('every rt.<member> read in host code has a provider or documented external hook', () => {
  assert.deepEqual(
    report.danglingReads,
    [],
    `Found dangling rt.* reads:\n${report.danglingReads.join('\n')}\nFix the caller, export the member from its owning host module, or document a genuine host/test injection seam in test/rt-contract-baseline.json.`,
  )
})

test('no stale entries remain in rt-contract externalHooks', () => {
  assert.deepEqual(
    report.staleExternalHooks,
    [],
    `Found stale externalHooks entries:\n${report.staleExternalHooks.join('\n')}\nRun \`node scripts/rt-contract.mjs --write\` to clean them.`,
  )
})

test('no new multi-provider rt.* overwrites are introduced', () => {
  assert.deepEqual(
    report.newOverwrites,
    [],
    `Found new rt.* multi-provider overwrites:\n${report.newOverwrites.join('\n')}\nUse an explicit event/hook or separate member name instead of overwriting an existing rt property.`,
  )
})

test('resolved legacy rt.* overwrites ratchet down the baseline', () => {
  assert.deepEqual(
    report.resolvedOverwrites,
    [],
    `Legacy rt.* overwrites were reduced:\n${report.resolvedOverwrites.join('\n')}`,
  )
})

test('rt-contract AST scanner handles assignments, Object.assign, spreads, defineProperty, destructuring, and reads', () => {
  const sample = scanSourceRtUsage('src/host/sample.js', `
    export function install(rt) {
      const { alpha, beta } = rt
      rt.direct = 1
      rt.compound += 2
      rt.optionalRead?.()
      Object.assign(rt, {
        assigned: true,
        ...(typeof rt.condProvided === 'function' ? {} : { condProvided: () => {} }),
      })
      Object.defineProperty(rt, 'definedProp', { get() { return 1 } })
      Object.defineProperties(rt, { definedPropsA: { value: 1 } })
      return alpha + beta
    }
  `)
  assert.deepEqual(
    [...sample.provided].sort(),
    ['assigned', 'compound', 'condProvided', 'definedProp', 'definedPropsA', 'direct'],
  )
  assert.deepEqual(
    [...sample.consumed].sort(),
    ['alpha', 'beta', 'compound', 'condProvided', 'optionalRead'],
  )
})

test('rt-contract evaluator detects dangling reads, new overwrites, stale hooks, and ratchets', () => {
  const syntheticScan = {
    provides: {
      foo: ['src/host/a.js'],
      dup: ['src/host/a.js', 'src/host/b.js'],
      legacy: ['src/host/a.js'],
    },
    consumes: {
      foo: ['src/host/c.js'],
      typo: ['src/host/c.js'],
      validExt: ['src/host/c.js'],
    },
    overwrites: {
      dup: ['src/host/a.js', 'src/host/b.js'],
    },
    unprovided: {
      typo: ['src/host/c.js'],
      validExt: ['src/host/c.js'],
    },
  }
  const syntheticBaseline = {
    overwrites: {
      legacy: ['src/host/a.js', 'src/host/b.js'],
    },
    externalHooks: {
      validExt: 'test hook',
      unusedExt: 'never read',
      foo: 'now provided',
    },
  }

  const res = evaluateRtContract(syntheticScan, syntheticBaseline)
  assert.equal(res.danglingReads.length, 1)
  assert.match(res.danglingReads[0], /rt\.typo/)
  assert.equal(res.newOverwrites.length, 1)
  assert.match(res.newOverwrites[0], /rt\.dup/)
  assert.equal(res.resolvedOverwrites.length, 1)
  assert.match(res.resolvedOverwrites[0], /rt\.legacy/)
  assert.equal(res.staleExternalHooks.length, 2)

  const tightened = loweredBaseline(syntheticBaseline, syntheticScan)
  assert.deepEqual(tightened.overwrites, {})
  assert.deepEqual(tightened.externalHooks, { validExt: 'test hook' })
})

test('privacy.install exports rt.isPrivacyScopedWork for groups visibility filtering', () => {
  const rt = {
    ctx: { on: () => () => {} },
    state: {
      bots: {
        priv: { id: 'priv', name: 'Priv', private: true },
        pub: { id: 'pub', name: 'Pub', private: false },
      },
      rooms: {},
      privateArchives: [],
    },
    home: '/tmp/dsb-rt-contract-test-home',
    dshHome: '/tmp/dsb-rt-contract-test-dsh',
    botOf: id => rt.state.bots[id],
    isMain: () => false,
  }
  installPrivacy(rt)
  assert.equal(typeof rt.isPrivacyScopedWork, 'function')
  assert.equal(rt.isPrivacyScopedWork(undefined), false)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'pub', visibility: 'room' }), false)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'pub', visibility: 'room', privacyScoped: true }), true)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'pub', visibility: 'private' }), true)
  assert.equal(rt.isPrivacyScopedWork({ botId: 'priv', visibility: 'room' }), true)
})
