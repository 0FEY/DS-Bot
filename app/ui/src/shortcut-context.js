// Shared live desktop shortcut context registry used by both eager app shell and lazy terminal/dialog chunks.
let liveShortcutContext = null

export function setLiveShortcutContext(provider) {
  liveShortcutContext = typeof provider === 'function' ? provider : null
  return () => {
    if (liveShortcutContext === provider) liveShortcutContext = null
  }
}

export function getLiveShortcutContext() {
  return liveShortcutContext ? liveShortcutContext() : {}
}
