// Side Apps: the panel's mount point. Each App the panel can show is a plain entry
// here (its id doubles as `ui.view`), so the panel, the strip, the widths and the
// layout rules read one table instead of each spelling the views out. The Canvas and
// Reader Apps live on workspace files; their tabs are plain data kept per subject.
// Design: docs/plans/2026-11-25-side-app-workbench.md. Everything here is pure.

// The window keeps this many chat columns' worth of room: the panel never takes it.
export const SIDE_MIN_CHAT = 420
export const FILE_TABS_MAX = 8
export const SOURCE_SHOW_MAX = 512 * 1024

// order: where the App's tabs sit on the strip. width: { min, initial, max } where max
// is a cap or null for "whatever the window leaves".
export const SIDE_APPS = {
  details: { id: 'details', order: 0, width: { min: 320, initial: 320, max: 520 }, files: false },
  browser: { id: 'browser', order: 1, width: { min: 360, initial: 520, max: null }, files: false },
  side: { id: 'side', order: 2, width: { min: 320, initial: 320, max: 520 }, files: false },
  task: { id: 'task', order: 3, width: { min: 320, initial: 320, max: 520 }, files: false },
  canvas: { id: 'canvas', order: 4, width: { min: 400, initial: 560, max: null }, files: true, extensions: ['.html', '.htm'] },
  reader: { id: 'reader', order: 5, width: { min: 360, initial: 480, max: 720 }, files: true, extensions: ['.md', '.markdown', '.mdx'] },
}

export const isSideApp = id => Object.hasOwn(SIDE_APPS, id)
export const isFileApp = id => SIDE_APPS[id]?.files === true
// What each App needs besides the chat, as frame-layout.js asks for it.
export const PANEL_MINIMUMS = Object.fromEntries(Object.entries(SIDE_APPS).map(([id, app]) => [id, app.width.min]))

/**
 * The width range of an App in a window whose panel-and-chat room is `room`.
 * @returns {[number, number]} the low and high bound; high never drops below low
 */
export function widthRangeOf(view, room) {
  const { min, max } = (SIDE_APPS[view] ?? SIDE_APPS.details).width
  const fits = room - SIDE_MIN_CHAT
  return [min, Math.max(min, max === null ? fits : Math.min(max, fits))]
}
export const clampWidth = (width, [low, high]) => Math.round(Math.max(low, Math.min(width, high)))

// ---- file tabs ------------------------------------------------------------------

// A file tab names a file by what the host signed (app, workspace tag, path), never by
// an absolute path: the key is only an identity, not a credential.
export const fileTabKey = (app, workspaceTag, displayPath) => `${app}\u0000${workspaceTag}\u0000${displayPath}`

export const MODES = ['preview', 'source', 'diff']
export const modeOf = value => (MODES.includes(value) ? value : 'preview')

/** A card or tool-result descriptor, validated; undefined for anything else. */
export function parseDescriptor(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (value.v !== 1 || !isFileApp(value.app)) return undefined
  if (typeof value.workspaceTag !== 'string' || value.workspaceTag === '') return undefined
  if (typeof value.displayPath !== 'string' || value.displayPath === '') return undefined
  const sessionId = typeof value.sessionId === 'string' && value.sessionId !== '' ? value.sessionId : undefined
  return {
    v: 1, app: value.app, workspaceTag: value.workspaceTag, displayPath: value.displayPath,
    ...(sessionId ? { sessionId } : {}),
    ...(MODES.includes(value.tab) ? { tab: value.tab } : {}),
  }
}

// The first line of an open tool's result is its descriptor as JSON.
export function descriptorFromResult(text) {
  const first = String(text ?? '').split('\n', 1)[0]
  if (!first.startsWith('{')) return undefined
  try { return parseDescriptor(JSON.parse(first)) } catch { return undefined }
}

