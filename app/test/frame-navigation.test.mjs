import assert from 'node:assert/strict'
import { test } from 'node:test'
import { subframeNavigationAllowed } from '../src/frame-navigation.mjs'

const ORIGIN = 'http://127.0.0.1:4321'

// Two ticket ids in the real format: randomBytes(24).toString('base64url'), 32 chars.
const T1 = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
const T2 = 'ZyXwVuTsQrPoNmLkJiHgFeDcBa987654'

// The two canvas routes of one ticket: the host-generated wrapper and the inner
// untrusted document, served raw so relative links never re-enter the wrapper.
const canvasPath = (ticket, rest) => `${ORIGIN}/api/bot-canvas/${ticket}/${rest}`
const canvasDocPath = (ticket, rest) => `${ORIGIN}/api/bot-canvas/doc/${ticket}/${rest}`

// The trusted top-level app frame of the main window.
const MAIN_FRAME = { url: `${ORIGIN}/`, origin: ORIGIN, parent: null }

// The details object Electron 44 passes to `will-frame-navigate` / `will-redirect`:
// the initiator is a WebFrameMain, so a trusted initiation is one whose frame sits on
// the app origin.
const trustedDetails = { initiator: { url: `${ORIGIN}/`, origin: ORIGIN } }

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
  { url: canvasDocPath(ticket, 'entry.html'), origin: 'null' },
  [{ url: canvasPath(ticket, 'entry.html'), origin: 'null' }, MAIN_FRAME],
)

test('subframes may initialize inert/srcdoc or same-origin PDF blob previews, never navigate to app origin or external URLs', () => {
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN), true)
  // Inert about: pages keep their #fragment forms: navigating to about:srcdoc#anchor
  // is as inert as the fragment-free one, while queries and other about: paths are not.
  assert.equal(subframeNavigationAllowed('about:srcdoc#frag', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank#frag', ORIGIN), true)
  assert.equal(subframeNavigationAllowed('about:blank?x=1', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('about:srcdoc?x=1', ORIGIN), false)
  assert.equal(subframeNavigationAllowed('about:blank/', ORIGIN), false)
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
    assert.equal(subframeNavigationAllowed('about:srcdoc#section', ORIGIN, frame), true)
    assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/escape`, ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('data:text/html,hi', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('https://attacker.example/', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed('about:blank#frag', ORIGIN, frame), false)
    // A bare opaque frame with no trusted parent chain is not a Canvas layer: no ticket.
    assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, frame), false)
  }

  // srcdoc confinement reaches descendants: a frame nested anywhere under a srcdoc
  // ancestor stays locked to srcdoc, even when its own url/origin look unsuspicious.
  const nestedInSrcdoc = mockFrame({ url: 'about:blank', origin: 'null' }, [
    { url: 'about:srcdoc', origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, nestedInSrcdoc), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, nestedInSrcdoc), false)
  assert.equal(subframeNavigationAllowed(`blob:${ORIGIN}/x`, ORIGIN, nestedInSrcdoc), false)
})

test('outer canvas wrapper frame may mount and switch tickets when its parent is the top-level app frame', () => {
  // First mount: requires both the trusted top-level app parent and a trusted app initiator;
  // omitting `details` fails closed instead of skipping the initiator check.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame()), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), trustedDetails), true)

  // Reload of the same ticket (preview revision swaps re-navigate the live frame).
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html') + '?r=abc', ORIGIN, outerLoadedFrame(T1), trustedDetails), true)

  // Switching to another ticket (the user picks a different Canvas document).
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'other.html'), ORIGIN, outerLoadedFrame(T1), trustedDetails), true)

  // The inner /doc/ route is never a valid direct child of the app page: the outer mount
  // may only ever target the wrapper, however trusted the parent chain and initiator are.
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, outerMountFrame()), false)

  // When the event details are carried, the navigation must be initiated by the trusted
  // app origin itself: an opaque or foreign initiator — or none at all — fails closed.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: null }), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), {}), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: { url: '', origin: 'null' } }), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: { url: 'https://evil.example/', origin: 'https://evil.example' } }), false)
  // An initiator on the app origin of another port or host is still a foreign frame.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), { initiator: { url: 'http://127.0.0.1:9999/', origin: 'http://127.0.0.1:9999' } }), false)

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
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerLoadedFrame(T1), trustedDetails), false, bad)
  }
})

test('inner canvas document frame stays confined to the inner route of its own ticket', () => {
  // First mount of the untrusted document: the wrapper nests it at the /doc/ route.
  const mounted = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html'), origin: 'null' }, MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, mounted), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html') + '?r=abc', ORIGIN, mounted), true)

  // Self-navigation inside the same ticket: reload, query variants, sibling HTML pages
  // of the same entry directory, and assets nested deeper — all on the /doc/ route.
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html') + '?r=def#frag', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'sibling.html'), ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'sub/deep/page.html'), ORIGIN, innerDocFrame(T1)), true)

  // Navigating back to a wrapper path of the SAME ticket would re-nest the shell around
  // the document: refused as strictly as a cross-ticket or external escape.
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'sibling.html'), ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T2, 'entry.html'), ORIGIN, innerDocFrame(T1)), false)

  // Inert about:blank / about:srcdoc (including #fragments) stay allowed for the untrusted
  // document: they can only unload the frame into inert sandboxed content (the sandbox
  // attribute is reapplied on every navigation), so they are no escape. This also keeps
  // srcdoc iframes a Canvas document embeds for itself working.
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed('about:srcdoc#frag', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, innerDocFrame(T1)), true)
  assert.equal(subframeNavigationAllowed('about:blank#frag', ORIGIN, innerDocFrame(T1)), true)

  // Strictly refused: cross-ticket doc paths, the main app origin, canvas API-adjacent
  // paths, external origins, and every other scheme.
  for (const bad of [
    canvasDocPath(T2, 'entry.html'),
    canvasDocPath(T2, 'sub/deep/page.html'),
    `${ORIGIN}/`,
    `${ORIGIN}/settings`,
    `${ORIGIN}/api/bot`,
    `${ORIGIN}/api/bot-canvas`,
    `${ORIGIN}/api/bot-canvas/`,
    `${ORIGIN}/api/bot-canvas/doc`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}/`,
    'https://attacker.example/',
    'http://127.0.0.1:4321.evil.test/',
    'file:///etc/passwd',
    'data:text/html,hi',
    'javascript:alert(1)',
    `blob:${ORIGIN}/escape`,
    'about:srcdoc?x=1',
    'about:blank?x=1',
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }
})

