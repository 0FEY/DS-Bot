import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startApp, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()
Object.defineProperty(process, 'platform', { value: 'win32' })

before(async () => {
  await startApp({ acknowledged: false })
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
})

test('main window forwards app-command browser-backward/browser-forward once ready and pauses while a native card is open', async () => {
  const win = window()
  const contents = win.webContents

  // Before renderer reports ready, app-command is ignored.
  let prevented = 0
  win.emit('app-command', { preventDefault: () => { prevented += 1 } }, 'browser-backward')
  assert.equal(contents.sent.filter(([ch]) => ch === 'ds-bot:navigate-history').length, 0)
  assert.equal(prevented, 0)

  // Complete host boot + renderer ready handshake.
  hostState.release()
  await handOff()

  win.emit('app-command', { preventDefault: () => { prevented += 1 } }, 'browser-backward')
  win.emit('app-command', { preventDefault: () => { prevented += 1 } }, 'browser-forward')
  win.emit('app-command', { preventDefault: () => { prevented += 1 } }, 'browser-refresh')

  assert.deepEqual(
    contents.sent.filter(([ch]) => ch === 'ds-bot:navigate-history'),
    [
      ['ds-bot:navigate-history', 'back'],
      ['ds-bot:navigate-history', 'forward'],
    ],
  )
  assert.equal(prevented, 2)

  // Open the first-close tray notice card: app-command prevents default but must not navigate behind a native app card.
  win.close()
  await waitFor(() => windowCards(win).length === 1, 'show the tray notice card')
  win.emit('app-command', { preventDefault: () => { prevented += 1 } }, 'browser-backward')
  assert.equal(contents.sent.filter(([ch]) => ch === 'ds-bot:navigate-history').length, 2)
  assert.equal(prevented, 3)

  // Dismiss the card and bring the window back: navigation resumes.
  answerCard(0, win)
  await waitFor(() => win.visible === false, 'hide the window after card answer')
  win.show()
  win.emit('app-command', { preventDefault: () => { prevented += 1 } }, 'browser-backward')
  assert.equal(contents.sent.filter(([ch]) => ch === 'ds-bot:navigate-history').length, 3)
  assert.equal(prevented, 4)
})

test('the app ends', async () => {
  app.quit()
})