// `asked` is whether the card or tool named a view: an open that names none leaves an
// open tab where it is, one that names `preview` too is a request to go back to it.
export const tabFromDescriptor = (descriptor, sessionId) => ({
  key: fileTabKey(descriptor.app, descriptor.workspaceTag, descriptor.displayPath),
  app: descriptor.app,
  workspaceTag: descriptor.workspaceTag,
  displayPath: descriptor.displayPath,
  sessionId: descriptor.sessionId ?? sessionId,
  mode: modeOf(descriptor.tab),
  asked: MODES.includes(descriptor.tab),
})

/** The file descriptor the host endpoints take, from a tab. */
export const fileOf = tab => ({ app: tab.app, displayPath: tab.displayPath, workspaceTag: tab.workspaceTag })

/** What `side-app-open` is asked when a card is reopened: the card's own conversation and file. */
export const reopenBody = tab => ({ app: tab.app, sessionId: tab.sessionId, file: fileOf(tab) })

/**
 * Open or focus a tab. An open tab is focused and keeps its own mode unless the
 * descriptor names one. A full strip refuses instead of dropping a tab that may hold
 * an unreviewed diff.
 * @returns {{tabs: object[], active: string|null, full: boolean}}
 */
export function openFileTab(tabs, tab) {
  const at = tabs.findIndex(item => item.key === tab.key)
  const stored = ({ asked: _asked, ...rest }) => rest
  if (at >= 0) {
    const asked = tab.asked === true || tab.mode !== 'preview'
    const next = tabs.map((item, index) => (index === at ? { ...item, sessionId: tab.sessionId ?? item.sessionId, ...(asked ? { mode: tab.mode } : {}) } : item))
    return { tabs: next, active: tab.key, full: false }
  }
  if (tabs.length >= FILE_TABS_MAX) return { tabs, active: null, full: true }
  return { tabs: [...tabs, stored(tab)], active: tab.key, full: false }
}

export const closeFileTab = (tabs, key) => tabs.filter(item => item.key !== key)
export const setTabMode = (tabs, key, mode) => tabs.map(item => (item.key === key ? { ...item, mode: modeOf(mode) } : item))

/** Every subject's tabs as storage keeps them, and back (a damaged entry is skipped). */
export const persistAll = all => Object.fromEntries(Object.entries(all ?? {}).filter(([, tabs]) => tabs.length > 0).map(([subject, tabs]) => [subject, persistTabs(tabs)]))
export function restoreAll(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const all = {}
  for (const [subject, tabs] of Object.entries(value)) {
    const restored = restoreTabs(tabs)
    if (restored.length > 0) all[subject] = restored
  }
  return all
}

/** The shortest label that tells same-named files apart: the name, else parent/name. */
export function tabLabels(tabs) {
  const name = path => path.split('/').pop()
  const counts = new Map()
  for (const tab of tabs) counts.set(name(tab.displayPath), (counts.get(name(tab.displayPath)) ?? 0) + 1)
  return new Map(tabs.map((tab) => {
    const parts = tab.displayPath.split('/')
    const own = parts.pop()
    return [tab.key, counts.get(own) > 1 && parts.length > 0 ? `${parts.at(-1)}/${own}` : own]
  }))
}

// What storage keeps of a subject's tabs: identity and mode, never text or addresses.
export const persistTabs = tabs => tabs.map(({ key, app, workspaceTag, displayPath, sessionId, mode }) => ({ key, app, workspaceTag, displayPath, sessionId, mode }))
export function restoreTabs(value) {
  if (!Array.isArray(value)) return []
  const tabs = []
  for (const item of value) {
    const descriptor = parseDescriptor({ v: 1, ...item, tab: item?.mode })
    if (descriptor === undefined) continue
    const tab = tabFromDescriptor(descriptor, typeof item.sessionId === 'string' ? item.sessionId : undefined)
    if (tab.sessionId === undefined || tabs.some(known => known.key === tab.key)) continue
    tabs.push(tab)
    if (tabs.length >= FILE_TABS_MAX) break
  }
  return tabs
}
