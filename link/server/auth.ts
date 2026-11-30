import { createPublicKey, verify as cryptoVerify, type JsonWebKey, type KeyObject } from 'node:crypto'

export type AuthMode = 'off' | 'optional' | 'required'

export interface AccountAuthConfig {
  mode: AuthMode
  issuer?: string
  audience?: string
  jwksUrl?: string
  /** Static Ed25519 public key(s) as JWK JSON, JWKS JSON, or PEM string. */
  publicKey?: string
  jwksCacheTtlMs?: number
  clockSkewSec?: number
  fetchFn?: typeof fetch
}

export type AccountVerifyResult =
  | { ok: true; accountId?: string }
  | { ok: false; code: 'ACCOUNT_AUTH_REQUIRED' | 'ACCOUNT_AUTH_EXPIRED' | 'ACCOUNT_AUTH_INVALID'; message: string }

interface CachedKey {
  kid?: string
  key: KeyObject
}

const DEFAULT_AUDIENCE = 'dsbot-cloud'
const DEFAULT_JWKS_TTL_MS = 5 * 60_000
const MIN_JWKS_REFRESH_INTERVAL_MS = 10_000
const JWKS_FETCH_TIMEOUT_MS = 8_000
const MAX_TOKEN_CHARS = 4096

export function parseAuthMode(raw: string | undefined): AuthMode {
  const normalized = (raw ?? '').trim().toLowerCase()
  if (normalized === 'required') return 'required'
  if (normalized === 'optional') return 'optional'
  return 'off'
}

export function normalizeAuthOrigin(rawIssuer: string | undefined): string | undefined {
  if (typeof rawIssuer !== 'string' || rawIssuer.trim() === '') return undefined
  try {
    const parsed = new URL(rawIssuer.trim())
    if (parsed.username !== '' || parsed.password !== '') return undefined
    const isHttps = parsed.protocol === 'https:'
    const isLoopbackHttp = parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    if (!isHttps && !isLoopbackHttp) return undefined
    return parsed.origin
  } catch {
    return undefined
  }
}

function decodeBase64Url(segment: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) throw new Error('Invalid base64url')
  return Buffer.from(segment, 'base64url')
}

function importStaticKeys(raw: string): CachedKey[] {
  const trimmed = raw.trim()
  if (trimmed === '') return []
  if (trimmed.startsWith('-----BEGIN ')) {
    const key = createPublicKey(trimmed)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Static public key must be Ed25519')
    return [{ key }]
  }
  const parsed = JSON.parse(trimmed) as { keys?: JsonWebKey[] } | JsonWebKey | JsonWebKey[]
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { keys?: JsonWebKey[] }).keys)
      ? (parsed as { keys: JsonWebKey[] }).keys
      : [parsed as JsonWebKey]
  return importJwkList(list)
}

function importJwkList(list: unknown[]): CachedKey[] {
  const keys: CachedKey[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const jwk = item as Record<string, unknown>
    if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string') continue
    const publicOnly: JsonWebKey = { kty: 'OKP', crv: 'Ed25519', x: jwk.x }
    const key = createPublicKey({ key: publicOnly, format: 'jwk' })
    keys.push({ kid: typeof jwk.kid === 'string' && jwk.kid !== '' ? jwk.kid : undefined, key })
  }
  return keys
}

export class AccountAuthenticator {
  readonly mode: AuthMode
  readonly issuer?: string
  readonly authOrigin?: string
  private readonly audience: string
  private readonly jwksUrl?: string
  private readonly staticKeys: CachedKey[]
  private readonly jwksTtlMs: number
  private readonly clockSkewSec: number
  private readonly fetchFn: typeof fetch
  private cachedKeys: CachedKey[] = []
  private cacheExpiresAt = 0
  private lastFetchAt = 0
  private inFlight?: Promise<CachedKey[]>

  constructor(config: AccountAuthConfig) {
    this.mode = config.mode
    this.issuer = config.issuer?.trim().replace(/\/+$/, '') || undefined
    this.authOrigin = normalizeAuthOrigin(this.issuer)
    this.audience = config.audience?.trim() || DEFAULT_AUDIENCE
    this.jwksUrl = config.jwksUrl?.trim() || (this.issuer ? `${this.issuer}/.well-known/jwks.json` : undefined)
    this.staticKeys = config.publicKey ? importStaticKeys(config.publicKey) : []
    this.jwksTtlMs = config.jwksCacheTtlMs ?? DEFAULT_JWKS_TTL_MS
    this.clockSkewSec = config.clockSkewSec ?? 30
    this.fetchFn = config.fetchFn ?? fetch
    if (this.mode !== 'off' && this.staticKeys.length === 0 && this.jwksUrl === undefined) {
      throw new Error('Relay account auth requires DSBOT_LINK_AUTH_PUBLIC_KEY, DSBOT_LINK_AUTH_JWKS_URL, or DSBOT_LINK_AUTH_ISSUER')
    }
  }

