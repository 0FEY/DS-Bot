import { zoomKey } from './zoom-keys.mjs'

const FUNCTION_CODE = /^F([1-9]|1[0-2])$/

function isAltGrInput(input, platform) {
  if (input.key === 'AltGraph') return true
  if (Array.isArray(input.modifiers) && input.modifiers.some(m => String(m).toLowerCase() === 'altgraph')) return true
  // On Windows/Linux, Ctrl+Alt on non-function keys is reserved for AltGr character entry
  // (matching validateBinding in shortcuts-model.js) and must never hijack webpage typing.
  return platform !== 'darwin' && Boolean(input.control) && Boolean(input.alt) && !input.meta
    && !FUNCTION_CODE.test(typeof input.code === 'string' ? input.code : '')
}

/**
 * Matches an Electron `before-input-event` input record from a focused child Bot
 * WebContentsView against the active desktop shortcut whitelist synced from the window.
 * Guards IME composition, auto-repeat, window zoom keys, and AltGr character input on Windows/Linux.
 * @returns {string | null} matched shortcut command id, or null if not matched
 */
export function matchForwardedShortcut(input, bindings, platform = process.platform) {
  if (!input || input.type !== 'keyDown' || input.isComposing || input.isAutoRepeat) return null
  if (zoomKey(input, platform)) return null
  if (isAltGrInput(input, platform)) return null
  if (!Array.isArray(bindings) || bindings.length === 0) return null
  const mac = platform === 'darwin'
  for (const entry of bindings) {
    if (!entry || entry.code !== input.code) continue
    const wantMeta = mac ? entry.mod === true : false
    const wantCtrl = mac ? entry.ctrl === true : (entry.mod === true || entry.ctrl === true)
    if (Boolean(input.meta) === wantMeta
      && Boolean(input.control) === wantCtrl
      && Boolean(input.alt) === (entry.alt === true)
      && Boolean(input.shift) === (entry.shift === true)) {
      return entry.id
    }
  }
  return null
}

function matchesSurfaceLetter(input, letter, fallbackCode) {
  const key = typeof input.key === 'string' ? input.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key === letter
  return input.code === fallbackCode
}

/**
 * Matches non-macOS Ctrl+W / Ctrl+R inside a focused Bot browser WebContentsView so the host
 * window can close or reload the active browser tab when no native application menu exists.
 * macOS routes Cmd+W / Cmd+R through the native File/View menu items to avoid double triggers.
 * Uses layout-aware ASCII key matching (preventing AZERTY Ctrl+Z from closing tabs) with
 * physical code fallback for non-Latin keyboard layouts.
 * @returns {'close-active' | 'reload-active' | null}
 */
export function matchBrowserViewSurfaceAction(input, platform = process.platform) {
  if (platform === 'darwin') return null
  if (!input || input.type !== 'keyDown' || input.isComposing || input.isAutoRepeat) return null
  if (isAltGrInput(input, platform)) return null
  if (!input.control || input.meta || input.alt || input.shift) return null
  if (matchesSurfaceLetter(input, 'w', 'KeyW')) return 'close-active'
  if (matchesSurfaceLetter(input, 'r', 'KeyR')) return 'reload-active'
  return null
}

/**
 * Maps Electron BrowserWindow `app-command` names (Windows/Linux mouse side buttons and
 * browser navigation keys) to session-history directions.
 * @returns {'back' | 'forward' | null}
 */
export function appCommandHistoryDirection(command) {
  if (command === 'browser-backward') return 'back'
  if (command === 'browser-forward') return 'forward'
  return null
}
