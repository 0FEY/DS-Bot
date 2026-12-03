import assert from 'node:assert/strict'
import { test } from 'node:test'
import { subframeNavigationAllowed } from '../src/frame-navigation.mjs'

const ORIGIN = 'http://127.0.0.1:4321'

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
  }
})
