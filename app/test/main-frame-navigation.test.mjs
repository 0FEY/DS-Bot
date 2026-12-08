// The main window's subframe navigation wiring: will-frame-navigate and will-redirect both
// answer the shared guard with the real event details, and a main-frame redirect follows the
// same same-origin rule as will-navigate. The guard's own truth table lives in
// frame-navigation.test.mjs; here the proof is the wiring, on the faked Electron app.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
})

// The port the app wrote for its Host is the one the guard treats as the trusted origin.
const appOrigin = () => `http://127.0.0.1:${String(JSON.parse(readFileSync(join(paths.userData, 'host-port.json'), 'utf8')).port)}`

const T1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const T2 = 'ZyXwVuTsQrPoNmLkJiHgFeDcBa987654'
const canvasPath = (origin, ticket, rest) => `${origin}/api/bot-canvas/${ticket}/${rest}`
const canvasDocPath = (origin, ticket, rest) => `${origin}/api/bot-canvas/doc/${ticket}/${rest}`

const mockFrame = (self, ancestors = []) => {
  let parent = null
  for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
    parent = { url: ancestors[depth].url ?? '', origin: ancestors[depth].origin ?? '', parent }
  }
  return { url: self.url ?? '', origin: self.origin ?? '', parent }
}

const frames = (origin) => {
  const main = { url: `${origin}/`, origin, parent: null }
  const wrapper = (ticket) => ({ url: canvasPath(origin, ticket, 'entry.html'), origin: 'null' })
  return {
    main,
    outerMount: () => mockFrame({ url: '', origin: 'null' }, [main]),
    outerLoaded: (ticket) => mockFrame(wrapper(ticket), [main]),
    innerDoc: (ticket) => mockFrame(
      { url: canvasDocPath(origin, ticket, 'entry.html'), origin: 'null' },
      [wrapper(ticket), main],
    ),
  }
}

// Emits one subframe navigation event of `name` (will-frame-navigate / will-redirect) in the
// shape Electron 44 reports it: one details object, the deprecated positional url trailing.
const emitNavigation = (name, { url, frame, initiator }) => {
  let prevented = false
  const details = {
    url,
    isSameDocument: false,
    isMainFrame: false,
    frame,
    initiator,
    preventDefault() { prevented = true },
  }
  window().webContents.emit(name, details, url, false, false, 1, 1)
  return prevented
}

test('will-frame-navigate mounts the canvas wrapper only for a trusted initiator, never for /doc/ or foreign frames', async () => {
  await waitFor(() => window()?.webContents.listenerCount('will-frame-navigate') > 0, 'wire the subframe navigation guard')
  const origin = appOrigin()
  const { outerMount, innerDoc } = frames(origin)
  const trustedInitiator = { url: `${origin}/`, origin }

  // The trusted first mount of a wrapper passes; the same mount without an initiator, or
  // initiated by an opaque or foreign frame, is refused before any wrapper loads.
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: trustedInitiator }), false)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: null }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: { url: '', origin: 'null' } }), true)
  // The inner document route must never be mounted directly below the app page.
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasDocPath(origin, T1, 'entry.html'), frame: outerMount(), initiator: trustedInitiator }), true)

  // Inside the document: the same-ticket inner route passes, a wrapper path of the very
  // same ticket (the re-nesting loop), a cross-ticket path and the app origin are refused.
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasDocPath(origin, T1, 'sibling.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), false)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasPath(origin, T1, 'sibling.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: canvasDocPath(origin, T2, 'sibling.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: `${origin}/`, frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
  assert.equal(emitNavigation('will-frame-navigate', { url: 'https://attacker.example/', frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true)
})

test('will-redirect answers the same subframe guard, so a redirect cannot smuggle a forbidden navigation', async () => {
  const origin = appOrigin()
  const { outerMount, innerDoc } = frames(origin)
  const trustedInitiator = { url: `${origin}/`, origin }
  const openedBefore = (state.opened ?? []).length

  // Allowed destinations pass: a same-ticket inner redirect and a trusted wrapper mount.
  assert.equal(emitNavigation('will-redirect', { url: canvasDocPath(origin, T1, 'page2.html'), frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), false)
  assert.equal(emitNavigation('will-redirect', { url: canvasPath(origin, T2, 'entry.html'), frame: outerMount(), initiator: trustedInitiator }), false)

  // Everything the frame-navigation guard refuses is refused here too, and a refused
  // subframe redirect never leaks into the system browser as an external open.
  for (const target of [
    canvasPath(origin, T1, 'entry.html'),
    canvasDocPath(origin, T2, 'entry.html'),
    `${origin}/settings`,
    'https://attacker.example/steal',
  ]) {
    assert.equal(emitNavigation('will-redirect', { url: target, frame: innerDoc(T1), initiator: { url: '', origin: 'null' } }), true, target)
  }
  assert.equal((state.opened ?? []).length, openedBefore, 'a refused subframe redirect never opens externally')

  // The deprecated positional argument form still answers the same guard.
  let prevented = false
  const legacyDetails = {
    isSameDocument: false,
    isMainFrame: false,
    frame: innerDoc(T1),
    initiator: null,
    preventDefault() { prevented = true },
  }
  window().webContents.emit('will-redirect', legacyDetails, canvasDocPath(origin, T2, 'evil.html'), false, false, 1, 1)
  assert.equal(prevented, true, 'the positional url form is guarded as well')
})

test('will-redirect on the main frame follows the will-navigate rule: same origin stays, external leaves for the browser', async () => {
  const origin = appOrigin()
  const openedBefore = (state.opened ?? []).length
  const emitMainRedirect = (url) => {
    let prevented = false
    window().webContents.emit('will-redirect', {
      url,
      isSameDocument: false,
      isMainFrame: true,
      frame: null,
      initiator: null,
      preventDefault() { prevented = true },
    }, url, false, true, 0, 1)
    return prevented
  }

  assert.equal(emitMainRedirect(`${origin}/?token=refreshed`), false, 'a same-origin main-frame redirect is not navigation away')
  assert.equal(emitMainRedirect('https://external.example/'), true, 'an external main-frame redirect is refused in-app')
  await waitFor(() => (state.opened ?? []).length > openedBefore, 'open the refused redirect externally')
  assert.equal((state.opened ?? []).at(-1), 'https://external.example/')
})

test('the app ends', async () => {
  app.quit()
})
