// Byte-budgeted LRU image cache with bounded concurrent fetching and binary RPC support.
// Uses Blob URLs (with automatic URL.revokeObjectURL on eviction) on Web to keep base64
// strings out of JS heap & DOM, and bounded concurrency (max 3) to protect Relay & Host.
import type { BinaryCall } from './context.tsx'
import { bytesToBase64 } from './upload.ts'

const MAX_CONCURRENT_FETCHES = 3
const PREVIEW_BUDGET_BYTES = 16 * 1024 * 1024
const PREVIEW_MAX_ENTRIES = 120
const ORIGINAL_BUDGET_BYTES = 24 * 1024 * 1024
const ORIGINAL_MAX_ENTRIES = 8
const MD_BUDGET_BYTES = 16 * 1024 * 1024
const MD_MAX_ENTRIES = 64

export interface CachedImage {
  uri?: string
  svg?: string
  rev?: string
  isPreview?: boolean
  bytes: number
  objectUrl: boolean
  at: number
}

function canUseBlobUrls(): boolean {
  return typeof Blob === 'function'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
    && typeof URL.revokeObjectURL === 'function'
    && typeof document !== 'undefined'
}

function revokeIfBlob(entry: CachedImage | undefined): void {
  if (entry?.objectUrl && entry.uri !== undefined) {
    try { URL.revokeObjectURL(entry.uri) } catch { /* ignore */ }
  }
}

export function bytesToImageUri(bytes: Uint8Array, mime: string): { uri: string; objectUrl: boolean; bytes: number } {
  if (canUseBlobUrls()) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const uri = URL.createObjectURL(new Blob([copy], { type: mime }))
    return { uri, objectUrl: true, bytes: bytes.byteLength }
  }
  const b64 = bytesToBase64(bytes)
  return { uri: `data:${mime};base64,${b64}`, objectUrl: false, bytes: b64.length }
}

export function base64ToImageUri(base64: string, mime: string): { uri: string; objectUrl: boolean; bytes: number } {
  if (canUseBlobUrls()) {
    const raw = atob(base64)
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
    const uri = URL.createObjectURL(new Blob([bytes], { type: mime }))
    return { uri, objectUrl: true, bytes: bytes.byteLength }
  }
  return { uri: `data:${mime};base64,${base64}`, objectUrl: false, bytes: base64.length }
}

class BoundedImageLru {
  private readonly map = new Map<string, CachedImage>()
  private totalBytes = 0
  private readonly maxBytes: number
  private readonly maxEntries: number

  constructor(maxBytes: number, maxEntries: number) {
    this.maxBytes = maxBytes
    this.maxEntries = maxEntries
  }

  get(key: string): CachedImage | undefined {
    const entry = this.map.get(key)
    if (entry === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  set(key: string, entry: CachedImage): void {
    const prev = this.map.get(key)
    if (prev !== undefined) {
      this.totalBytes -= prev.bytes
      if (prev.uri !== entry.uri) revokeIfBlob(prev)
      this.map.delete(key)
    }
    this.map.set(key, entry)
    this.totalBytes += entry.bytes
    while (this.map.size > this.maxEntries || (this.totalBytes > this.maxBytes && this.map.size > 1)) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.map.get(oldestKey)
      this.map.delete(oldestKey)
      if (oldest !== undefined) {
        this.totalBytes -= oldest.bytes
        revokeIfBlob(oldest)
      }
    }
  }

  values(): IterableIterator<CachedImage> {
    return this.map.values()
  }

  size(): number {
    return this.map.size
  }

  bytes(): number {
    return this.totalBytes
  }

  clear(): void {
    for (const entry of this.map.values()) revokeIfBlob(entry)
    this.map.clear()
    this.totalBytes = 0
  }
}

// Shared bounded concurrency limiter so fast scrolling never floods Relay or Host preview worker.
let activeFetches = 0
const waitQueue: (() => void)[] = []
function runBounded<T>(task: () => Promise<T>): Promise<T> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches += 1
    return task().finally(() => {
      activeFetches -= 1
      waitQueue.shift()?.()
    })
  }
  return new Promise<T>((resolve, reject) => {
    waitQueue.push(() => {
      activeFetches += 1
      task().then(resolve, reject).finally(() => {
        activeFetches -= 1
        waitQueue.shift()?.()
      })
    })
  })
}

export const previewImageCache = new BoundedImageLru(PREVIEW_BUDGET_BYTES, PREVIEW_MAX_ENTRIES)
export const originalImageCache = new BoundedImageLru(ORIGINAL_BUDGET_BYTES, ORIGINAL_MAX_ENTRIES)
export const markdownImageCache = new BoundedImageLru(MD_BUDGET_BYTES, MD_MAX_ENTRIES)

const inFlightImages = new Map<string, Promise<string>>()
const inFlightMarkdown = new Map<string, Promise<CachedImage | null>>()

