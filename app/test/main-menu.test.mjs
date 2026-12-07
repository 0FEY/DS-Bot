// The application menu of macOS keeps its standard Quit (⌘Q) alongside the tray's Quit,
// and delegates Close (⌘W) / Reload (⌘R) to the main renderer before falling back to window actions.
import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import { app, FakeWindow, state } from './helpers/fake-electron.mjs'
import { handOff, startApp, waitFor, window as teamWindow } from './helpers/app-harness.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

// The menu of macOS is the menu of the app on macOS.
Object.defineProperty(process, 'platform', { value: 'darwin' })

before(async () => { await startApp({ packaged: false }) })

test('the application menu of macOS keeps standard Quit alongside the tray and routes ⌘W / ⌘R', async () => {
  await waitFor(() => state.menus.length > 0, 'set the menu')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const menu = state.menus.at(-1).template
  const items = menu[0].submenu
  assert.equal(menu[0].label, 'DS Bot', 'the menu of the app')
  assert.deepEqual(items.at(-1), { role: 'quit' }, 'ends with the standard macOS Quit role (⌘Q)')
  assert.deepEqual(items.at(-2), { type: 'separator' }, 'separated from the hide entries')
  // The menu keeps the rest of macOS: about, services and the hiding of the app.
  const roles = items.map(item => item.role).filter(Boolean)
  for (const role of ['about', 'services', 'hide', 'hideOthers', 'unhide', 'quit']) assert.ok(roles.includes(role), `the menu keeps ${role}`)

  const fileMenu = menu.find(item => item.role === 'fileMenu')
  assert.ok(Array.isArray(fileMenu?.submenu), 'fileMenu has an explicit submenu')
  const closeItem = fileMenu.submenu.find(item => item.accelerator === 'CommandOrControl+W')
  assert.equal(typeof closeItem?.click, 'function', 'Close item delegates via click handler instead of blind native close')

  const viewMenu = menu.find(item => item.role === 'viewMenu')
  assert.ok(Array.isArray(viewMenu?.submenu), 'viewMenu has an explicit submenu')
  const reloadItem = viewMenu.submenu.find(item => item.accelerator === 'CommandOrControl+R')
  assert.equal(typeof reloadItem?.click, 'function', 'Reload item delegates via click handler')
  for (const role of ['forceReload', 'toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen']) {
    assert.ok(viewMenu.submenu.some(item => item.role === role), `viewMenu keeps ${role}`)
  }
})

let mainWin

test('macOS File -> Close (⌘W) keeps the main window open when renderer closes an inner surface, and hides when unhandled', async () => {
  hostState.release()
  await waitFor(() => teamWindow() !== undefined, 'open the team window')
  await handOff()
  const win = mainWin = teamWindow()
  assert.equal(win.visible, true)

  const menu = state.menus.at(-1).template
  const closeItem = menu.find(item => item.role === 'fileMenu').submenu.find(item => item.accelerator === 'CommandOrControl+W')
  const replyEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame }

  // 1. Secondary window closes directly without asking mainWindow.
  const secondary = new FakeWindow({ title: 'Secondary' })
  let secondaryClosed = 0
  secondary.on('close', () => { secondaryClosed += 1 })
  const sentBefore = win.webContents.sent.length
  closeItem.click(closeItem, secondary)
  assert.equal(secondaryClosed, 1, 'secondary window closes immediately')
  assert.equal(win.webContents.sent.length, sentBefore, 'mainWindow is not queried for secondary window close')

  // 2. Main window with an active inner surface (lightbox / panel tab): renderer replies handled=true -> stays open.
  closeItem.click(closeItem, win)
  const firstCloseMsg = win.webContents.sent.filter(([ch]) => ch === 'ds-bot:close-active').at(-1)?.[1]
  assert.ok(firstCloseMsg?.id > 0, 'sent close-active IPC with positive request id')
  state.ipc.get('ds-bot:close-active-reply')(replyEvent, { id: firstCloseMsg.id, handled: true })
  await new Promise(resolve => { setTimeout(resolve, 450) })
  assert.equal(win.visible, true, 'main window remains visible when renderer handled close')

  // 3. Main window with no closable inner surface: renderer replies handled=false -> hides to tray.
  closeItem.click(closeItem, win)
  const secondCloseMsg = win.webContents.sent.filter(([ch]) => ch === 'ds-bot:close-active').at(-1)?.[1]
  assert.ok(secondCloseMsg?.id > firstCloseMsg.id)
  state.ipc.get('ds-bot:close-active-reply')(replyEvent, { id: secondCloseMsg.id, handled: false })
  await waitFor(() => win.visible === false, 'hide main window when nothing closable is open')

  // 4. Show window again and verify timeout fallback when renderer never replies.
  win.show()
  await waitFor(() => win.visible === true, 're-show main window')
  closeItem.click(closeItem, win)
  await waitFor(() => win.visible === false, 'fall back to closing window after timeout when renderer does not reply')
})

test('macOS View -> Reload (⌘R) delegates to renderer before reloading mainWindow', async () => {
  const win = mainWin
  win.show()
  await waitFor(() => win.visible === true, 'show main window for reload test')
  // The fake window records the launch request without following the Host's cookie redirect.
  const url = new URL(win.url)
  url.searchParams.delete('token')
  win.url = url.href
  win.webContents.mainFrame.url = url.href
  const menu = state.menus.at(-1).template
  const reloadItem = menu.find(item => item.role === 'viewMenu').submenu.find(item => item.accelerator === 'CommandOrControl+R')
  const replyEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  const reloadsBefore = win.webContents.reloads

  reloadItem.click(reloadItem, win)
  const firstReload = win.webContents.sent.filter(([ch]) => ch === 'ds-bot:reload-active').at(-1)?.[1]
  assert.ok(firstReload?.id > 0)
  state.ipc.get('ds-bot:reload-active-reply')(replyEvent, { id: firstReload.id, handled: true })
  await new Promise(resolve => { setTimeout(resolve, 450) })
  assert.equal(win.webContents.reloads, reloadsBefore, 'does not reload main window when panel handled reload')

  reloadItem.click(reloadItem, win)
  const secondReload = win.webContents.sent.filter(([ch]) => ch === 'ds-bot:reload-active').at(-1)?.[1]
  state.ipc.get('ds-bot:reload-active-reply')(replyEvent, { id: secondReload.id, handled: false })
  assert.equal(win.webContents.reloads, reloadsBefore + 1, 'reloads main window when renderer did not handle reload')
})

test('the app ends', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
