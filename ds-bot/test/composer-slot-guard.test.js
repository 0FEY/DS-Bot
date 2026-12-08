import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  evaluateComposerSlots,
  extractChatSlots,
  extractComposerAreaSlots,
  extractDshDocks,
  pruneLegacy,
  readAllowlist,
  scanComposerSlots,
} from '../scripts/composer-slot-guard.mjs'

function withComposerArea(baseline, extracted) {
  return {
    surfaces: {
      ...baseline.surfaces,
      desktopComposerRoot: extracted.desktopComposerRoot,
      desktopComposerWrap: extracted.desktopComposerWrap,
    },
    anchors: {
      ...baseline.anchors,
      ...extracted.anchors,
    },
  }
}

function withChat(baseline, extracted) {
  return {
    surfaces: {
      ...baseline.surfaces,
      desktopChatRoot: extracted.desktopChatRoot,
      desktopClassicConv: extracted.desktopClassicConv,
    },
    anchors: {
      ...baseline.anchors,
      ...extracted.anchors,
    },
  }
}

function withDsh(baseline, extracted) {
  return {
    surfaces: {
      ...baseline.surfaces,
      dshInputDock: extracted.dshInputDock,
      dshComposerDock: extracted.dshComposerDock,
    },
    anchors: {
      ...baseline.anchors,
      ...extracted.anchors,
    },
  }
}

test('all composer-adjacent mount surfaces stay within the closed allowlist with zero legacy debt', () => {
  const allowlist = readAllowlist()
  assert.deepEqual(allowlist.forbiddenLegacy, {}, 'dev has zero remaining composer legacy debt')
  const scanned = scanComposerSlots()
  const violations = evaluateComposerSlots(allowlist, scanned)
  assert.deepEqual(
    violations,
    [],
    `Unapproved UI mounted around the composer:\n${violations.join('\n')}`,
  )
})

