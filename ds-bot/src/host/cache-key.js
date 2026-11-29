import { createHash } from 'node:crypto'

const CACHE_KEY_MAX = 64
const VALID_CACHE_KEY = /^[\x21-\x7E]{1,64}$/

// Structured tuple encoding keeps namespace boundaries unambiguous even when a
// part itself contains colons. Raw and hashed forms carry different tags, so a
// short raw key can never collide with the output of a hashed long key.
export function stableCacheKey(namespace, ...parts) {
  if (typeof namespace !== 'string' || namespace === '' || parts.some(part => typeof part !== 'string')) return undefined
  const encoded = JSON.stringify([namespace, ...parts])
  const raw = `r:${encoded}`
  if (VALID_CACHE_KEY.test(raw)) return raw
  const label = namespace.replace(/[^\x21-\x7E]/g, '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'cache'
  const prefix = `h:${label}`
  const digest = createHash('sha256').update(encoded).digest('hex').slice(0, CACHE_KEY_MAX - prefix.length - 1)
  return `${prefix}:${digest}`
}
