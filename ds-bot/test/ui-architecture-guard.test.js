import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checks, findViolations, lowered, readDebt, stripComments } from '../scripts/ui-architecture-guard.mjs'

const found = findViolations()
const debt = readDebt()

function drift(kind) {
  const lines = []
  for (const file of new Set([...Object.keys(found[kind]), ...Object.keys(debt[kind] ?? {})])) {
    const now = found[kind][file] ?? {}
    const was = debt[kind]?.[file] ?? {}
    for (const value of new Set([...Object.keys(now), ...Object.keys(was)])) {
      const more = (now[value] ?? 0) - (was[value] ?? 0)
      if (more > 0) lines.push(`${file}: ${value}, ${more} new`)
      if (more < 0) lines.push(`${file}: ${value}, ${-more} gone; run node scripts/ui-architecture-guard.mjs --write`)
    }
  }
  return lines
}

function check(kind, advice) {
  const lines = drift(kind)
  assert.equal(lines.length, 0, `${lines.join('\n')}\n${advice}`)
}

test('switches compose from ui/controls.js', () => {
  check('switches', 'Use Switch or SwitchRow from ds-bot/src/client/ui/controls.js instead of a bare role="switch".')
})

test('sliders compose from ui/slider.js', () => {
  check('sliders', 'Use Slider from ds-bot/src/client/ui/slider.js instead of a bare range input or role="slider".')
})

test('dropdown selects compose from ui/controls.js', () => {
  check('selects', 'Use SelectMenu or Choice from ds-bot/src/client/ui/controls.js instead of a bare native <select>.')
})

test('centered modals compose from ui/dialog.js', () => {
  check('dialogs', 'Use Dialog from ds-bot/src/client/ui/dialog.js instead of a new hand-rolled role="dialog".')
})

test('interactive and settled cards compose from ViewCard / ui/card.js', () => {
  check('cards', 'Use ViewCard (ds-bot/src/client/view-card.js) or SettledCard (ui/card.js) instead of a bare bt-q-raised/dock/settled shell.')
})

test('new interactive request cards compose from ViewCard (ActionCard is frozen legacy debt)', () => {
  check('actionCards', 'Use ViewCard (ds-bot/src/client/view-card.js, show_view) for interactive request/approval/confirmation/form cards. ActionCard is frozen legacy debt; if ViewCard lacks a primitive, propose extending ViewCard instead.')
})

test('no private approval or member card shells outside ViewCard', () => {
  check('privateCards', 'Use ToolApprovalCard / ComputerAppApprovalViewCard (ds-bot/src/client/approval-card.js, built on ViewCard) instead of private bt-mw-card or dsb-approval shells.')
})

test('composer-area dock slots are frozen (no new ad-hoc composer docks)', () => {
  check('composerDocks', 'Reuse ViewCard / DynamicIsland or an existing dock slot instead of adding a new dock above the composer in app/ui/src/composer-area.js.')
})

test('desktop app/ui/src does not add new business Card or Dock components', () => {
  check('appCards', 'Build shared request cards in ds-bot/src/client/ on top of ViewCard instead of adding new *Card/*Dock components under app/ui/src/.')
})

test('top notices and banners live inside DynamicIsland', () => {
  check('topBanners', 'Mount top banners and notices as pods/notices inside DynamicIsland (ds-bot/src/client/ui/island.js).')
})

test('no new ad-hoc cubic-bezier curves outside motion.js', () => {
  check('curves', 'Use SPRING_* constants from ds-bot/src/client/motion.js (or ease/ease-out for color/opacity) instead of raw cubic-bezier().')
})