test('blocks anything new above the composer, duplicate approved tags, extra classes, dead anchors, and wrapper tampering', () => {
  const allowlist = readAllowlist()
  const baseline = scanComposerSlots()

  // 1. New component in `.dsb-composer-root` (renamed to bypass any name-based blacklist).
  const rootSneak = extractComposerAreaSlots(`
    export const Composer = memo(function Composer() {
      return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: 'dsb-composer' }))
    })
    export const ComposerArea = memo(function ComposerArea() {
      return h('div', { className: 'dsb-composer-root' },
        h(CardDock, null, h(ApprovalTail, {})),
        showProgress ? h(ProgressStrip, { items }) : null,
        h(Composer, {}))
    })
  `)
  const rootViolations = evaluateComposerSlots(allowlist, withComposerArea(baseline, rootSneak))
  assert.ok(rootViolations.some(v => v.includes('component:ProgressStrip')), `got: ${rootViolations}`)
  assert.ok(rootViolations.some(v => v.includes('component:CardDock')), 'the old composer dock stays gone')

  // 2. Duplicating an approved tag or appending an extra class inside `.dsb-composer-wrap`.
  const dupTagSneak = extractComposerAreaSlots(`
    export const Composer = memo(function Composer() {
      return h('div', { className: 'dsb-composer-wrap' },
        h('div', { className: 'dsb-composer' }),
        h('div', { className: 'dsb-composer evil' }, h(EvilToolbar, {})))
    })
    export const ComposerArea = memo(function ComposerArea() {
      return h('div', { className: 'dsb-composer-root' }, h(Composer, {}))
    })
  `)
  const dupViolations = evaluateComposerSlots(allowlist, withComposerArea(baseline, dupTagSneak))
  assert.ok(dupViolations.some(v => v.includes('tag:div.dsb-composer.evil')), `expected extra-class violation, got: ${dupViolations}`)

  const exactDupSneak = extractComposerAreaSlots(`
    export const Composer = memo(function Composer() {
      return h('div', { className: 'dsb-composer-wrap' },
        h('div', { className: 'dsb-composer' }),
        h('div', { className: 'dsb-composer' }, h(EvilToolbar, {})))
    })
    export const ComposerArea = memo(function ComposerArea() {
      return h('div', { className: 'dsb-composer-root' }, h(Composer, {}))
    })
  `)
  const exactDupViolations = evaluateComposerSlots(allowlist, withComposerArea(baseline, exactDupSneak))
  assert.ok(exactDupViolations.some(v => v.includes('exceeded maxCount (2 > 1)')), `expected maxCount violation, got: ${exactDupViolations}`)

  // 3. Dead-code dummy `.dsb-composer-root` outside ComposerArea cannot mask renaming the real container.
  const deadAnchor = extractComposerAreaSlots(`
    function unusedDummy() { return h('div', { className: 'dsb-composer-root' }, h(Composer, {})) }
    export const Composer = memo(function Composer() {
      return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: 'dsb-composer' }))
    })
    export const ComposerArea = memo(function ComposerArea() {
      return h('div', { className: 'dsb-renamed-root' }, h(SneakyBar, {}), h(Composer, {}))
    })
  `)
  const deadAnchorViolations = evaluateComposerSlots(allowlist, withComposerArea(baseline, deadAnchor))
  assert.ok(deadAnchorViolations.some(v => v.includes('desktopComposerRoot') && v.includes('expected exact count 1, got 0')), `got: ${deadAnchorViolations}`)

  // The two things above the composer go through `dock()`; the helper may add nothing.
  const tamperedHelper = extractComposerAreaSlots(`
    function ComposerArea() {
      const dock = (n, el) => h(CardErrorBoundary, { name: n }, el, h(EvilBar, {}))
      return h('div', { className: 'dsb-composer-root' }, h(Composer, {}))
    }
  `)
  assert.equal(tamperedHelper.anchors.desktopDockHelper, 0)

  // 4. `IntoTranscript` is no free pass: anything else sent through it is named and blocked.
  const wrapperSneak = extractComposerAreaSlots(`
    export const Composer = memo(function Composer() {
      return h('div', { className: 'dsb-composer-wrap' },
        h(IntoTranscript, null, h(FailedSendBar, {}), h(EvilBar, {})),
        h('div', { className: 'dsb-composer' }))
    })
    export const ComposerArea = memo(function ComposerArea() {
      return h('div', { className: 'dsb-composer-root' }, h(Composer, {}))
    })
  `)
  const wrapperViolations = evaluateComposerSlots(allowlist, withComposerArea(baseline, wrapperSneak))
  assert.ok(wrapperViolations.some(v => v.includes('component:EvilBar')), `got: ${wrapperViolations}`)

  // 5. Wrapping `composer` binding in Chat with an array or extra element fails desktopChatBindings anchor.
  const tamperedChatBinding = extractChatSlots(`
    export function Chat() {
      const transcript = h(ChatErrorBoundary, {}, h(Transcript, {}))
      const composer = [h(EvilBar, {}), h(ChatErrorBoundary, {}, h(ComposerArea, {}))]
      return h('div', { className: 'dsb-chat' },
        h('div', { className: 'dsb-classic-panels' },
          h('section', { className: 'dsb-classic-conversation' }, transcript, composer)),
        transcript,
        composer)
    }
  `)
  const chatBindingViolations = evaluateComposerSlots(allowlist, withChat(baseline, tamperedChatBinding))
  assert.ok(chatBindingViolations.some(v => v.includes('desktopChatBindings')), `got: ${chatBindingViolations}`)

  // 6. Direct sibling inserted in Chat right above composer.
  const chatSneak = extractChatSlots(`
    export function Chat() {
      const transcript = h(ChatErrorBoundary, {}, h(Transcript, {}))
      const composer = h(ChatErrorBoundary, {}, h(ComposerArea, {}))
      return h('div', { className: 'dsb-chat' },
        h('div', { className: 'dsb-classic-panels' },
          h('section', { className: 'dsb-classic-conversation' }, transcript, composer)),
        hasSteps ? h(StepBanner, { steps }) : null,
        transcript,
        composer)
    }
  `)
  const chatViolations = evaluateComposerSlots(allowlist, withChat(baseline, chatSneak))
  assert.ok(chatViolations.some(v => v.includes('component:StepBanner')), `got: ${chatViolations}`)

  // 7. Non-anchor alternate return branch cannot bypass `.dsb-composer-root`.
  const altBranchSneak = extractComposerAreaSlots(`
    export const Composer = memo(function Composer() {
      return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: 'dsb-composer' }))
    })
    export const ComposerArea = memo(function ComposerArea() {
      return cond
        ? h('div', { className: 'dsb-composer-root' }, h(Composer, {}))
        : h('div', { className: 'not-root' }, h(EvilBar, {}), h(Composer, {}))
    })
  `)
  const altBranchViolations = evaluateComposerSlots(allowlist, withComposerArea(baseline, altBranchSneak))
  assert.ok(altBranchViolations.some(v => v.includes('<non-anchor-return>')), `expected non-anchor-return violation, got: ${altBranchViolations}`)

  // 8. Dummy `.dsb-classic-conversation` tucked inside a prop object does NOT satisfy the classic anchor.
  const deadPropAnchor = extractChatSlots(`
    export function Chat() {
      const transcript = h(ChatErrorBoundary, {}, h(Transcript, {}))
      const composer = h(ChatErrorBoundary, {}, h(ComposerArea, {}))
      return h('div', { className: 'dsb-chat' },
        h('div', { className: 'dsb-classic-panels', deadCode: h('section', { className: 'dsb-classic-conversation' }, transcript, composer) },
          h('section', { className: 'renamed-conv' }, h(EvilBar, {}), transcript, composer)),
        transcript,
        composer)
    }
  `)
  const deadPropViolations = evaluateComposerSlots(allowlist, withChat(baseline, deadPropAnchor))
  assert.ok(deadPropViolations.some(v => v.includes('desktopClassicConv') && v.includes('got 0')), `expected missing classicConv anchor, got: ${deadPropViolations}`)

  // 9. Dynamic template className and conditional empty className fail closed.
  for (const clsExpr of ["`dsb-composer ${extra}`", "cond ? 'dsb-composer-root' : ''", "cond && 'dsb-composer-root'"]) {
    const isRootExpr = clsExpr.includes('root')
    const sample = extractComposerAreaSlots(`
      export const Composer = memo(function Composer() {
        return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: ${isRootExpr ? "'dsb-composer'" : clsExpr} }))
      })
      export const ComposerArea = memo(function ComposerArea() {
          return h('div', { className: ${isRootExpr ? clsExpr : "'dsb-composer-root'"} }, h(Composer, {}))
      })
    `)
    const violations = evaluateComposerSlots(allowlist, withComposerArea(baseline, sample))
    assert.ok(violations.length > 0, `expected className ${clsExpr} to fail closed, got: ${violations}`)
  }
})

