// Side Apps: the unified registry for the single right-hand sidebar (`BotPanel`).
// Built-in views (details, browser, side chat, workspace, Canvas, Reader) and future
// plugin-provided Side Apps all register through one contract here so the strip,
// width rules, layout minimums and view dispatch share a single source of truth.
// Design: docs/plans/2026-11-25-side-app-workbench.md. Everything here is pure.

// The window keeps this many chat columns' worth of room: the panel never takes it.
export const SIDE_MIN_CHAT = 420
export const FILE_TABS_MAX = 8
export const SOURCE_SHOW_MAX = 512 * 1024

// order: where the App's tabs sit on the strip. width: { min, initial, max } where max
// is a cap or null for "whatever the window leaves".
const BUILTIN_SIDE_APPS = {
  details: { id: 'details', order: 0, width: { min: 320, initial: 320, max: 520 }, files: false, source: 'builtin' },
  browser: { id: 'browser', order: 1, width: { min: 360, initial: 520, max: null }, files: false, source: 'builtin' },
  side: { id: 'side', order: 2, width: { min: 320, initial: 320, max: 520 }, files: false, source: 'builtin' },
  workspace: { id: 'workspace', order: 3, width: { min: 360, initial: 440, max: null }, files: false, source: 'builtin' },
  canvas: { id: 'canvas', order: 4, width: { min: 400, initial: 520, max: null }, files: true, extensions: ['.html', '.htm'], source: 'builtin' },
  reader: { id: 'reader', order: 5, width: { min: 360, initial: 520, max: 720 }, files: true, extensions: ['.md', '.markdown', '.mdx'], source: 'builtin' },
}

const normWidth = (w) => {
  const min = Number.isFinite(w?.min) && w.min >= 240 ? Math.round(w.min) : 360
  const max = w?.max === null ? null : (Number.isFinite(w?.max) && w.max >= min ? Math.round(w.max) : null)
  const raw = Number.isFinite(w?.initial) ? Math.round(w.initial) : Math.max(min, 480)
  return { min, initial: max === null ? Math.max(min, raw) : Math.max(min, Math.min(max, raw)), max }
}

const registry = new Map(Object.entries(BUILTIN_SIDE_APPS).map(([id, s]) => [id, { ...s, width: { ...s.width } }]))
const listeners = new Set()
let version = 0

export const SIDE_APPS = {}
export const PANEL_MINIMUMS = {}

const sync = () => {
  for (const k of Object.keys(SIDE_APPS)) if (!registry.has(k)) { delete SIDE_APPS[k]; delete PANEL_MINIMUMS[k] }
  for (const [id, e] of registry) { SIDE_APPS[id] = e; PANEL_MINIMUMS[id] = e.width.min }
}
sync()

const notify = () => { version += 1; sync(); for (const fn of [...listeners]) fn() }

export function subscribeSideApps(fn) {
  if (typeof fn !== 'function') return () => {}
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
export const sideAppsVersion = () => version

export function registerSideApp(spec) {
  const id = typeof spec?.id === 'string' ? spec.id.trim() : ''
  if (!id) throw new Error('Side App id must be non-empty')
  if (registry.get(id)?.source === 'builtin') throw new Error(`Cannot overwrite built-in Side App "${id}"`)
  const entry = {
    id, order: Number.isFinite(spec.order) ? spec.order : 100, width: normWidth(spec.width), files: spec.files === true,
    ...(Array.isArray(spec.extensions) ? { extensions: spec.extensions.map(e => String(e).toLowerCase()) } : {}),
    ...(spec.icon !== undefined ? { icon: spec.icon } : {}),
    ...(spec.label !== undefined ? { label: spec.label } : {}),
    ...(typeof spec.render === 'function' ? { render: spec.render } : {}),
    ...(typeof spec.pluginId === 'string' && spec.pluginId ? { pluginId: spec.pluginId } : {}),
    source: spec.source === 'builtin' ? 'builtin' : 'plugin',
  }
  registry.set(id, entry)
  notify()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (registry.get(id) === entry) { registry.delete(id); notify() }
  }
}

export function attachSideAppView(id, bindings) {
  const cur = registry.get(id)
  if (!cur || !bindings || typeof bindings !== 'object') return undefined
  const next = { ...cur, ...(bindings.icon !== undefined ? { icon: bindings.icon } : {}), ...(bindings.label !== undefined ? { label: bindings.label } : {}), ...(typeof bindings.render === 'function' ? { render: bindings.render } : {}) }
  registry.set(id, next)
  notify()
  return next
}

export const getSideApp = id => (typeof id === 'string' ? registry.get(id) : undefined)
export const listSideApps = () => [...registry.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
export const isSideApp = id => typeof id === 'string' && registry.has(id)
export const isFileApp = id => getSideApp(id)?.files === true
export const panelMinWidthOf = view => getSideApp(view)?.width.min ?? 320
export const defaultWidthOf = view => getSideApp(view)?.width.initial ?? 320

/**
 * The width range of an App in a window whose panel-and-chat room is `room`.
 * @returns {[number, number]} the low and high bound; high never drops below low
 */
export function widthRangeOf(view, room) {
  const { min, max } = (getSideApp(view) ?? BUILTIN_SIDE_APPS.details).width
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
