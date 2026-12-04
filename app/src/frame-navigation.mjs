// Subframe navigation guard for the main desktop window (`will-frame-navigate`).
// The desktop UI has no trusted app-origin iframes: only sandboxed HTML previews
// (`about:srcdoc`) and same-origin PDF `blob:` previews. Any subframe trying to leave
// `about:srcdoc` or navigate into the privileged app origin (or anywhere external) is
// refused fail-closed.
export function subframeNavigationAllowed(url, origin, frame = null) {
  if (typeof url !== 'string' || url === '') return false
  const frameUrl = typeof frame?.url === 'string' ? frame.url : ''
  const frameOrigin = typeof frame?.origin === 'string' ? frame.origin : ''
  const fromSandboxedPreview = frameUrl === 'about:srcdoc' || frameOrigin === 'null'

  // Once a frame is on an untrusted srcdoc or opaque sandboxed origin, never allow it
  // to navigate away to any URL (including the app origin, blob:, data:, or about:blank).
  if (fromSandboxedPreview) {
    return url === 'about:srcdoc'
  }

  // Initial mount of an inert or srcdoc preview iframe.
  if (url === 'about:blank' || url === 'about:srcdoc') return true

  // Same-origin blob: PDF preview iframe: fail closed unless `frame` is present and
  // explicitly proves it belongs to the trusted app origin (not missing, opaque, or srcdoc),
  // and the blob URL has a non-empty identifier after `blob:${origin}/`.
  if (typeof origin === 'string' && origin !== '') {
    const blobPrefix = `blob:${origin}/`
    if (
      frame != null
      && frameOrigin === origin
      && frameUrl !== 'about:srcdoc'
      && url.startsWith(blobPrefix)
      && url.length > blobPrefix.length
    ) {
      return true
    }
  }

  // Refuse all other subframe navigations, including the privileged app loopback origin.
  return false
}
