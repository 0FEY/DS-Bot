// Tracks an in-progress workspace FileTree/search drag inside the same window so Electron's
// native `webContents.startDrag` (which cancels HTML5 custom MIME payloads to allow OS drag-out
// to Finder/IDEs) still drops as an `@file` reference when released onto the Chat composer.
const DRAG_TTL_MS = 15_000

let activeDrag = null
let listenersInstalled = false

function clearActiveDrag() {
  activeDrag = null
}

function ensureCleanupListeners() {
  if (listenersInstalled || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  listenersInstalled = true
  window.addEventListener('dragend', clearActiveDrag, true)
  window.addEventListener('pointerup', clearActiveDrag, true)
}

export function setActiveWorkspaceDrag(entry) {
  if (!entry || typeof entry.path !== 'string' || entry.path === '') {
    activeDrag = null
    return
  }
  ensureCleanupListeners()
  activeDrag = {
    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
    path: entry.path,
    root: typeof entry.root === 'string' ? entry.root : '',
    kind: entry.kind === 'dir' ? 'dir' : 'file',
    startedAt: Date.now(),
  }
}

export function peekActiveWorkspaceDrag() {
  if (!activeDrag) return null
  if (Date.now() - activeDrag.startedAt > DRAG_TTL_MS) {
    activeDrag = null
    return null
  }
  return activeDrag
}

export function consumeActiveWorkspaceDrag() {
  const current = peekActiveWorkspaceDrag()
  activeDrag = null
  return current
}