export function fetchChatImage(
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  callBinary: BinaryCall | undefined,
  sessionId: string,
  attachmentId: string,
  preview: boolean,
): Promise<string> {
  const cache = preview ? previewImageCache : originalImageCache
  const cacheKey = `${sessionId}:${attachmentId}`
  const hit = cache.get(cacheKey)
  if (hit?.uri !== undefined) return Promise.resolve(hit.uri)

  const flightKey = `${preview ? 'p' : 'o'}:${cacheKey}`
  const existing = inFlightImages.get(flightKey)
  if (existing !== undefined) return existing

  const promise = runBounded(async () => {
    const payload = { sessionId, attachmentId, ...(preview ? { preview: true } : {}), ...(callBinary ? { binary: true } : {}) }
    let encoded: { uri: string; objectUrl: boolean; bytes: number }
    if (callBinary) {
      const { value, binary } = await callBinary<{ mime?: string; data?: string }>('image', payload)
      const mime = value?.mime ?? 'image/png'
      encoded = binary instanceof Uint8Array
        ? bytesToImageUri(binary, mime)
        : base64ToImageUri(value?.data ?? '', mime)
    } else {
      const value = (await call('image', payload)) as { mime?: string; data?: string }
      encoded = base64ToImageUri(value?.data ?? '', value?.mime ?? 'image/png')
    }
    cache.set(cacheKey, { uri: encoded.uri, bytes: encoded.bytes, objectUrl: encoded.objectUrl, isPreview: preview, at: Date.now() })
    return encoded.uri
  }).finally(() => {
    if (inFlightImages.get(flightKey) === promise) inFlightImages.delete(flightKey)
  })

  inFlightImages.set(flightKey, promise)
  return promise
}

export function fetchMarkdownImage(
  call: (endpoint: string, payload?: unknown) => Promise<unknown>,
  callBinary: BinaryCall | undefined,
  params: { sessionId: string; path: string; botId?: string; preview: boolean; knownRev?: string },
  cacheKey: string,
): Promise<CachedImage | null> {
  const flightKey = `${params.preview ? 'p' : 'o'}:${cacheKey}`
  const existing = inFlightMarkdown.get(flightKey)
  if (existing !== undefined) return existing

  const promise = runBounded(async () => {
    const payload = {
      sessionId: params.sessionId,
      path: params.path,
      ...(params.botId ? { botId: params.botId } : {}),
      ...(params.preview ? { preview: true } : {}),
      ...(params.knownRev ? { knownRev: params.knownRev } : {}),
      ...(callBinary ? { binary: true } : {}),
    }
    let meta: { mime?: string; bytes?: string; rev?: string; unchanged?: boolean; preview?: boolean }
    let rawBinary: Uint8Array | undefined
    if (callBinary) {
      const res = await callBinary<typeof meta>('markdown-image', payload)
      meta = res.value ?? {}
      rawBinary = res.binary
    } else {
      meta = ((await call('markdown-image', payload)) as typeof meta) ?? {}
    }

    const cached = markdownImageCache.get(cacheKey)
    if (meta.unchanged === true && cached !== undefined) {
      const refreshed: CachedImage = { ...cached, rev: meta.rev ?? cached.rev, at: Date.now() }
      markdownImageCache.set(cacheKey, refreshed)
      return refreshed
    }

    const mime = meta.mime ?? 'image/png'
    if (mime === 'image/svg+xml') {
      const svg = rawBinary instanceof Uint8Array
        ? new TextDecoder().decode(rawBinary)
        : typeof meta.bytes === 'string' && meta.bytes !== ''
          ? decodeURIComponent(escape(atob(meta.bytes)))
          : undefined
      if (svg === undefined) return null
      const entry: CachedImage = { svg, rev: meta.rev, isPreview: false, bytes: svg.length, objectUrl: false, at: Date.now() }
      markdownImageCache.set(cacheKey, entry)
      return entry
    }

    let encoded: { uri: string; objectUrl: boolean; bytes: number } | undefined
    if (rawBinary instanceof Uint8Array && rawBinary.byteLength > 0) {
      encoded = bytesToImageUri(rawBinary, mime)
    } else if (typeof meta.bytes === 'string' && meta.bytes !== '') {
      encoded = base64ToImageUri(meta.bytes, mime)
    }
    if (encoded === undefined) return null

    const entry: CachedImage = {
      uri: encoded.uri,
      rev: meta.rev,
      isPreview: meta.preview === true,
      bytes: encoded.bytes,
      objectUrl: encoded.objectUrl,
      at: Date.now(),
    }
    if (!params.preview || !cached || cached.isPreview !== false) {
      markdownImageCache.set(cacheKey, entry)
    }
    return entry
  }).finally(() => {
    if (inFlightMarkdown.get(flightKey) === promise) inFlightMarkdown.delete(flightKey)
  })

  inFlightMarkdown.set(flightKey, promise)
  return promise
}

export function clearAllImageCaches(): void {
  previewImageCache.clear()
  originalImageCache.clear()
  markdownImageCache.clear()
}
