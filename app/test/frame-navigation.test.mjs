import assert from 'node:assert/strict'
import { test } from 'node:test'
import { subframeNavigationAllowed } from '../src/frame-navigation.mjs'

const ORIGIN = 'http://127.0.0.1:4321'

// Two ticket ids in the real format: randomBytes(24).toString('base64url'), 32 chars.
const T1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const T2 = 'ZyXwVuTsQrPoNmLkJiHgFeDcBa987654'

const canvasPath = (ticket, rest) => `${ORIGIN}/api/bot-canvas/${ticket}/${rest}`

// The trusted top-level app frame of the main window.
const MAIN_FRAME = { url: `${ORIGIN}/`, origin: ORIGIN, parent: null }

// Builds the frame Electron reports in `will-frame-navigate` (details.frame): the
// navigating frame's own url/origin plus its parent chain, nearest first.
const mockFrame = (self, ancestors = []) => {
  let parent = null
  for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
    parent = { url: ancestors[depth].url ?? '', origin: ancestors[depth].origin ?? '', parent }
  }
  return { url: self.url ?? '', origin: self.origin ?? '', parent }
}

// The two Canvas layers as the desktop app really nests them: a sandboxed outer wrapper
// iframe directly below the main window, and the untrusted document iframe inside it.
const outerMountFrame = () => mockFrame({ url: '', origin: 'null' }, [MAIN_FRAME])
const outerLoadedFrame = (ticket) => mockFrame({ url: canvasPath(ticket, 'entry.html'), origin: 'null' }, [MAIN_FRAME])
const innerDocFrame = (ticket) => mockFrame(
  { url: canvasPath(ticket, 'entry.html') + '?__canvas_doc=1', origin: 'null' },
  [{ url: canvasPath(ticket, 'entry.html'), origin: 'null' }, MAIN_FRAME],
)

test('subframes may initialize inert/srcdoc or same-origin PDF blob previews, never navigate to app origin or external URLs', () => {
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN), true)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN, { url: '', origin: ORIGIN }), true)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-456`, ORIGIN, { url: `blob:${ORIGIN}/pdf-123`, origin: ORIGIN }), true)

  // Fail closed for blob: when frame metadata is missing, empty-origin, or blob id is empty.
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN, null), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/pdf-123`, ORIGIN, { url: '', origin: '' }), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/`, ORIGIN, { url: '', origin: ORIGIN }), false)

  // Fail closed: no subframe may navigate into the privileged loopback app origin.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/settings`, ORIGIN), false)
  assert.equal(subframeNavigationAllowed('https://example.test/', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('file:///etc/passwd', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('data:text/html,<script>alert(1)</script>', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('http://127.0.0.1:4321.evil.test/', ORIGIN), false)
})

test('interactive srcdoc / opaque sandboxed preview frames cannot leave about:srcdoc via any scheme', () => {
  const srcdocFrame = { url: 'about:srcdoc', origin: 'null' }
  const opaqueFrame = { url: 'about:blank', origin: 'null' }

  for (const frame of [srcdocFrame, opaqueFrame]) {
    assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, frame), true)
    assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/escape`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('data:text/html,hi', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('https://attacker.example/', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, frame), false)
    // A bare opaque frame with no trusted parent chain is not a Canvas layer: no ticket.
    assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, frame), false)
  }

  // srcdoc confinement reaches descendants: a frame nested anywhere under a srcdoc
  // ancestor stays locked to srcdoc, even when its own url/origin look unsuspicious.
  const nestedInSrcdoc = mockFrame({ url: 'about:blank', origin: 'null' }, [
    { url: 'about:srcdoc', origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, nestedInSrcdoc), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/x`, ORIGIN, nestedInSrcdoc), false)
})

test('outer canvas wrapper frame may mount and switch tickets when its parent is the top-level app frame', () => {
  // First mount: the iframe starts opaque on about:blank before its first real navigation.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame()), true)

  // Reload of the same ticket (preview revision swaps re-navigate the live frame).
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?r=abc', ORIGIN, outerLoadedFrame(T1)), true)

  // Switching to another ticket (the user picks a different Canvas document).
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'other.html'), ORIGIN, outerLoadedFrame(T1)), true)

  // The same navigations without a trusted app-frame parent fail closed.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [])), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, null), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: `${ORIGIN}/`, origin: 'null', parent: null },
  ])), false)

  // An opaque parent that merely claims an app-origin url is not proof of trust.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: `${ORIGIN}/`, origin: 'null' },
  ])), false)

  // More than one ancestor means this is not the top-level mount position.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, mockFrame({ url: '', origin: 'null' }, [
    { url: 'about:blank', origin: 'null' }, MAIN_FRAME,
  ])), false)

  // The outer frame itself may never leave the canvas prefix.
  for (const bad of [
    `${ORIGIN}/`, `${ORIGIN}/settings`, `${ORIGIN}/api/bot`, 'about:blank',
    'https://attacker.example/', 'file:///etc/passwd', 'data:text/html,hi',
    'javascript:alert(1)', `blob:${ORIGIN}/escape`,
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerLoadedFrame(T1)), false, bad)
  }
})

