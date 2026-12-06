// The tray's 「Reload team view」 and the crash dumps of the team window's renderer (#3241).
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

let win
let contents
const mainFrameEvent = () => ({ sender: contents, senderFrame: contents.mainFrame })
const loaded = () => {
  contents.crashed = false
  contents.emit('did-finish-load')
  state.ipc.get('ds-bot:ready')(mainFrameEvent())
}
const log = () => readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
const reloadItem = () => trayMenu().find(item => item.label === 'Reload team view' || item.label === '重新载入团队界面')
const hostUntouched = (before) => {
  assert.equal(hostState.starts, before.starts)
  assert.equal(hostState.stops, before.stops)
  assert.equal(hostState.sent.length, before.sent)
  assert.equal(teamWindows().length, 1)
}
const hostNow = () => ({ starts: hostState.starts, stops: hostState.stops, sent: hostState.sent.length })

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'build the team window')
  win = window()
  contents = win.webContents
  hostState.release()
  await handOff()
  const url = new URL(win.url)
  url.searchParams.delete('token')
  win.url = url.href
  contents.mainFrame.url = url.href
  loaded()
})

after(() => app.quit())

test('Crashpad keeps crash dumps locally from the start and never uploads them', async () => {
  assert.deepEqual(state.crashReporter, { uploadToServer: false })
  await waitFor(() => /crash dumps are kept in /u.test(log()), 'log where the crash dumps go')
})

test('the tray reloads the team view without restarting the Host', async () => {
  const item = reloadItem()
  assert.ok(item, 'the tray has a Reload team view entry')
  const before = hostNow()
  const reloads = contents.reloads
  item.click()
  await waitFor(() => contents.reloads === reloads + 1, 'reload the team view from the tray', 1500)
  hostUntouched(before)
  assert.equal(contents.forcedCrashes, 0, 'a page that still answers is not stopped')
  await waitFor(() => /reloading the team view from the tray/u.test(log()), 'log the tray reload')
  loaded()
})

test('a hung team view is stopped first, then reloaded once from the tray', async () => {
  const before = hostNow()
  const reloads = contents.reloads
  contents.emit('unresponsive')
  reloadItem().click()
  assert.equal(contents.forcedCrashes, 1)
  await waitFor(() => contents.reloads === reloads + 1, 'reload the stopped renderer', 1500)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(contents.reloads, reloads + 1, 'one reload, not one per path')
  hostUntouched(before)
  await waitFor(() => /main renderer gone \(reason=killed/u.test(log()), 'log the stopped renderer')
  loaded()
})

test('stopping a hung view leaves the automatic recovery for a real crash', async () => {
  const reloads = contents.reloads
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
  await waitFor(() => contents.reloads === reloads + 1, 'recover the crashed renderer', 1500)
  loaded()
})

const cardsShown = () => (log().match(/the team view failed to load: The team window could not recover \(another renderer exit\)/gu) ?? []).length
const settle = async (done, ms) => {
  for (const until = Date.now() + ms; !done() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 20))
  return done()
}
// Crashes the team renderer until the automatic recovery gives up and the recovery card shows.
// A crash during the previous hand-off's fade gives up without a card, so it may take another.
const showRecoveryCard = async () => {
  const cards = cardsShown()
  for (let crash = 0; crash < 3; crash += 1) {
    const reloads = contents.reloads
    contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
    if (await settle(() => cardsShown() > cards, 1500)) return
    if (contents.reloads > reloads) loaded()
  }
  assert.fail('the recovery card did not show')
}
const cardReloads = () => (log().match(/start window: reloading the team view/gu) ?? []).length

test('the tray reloads the team view through the recovery card once the automatic recovery is used up', async () => {
  await showRecoveryCard()
  const reloads = contents.reloads
  const viaCard = cardReloads()
  reloadItem().click()
  await waitFor(() => contents.reloads === reloads + 1, 'reload from the tray', 1500)
  await waitFor(() => cardReloads() === viaCard + 1, 'reload through the recovery card')
  assert.equal(contents.forcedCrashes, 1, 'a page that still answers is not stopped')
  loaded()
})

test('a hung team view behind the recovery card is stopped before the card reloads it', async () => {
  await showRecoveryCard()
  const reloads = contents.reloads
  const forced = contents.forcedCrashes
  const viaCard = cardReloads()
  contents.emit('unresponsive')
  reloadItem().click()
  assert.equal(contents.forcedCrashes, forced + 1)
  await waitFor(() => contents.reloads === reloads + 1, 'reload the stopped renderer', 1500)
  await waitFor(() => cardReloads() === viaCard + 1, 'reload through the recovery card')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(contents.reloads, reloads + 1, 'one reload, not one per path')
  loaded()
})

test('a crashed team renderer names its crash dump in the log', async () => {
  const dir = app.getPath('crashDumps')
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: -2147483645 })
  mkdirSync(join(dir, 'reports'), { recursive: true })
  const file = join(dir, 'reports', 'renderer-3241.dmp')
  writeFileSync(file, 'MDMP')
  await waitFor(() => log().includes(`main renderer crash dump ${file}`), 'log the crash dump', 5000)
  loaded()
})
