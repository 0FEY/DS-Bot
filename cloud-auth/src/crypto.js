// Web Crypto helpers for DS Bot Cloud Auth (Cloudflare Workers + Node 24).
// Uses Ed25519 (EdDSA) for stateless JWT verification by Relay and other cloud services.

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function toBase64Url(bytes) {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let binary = ''
  for (let i = 0; i < input.length; i += 1) binary += String.fromCharCode(input[i])
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function fromBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new Error('Invalid base64url string')
  }
  const padded = text + '='.repeat((4 - (text.length % 4)) % 4)
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
  return out
}

export function randomToken(bytes = 32) {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return toBase64Url(buf)
}

export async function sha256Base64Url(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)))
  return toBase64Url(new Uint8Array(digest))
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)))
  const view = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < view.length; i += 1) out += view[i].toString(16).padStart(2, '0')
  return out
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  if (left.length !== right.length) return false
  let diff = 0
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i]
  return diff === 0
}

export async function verifyPkceS256(verifier, challenge) {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128) return false
  if (!/^[A-Za-z0-9\-._~]+$/.test(verifier)) return false
  const derived = await sha256Base64Url(verifier)
  return constantTimeEqual(derived, challenge)
}

export function extractPublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') {
    throw new Error('Expected an Ed25519 OKP JWK')
  }
  return {
    kty: 'OKP',
    crv: 'Ed25519',
    x: jwk.x,
    use: 'sig',
    alg: 'EdDSA',
    ...(typeof jwk.kid === 'string' && jwk.kid !== '' ? { kid: jwk.kid } : {}),
  }
}

export async function jwkThumbprint(jwk) {
  const pub = extractPublicJwk(jwk)
  // RFC 7638 canonical JSON for OKP JWK: crv, kty, x in lexicographic order.
  const canonical = JSON.stringify({ crv: pub.crv, kty: pub.kty, x: pub.x })
  return sha256Base64Url(canonical)
}

export async function generateSigningJwk() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const priv = await crypto.subtle.exportKey('jwk', pair.privateKey)
  const kid = await jwkThumbprint(priv)
  return { ...priv, kid, use: 'sig', alg: 'EdDSA' }
}

const importedKeyCache = new Map()

async function importPrivateKey(jwk) {
  const cacheKey = `priv:${jwk.kid ?? ''}:${jwk.x}:${jwk.d}`
  if (importedKeyCache.has(cacheKey)) return importedKeyCache.get(cacheKey)
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['sign'])
  importedKeyCache.set(cacheKey, key)
  return key
}

async function importPublicKey(jwk) {
  const pub = extractPublicJwk(jwk)
  const cacheKey = `pub:${pub.kid ?? ''}:${pub.x}`
  if (importedKeyCache.has(cacheKey)) return importedKeyCache.get(cacheKey)
  const key = await crypto.subtle.importKey('jwk', pub, { name: 'Ed25519' }, false, ['verify'])
  importedKeyCache.set(cacheKey, key)
  return key
}

export async function parseSigningConfig(env) {
  const raw = env?.AUTH_JWT_PRIVATE_JWK
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('AUTH_JWT_PRIVATE_JWK is not configured')
  }
  let privateJwk
  try { privateJwk = JSON.parse(raw) } catch { throw new Error('AUTH_JWT_PRIVATE_JWK must be valid JSON') }
  if (!privateJwk || privateJwk.kty !== 'OKP' || privateJwk.crv !== 'Ed25519' || typeof privateJwk.d !== 'string' || typeof privateJwk.x !== 'string') {
    throw new Error('AUTH_JWT_PRIVATE_JWK must be an Ed25519 private JWK')
  }
  const kid = typeof privateJwk.kid === 'string' && privateJwk.kid.trim() !== ''
    ? privateJwk.kid.trim()
    : await jwkThumbprint(privateJwk)
  const normalizedPrivate = { ...privateJwk, kid }
  const publicKeys = [extractPublicJwk(normalizedPrivate)]

  if (typeof env?.AUTH_JWT_PREVIOUS_PUBLIC_JWK === 'string' && env.AUTH_JWT_PREVIOUS_PUBLIC_JWK.trim() !== '') {
    try {
      const prev = JSON.parse(env.AUTH_JWT_PREVIOUS_PUBLIC_JWK)
      const list = Array.isArray(prev) ? prev : [prev]
      for (const item of list) {
        const pub = extractPublicJwk(item)
        const itemKid = pub.kid ?? await jwkThumbprint(pub)
        if (!publicKeys.some(existing => existing.x === pub.x)) {
          publicKeys.push({ ...pub, kid: itemKid })
        }
      }
    } catch {
      throw new Error('AUTH_JWT_PREVIOUS_PUBLIC_JWK must be valid JSON JWK')
    }
  }

  return { privateJwk: normalizedPrivate, publicKeys }
}

export async function signAccessToken(privateJwk, claims, { typ = 'JWT' } = {}) {
  const kid = privateJwk.kid ?? await jwkThumbprint(privateJwk)
  const header = { alg: 'EdDSA', typ, kid }
  const encodedHeader = toBase64Url(encoder.encode(JSON.stringify(header)))
  const encodedPayload = toBase64Url(encoder.encode(JSON.stringify(claims)))
  const signingInput = `${encodedHeader}.${encodedPayload}`
  const key = await importPrivateKey(privateJwk)
  const sig = await crypto.subtle.sign('Ed25519', key, encoder.encode(signingInput))
  return `${signingInput}.${toBase64Url(new Uint8Array(sig))}`
}

export async function verifyAccessToken(token, publicKeys, { issuer, audience, expectedTyp, nowSec = Math.floor(Date.now() / 1000), clockSkewSec = 30 } = {}) {
  if (typeof token !== 'string') return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  let header
  let payload
  let signature
  try {
    header = JSON.parse(decoder.decode(fromBase64Url(parts[0])))
    payload = JSON.parse(decoder.decode(fromBase64Url(parts[1])))
    signature = fromBase64Url(parts[2])
  } catch {
    return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  }
  if (!header || header.alg !== 'EdDSA' || !payload || typeof payload !== 'object') {
    return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  }
  if (expectedTyp && header.typ !== expectedTyp) {
    return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  }
  const candidates = typeof header.kid === 'string' && header.kid !== ''
    ? publicKeys.filter(k => k.kid === header.kid)
    : publicKeys
  if (candidates.length === 0) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }

  const signingBytes = encoder.encode(`${parts[0]}.${parts[1]}`)
  let verified = false
  for (const jwk of candidates) {
    try {
      const key = await importPublicKey(jwk)
      if (await crypto.subtle.verify('Ed25519', key, signature, signingBytes)) {
        verified = true
        break
      }
    } catch { /* try next key */ }
  }
  if (!verified) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }

  if (typeof payload.sub !== 'string' || payload.sub === '') return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  if (nowSec - clockSkewSec >= payload.exp) return { ok: false, code: 'ACCOUNT_AUTH_EXPIRED' }
  if (typeof payload.nbf === 'number' && nowSec + clockSkewSec < payload.nbf) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  if (issuer && payload.iss !== issuer) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  if (audience) {
    const aud = payload.aud
    const match = Array.isArray(aud) ? aud.includes(audience) : aud === audience
    if (!match) return { ok: false, code: 'ACCOUNT_AUTH_INVALID' }
  }
  return { ok: true, claims: payload }
}
