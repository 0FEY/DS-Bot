// Subframe navigation guard for the main desktop window (`will-frame-navigate`).
// The desktop UI has no trusted app-origin iframes: only sandboxed HTML previews
// (`about:srcdoc`), same-origin PDF `blob:` previews, and the two-layer sandboxed
// Canvas preview (`/api/bot-canvas/<ticketId>/...`). Any subframe trying to leave
// `about:srcdoc`, escape its Canvas ticket, or navigate into the privileged app
// origin (or anywhere external) is refused fail-closed.
//
// Canvas shape (see ds-bot/src/host/side-app.js): the app embeds a sandboxed iframe
// (`sandbox="allow-scripts"`, opaque origin) whose document is a host-generated static
// wrapper — no scripts of its own (`script-src 'none'`) — which nests a second sandboxed
// iframe carrying the untrusted Canvas HTML (`?__canvas_doc=1`). Both layers therefore
// report origin 'null', so the guard recognizes them by position in the frame tree:
//   - the outer wrapper's parent is the trusted top-level app frame;
//   - the untrusted document (and anything nested below it) has an ancestor already
//     inside one ticket, and may only ever navigate within that same ticket.

// Ticket ids are `randomBytes(24).toString('base64url')` in the Host: 32 characters
// of [A-Za-z0-9_-], never a slash, dot or percent. The length window accepts format
// drift without ever admitting path separators or encoding tricks.
const CANVAS_PREFIX = '/api/bot-canvas/'
const TICKET_ID = /^[A-Za-z0-9_-]{16,64}$/

// The ticket a same-origin http(s) URL belongs to, or undefined when the URL is not a
// well-formed canvas path (`/api/bot-canvas/<ticketId>/<non-empty rest>`). `new URL`
// has already resolved `.`/`..` (including percent-encoded dots), so a cross-ticket
// traversal shows up here as the other ticket's plain path and fails the same-ticket
// comparison; percent-encoded slashes stay encoded in `pathname` and the `%` itself
// fails the ticket charset.
function canvasTicketOf(rawUrl, origin) {
  if (typeof rawUrl !== 'string' || rawUrl === '' || typeof origin !== 'string' || origin === '') return undefined
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.origin !== origin) return undefined
  const pathname = parsed.pathname
  if (!pathname.startsWith(CANVAS_PREFIX)) return undefined
  const ticket = pathname.slice(CANVAS_PREFIX.length).split('/')[0]
  if (!TICKET_ID.test(ticket)) return undefined
  const rest = pathname.slice(CANVAS_PREFIX.length + ticket.length)
  if (!rest.startsWith('/') || rest.length < 2) return undefined
  return ticket
}

// Direct chain of ancestors (nearest first), read defensively: a frame that is being
// destroyed while its child navigates must fail closed, never throw the guard off.
function ancestorChain(frame) {
  const chain = []
  let current = null
  try {
    current = frame?.parent ?? null
  } catch {
    current = null
  }
  for (let depth = 0; current != null && depth < 32; depth += 1) {
    let url = ''
    let origin = ''
    let parent = null
    try {
      url = typeof current.url === 'string' ? current.url : ''
      origin = typeof current.origin === 'string' ? current.origin : ''
    } catch { /* leave empty */ }
    try {
      parent = current.parent ?? null
    } catch {
      parent = null
    }
    chain.push({ url, origin })
    current = parent
  }
  return chain
}

export function subframeNavigationAllowed(url, origin, frame = null) {
  if (typeof url !== 'string' || url === '') return false
  const frameUrl = typeof frame?.url === 'string' ? frame.url : ''
  const frameOrigin = typeof frame?.origin === 'string' ? frame.origin : ''

  // Once a frame is on an untrusted srcdoc document, never allow it to navigate away
  // to any URL (including the app origin, a Canvas ticket, blob:, data:, or about:blank).
  if (frameUrl === 'about:srcdoc') {
    return url === 'about:srcdoc'
  }

  const chain = ancestorChain(frame)

  // Anything nested inside a srcdoc preview inherits the same confinement: the preview's
  // markup is untrusted, so its descendants may reload as srcdoc but never reach the app
  // origin, a Canvas ticket, or any external URL.
  if (chain.some(entry => entry.url === 'about:srcdoc')) {
    return url === 'about:srcdoc'
  }

  // Canvas tickets: the only same-origin http(s) paths a subframe may ever navigate to.
  const targetTicket = canvasTicketOf(url, origin)
  if (targetTicket !== undefined) {
    // The untrusted Canvas document — and any frame nested below it — has an ancestor
    // inside one ticket and stays confined to exactly that ticket. Cross-ticket paths
    // (including dot-segment traversals `new URL` resolved into another ticket's plain
    // path) are refused.
    for (const entry of chain) {
      const ancestorTicket = canvasTicketOf(entry.url, origin)
      if (ancestorTicket !== undefined) {
        return ancestorTicket === targetTicket
      }
    }
    // The outer wrapper frame: its only navigator is the trusted app page itself (the
    // wrapper document is host-generated, carries `script-src 'none'`, and cannot run
    // script or navigate itself), so first mount and switching between tickets are both
    // safe — every canvas path is served sandboxed, and HTML responses are re-wrapped
    // into a fresh sandbox shell. It must still prove its parent is the top-level app
    // frame: exactly one ancestor, on the app origin.
    if (
      chain.length === 1
      && typeof origin === 'string' && origin !== ''
      && chain[0].origin === origin
    ) {
      return true
    }
    return false
  }

  // Any other frame on an opaque sandboxed origin that is not one of the recognized
  // Canvas layers above keeps the old confinement: it may reload as srcdoc, nothing else.
  if (frameOrigin === 'null') {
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