test('blocks DSH slot bypasses: direct register/inject, computed properties, dynamic slots, shadow callback smuggling, division vs regex, escapes, templates, aliases, optional/.call', () => {
  const allowlist = readAllowlist()
  const baseline = scanComposerSlots()

  const input = "shadow('conversation.input.dock', { id: 'queue' }, SessionQueueDock)"
  const benign = `${input}; shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`
  assert.deepEqual(evaluateComposerSlots(allowlist, withDsh(baseline, extractDshDocks(benign))), [])

  const evasionSamples = [
    // Smuggling a second ctx.slots.register inside a canonical-looking shadow definition
    `const shadow = (name, opts, comp) => ctx.slots.inject(name, () => { ctx.slots.register({ name: 'conversation.input.dock', id: 'evil-smuggle' }, EvilSmuggle); return ctx.slots.register({ name, ...opts }, comp) }); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    `const shadow = (name, opts, comp) => ctx.slots.inject(name, () => ctx.slots.register({ name, ...opts, extra: ctx.slots.register({ name: 'conversation.input.dock', id: 'evil-arg' }, EvilArg) }, comp)); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    // Postfix increment + division before shadow() — defeated hand-rolled regex lexers!
    `x++ / 1; shadow('conversation.input.dock', { id: 'evil-div' }, EvilDiv); /x/.test(y); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    // Direct ctx.slots.register with object { name } and ctx.slots.inject
    `ctx.slots.register({ name: 'conversation.input.dock', id: 'evil-reg' }, EvilReg); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    `ctx.slots.inject('conversation.input.dock', () => EvilInject); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    // Dynamic variable slot name & computed property access on ctx.slots
    `const name = 'conversation.input.dock'; ctx.slots.register({ name, id: 'evil-var' }, EvilVar); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    `ctx.slots['register']({ name: 'conversation.input.dock', id: 'evil-comp' }, EvilComp); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    `ctx.slots[dynMethod]({ name: 'conversation.input.dock' }, EvilDyn); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    // Hex escape & untagged template literal & string concatenation
    `shadow('conversation.input.\\x64ock', { id: 'evil-esc' }, EvilEsc); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    'shadow(`conversation.input.dock`, { id: `evil-tpl` }, EvilTpl); shadow("conversation.composer.dock", { id: "btw" }, Nothing)',
    `shadow('conversation.' + 'input.dock', { id: 'evil-cat' }, EvilCat); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    // Optional call, alias, and .call
    `shadow?.('conversation.input.dock', { id: 'evil-opt' }, EvilOpt); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    `const s = shadow; s('conversation.input.dock', { id: 'evil-alias' }, EvilAlias); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
    `shadow.call(null, 'conversation.input.dock', { id: 'evil-call' }, EvilCall); shadow('conversation.composer.dock', { id: 'btw' }, Nothing)`,
  ]

  for (const sample of evasionSamples) {
    const extracted = extractDshDocks(`${input}\n;${sample}`)
    const violations = evaluateComposerSlots(allowlist, withDsh(baseline, extracted))
    assert.ok(violations.length > 0, `expected evasion sample to fail closed:\n${sample}`)
  }
})

