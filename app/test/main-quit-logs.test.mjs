// Quit and uncaught-exception logging integration in main.mjs:
// 1. After hand-off, uncaughtException flushes its stack to main.log synchronously.
// 2. Quitting drains async logs in before-quit so will-quit is never default-prevented and
//    one-shot updater quit hooks (will-quit & quit) run once at real exit.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

Object.defineProperty(process, 'platform', { value: 'win32' })

test('post-handoff uncaughtException flushes immediately and quit keeps will-quit/quit one-shot hooks intact', async () => {
  const beforeUncaught = new Set(process.listeners('uncaughtException'))
  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  hostState.release()
  await handOff()

  // Post-handoff uncaughtException must synchronously flush to main.log right away.
  const uncaughtListener = process.listeners('uncaughtException').find(entry => !beforeUncaught.has(entry))
  assert.ok(uncaughtListener, 'main.mjs must register an uncaughtException listener')
  uncaughtListener(new Error('post-handoff-boom-trace'))
  const logAfterCrash = readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
  assert.match(logAfterCrash, /post-handoff-boom-trace/)

  // Register late one-shot will-quit (mac-updater style) and quit (electron-updater style) hooks.
  const willQuitSeen = []
  const quitSeen = []
  app.once('will-quit', (event) => {
    willQuitSeen.push({ defaultPrevented: event.defaultPrevented })
  })
  app.once('quit', (_event, exitCode) => {
    quitSeen.push(exitCode)
  })

  // Write a buffered line right before quitting to ensure before-quit drains it before will-quit.
  console.log('final-line-before-tray-quit')
  trayMenu().at(-1).click()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
  await waitFor(() => quitSeen.length === 1, 'fire the quit event')

  assert.deepEqual(willQuitSeen, [{ defaultPrevented: false }], 'will-quit must fire once and never be prevented')
  assert.deepEqual(quitSeen, [0], 'quit must fire once with exit code 0 for electron-updater')
  const finalLog = readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')
  assert.match(finalLog, /final-line-before-tray-quit/)
})