test('guard detectors catch disallowed patterns and allow canonical carriers', () => {
  assert.deepEqual(checks.switches('ds-bot/src/client/foo.js', "h('button', { role: 'switch' })"), ["role:'switch'"])
  assert.deepEqual(checks.switches('ds-bot/src/client/ui/controls.js', "h('button', { role: 'switch' })"), [])
  assert.deepEqual(checks.sliders('ds-bot/src/client/foo.js', "h('input', { type: 'range' })"), ["type:'range'"])
  assert.deepEqual(checks.sliders('ds-bot/src/client/ui/slider.js', "h('div', { role: 'slider' })"), [])
  assert.deepEqual(checks.selects('app/ui/src/foo.js', "h('select', {})"), ["h('select')"])
  assert.deepEqual(checks.selects('app/ui/src/foo.js', "createElement('select', {})"), ["h('select')"])
  assert.deepEqual(checks.selects('ds-bot/src/client/ui/controls.js', "h('select', {})"), [])
  assert.deepEqual(checks.dialogs('app/ui/src/foo.js', "h('div', { role: 'dialog' })"), ["role:'dialog'"])
  assert.deepEqual(checks.dialogs('app/ui/src/foo.js', "h('div', { role: 'alertdialog' })"), ["role:'alertdialog'"])
  assert.deepEqual(checks.dialogs('app/ui/src/foo.js', "el.closest('[role=\"dialog\"]')"), [])
  assert.deepEqual(checks.dialogs('ds-bot/src/client/ui/dialog.js', "h('div', { role: 'dialog' })"), [])
  assert.deepEqual(checks.cards('app/ui/src/foo.js', "h('div', { className: 'bt-q bt-q-raised' })"), ['bt-q-raised'])
  assert.deepEqual(checks.cards('app/ui/src/foo.js', "h('div', { className: inline ? 'bt-q-inline' : 'bt-q-dock' })"), ['bt-q-dock'])
  assert.deepEqual(checks.cards('ds-bot/src/client/ui/card.js', "h('div', { className: 'bt-q bt-q-raised' })"), [])
  assert.deepEqual(checks.actionCards('ds-bot/src/client/foo.js', 'h(ActionCard, { title: "x" })'), ['h(ActionCard)'])
  assert.deepEqual(checks.actionCards('ds-bot/src/client/ui/card.js', 'h(ActionCard, {})'), [])
  assert.deepEqual(checks.privateCards('ds-bot/src/client/foo.js', "h('div', { className: 'bt-mw-card' })"), ['bt-mw-card'])
  assert.deepEqual(checks.privateCards('app/ui/src/app.css', '.dsb-approval-dock{} .dsb-approval{}'), ['dsb-approval-dock', 'dsb-approval'])
  assert.deepEqual(checks.composerDocks('app/ui/src/composer-area.js', "dock('foo', node)"), ["dock('foo')"])
  assert.deepEqual(checks.composerDocks('app/ui/src/other.js', "dock('foo', node)"), [])
  assert.deepEqual(checks.appCards('app/ui/src/foo.js', 'export function FooCard() {} export const BarDock = () => null'), ['FooCard', 'BarDock'])
  assert.deepEqual(checks.appCards('app/ui/src/lazy-client/foo-lazy.js', 'export function FooCard() {}'), [])
  assert.deepEqual(checks.appCards('ds-bot/src/client/foo.js', 'export function FooCard() {}'), [])
  assert.deepEqual(checks.sliders('app/ui/src/foo.js', "el.closest('[role=\"slider\"]')"), [])
  assert.equal(stripComments("const url = 'https://example.com' /* inline */ + 1 // tail\n/* multi\nline */const x = 2"), "const url = 'https://example.com'   + 1 \n\n const x = 2")
  assert.deepEqual(checks.topBanners('app/ui/src/app.css', '.dsb-conn-banner{top:0}'), ['dsb-conn-banner'])
  assert.deepEqual(checks.curves('ds-bot/src/client/foo.js', 'transition:transform .2s cubic-bezier(.2,0,0,1)'), ['cubic-bezier(.2,0,0,1)'])
  assert.deepEqual(checks.curves('ds-bot/src/client/motion.js', 'cubic-bezier(.2,0,0,1)'), [])
  assert.deepEqual(
    lowered({ switches: { 'a.js': { "role:'switch'": 2 } }, sliders: {}, selects: {}, dialogs: {}, cards: {}, topBanners: {}, curves: {} }, { switches: { 'a.js': { "role:'switch'": 1 } }, sliders: {}, selects: {}, dialogs: {}, cards: {}, topBanners: {}, curves: {} }).switches,
    { 'a.js': { "role:'switch'": 1 } },
  )
})