  info(): { authMode: AuthMode; authIssuer?: string } {
    return {
      authMode: this.mode,
      ...(this.issuer !== undefined ? { authIssuer: this.issuer } : {}),
    }
  }

  async verify(token: string | undefined, nowSec = Math.floor(Date.now() / 1000)): Promise<AccountVerifyResult> {
    if (this.mode === 'off') return { ok: true }
    const raw = typeof token === 'string' ? token.trim() : ''
    if (raw === '') {
      if (this.mode === 'optional') return { ok: true }
      return {
        ok: false,
        code: 'ACCOUNT_AUTH_REQUIRED',
        message: 'Sign in with your DS Bot account to use this Relay Server.',
      }
    }
    if (raw.length > MAX_TOKEN_CHARS) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    const parts = raw.split('.')
    if (parts.length !== 3) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    let header: Record<string, unknown>
    let payload: Record<string, unknown>
    let signature: Buffer
    try {
      header = JSON.parse(decodeBase64Url(parts[0]).toString('utf8')) as Record<string, unknown>
      payload = JSON.parse(decodeBase64Url(parts[1]).toString('utf8')) as Record<string, unknown>
      signature = decodeBase64Url(parts[2])
    } catch {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    if (!header || header.alg !== 'EdDSA' || !payload || typeof payload !== 'object') {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is invalid.' }
    }

    const kid = typeof header.kid === 'string' && header.kid !== '' ? header.kid : undefined
    const signingData = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8')
    let keys = await this.keysFor(kid, false)
    let verified = verifyWithAny(signingData, signature, keys, kid)
    if (!verified && this.jwksUrl !== undefined) {
      keys = await this.keysFor(kid, true)
      verified = verifyWithAny(signingData, signature, keys, kid)
    }
    if (!verified) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token signature is invalid.' }
    }

    if (typeof payload.sub !== 'string' || payload.sub.trim() === '') {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token subject is missing.' }
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token expiry is missing.' }
    }
    if (nowSec - this.clockSkewSec >= payload.exp) {
      return { ok: false, code: 'ACCOUNT_AUTH_EXPIRED', message: 'Account session expired. Refreshing sign-in.' }
    }
    if (typeof payload.nbf === 'number' && nowSec + this.clockSkewSec < payload.nbf) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token is not valid yet.' }
    }
    if (this.issuer !== undefined && payload.iss !== this.issuer) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token issuer does not match this Server.' }
    }
    const aud = payload.aud
    const audMatch = Array.isArray(aud) ? aud.includes(this.audience) : aud === this.audience
    if (!audMatch) {
      return { ok: false, code: 'ACCOUNT_AUTH_INVALID', message: 'Account token audience is invalid.' }
    }

    return { ok: true, accountId: payload.sub }
  }

  private async keysFor(kid: string | undefined, forceRefresh: boolean): Promise<CachedKey[]> {
    const now = Date.now()
    const hasStaticMatch = this.staticKeys.length > 0 && (kid === undefined || this.staticKeys.some(k => k.kid === undefined || k.kid === kid))
    if (hasStaticMatch && !forceRefresh) return this.staticKeys
    if (this.jwksUrl === undefined) return this.staticKeys

    const cacheValid = this.cachedKeys.length > 0 && now < this.cacheExpiresAt
    const cacheHasKid = kid === undefined || this.cachedKeys.some(k => k.kid === undefined || k.kid === kid)
    if (!forceRefresh && cacheValid && cacheHasKid) {
      return [...this.staticKeys, ...this.cachedKeys]
    }
    if (forceRefresh && now - this.lastFetchAt < MIN_JWKS_REFRESH_INTERVAL_MS) {
      return [...this.staticKeys, ...this.cachedKeys]
    }

    if (this.inFlight === undefined) {
      this.lastFetchAt = now
      this.inFlight = this.fetchJwks()
        .then((keys) => {
          if (keys.length > 0) {
            this.cachedKeys = keys
            this.cacheExpiresAt = Date.now() + this.jwksTtlMs
          }
          return this.cachedKeys
        })
        .catch(() => this.cachedKeys)
        .finally(() => { this.inFlight = undefined })
    }
    const fetched = await this.inFlight
    return [...this.staticKeys, ...fetched]
  }

  private async fetchJwks(): Promise<CachedKey[]> {
    const res = await this.fetchFn(this.jwksUrl!, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return []
    const json = await res.json() as { keys?: unknown[] }
    if (!json || !Array.isArray(json.keys)) return []
    return importJwkList(json.keys)
  }
}

function verifyWithAny(signingData: Buffer, signature: Buffer, keys: CachedKey[], kid: string | undefined): boolean {
  const candidates = kid !== undefined
    ? keys.filter(entry => entry.kid === kid || entry.kid === undefined)
    : keys
  for (const entry of candidates) {
    try {
      if (cryptoVerify(null, signingData, entry.key, signature)) return true
    } catch { /* try next key */ }
  }
  return false
}
