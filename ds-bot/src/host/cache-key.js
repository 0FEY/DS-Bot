import { createHash } from 'node:crypto'

const CACHE_KEY_MAX = 64
const VALID_CACHE_KEY = /^[\x21-\x7E]{1,64}$/

export function stableCacheKey(key) {
  if (typeof key !== 'string' || key === '') return undefined
  if (VALID_CACHE_KEY.test(key)) return key
  const colon = key.indexOf(':')
  const prefix = (colon > 0 ? key.slice(0, colon) : 'cache').replace(/[^\x21-\x7E]/g, '').slice(0, 24) || 'cache'
  const digest = createHash('sha256').update(key).digest('hex').slice(0, CACHE_KEY_MAX - prefix.length - 1)
  return `${prefix}:${digest}`
}