test('canvas ticket traversal and encoding tricks fail closed', () => {
  // new URL resolves dot segments (raw or percent-encoded): escaping above the ticket
  // leaves the canvas prefix entirely, so these are plain app-origin paths — refused.
  for (const frame of [innerDocFrame(T1), outerLoadedFrame(T1)]) {
    assert.equal(subframeNavigationAllowed(canvasDocPath(T1, '../../settings'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasDocPath(T1, '%2e%2e/%2e%2e/settings'), ORIGIN, frame), false)
    assert.equal(subframeNavigationAllowed(canvasPath(T1, '../../settings'), ORIGIN, frame), false)
  }

  // A ../ hop into another ticket normalizes to that ticket's plain path: refused for the
  // untrusted document on either layer; the outer wrapper may still switch tickets, but
  // the traversal form can never turn a wrapper target into a doc target.
  const cross = canvasDocPath(T1, `../${T2}/index.html`)
  assert.equal(subframeNavigationAllowed(cross, ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(cross, ORIGIN, outerLoadedFrame(T1), trustedDetails), false)

  // Percent-encoded slashes are never decoded into separators by the URL parser, and
  // the percent itself breaks the ticket charset — on either layer.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/a%2fb/index.html`, ORIGIN, outerMountFrame(), trustedDetails), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/doc/a%2fb/index.html`, ORIGIN, innerDocFrame(T1)), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/%41bcdefghijklmnopqrstuvwxyz01234/index.html`, ORIGIN, outerMountFrame(), trustedDetails), false)
  // An encoded spelling of the doc segment is not the doc segment: it lands in the ticket
  // position of the wrapper layer, where the percent fails the charset.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/%64oc/${T1}/index.html`, ORIGIN, outerMountFrame(), trustedDetails), false)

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
    // The same malformations on the inner route.
    `${ORIGIN}/api/bot-canvas/doc//index.html`,
    `${ORIGIN}/api/bot-canvas/doc/short12/index.html`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}`,
    `${ORIGIN}/api/bot-canvas/doc/${T1}/`,
    // `doc` itself is three characters: it can never be a ticket, so `/doc/doc/…` has no
    // valid ticket either.
    `${ORIGIN}/api/bot-canvas/doc/index.html`,
    `${ORIGIN}/api/bot-canvas/doc/doc/index.html`,
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerMountFrame(), trustedDetails), false, bad)
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }

  // Ticket charset edge: base64url admits '-' and '_' and these well-formed ids pass.
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/${'-'.repeat(16)}/index.html`, ORIGIN, outerMountFrame(), trustedDetails), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/api/bot-canvas/${'_'.repeat(32)}/index.html`, ORIGIN, outerMountFrame(), trustedDetails), true)
})

test('third-level frames nested below the untrusted canvas document keep the same confinement', () => {
  const grandchild = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasDocPath(T1, 'entry.html'), origin: 'null' },
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
    MAIN_FRAME,
  ])
  // Same ticket on the inner route is fine...
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'nested.html'), ORIGIN, grandchild), true)
  // ...but the nearest canvas ancestor decides, so cross-ticket, wrapper re-nesting,
  // main-site and external escapes are refused no matter which layer they target.
  assert.equal(subframeNavigationAllowed(canvasDocPath(T2, 'nested.html'), ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'nested.html'), ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed('https://attacker.example/', ORIGIN, grandchild), false)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, grandchild), true)
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, grandchild), true)

  // A hostile intermediate frame cannot launder the lineage: the nearest canvas
  // ancestor wins, never a deeper one in a different ticket.
  const laundered = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasDocPath(T2, 'evil.html'), origin: 'null' },
    { url: 'about:blank', origin: 'null' },
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
    MAIN_FRAME,
  ])
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'nested.html'), ORIGIN, laundered), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T2, 'nested.html'), ORIGIN, laundered), true)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/settings`, ORIGIN, laundered), false)
})