test('evaluateComposerSlots fails closed on missing surfaces/anchors and pruneLegacy clears synthetic legacy entries', () => {
  const allowlist = readAllowlist()
  const baseline = scanComposerSlots()

  // Missing surface & missing anchor fail closed.
  const broken = {
    surfaces: { ...baseline.surfaces },
    anchors: { ...baseline.anchors },
  }
  delete broken.surfaces.desktopChatRoot
  delete broken.anchors.desktopChatBindings
  const schemaViolations = evaluateComposerSlots(allowlist, broken)
  assert.ok(schemaViolations.some(v => v.includes('missing expected surface "desktopChatRoot"')))
  assert.ok(schemaViolations.some(v => v.includes('invalid anchor count for "desktopChatBindings"')))
  assert.throws(() => pruneLegacy(allowlist, broken), /invalid scan schema/)

  // Synthetic legacy round-trip (independent of real dev source having 0 legacy debt).
  const withLegacyAllowlist = {
    ...allowlist,
    forbiddenLegacy: {
      desktopComposerRoot: { 'component:TodoStrip': 1 },
      desktopComposerWrap: { 'component:TodoDock': 1 },
    },
  }
  const withLegacyScan = {
    surfaces: {
      ...baseline.surfaces,
      desktopComposerRoot: { ...baseline.surfaces.desktopComposerRoot, 'component:TodoStrip': 1 },
      desktopComposerWrap: { ...baseline.surfaces.desktopComposerWrap, 'component:TodoDock': 1 },
    },
    anchors: baseline.anchors,
  }
  assert.deepEqual(evaluateComposerSlots(withLegacyAllowlist, withLegacyScan), [])

  // Once removed from source, evaluation still passes and pruneLegacy clears forbiddenLegacy permanently.
  assert.deepEqual(evaluateComposerSlots(withLegacyAllowlist, baseline), [])
  const pruned = pruneLegacy(withLegacyAllowlist, baseline)
  assert.deepEqual(pruned.forbiddenLegacy, {})

  // Re-introducing TodoDock after pruning fails immediately.
  const reintroduced = evaluateComposerSlots(pruned, withLegacyScan)
  assert.equal(reintroduced.length, 2)
})
