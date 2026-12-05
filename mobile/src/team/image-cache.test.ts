import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clearAllImageCaches, fetchChatImage, fetchMarkdownImage, previewImageCache } from './image-cache.ts'

test('fetchChatImage deduplicates concurrent requests, bounds concurrency to 3, and caches binary responses', async () => {
  clearAllImageCaches()
  let active = 0
  let maxActive = 0
  let totalCalls = 0

  const callBinary = async (_endpoint: string, payload: unknown) => {
    totalCalls += 1
    active += 1
    if (active > maxActive) maxActive = active
    await new Promise(resolve => setTimeout(resolve, 15))
    active -= 1
    const id = (payload as { attachmentId: string }).attachmentId
    return {
      value: { mime: 'image/jpeg', preview: true } as never,
      binary: new TextEncoder().encode(`img:${id}`),
    }
  }

  // Fire 6 distinct images + 2 duplicates simultaneously.
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'b']
  const uris = await Promise.all(ids.map(id => fetchChatImage(
    async () => { throw new Error('expected binary') },
    callBinary,
    'sess-1',
    id,
    true,
  )))

  assert.equal(totalCalls, 6, 'duplicate in-flight requests must be coalesced')
  assert.ok(maxActive <= 3, `expected max 3 concurrent fetches, saw ${maxActive}`)
  assert.equal(uris[0], uris[6])
  assert.equal(uris[1], uris[7])
  assert.equal(previewImageCache.size(), 6)

  // Subsequent fetch hits LRU cache with zero RPCs.
  await fetchChatImage(async () => { throw new Error('unexpected') }, callBinary, 'sess-1', 'a', true)
  assert.equal(totalCalls, 6)
  clearAllImageCaches()
})

test('fetchMarkdownImage requests preview first and supports unchanged rev refresh', async () => {
  clearAllImageCaches()
  const payloads: unknown[] = []
  const callBinary = async (_endpoint: string, payload: unknown) => {
    payloads.push(payload)
    const p = payload as { knownRev?: string; preview?: boolean }
    if (p.knownRev === '100:abc:p') {
      return { value: { mime: 'image/jpeg', unchanged: true, preview: true, rev: '100:abc:p' } as never }
    }
    return {
      value: { mime: 'image/jpeg', preview: p.preview === true, rev: p.preview ? '100:abc:p' : '100:abc' } as never,
      binary: new Uint8Array([1, 2, 3, 4]),
    }
  }

  const first = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true,
  }, 's1::./chart.png')
  assert.equal(first?.isPreview, true)
  assert.equal(first?.rev, '100:abc:p')

  const refreshed = await fetchMarkdownImage(async () => null, callBinary, {
    sessionId: 's1', path: './chart.png', preview: true, knownRev: first?.rev,
  }, 's1::./chart.png')
  assert.equal(refreshed?.uri, first?.uri)
  assert.equal(payloads.length, 2)
  clearAllImageCaches()
})
