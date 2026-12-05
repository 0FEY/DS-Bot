import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startAct, startApp, startState, teamWindows, trayMenu, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

let win
let contents
const loaded = () => {
  contents.emit('did-finish-load')
  state.ipc.get('ds-bot:ready')(mainFrameEvent())
}
const mainFrameEvent = () => ({ sender: contents, senderFrame: contents.mainFrame })
const gone = (reason, exitCode) => contents.emit('render-process-gone', {}, { reason, exitCode })
const log = () => readFileSync(join(paths.userData, 'logs', 'main.log'), 'utf8')

before(async () => {
  await startApp()
  await waitFor(() => window() !== undefined, 'build the team window')
  win = window()
  contents = win.webContents
  hostState.release()
  await handOff()
  // The fake window records the launch request but does not follow the Host's redirect.
  const url = new URL(win.url)
  url.searchParams.delete('token')
  win.url = url.href
  contents.mainFrame.url = url.href
  loaded()
})

after(() => app.quit())

test('a gone team renderer reloads automatically at most once without restarting the Host or replaying sends', async () => {
  const before = {
    hostStarts: hostState.starts, hostStops: hostState.stops, hostMessages: hostState.sent.length,
    windows: teamWindows().length, loads: win.loaded.length, url: contents.getURL(),
  }
  const navigation = ['ds-bot:open-session', 'bot-recovery-fixture']
  const opens = () => contents.sent.filter(([channel]) => channel === navigation[0])
  state.ipc.get('ds-bot:tray-bots')(mainFrameEvent(), { bots: [{ id: navigation[1], name: 'Recovery fixture', state: 'idle' }] })
  const trayBot = trayMenu().find(item => item.label === 'Recovery fixture')
  assert.ok(trayBot, 'the recent Bot remains available from the tray')

  const reloads = contents.reloads
  gone('crashed', -1073741819)
  await waitFor(() => contents.reloads > reloads, 'reload the crashed renderer', 1500)
  assert.equal(contents.reloads, reloads + 1)
  assert.equal(hostState.starts, before.hostStarts)
  assert.equal(hostState.stops, before.hostStops)
  assert.equal(teamWindows().length, before.windows)
  assert.equal(win.loaded.length, before.loads, 'recovery does not use a second launch URL')
  assert.equal(contents.getURL(), before.url, 'the existing renderer URL is retained')

  trayBot.click()
  assert.deepEqual(opens(), [], 'tray navigation waits for renderer readiness')
  loaded()
  assert.deepEqual(opens(), [navigation], 'the new renderer receives the requested conversation exactly once')
  loaded()
  assert.deepEqual(opens(), [navigation])

  gone('oom', -1073741820)
  await waitFor(() => startState()?.view === 'viewFailed', 'show the recovery page after the repeat renderer exit', 1500)
  assert.equal(contents.reloads, reloads + 1, 'another failure after only a moment of readiness does not cause a retry loop')
  const firstExit = /reason=crashed[^\n]*exitCode=-1073741819/u
  const repeatExit = /reason=oom[^\n]*exitCode=-1073741820/u
  await waitFor(() => {
    const diagnostics = log()
    return firstExit.test(diagnostics) && repeatExit.test(diagnostics)
  }, 'log both renderer exit reasons with their exit codes')

  await startAct('reloadView')
  assert.equal(contents.reloads, reloads + 2, 'the user can retry the team view from the recovery page')
  loaded()
  await waitFor(() => win.visible, 'show the team window after manual recovery')
  assert.deepEqual(opens(), [navigation])
  assert.equal(hostState.starts, before.hostStarts)
  assert.equal(hostState.stops, before.hostStops)
  assert.equal(hostState.sent.length, before.hostMessages, 'renderer recovery sends no Host mutations')
})

test('locale sync skips a disposed frame and resumes after a successful load', () => {
  loaded()
  const send = contents.send
  const frame = contents.mainFrame
  const localeUpdates = () => contents.sent.filter(([channel]) => channel === 'ds-bot:system-language')
  let disposed = false
  let failedSend = 0
  contents.send = (channel, ...args) => {
    if (disposed && channel === 'ds-bot:system-language') {
      failedSend += 1
      throw new Error('Render frame was disposed before WebFrameMain could be accessed')
    }
    send(channel, ...args)
  }
  try {
    const url = new URL(contents.getURL())
    contents.emit('did-start-navigation', { url: url.href, isMainFrame: true, isSameDocument: false })
    disposed = true
    assert.doesNotThrow(() => win.emit('focus'))
    assert.equal(failedSend, 0, 'do not attempt locale delivery before the main frame is available')
    disposed = false
    contents.mainFrame = { ...frame }
    const priorUpdates = localeUpdates().length
    loaded()
    assert.deepEqual(localeUpdates().slice(priorUpdates), [['ds-bot:system-language', 'en-US']])
    disposed = true
    assert.doesNotThrow(() => win.emit('focus'), 'one frame disappearing between guard and send is harmless')
    assert.equal(failedSend, 1, 'exercise the disappearance during an otherwise valid send')
  } finally {
    contents.send = send
    contents.mainFrame = frame
  }
})
