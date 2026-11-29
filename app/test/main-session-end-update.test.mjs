// On Windows, OS shutdown/reboot fires `session-end` before Electron quits.
// DS Bot must disarm electron-updater's autoInstallOnAppQuit so a silent NSIS
// update is never launched into a dying OS session (#2428).
import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { state as updaterState, updater } from './helpers/fake-updater.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

Object.defineProperty(process, 'platform', { value: 'win32' })

before(async () => { await startApp() })

test('Windows session-end disarms autoInstallOnAppQuit before quit', async () => {
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const win = window()
  hostState.release()
  await handOff()

  updater.emit('update-downloaded', { version: '9.9.9' })
  assert.equal(updaterState.autoInstallOnAppQuit, true, 'autoInstallOnAppQuit starts armed')

  win.emit('session-end')
  assert.equal(updaterState.autoInstallOnAppQuit, false, 'session-end immediately disarms autoInstallOnAppQuit')
})

test('the app ends cleanly after session-end', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