test('a canvas frame opened as the window top is still confined to its ticket', () => {
  // No app frame above it (direct link in a standalone window): the top frame itself is
  // the wrapper, and children below may only reach the inner route of the same ticket —
  // never switch it, never re-enter the wrapper layer.
  const childOfTopWrapper = mockFrame({ url: '', origin: 'null' }, [
    { url: canvasPath(T1, 'entry.html'), origin: 'null' },
  ])
  assert.equal(subframeNavigationAllowed(canvasDocPath(T1, 'entry.html'), ORIGIN, childOfTopWrapper), true)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, childOfTopWrapper), false)
  assert.equal(subframeNavigationAllowed(canvasDocPath(T2, 'other.html'), ORIGIN, childOfTopWrapper), false)
  assert.equal(subframeNavigationAllowed(`${ORIGIN}/`, ORIGIN, childOfTopWrapper), false)
})

test('a frame nested inside the inner document cannot use the wrapper layer of any ticket', () => {
  // Even the wrapper of the very ticket the document belongs to is off limits: serving
  // it would wrap the next page in a fresh shell and re-open the nesting loop.
  for (const bad of [
    canvasPath(T1, 'entry.html'),
    canvasPath(T1, 'entry.html') + '?r=1',
    canvasPath(T2, 'entry.html'),
  ]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, innerDocFrame(T1)), false, bad)
  }
})

test('hostile or dying frame metadata fails closed instead of throwing', () => {
  // An ancestor whose getters throw (destroyed mid-navigation) refuses everything:
  // no trusted parent is proven, no lineage is trusted, and the guard survives.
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
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, dying), false)
  assert.doesNotThrow(() => subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, dying))

  // The navigating frame's own getters throwing fails just as closed: a throwing parent
  // getter is not the same as a null parent (top frame).
  const throwingSelf = {
    get url() { throw new Error('destroyed') },
    get origin() { throw new Error('destroyed') },
    get parent() { throw new Error('destroyed') },
  }
  assert.equal(subframeNavigationAllowed('about:srcdoc', ORIGIN, throwingSelf), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, throwingSelf), false)
  assert.doesNotThrow(() => subframeNavigationAllowed('about:blank', ORIGIN, throwingSelf))

  // A throwing parent getter on an otherwise normal frame: not a top-level proof.
  const throwingParent = { url: '', origin: 'null' }
  Object.defineProperty(throwingParent, 'parent', { get() { throw new Error('destroyed') } })
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, throwingParent), false)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, throwingParent), false)

  // A destroyed initiator frame throws its getters too, and closes the decision even
  // where the initiator proof would not have been needed.
  const brokenInitiator = {}
  Object.defineProperty(brokenInitiator, 'initiator', { get() { throw new Error('destroyed') } })
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), brokenInitiator), false)
  assert.equal(subframeNavigationAllowed('about:blank', ORIGIN, mockFrame({ url: '', origin: ORIGIN }, [MAIN_FRAME]), brokenInitiator), false)
  const throwingInitiatorFrame = {
    initiator: {
      get url() { throw new Error('destroyed') },
      get origin() { throw new Error('destroyed') },
    },
  }
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, outerMountFrame(), throwingInitiatorFrame), false)
  assert.doesNotThrow(() => subframeNavigationAllowed('about:blank', ORIGIN, outerMountFrame(), throwingInitiatorFrame))

  // A cyclic ancestor chain never terminates: the depth cap stops the walk and the
  // unprovable lineage fails closed instead of hanging.
  const cyclic = { url: '', origin: 'null' }
  cyclic.parent = cyclic
  assert.doesNotThrow(() => subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, cyclic))
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, cyclic), false)

  // Non-string urls are refused outright.
  for (const bad of ['', null, undefined, 42]) {
    assert.equal(subframeNavigationAllowed(bad, ORIGIN, outerMountFrame()), false)
  }
})

test('a lineage deeper than the depth cap never proves the trusted mount position', () => {
  // Thirty-three about:blank ancestors above the real main frame: the walk truncates,
  // the app frame is never reached, and the mount is refused fail-closed.
  const deepAncestors = Array.from({ length: 40 }, () => ({ url: 'about:blank', origin: 'null' }))
  deepAncestors.push(MAIN_FRAME)
  const deep = mockFrame({ url: '', origin: 'null' }, deepAncestors)
  assert.equal(subframeNavigationAllowed(canvasPath(T1, 'entry.html'), ORIGIN, deep, trustedDetails), false)
})
