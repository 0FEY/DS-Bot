// Registered OAuth 2.0 / OIDC client lookup and validation for DS Bot Cloud Auth.
// Supports clients configured in D1 (`oauth_clients` table) and via the
// `OAUTH_CLIENTS_JSON` Worker secret/env variable.

import { constantTimeEqual, sha256Hex } from './crypto.js'

export const SUPPORTED_SCOPES = Object.freeze(['openid', 'profile', 'email'])
export const ALLOWED_AUTH_METHODS = Object.freeze([
  'client_secret',
  'client_secret_basic',
  'client_secret_post',
  'none',
])

const CLIENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/
const SHA256_HASH_RE = /^(?:sha256:)?([a-f0-9]{64})$/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const MIN_SECRET_LENGTH = 16

export function isValidClientId(value) {
  return typeof value === 'string' && CLIENT_ID_RE.test(value)
}

export function isValidOAuthRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || rawUri.length === 0 || rawUri.length > 512) return false
  if (CONTROL_CHAR_RE.test(rawUri)) return false
  // Check raw string before URL normalization collapses dot-segments.
  if (/(?:^|\/)\.\.(?:\/|\?|$)/.test(rawUri)) return false
  let parsed
  try { parsed = new URL(rawUri) } catch { return false }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
    if (!isLoopback) return false
    const port = Number(parsed.port)
    return Number.isInteger(port) && port >= 1 && port <= 65535
  }
  return false
}

function parseRedirectUris(raw) {
  let list = raw
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw) } catch { return null }
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > 32) return null
  const unique = []
  for (const item of list) {
    if (!isValidOAuthRedirectUri(item)) return null
    if (!unique.includes(item)) unique.push(item)
  }
  return unique
}

function parseAllowedScopes(raw) {
  if (raw === undefined || raw === null) return [...SUPPORTED_SCOPES]
  let tokens
  if (Array.isArray(raw)) {
    tokens = raw.map(item => (typeof item === 'string' ? item.trim() : ''))
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return null
    tokens = trimmed.split(/\s+/)
  } else {
    return null
  }
  const unique = []
  for (const token of tokens) {
    if (!token || !SUPPORTED_SCOPES.includes(token)) return null
    if (!unique.includes(token)) unique.push(token)
  }
  return unique.length > 0 ? unique : null
}

function normalizeSecretHash(raw) {
  if (typeof raw !== 'string') return null
  const match = raw.trim().match(SHA256_HASH_RE)
  return match ? match[1].toLowerCase() : null
}

export function normalizeClientRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const clientId = raw.client_id ?? raw.clientId
  if (!isValidClientId(clientId)) return null

  const rawName = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (rawName === '' || rawName.length > 120 || CONTROL_CHAR_RE.test(rawName)) return null

  const redirectUris = parseRedirectUris(raw.redirect_uris ?? raw.redirectUris)
  if (!redirectUris) return null

  const allowedScopes = parseAllowedScopes(raw.allowed_scopes ?? raw.allowedScopes ?? raw.scopes)
  if (!allowedScopes) return null

  const authMethod = raw.token_endpoint_auth_method ?? raw.tokenEndpointAuthMethod ?? 'client_secret'
  if (!ALLOWED_AUTH_METHODS.includes(authMethod)) return null

  const secretHash = normalizeSecretHash(raw.client_secret_hash ?? raw.clientSecretHash)
  const plainSecret = raw.client_secret ?? raw.clientSecret
  const validPlainSecret = typeof plainSecret === 'string' && plainSecret.length >= MIN_SECRET_LENGTH && !CONTROL_CHAR_RE.test(plainSecret)
    ? plainSecret
    : null

  if (authMethod !== 'none' && !secretHash && !validPlainSecret) return null

  const autoApprove = raw.auto_approve === true || raw.auto_approve === 1 || raw.autoApprove === true

  return {
    client_id: clientId,
    name: rawName,
    redirect_uris: redirectUris,
    allowed_scopes: allowedScopes,
    token_endpoint_auth_method: authMethod,
    client_secret_hash: authMethod === 'none' ? null : secretHash,
    client_secret: authMethod === 'none' || secretHash ? null : validPlainSecret,
    auto_approve: autoApprove,
  }
}

let cachedEnvRaw = null
let cachedEnvMap = new Map()

export function parseEnvOAuthClients(env) {
  const raw = env?.OAUTH_CLIENTS_JSON
  if (typeof raw !== 'string' || raw.trim() === '') return new Map()
  if (raw === cachedEnvRaw) return cachedEnvMap

  const map = new Map()
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        const normalized = normalizeClientRecord(entry)
        if (normalized && !map.has(normalized.client_id)) {
          map.set(normalized.client_id, normalized)
        }
      }
    }
  } catch {
    // Malformed OAUTH_CLIENTS_JSON fails closed with zero env clients.
  }

  cachedEnvRaw = raw
  cachedEnvMap = map
  return map
}

function isReservedClientId(clientId, env) {
  const configuredAud = typeof env?.AUTH_AUDIENCE === 'string' ? env.AUTH_AUDIENCE.trim() : ''
  const firstPartyAud = configuredAud !== '' ? configuredAud : 'dsbot-cloud'
  return clientId === firstPartyAud || clientId === 'dsbot-cloud'
}

export async function findOAuthClient(env, clientId) {
  if (!isValidClientId(clientId) || isReservedClientId(clientId, env)) return null

  if (env?.DB) {
    const row = await env.DB.prepare(
      `SELECT client_id, client_secret_hash, name, redirect_uris, allowed_scopes,
              token_endpoint_auth_method, auto_approve, disabled_at
       FROM oauth_clients
       WHERE client_id = ?`,
    ).bind(clientId).first()
    if (row) {
      // A disabled D1 record overrides any matching env configuration.
      if (row.disabled_at !== null && row.disabled_at !== undefined) return null
      return normalizeClientRecord(row)
    }
  }

  return parseEnvOAuthClients(env).get(clientId) ?? null
}

export async function verifyClientSecret(client, candidateSecret) {
  if (!client || client.token_endpoint_auth_method === 'none') return false
  if (typeof candidateSecret !== 'string' || candidateSecret === '') return false
  const candidateHash = await sha256Hex(candidateSecret)
  if (client.client_secret_hash) {
    return constantTimeEqual(candidateHash, client.client_secret_hash)
  }
  if (client.client_secret) {
    const expectedHash = await sha256Hex(client.client_secret)
    return constantTimeEqual(candidateHash, expectedHash)
  }
  return false
}

export function parseRequestedScopes(rawScope, allowedScopes) {
  if (rawScope === null || rawScope === undefined || rawScope.trim() === '') {
    const defaults = ['openid', 'profile'].filter(s => allowedScopes.includes(s))
    return { ok: true, scopes: defaults.length > 0 ? defaults : [...allowedScopes] }
  }
  if (rawScope.length > 256 || CONTROL_CHAR_RE.test(rawScope)) {
    return { ok: false, error: 'invalid_scope' }
  }
  const tokens = rawScope.trim().split(/\s+/)
  const unique = []
  for (const token of tokens) {
    if (!SUPPORTED_SCOPES.includes(token) || !allowedScopes.includes(token)) {
      return { ok: false, error: 'invalid_scope' }
    }
    if (!unique.includes(token)) unique.push(token)
  }
  return unique.length > 0 ? { ok: true, scopes: unique } : { ok: false, error: 'invalid_scope' }
}
