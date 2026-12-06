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

test('all composer-adjacent mount surfaces stay within the closed allowlist', () => {
  const allowlist = readAllowlist()
  const scanned = scanComposerSlots()
  const violations = evaluateComposerSlots(allowlist, scanned)
  assert.deepEqual(
    violations,
    [],
    `Unapproved UI mounted around the composer:\n${violations.join('\n')}`,
  )
})

test('blocks any newly invented dock or bar above the composer regardless of component name', () => {
  const allowlist = readAllowlist()
  const baseline = scanComposerSlots()

  // 1. New component in `.dsb-composer-root` (renamed to bypass any name-based blacklist).
  const rootSneak = extractComposerAreaSlots(`
    return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: 'dsb-composer' }))
    return h('div', { ref: composerRootRef, className: 'dsb-composer-root' },
      h(CardDock, null, dock('approval', h(MemoApprovalDock, {}))),
      showProgress ? dock('progress', h(ProgressStrip, { items })) : null,
      h(Composer, {}))
  `)
  const rootViolations = evaluateComposerSlots(allowlist, {
    surfaces: { ...baseline.surfaces, desktopComposerRoot: rootSneak.desktopComposerRoot, desktopCardDock: rootSneak.desktopCardDock, desktopComposerWrap: rootSneak.desktopComposerWrap },
    anchors: { ...baseline.anchors, ...rootSneak.anchors },
  })
  assert.ok(rootViolations.some(v => v.includes('dock:progress:component:ProgressStrip')), `expected root dock violation, got: ${rootViolations}`)

  // 2. New bare element or component inside `.dsb-composer-wrap` before `.dsb-composer`.
  const wrapSneak = extractComposerAreaSlots(`
    return h('div', { className: 'dsb-composer-wrap' },
      active && h('div', { className: 'dsb-status-pill' }, 'working'),
      h(FailedSendBar, {}),
      h('div', { className: 'dsb-composer' }))
    return h('div', { className: 'dsb-composer-root' }, h(Composer, {}))
  `)
  const wrapViolations = evaluateComposerSlots(allowlist, {
    surfaces: { ...baseline.surfaces, desktopComposerRoot: wrapSneak.desktopComposerRoot, desktopCardDock: wrapSneak.desktopCardDock, desktopComposerWrap: wrapSneak.desktopComposerWrap },
    anchors: { ...baseline.anchors, ...wrapSneak.anchors },
  })
  assert.ok(wrapViolations.some(v => v.includes('tag:div.dsb-status-pill')), `expected wrap violation, got: ${wrapViolations}`)

  // 3. New dock sneaked inside `CardDock`.
  const cardDockSneak = extractComposerAreaSlots(`
    return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: 'dsb-composer' }))
    return h('div', { className: 'dsb-composer-root' },
      h(CardDock, null, dock('checklist', h(ChecklistBar, {}))),
      h(Composer, {}))
  `)
  const cardDockViolations = evaluateComposerSlots(allowlist, {
    surfaces: { ...baseline.surfaces, desktopComposerRoot: cardDockSneak.desktopComposerRoot, desktopCardDock: cardDockSneak.desktopCardDock, desktopComposerWrap: cardDockSneak.desktopComposerWrap },
    anchors: { ...baseline.anchors, ...cardDockSneak.anchors },
  })
  assert.ok(cardDockViolations.some(v => v.includes('dock:checklist:component:ChecklistBar')), `expected CardDock violation, got: ${cardDockViolations}`)

  // 4. New DSH plugin `conversation.input.dock` registration.
  const dshSneak = extractDshDocks(`
    () => shadow('conversation.input.dock', { id: 'bot-progress', order: -50 }, ProgressDock),
  `)
  const dshViolations = evaluateComposerSlots(allowlist, {
    surfaces: { ...baseline.surfaces, dshInputDock: dshSneak.dshInputDock },
    anchors: baseline.anchors,
  })
  assert.ok(dshViolations.some(v => v.includes('bot-progress:ProgressDock')), `expected DSH dock violation, got: ${dshViolations}`)

  // 5. Bypass attempt in `chat.js` right above `composer`.
  const chatSneak = extractChatSlots(`
    return h('div', { className: 'dsb-chat' },
      transcript,
      hasSteps ? h(StepBanner, { steps }) : null,
      composer,
      h('section', { className: 'dsb-classic-conversation' }, transcript, composer))
  `)
  const chatViolations = evaluateComposerSlots(allowlist, {
    surfaces: { ...baseline.surfaces, desktopChatRoot: chatSneak.desktopChatRoot, desktopClassicConv: chatSneak.desktopClassicConv },
    anchors: { ...baseline.anchors, ...chatSneak.anchors },
  })
  assert.ok(chatViolations.some(v => v.includes('component:StepBanner')), `expected chat.js bypass violation, got: ${chatViolations}`)

  // 6. Renaming `.dsb-composer-root` to evade the guard fails closed on missing anchor.
  const renamedContainer = extractComposerAreaSlots(`
    return h('div', { className: 'dsb-composer-wrap' }, h('div', { className: 'dsb-composer' }))
    return h('div', { className: 'dsb-custom-root' }, h(SneakyBar, {}), h(Composer, {}))
  `)
  const anchorViolations = evaluateComposerSlots(allowlist, {
    surfaces: { ...baseline.surfaces, desktopComposerRoot: renamedContainer.desktopComposerRoot, desktopComposerWrap: renamedContainer.desktopComposerWrap },
    anchors: { ...baseline.anchors, ...renamedContainer.anchors },
  })
  assert.ok(anchorViolations.some(v => v.includes('missing anchor container for desktopComposerRoot')), `expected missing anchor violation, got: ${anchorViolations}`)
})

test('removing forbiddenLegacy items passes without breaking cleanup PRs and pruneLegacy clears them permanently', () => {
  const allowlist = readAllowlist()
  const baseline = scanComposerSlots()
  const cleanedRoot = { ...baseline.surfaces.desktopComposerRoot }
  delete cleanedRoot['dock:todo:component:TodoDock']
  delete cleanedRoot['dock:classic-goal:component:ClassicGoalDock']
  const cleanedWrap = { ...baseline.surfaces.desktopComposerWrap }
  delete cleanedWrap['component:TodoDock']
  delete cleanedWrap['component:ClassicGoalDock']

  const cleanedScan = {
    surfaces: {
      ...baseline.surfaces,
      desktopComposerRoot: cleanedRoot,
      desktopComposerWrap: cleanedWrap,
    },
    anchors: baseline.anchors,
  }
  assert.deepEqual(evaluateComposerSlots(allowlist, cleanedScan), [])

  const pruned = pruneLegacy(allowlist, cleanedScan)
  assert.deepEqual(pruned.forbiddenLegacy, {})

  // Once pruned, re-introducing TodoDock or ClassicGoalDock fails immediately.
  const reintroduced = evaluateComposerSlots(pruned, baseline)
  assert.equal(reintroduced.length, 4)
})