test('inner canvas document frame stays confined to its own ticket', () => {
  // First mount of the untrusted document (wrapper nests it with ?__canvas_doc=1).
  const mounted = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html'), origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?__canvas_doc=1&r=abc', ORIGIN, mounted), true)

  // Self-navigation inside the same ticket: reload, query variants, sibling HTML pages
  // of the same entry directory, and assets nested deeper.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?r=def#frag', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'sibling.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'sub/deep/page.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?__canvas_doc=1', ORIGIN, innerDocFrame(T1)), true)

  // Strictly refused: cross-ticket, the main app origin, canvas API-adjacent paths,
  // external origins, and every other scheme.
  for (const bad of [
    canvasPath(T2, 'entry.html'),
    canvasPath(T2, 'entry.html') + '?__canvas_doc=1',
    `${ORIGIN}/`,
    `${ORIGIN}/settings`,
    `${ORIGIN}/api/bot`,
    `${ORIGIN}/api/bot-canvas`,
    `${ORIGIN}/api/bot-canvas/`,
    'https://attacker.example/',
    'http://127.0.0.1:4321.evil.test/',
    'file:///etc/passwd',
    'data:text/html,hi',
    'javascript:alert(1)',
    `blob:${ORIGIN}/escape`,
    'about:blank',
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }

  // about:srcdoc stays allowed for every opaque frame, the untrusted document included:
  // it can only unload the frame into inert sandboxed content (the sandbox attribute is
  // reapplied on every navigation), so it is no escape. This matches the global srcdoc
  // invariant and keeps srcdoc iframes a Canvas document embeds for itself working.
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, innerDocFrame(T1)), true)
})

test('canvas ticket traversal and encoding tricks fail closed', () => {
  // new URL resolves dot segments (raw or percent-encoded): escaping above the ticket
  // leaves the canvas prefix entirely, so these are plain app-origin paths — refused.
  for (const frame of [innerDocFrame(T1), outerLoadedFrame(T1)]) {
    assert.equal(subframeNavigationAllowed(canvasPath(T1, '../../settings'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasPath(T1, '%2e%2e/%2e%2e/settings'), ORIGIN, frame), false)
  }

  // A ../ hop into another ticket normalizes to that ticket's plain path: the outer
  // wrapper may switch tickets anyway, but the untrusted document is refused.
  const cross = canvasPath(T1, `../${T2}/index.html`)
  assert.equal(subframeNavigationAllowed(cross, ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(cross, ORIGIN, outerLoadedFrame(T1)), true)

  // Percent-encoded slashes are never decoded into separators by the URL parser, and
  // the percent itself breaks the ticket charset.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/a%2fb/index.html`, ORIGIN, outerMountFrame()), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/%41bcdefghijklmnopqrstuvwxyz01234/index.html`, ORIGIN, outerMountFrame()), false)

  // Malformed or foreign tickets: empty, too short, too long, or non-ticket characters.
  for (const bad of [
    `${ORIGIN}/api/bot-canvas//index.html`,
    `${ORIGIN}/api/bot-canvas/short12/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1}${T1}x/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1.slice(0, 31)}+/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1.slice(0, 31)}./index.html`,
    `${ORIGIN}/api/bot-canvas/${T1.slice(0, 31)}%25/index.html`,
    `${ORIGIN}/api/bot-canvas/${T1}`,
    `${ORIGIN}/api/bot-canvas/${T1}/`,
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerMountFrame()), false, bad)
  }

  // Ticket charset edge: base64url admits '-' and '_' and these well-formed ids pass.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/${'-'.repeat(16)}/index.html`, ORIGIN, outerMountFrame()), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/${'_'.repeat(32)}/index.html`, ORIGIN, outerMountFrame()), true)
})

test('third-level frames nested below the untrusted canvas document keep the same confinement', () => {
  const grandchild = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html') + '?__canvas_doc=1', origin: 'null' },
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
    MAIN_FRAME,
  ])
  // Same ticket is fine...
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'nested.html'), ORIGIN, grandchild), true)
  // ...but the nearest canvas ancestor decides, so cross-ticket, main-site and external
  // escapes are refused no matter which layer they target.
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'nested.html'), ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed('https://attacker.example/', ORIGIN, grandchild), false)

  // A hostile intermediate frame cannot launder the lineage: the nearest canvas
  // ancestor wins, never a deeper one in a different ticket.
  const laundered = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T2, 'evil.html'), origin: 'null' },
    { url: 'about:blank', origin: 'null' },
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
    MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'nested.html'), ORIGIN, laundered), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'nested.html'), ORIGIN, laundered), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/settings`, ORIGIN, laundered), false)
})

test('a canvas frame opened as the window top is still confined to its ticket', () => {
  // No app frame above it (direct link in a standalone window): the top frame itself is
  // the wrapper, and children below may only reach the same ticket — never switch it.
  const childOfTopWrapper = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
  ])
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?__canvas_doc=1', ORIGIN, childOfTopWrapper), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'other.html'), ORIGIN, childOfTopWrapper), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, childOfTopWrapper), false)
})

test('hostile or dying frame metadata fails closed instead of throwing', () => {
  // An ancestor whose getters throw (destroyed mid-navigation) breaks the chain there:
  // no trusted parent is proven, so the mount is refused and the guard survives.
  const dying = { url: '', origin: 'null' }
  Object.defineProperty(dying, 'parent', {
    get() {
      return {
        get url() { throw new Error('destroyed') },
        get origin() { throw new Error('destroyed') },
        get parent() { throw new Error('destroyed') },
      }
    },
  })
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, dying), false)
  assert.doesNotThrow(() => subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, dying))

  // A cyclic ancestor chain terminates at the depth cap instead of hanging.
  const cyclic = { url: '', origin: 'null' }
  cyclic.parent = cyclic
  assert.doesNotThrow(() => subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, cyclic))

  // Non-string urls are refused outright.
  for (const bad of ['', null, undefined, 42]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerMountFrame()), false)
  }
})
