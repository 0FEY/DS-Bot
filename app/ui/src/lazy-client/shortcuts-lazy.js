// Desktop-only lazy wrapper for shortcuts.js: keeps keyboard matching and modal resolution
// eager while only downloading the ShortcutsDialog UI chunk when the cheatsheet opens.
import { createElement as h, Suspense, useRef } from 'react'
import { isMacPlatform, matchShortcutEvent } from '../../../../ds-bot/src/client/shortcuts-model.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'
import { getLiveShortcutContext, setLiveShortcutContext } from '../shortcut-context.js'

export { getLiveShortcutContext, isMacPlatform, setLiveShortcutContext }

export function resolveActiveModal(uiSnap, doc = typeof document === 'undefined' ? null : document) {
  if (!uiSnap) return null
  if (uiSnap.shortcuts) return 'shortcuts'
  if (uiSnap.palette) return 'palette'
  if (uiSnap.groupSearch) return 'groupSearch'
  if (uiSnap.releaseNotes) return 'dialog'
  if (uiSnap.memory) return 'memory'
  if (uiSnap.settings) return 'settings'
  if (uiSnap.newChat || uiSnap.exchange || uiSnap.voice || uiSnap.signIn) return 'dialog'
  if (uiSnap.inbox) return 'inbox'
  if (doc && typeof doc.querySelector === 'function' && doc.querySelector('[aria-modal="true"]')) return 'dialog'
  return null
}

export function matchGlobalShortcut(event, options = {}) {
  return matchShortcutEvent(event, options)
}

const loadShortcuts = createChunkLoader(
  () => import('../shortcuts.js'),
  /\/shortcuts(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyShortcutsDialog = createRetryableLazy(loadShortcuts, m => m.ShortcutsDialog)

export function ShortcutsDialog(props) {
  const everOpenedRef = useRef(false)
  if (props?.open) everOpenedRef.current = true
  if (!everOpenedRef.current) return null
  return h(Suspense, { fallback: null }, h(LazyShortcutsDialog, props))
}
