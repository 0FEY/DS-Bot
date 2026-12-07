// Standard OAuth 2.0 / OIDC Identity Provider endpoints for DS Bot Cloud Auth:
//   - GET  /.well-known/openid-configuration (and /.well-known/oauth-authorization-server)
//   - GET  /oauth2/authorize
//   - POST /oauth2/authorize
//   - GET  /oauth2/login/:provider
//   - POST /oauth2/token
//   - GET  /oauth2/userinfo (and POST /oauth2/userinfo)

import {
  constantTimeEqual,
  parseSigningConfig,
  randomToken,
  sha256Hex,
  signAccessToken,
  verifyAccessToken,
  verifyPkceS256,
} from './crypto.js'
import {
  SUPPORTED_SCOPES,
  findOAuthClient,
  parseRequestedScopes,
  verifyClientSecret,
} from './oauth-clients.js'
import {
  htmlResponse,
  renderConsentPage,
  renderErrorPage,
  renderProviderChooserPage,
} from './oauth-pages.js'
import { getProvider, listConfiguredProviders } from './providers.js'

const MAX_BODY_BYTES = 16 * 1024
const AUTH_REQUEST_TTL_MS = 10 * 60_000
const OAUTH_TX_TTL_MS = 10 * 60_000
const OAUTH_CODE_TTL_MS = 2 * 60_000
const BROWSER_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const BROWSER_SESSION_TTL_SEC = 7 * 24 * 60 * 60
const LOGIN_TX_COOKIE_MAX_AGE_SEC = 10 * 60
const MAX_LOGIN_TX_NONCES = 4
const LOGIN_TX_NONCE_RE = /^[A-Za-z0-9_-]{24,64}$/
const OAUTH_ACCESS_TOKEN_TTL_SEC = 3600
const OAUTH_ID_TOKEN_TTL_SEC = 3600
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const ALLOWED_PROMPTS = new Set(['login', 'consent', 'none'])

const BASE_SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

function isSecureIssuer(issuer) {
  return typeof issuer === 'string' && issuer.startsWith('https://')
}

export function sessionCookieName(issuer) {
  return isSecureIssuer(issuer) ? '__Host-dsb_session' : 'dsb_session'
}

export function loginTxCookieName(issuer) {
  return isSecureIssuer(issuer) ? '__Host-dsb_oauth_tx' : 'dsb_oauth_tx'
}

export function buildCookie(name, value, { maxAge, secure }) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

export function parseCookies(request) {
  const header = request.headers.get('cookie') ?? ''
  const out = Object.create(null)
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key && !(key in out)) out[key] = val
  }
  return out
}

function parseLoginTxNonces(request, issuer) {
  const cookies = parseCookies(request)
  const raw = cookies[loginTxCookieName(issuer)] ?? ''
  if (!raw) return []
  return raw.split('.').filter(item => LOGIN_TX_NONCE_RE.test(item)).slice(-MAX_LOGIN_TX_NONCES)
}

function buildLoginTxCookie(issuer, nonces) {
  const secure = isSecureIssuer(issuer)
  if (nonces.length === 0) {
    return buildCookie(loginTxCookieName(issuer), '', { maxAge: 0, secure })
  }
  return buildCookie(loginTxCookieName(issuer), nonces.slice(-MAX_LOGIN_TX_NONCES).join('.'), {
    maxAge: LOGIN_TX_COOKIE_MAX_AGE_SEC,
    secure,
  })
}

function parsePromptParam(rawPrompt) {
  if (rawPrompt === null || rawPrompt === undefined) return { ok: true, value: null }
  const trimmed = rawPrompt.trim()
  if (trimmed === '' || trimmed.length > 64 || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, value: null }
  }
  const tokens = trimmed.split(/\s+/)
  const unique = []
  for (const token of tokens) {
    if (!ALLOWED_PROMPTS.has(token) || unique.includes(token)) {
      return { ok: false, value: null }
    }
    unique.push(token)
  }
  // OIDC Core 1.0 §3.1.2.1: "none" must not be combined with other prompt values.
  if (unique.includes('none') && unique.length > 1) {
    return { ok: false, value: null }
  }
  return { ok: true, value: unique.join(' ') }
}

function hasPrompt(prompt, flag) {
  return typeof prompt === 'string' && prompt.split(/\s+/).includes(flag)
}

function removePromptFlag(prompt, flag) {
  if (typeof prompt !== 'string' || prompt.trim() === '') return null
  const remaining = prompt.split(/\s+/).filter(token => token && token !== flag)
  return remaining.length > 0 ? remaining.join(' ') : null
}

function isSameOriginPost(request, issuer) {
  const expectedOrigin = new URL(issuer).origin
  const origin = request.headers.get('origin')
  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  if (origin !== null && origin !== expectedOrigin) {
    // Browsers or privacy extensions may serialize Origin as "null" on same-origin POSTs.
    // Permit only when the forbidden Sec-Fetch-Site header explicitly asserts same-origin.
    if (!(origin === 'null' && fetchSite === 'same-origin')) return false
  }
  return true
}

function redirectWithCookies(location, cookies = []) {
  const headers = new Headers({
    ...BASE_SECURITY_HEADERS,
    'cache-control': 'no-store',
    pragma: 'no-cache',
    location,
  })
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(null, { status: 302, headers })
}

function oauthJsonResponse(body, { status = 200, cache = 'no-store', extraHeaders = {} } = {}) {
  const headers = new Headers({
    ...BASE_SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': cache,
    ...(cache === 'no-store' ? { pragma: 'no-cache' } : {}),
  })
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers.set(k, String(v))
  }
  return new Response(JSON.stringify(body), { status, headers })
}

function appendRedirectParams(redirectUri, params) {
  const target = new URL(redirectUri)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, String(v))
  }
  return target.toString()
}

function readSingleParam(url, name) {
  const all = url.searchParams.getAll(name)
  if (all.length > 1) return { ok: false, duplicate: true, value: null }
  return { ok: true, duplicate: false, value: all.length === 1 ? all[0] : null }
}

async function readBoundedText(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: 'payload_too_large' }
  }
  if (!request.body) return { ok: false, status: 400, error: 'invalid_request' }
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return { ok: false, status: 413, error: 'payload_too_large' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(merged) }
}

async function readFormBody(request, { allowJson = false } = {}) {
  const contentType = (request.headers.get('content-type') ?? '').toLowerCase()
  const isForm = contentType.includes('application/x-www-form-urlencoded')
  const isJson = allowJson && contentType.includes('application/json')
  if (!isForm && !isJson) {
    return { ok: false, status: 415, error: 'unsupported_media_type' }
  }
  const raw = await readBoundedText(request)
  if (!raw.ok) return raw

  if (isJson) {
    try {
      const parsed = JSON.parse(raw.text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, status: 400, error: 'invalid_request' }
      }
      const out = Object.create(null)
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string') out[k] = v
      }
      return { ok: true, value: out }
    } catch {
      return { ok: false, status: 400, error: 'invalid_request' }
    }
  }

  const params = new URLSearchParams(raw.text)
  const out = Object.create(null)
  for (const [key, value] of params.entries()) {
    if (key in out) return { ok: false, status: 400, error: 'invalid_request' }
    out[key] = value
  }
  return { ok: true, value: out }
}

function formDecode(value) {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%20'))
  } catch {
    return null
  }
}

function parseBasicAuth(request) {
  const header = request.headers.get('authorization') ?? ''
  if (!/^Basic\s+/i.test(header)) return { present: false, ok: false }
  const encoded = header.replace(/^Basic\s+/i, '').trim()
  if (!encoded || !/^[A-Za-z0-9+/=]+$/.test(encoded)) return { present: true, ok: false }
  let decoded
  try {
    decoded = atob(encoded)
  } catch {
    return { present: true, ok: false }
  }
  const sep = decoded.indexOf(':')
  if (sep <= 0) return { present: true, ok: false }
  const rawId = decoded.slice(0, sep)
  const rawSecret = decoded.slice(sep + 1)
  const clientId = formDecode(rawId)
  const clientSecret = formDecode(rawSecret)
  if (clientId === null || clientSecret === null || clientId === '') {
    return { present: true, ok: false }
  }
  return { present: true, ok: true, clientId, clientSecret }
}

export async function createBrowserSession(db, { userId, provider, nowMs }) {
  const nowSec = Math.floor(nowMs / 1000)
  const nowIso = new Date(nowMs).toISOString()
  const sessionId = `bs_${randomToken(16)}`
  const rawToken = `dsbs_${randomToken(32)}`
  const tokenHash = await sha256Hex(rawToken)

  await db.prepare('DELETE FROM browser_sessions WHERE expires_at < ?').bind(nowMs).run()
  await db.prepare(
    `INSERT INTO browser_sessions (id, token_hash, user_id, provider, auth_time, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).bind(
    sessionId,
    tokenHash,
    userId,
    provider,
    nowSec,
    nowIso,
    nowMs + BROWSER_SESSION_TTL_MS,
  ).run()

  return { id: sessionId, rawToken, authTime: nowSec }
}

export function buildSessionCookie(issuer, rawToken) {
  return buildCookie(sessionCookieName(issuer), rawToken, {
    maxAge: BROWSER_SESSION_TTL_SEC,
    secure: isSecureIssuer(issuer),
  })
}

export function clearSessionCookie(issuer) {
  return buildCookie(sessionCookieName(issuer), '', {
    maxAge: 0,
    secure: isSecureIssuer(issuer),
  })
}

export async function revokeUserBrowserSessions(db, userId, nowIso) {
  try {
    await db.prepare(
      'UPDATE browser_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
    ).bind(nowIso, userId).run()
  } catch (err) {
    // Allow zero-downtime rollout where the Worker deploys before schema.sql adds browser_sessions.
    if (/no such table:\s*browser_sessions/i.test(String(err?.message ?? err))) return
    throw err
  }
}

async function loadBrowserSession(request, env, issuer, nowMs) {
  const cookies = parseCookies(request)
  const rawToken = cookies[sessionCookieName(issuer)]
  if (!rawToken) return null
  const tokenHash = await sha256Hex(rawToken)
  const row = await env.DB.prepare(
    `SELECT id, user_id, provider, auth_time, expires_at, revoked_at
     FROM browser_sessions
     WHERE token_hash = ?`,
  ).bind(tokenHash).first()
  if (!row || row.revoked_at !== null || row.expires_at < nowMs) return null
  return row
}

async function issueOAuthCode(db, {
  clientId,
  userId,
  redirectUri,
  scope,
  nonce,
  codeChallenge,
  codeChallengeMethod,
  authTime,
  nowMs,
}) {
  const rawCode = `dsbc_${randomToken(32)}`
  const codeHash = await sha256Hex(rawCode)
  const nowIso = new Date(nowMs).toISOString()

  await db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(nowMs).run()
  await db.prepare(
    `INSERT INTO oauth_codes (
       code_hash, client_id, user_id, redirect_uri, scope, nonce,
       code_challenge, code_challenge_method, auth_time, expires_at, used_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).bind(
    codeHash,
    clientId,
    userId,
    redirectUri,
    scope,
    nonce ?? null,
    codeChallenge ?? null,
    codeChallengeMethod ?? null,
    authTime,
    nowMs + OAUTH_CODE_TTL_MS,
    nowIso,
  ).run()

  return rawCode
}

// Re-validates a stored scope string against the client's CURRENT configuration.
// Scopes are snapshotted into oauth_transactions / oauth_codes at authorization time,
// so every issuance/exchange step must re-check them against the live client config to
// prevent TOCTOU drift (admin narrowing allowed_scopes between authorize and consume).
function isScopeSubsetAllowed(scopeString, client) {
  if (typeof scopeString !== 'string' || scopeString.trim() === '') return false
  const tokens = scopeString.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return false
  return tokens.every(token => SUPPORTED_SCOPES.includes(token) && client.allowed_scopes.includes(token))
}

function buildOidcClaims(user, scopes) {
  const claims = { sub: user.id }
  if (scopes.includes('profile')) {
    if (user.displayName) claims.name = user.displayName
    if (user.avatarUrl) claims.picture = user.avatarUrl
  }
  if (scopes.includes('email')) {
    const hasVerifiedEmail = Boolean(
      user.email && user.identities?.some(entry => entry.email === user.email && entry.emailVerified),
    )
    if (hasVerifiedEmail) {
      claims.email = user.email
      claims.email_verified = true
    }
  }
  return claims
}

export function handleOpenIdConfiguration(issuer) {
  return oauthJsonResponse({
    issuer,
    authorization_endpoint: `${issuer}/oauth2/authorize`,
    token_endpoint: `${issuer}/oauth2/token`,
    userinfo_endpoint: `${issuer}/oauth2/userinfo`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['EdDSA'],
    scopes_supported: [...SUPPORTED_SCOPES],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    claims_supported: [
      'sub',
      'iss',
      'aud',
      'exp',
      'iat',
      'auth_time',
      'nonce',
      'name',
      'picture',
      'email',
      'email_verified',
    ],
  }, { status: 200, cache: 'public, max-age=300' })
}

export async function handleOAuth2AuthorizeGet(request, env, { issuer, nowMs, loadUserSummary }) {
  if (!env?.DB) {
    return htmlResponse(renderErrorPage({
      message: 'Authentication storage is temporarily unavailable.',
      code: 'storage_unavailable',
    }), { status: 503 })
  }

  const url = new URL(request.url)
  const txParam = readSingleParam(url, 'tx')
  const clientIdParam = readSingleParam(url, 'client_id')

  let tx
  let client

  if (txParam.ok && txParam.value && !clientIdParam.value) {
    const row = await env.DB.prepare(
      `SELECT id, client_id, redirect_uri, scope, state, nonce, code_challenge,
              code_challenge_method, prompt, session_id, csrf_token, expires_at
       FROM oauth_transactions
       WHERE id = ?`,
    ).bind(txParam.value).first()

    if (!row || row.expires_at < nowMs) {
      return htmlResponse(renderErrorPage({
        message: 'This authorization request has expired or is no longer valid. Please return to the application and try again.',
        code: 'invalid_request',
      }), { status: 400 })
    }

    tx = row
  } else {
    // Step A (RFC 6749 §4.1.2.1): Never redirect until client_id and redirect_uri are verified.
    if (!clientIdParam.ok || !clientIdParam.value) {
      return htmlResponse(renderErrorPage({
        message: 'Missing or invalid client_id.',
        code: 'invalid_request',
      }), { status: 400 })
    }
    const redirectUriParam = readSingleParam(url, 'redirect_uri')
    if (!redirectUriParam.ok || !redirectUriParam.value) {
      return htmlResponse(renderErrorPage({
        message: 'Missing or invalid redirect_uri.',
        code: 'invalid_request',
      }), { status: 400 })
    }

    client = await findOAuthClient(env, clientIdParam.value)
    if (!client) {
      return htmlResponse(renderErrorPage({
        message: 'Unknown or disabled OAuth client.',
        code: 'invalid_client',
      }), { status: 400 })
    }
    if (!client.redirect_uris.includes(redirectUriParam.value)) {
      return htmlResponse(renderErrorPage({
        message: 'The redirect_uri does not match any registered callback for this client.',
        code: 'invalid_redirect_uri',
      }), { status: 400 })
    }

    const redirectUri = redirectUriParam.value
    const stateParam = readSingleParam(url, 'state')
    const rawState = stateParam.ok && stateParam.value !== null && stateParam.value.length <= 512 && !CONTROL_CHAR_RE.test(stateParam.value)
      ? stateParam.value
      : null

    const redirectError = (error, description) => redirectWithCookies(appendRedirectParams(redirectUri, {
      error,
      error_description: description,
      state: rawState,
      iss: issuer,
    }))

    if (!stateParam.ok || (stateParam.value !== null && rawState === null)) {
      return redirectError('invalid_request', 'Invalid state parameter')
    }

    const responseTypeParam = readSingleParam(url, 'response_type')
    const scopeParam = readSingleParam(url, 'scope')
    const nonceParam = readSingleParam(url, 'nonce')
    const challengeParam = readSingleParam(url, 'code_challenge')
    const challengeMethodParam = readSingleParam(url, 'code_challenge_method')
    const promptParam = readSingleParam(url, 'prompt')

    if (!responseTypeParam.ok || !scopeParam.ok || !nonceParam.ok || !challengeParam.ok || !challengeMethodParam.ok || !promptParam.ok) {
      return redirectError('invalid_request', 'Duplicate OAuth query parameter')
    }
    if (!responseTypeParam.value) {
      return redirectError('invalid_request', 'Missing response_type parameter')
    }
    if (responseTypeParam.value !== 'code') {
      return redirectError('unsupported_response_type', 'Only response_type=code is supported')
    }

    const parsedScopes = parseRequestedScopes(scopeParam.value, client.allowed_scopes)
    if (!parsedScopes.ok) {
      return redirectError('invalid_scope', 'One or more requested scopes are not allowed')
    }

    const nonce = nonceParam.value
    if (nonce !== null && (nonce.length === 0 || nonce.length > 256 || CONTROL_CHAR_RE.test(nonce))) {
      return redirectError('invalid_request', 'Invalid nonce parameter')
    }

    const parsedPrompt = parsePromptParam(promptParam.value)
    if (!parsedPrompt.ok) {
      return redirectError('invalid_request', 'Unsupported prompt parameter')
    }
    const prompt = parsedPrompt.value

    const codeChallenge = challengeParam.value
    const codeChallengeMethod = challengeMethodParam.value
    if (codeChallenge !== null) {
      if (codeChallengeMethod !== 'S256' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
        return redirectError('invalid_request', 'PKCE requires code_challenge_method=S256 and a valid code_challenge')
      }
    } else {
      if (codeChallengeMethod !== null) {
        return redirectError('invalid_request', 'code_challenge_method provided without code_challenge')
      }
      if (client.token_endpoint_auth_method === 'none') {
        return redirectError('invalid_request', 'PKCE with S256 is required for public clients')
      }
    }

    const txId = `tx_${randomToken(24)}`
    const csrfToken = randomToken(24)
    const nowIso = new Date(nowMs).toISOString()

    await env.DB.prepare('DELETE FROM oauth_transactions WHERE expires_at < ?').bind(nowMs).run()
    await env.DB.prepare(
      `INSERT INTO oauth_transactions (
         id, client_id, redirect_uri, scope, state, nonce,
         code_challenge, code_challenge_method, prompt, session_id, csrf_token, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).bind(
      txId,
      client.client_id,
      redirectUri,
      parsedScopes.scopes.join(' '),
      rawState,
      nonce,
      codeChallenge,
      codeChallenge ? 'S256' : null,
      prompt,
      csrfToken,
      nowMs + OAUTH_TX_TTL_MS,
      nowIso,
    ).run()

    tx = {
      id: txId,
      client_id: client.client_id,
      redirect_uri: redirectUri,
      scope: parsedScopes.scopes.join(' '),
      state: rawState,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallenge ? 'S256' : null,
      prompt,
      session_id: null,
      csrf_token: csrfToken,
      expires_at: nowMs + OAUTH_TX_TTL_MS,
    }
  }

  const parsedRedirect = new URL(tx.redirect_uri)
  const redirectOrigin = parsedRedirect.origin
  const redirectHost = parsedRedirect.host
  const scopes = tx.scope.split(/\s+/).filter(Boolean)

  const session = await loadBrowserSession(request, env, issuer, nowMs)
  const user = session ? await loadUserSummary(env.DB, session.user_id) : null

  // Never disclose or rebind a transaction already bound to another browser session.
  if (tx.session_id !== null && (!session || session.id !== tx.session_id)) {
    return htmlResponse(renderErrorPage({
      message: 'This authorization request belongs to a different browser session. Please return to the application and start again.',
      code: 'invalid_session',
    }), { status: 403 })
  }

  // Re-verify client config after session ownership check so revoked scopes or callbacks
  // are never presented, auto-approved, or redirected to (RFC 6749 §4.1.2.1), and bound
  // transactions are only ever deleted by their owning session.
  const deleteOwnedTx = () => (
    session
      ? env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ? AND (session_id IS NULL OR session_id = ?)')
        .bind(tx.id, session.id).run()
      : env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ? AND session_id IS NULL')
        .bind(tx.id).run()
  )
  {
    const freshClient = await findOAuthClient(env, tx.client_id)
    if (!freshClient || !freshClient.redirect_uris.includes(tx.redirect_uri)) {
      await deleteOwnedTx()
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400 })
    }
    client = freshClient
    if (!isScopeSubsetAllowed(tx.scope, client)) {
      const deleted = await deleteOwnedTx()
      if ((deleted?.meta?.changes ?? 0) !== 1) {
        return htmlResponse(renderErrorPage({
          message: 'This authorization request has already been processed.',
          code: 'invalid_request',
        }), { status: 400 })
      }
      const redirectClient = await findOAuthClient(env, tx.client_id)
      if (!redirectClient || !redirectClient.redirect_uris.includes(tx.redirect_uri)) {
        return htmlResponse(renderErrorPage({
          message: 'The requesting application is no longer authorized.',
          code: 'invalid_client',
        }), { status: 400 })
      }
      return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
        error: 'invalid_scope',
        state: tx.state,
        iss: issuer,
      }))
    }
  }

  if (!session || !user || hasPrompt(tx.prompt, 'login')) {
    if (hasPrompt(tx.prompt, 'none')) {
      await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
      const currentClient = await findOAuthClient(env, tx.client_id)
      if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
        return htmlResponse(renderErrorPage({
          message: 'The requesting application is no longer authorized.',
          code: 'invalid_client',
        }), { status: 400 })
      }
      return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
        error: 'login_required',
        state: tx.state,
        iss: issuer,
      }))
    }
    const html = renderProviderChooserPage({
      client,
      redirectHost,
      scopes,
      providers: listConfiguredProviders(env),
      txId: tx.id,
      csrfToken: tx.csrf_token,
    })
    return htmlResponse(html, { status: 200, redirectOrigin })
  }

  if (client.auto_approve && !hasPrompt(tx.prompt, 'consent')) {
    const consumed = await env.DB.prepare(
      'DELETE FROM oauth_transactions WHERE id = ? AND (session_id IS NULL OR session_id = ?)',
    ).bind(tx.id, session.id).run()
    if ((consumed?.meta?.changes ?? 0) !== 1) {
      return htmlResponse(renderErrorPage({
        message: 'This authorization request has already been processed.',
        code: 'invalid_request',
      }), { status: 400 })
    }
    const currentClient = await findOAuthClient(env, tx.client_id)
    if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400 })
    }
    if (!isScopeSubsetAllowed(tx.scope, currentClient)) {
      return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
        error: 'invalid_scope',
        state: tx.state,
        iss: issuer,
      }))
    }
    const rawCode = await issueOAuthCode(env.DB, {
      clientId: currentClient.client_id,
      userId: user.id,
      redirectUri: tx.redirect_uri,
      scope: tx.scope,
      nonce: tx.nonce,
      codeChallenge: tx.code_challenge,
      codeChallengeMethod: tx.code_challenge_method,
      authTime: session.auth_time,
      nowMs,
    })
    const finalClient = await findOAuthClient(env, tx.client_id)
    if (!finalClient || !finalClient.redirect_uris.includes(tx.redirect_uri)) {
      await env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').bind(await sha256Hex(rawCode)).run()
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400 })
    }
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      code: rawCode,
      state: tx.state,
      iss: issuer,
    }))
  }

  if (hasPrompt(tx.prompt, 'none')) {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    const currentClient = await findOAuthClient(env, tx.client_id)
    if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400 })
    }
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: 'consent_required',
      state: tx.state,
      iss: issuer,
    }))
  }

  // Bind the pending transaction to this authenticated browser session and rotate csrf_token
  // so a transaction creator cannot reuse a pre-authentication CSRF token against the victim.
  const boundCsrfToken = randomToken(24)
  const bound = await env.DB.prepare(
    'UPDATE oauth_transactions SET session_id = ?, csrf_token = ? WHERE id = ? AND (session_id IS NULL OR session_id = ?)',
  ).bind(session.id, boundCsrfToken, tx.id, session.id).run()
  if ((bound?.meta?.changes ?? 0) !== 1) {
    return htmlResponse(renderErrorPage({
      message: 'This authorization request belongs to a different browser session. Please return to the application and start again.',
      code: 'invalid_session',
    }), { status: 403 })
  }

  const html = renderConsentPage({
    client,
    redirectHost,
    scopes,
    user,
    txId: tx.id,
    csrfToken: boundCsrfToken,
  })
  return htmlResponse(html, { status: 200, redirectOrigin })
}

export async function handleOAuth2LoginStart(request, env, providerId, { issuer, nowMs }) {
  const provider = getProvider(providerId)
  if (!provider || !provider.isConfigured(env)) {
    return htmlResponse(renderErrorPage({
      message: 'The selected sign-in provider is not available.',
      code: 'provider_unavailable',
    }), { status: 404 })
  }
  if (!env?.DB) {
    return htmlResponse(renderErrorPage({
      message: 'Authentication storage is temporarily unavailable.',
      code: 'storage_unavailable',
    }), { status: 503 })
  }

  const url = new URL(request.url)
  const txParam = readSingleParam(url, 'tx')
  if (!txParam.ok || !txParam.value) {
    return htmlResponse(renderErrorPage({
      message: 'Missing authorization transaction.',
      code: 'invalid_request',
    }), { status: 400 })
  }

  const tx = await env.DB.prepare(
    'SELECT id, client_id, redirect_uri, session_id, expires_at FROM oauth_transactions WHERE id = ?',
  ).bind(txParam.value).first()
  if (!tx || tx.expires_at < nowMs) {
    return htmlResponse(renderErrorPage({
      message: 'This authorization request has expired. Please start again from the requesting app.',
      code: 'invalid_request',
    }), { status: 400 })
  }
  if (tx.session_id !== null) {
    return htmlResponse(renderErrorPage({
      message: 'This authorization request is already bound to a signed-in session.',
      code: 'invalid_session',
    }), { status: 403 })
  }

  const client = await findOAuthClient(env, tx.client_id)
  if (!client || !client.redirect_uris.includes(tx.redirect_uri)) {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    return htmlResponse(renderErrorPage({
      message: 'The requesting application is no longer authorized.',
      code: 'invalid_client',
    }), { status: 400 })
  }

  const state = randomToken(24)
  const flowNonce = randomToken(24)
  const flowNonceHash = await sha256Hex(flowNonce)
  const nowIso = new Date(nowMs).toISOString()

  await env.DB.prepare('DELETE FROM auth_requests WHERE expires_at < ?').bind(nowMs).run()
  await env.DB.prepare(
    `INSERT INTO auth_requests (
       state, provider, client_type, redirect_uri, client_state,
       code_challenge, code_challenge_method, expires_at, created_at
     ) VALUES (?, ?, 'oauth_idp', ?, ?, ?, 'cookie-sha256', ?, ?)`,
  ).bind(
    state,
    provider.id,
    `${issuer}/oauth2/authorize`,
    tx.id,
    flowNonceHash,
    nowMs + AUTH_REQUEST_TTL_MS,
    nowIso,
  ).run()

  const callbackUrl = `${issuer}/oauth/${provider.id}/callback`
  const authorizeUrl = provider.buildAuthorizeUrl(env, { state, callbackUrl })
  const nextNonces = [...parseLoginTxNonces(request, issuer), flowNonce].slice(-MAX_LOGIN_TX_NONCES)
  const txCookie = buildLoginTxCookie(issuer, nextNonces)
  return redirectWithCookies(authorizeUrl, [txCookie])
}

export async function handleOAuth2IdpCallback(request, env, {
  authReq,
  provider,
  upstreamError,
  upstreamCode,
  issuer,
  nowMs,
  fetchFn,
  upsertIdentity,
}) {
  // Prevent OAuth Login CSRF (RFC 9700 §4.7.1): require a browser cookie nonce bound to this auth_request.
  const existingNonces = parseLoginTxNonces(request, issuer)
  if (existingNonces.length === 0) {
    return htmlResponse(renderErrorPage({
      message: 'Sign-in verification cookie is missing. Please try signing in again.',
      code: 'invalid_state',
    }), { status: 400, extraHeaders: { 'set-cookie': buildLoginTxCookie(issuer, []) } })
  }
  let matchedIndex = -1
  for (let i = 0; i < existingNonces.length; i += 1) {
    const candidateHash = await sha256Hex(existingNonces[i])
    if (constantTimeEqual(candidateHash, authReq.code_challenge)) {
      matchedIndex = i
    }
  }
  if (matchedIndex === -1) {
    return htmlResponse(renderErrorPage({
      message: 'Sign-in verification failed. Please try signing in again.',
      code: 'invalid_state',
    }), { status: 400, extraHeaders: { 'set-cookie': buildLoginTxCookie(issuer, existingNonces) } })
  }
  const remainingNonces = existingNonces.filter((_, idx) => idx !== matchedIndex)
  const updateLoginCookie = buildLoginTxCookie(issuer, remainingNonces)

  const txId = authReq.client_state
  const tx = txId
    ? await env.DB.prepare(
      'SELECT id, client_id, redirect_uri, state, prompt, expires_at FROM oauth_transactions WHERE id = ?',
    ).bind(txId).first()
    : null

  if (!tx || tx.expires_at < nowMs || authReq.expires_at < nowMs) {
    if (tx) await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    return htmlResponse(renderErrorPage({
      message: 'This authorization request has expired. Please start again from the requesting app.',
      code: 'expired_state',
    }), { status: 400, extraHeaders: { 'set-cookie': updateLoginCookie } })
  }

  const client = await findOAuthClient(env, tx.client_id)
  if (!client || !client.redirect_uris.includes(tx.redirect_uri)) {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    return htmlResponse(renderErrorPage({
      message: 'The requesting application is no longer authorized.',
      code: 'invalid_client',
    }), { status: 400, extraHeaders: { 'set-cookie': updateLoginCookie } })
  }

  if (upstreamError || !upstreamCode) {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    const currentClient = await findOAuthClient(env, tx.client_id)
    if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400, extraHeaders: { 'set-cookie': updateLoginCookie } })
    }
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: upstreamError === 'access_denied' ? 'access_denied' : 'server_error',
      state: tx.state,
      iss: issuer,
    }), [updateLoginCookie])
  }

  const callbackUrl = `${issuer}/oauth/${provider.id}/callback`
  let profile
  try {
    profile = await provider.exchangeAndFetchProfile(env, { code: upstreamCode, callbackUrl, fetchFn })
  } catch {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    const currentClient = await findOAuthClient(env, tx.client_id)
    if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400, extraHeaders: { 'set-cookie': updateLoginCookie } })
    }
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: 'server_error',
      state: tx.state,
      iss: issuer,
    }), [updateLoginCookie])
  }

  const nowIso = new Date(nowMs).toISOString()
  let session
  try {
    const userId = await upsertIdentity(env.DB, profile, nowIso)
    session = await createBrowserSession(env.DB, { userId, provider: provider.id, nowMs })
    const nextPrompt = removePromptFlag(tx.prompt, 'login')
    const updated = await env.DB.prepare(
      `UPDATE oauth_transactions
       SET session_id = ?,
           csrf_token = ?,
           prompt = ?
       WHERE id = ? AND session_id IS NULL`,
    ).bind(session.id, randomToken(24), nextPrompt, tx.id).run()
    if ((updated?.meta?.changes ?? 0) !== 1) {
      return htmlResponse(renderErrorPage({
        message: 'This authorization request is no longer available.',
        code: 'invalid_session',
      }), { status: 403, extraHeaders: { 'set-cookie': updateLoginCookie } })
    }
  } catch {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run().catch(() => {})
    const currentClient = await findOAuthClient(env, tx.client_id).catch(() => null)
    if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400, extraHeaders: { 'set-cookie': updateLoginCookie } })
    }
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: 'server_error',
      state: tx.state,
      iss: issuer,
    }), [updateLoginCookie])
  }

  const sessionCookie = buildSessionCookie(issuer, session.rawToken)
  return redirectWithCookies(
    `${issuer}/oauth2/authorize?tx=${encodeURIComponent(tx.id)}`,
    [sessionCookie, updateLoginCookie],
  )
}

export async function handleOAuth2AuthorizePost(request, env, { issuer, nowMs, loadUserSummary }) {
  if (!env?.DB) {
    return htmlResponse(renderErrorPage({
      message: 'Authentication storage is temporarily unavailable.',
      code: 'storage_unavailable',
    }), { status: 503 })
  }

  if (!isSameOriginPost(request, issuer)) {
    return htmlResponse(renderErrorPage({
      message: 'Cross-origin authorization submissions are not allowed.',
      code: 'invalid_origin',
    }), { status: 403 })
  }

  const parsed = await readFormBody(request, { allowJson: false })
  if (!parsed.ok) {
    return htmlResponse(renderErrorPage({
      message: 'Invalid authorization form submission.',
      code: parsed.error,
    }), { status: parsed.status })
  }

  const txId = parsed.value.tx ?? ''
  const csrfToken = parsed.value.csrf_token ?? ''
  const decision = parsed.value.decision ?? ''

  if (!txId || !csrfToken || !['allow', 'deny', 'switch_account'].includes(decision)) {
    return htmlResponse(renderErrorPage({
      message: 'Invalid authorization decision.',
      code: 'invalid_request',
    }), { status: 400 })
  }

  const tx = await env.DB.prepare(
    `SELECT id, client_id, redirect_uri, scope, state, nonce, code_challenge,
            code_challenge_method, session_id, csrf_token, expires_at
     FROM oauth_transactions
     WHERE id = ?`,
  ).bind(txId).first()

  if (!tx || tx.expires_at < nowMs) {
    return htmlResponse(renderErrorPage({
      message: 'This authorization request has expired or was already completed.',
      code: 'invalid_request',
    }), { status: 400 })
  }

  if (!constantTimeEqual(tx.csrf_token, csrfToken)) {
    return htmlResponse(renderErrorPage({
      message: 'Security verification failed. Please return to the application and try again.',
      code: 'invalid_csrf',
    }), { status: 403 })
  }

  const client = await findOAuthClient(env, tx.client_id)
  if (!client || !client.redirect_uris.includes(tx.redirect_uri)) {
    await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    return htmlResponse(renderErrorPage({
      message: 'The requesting application is no longer authorized.',
      code: 'invalid_client',
    }), { status: 400 })
  }

  const session = await loadBrowserSession(request, env, issuer, nowMs)

  if (decision === 'deny') {
    if (tx.session_id !== null && (!session || session.id !== tx.session_id)) {
      return htmlResponse(renderErrorPage({
        message: 'Session mismatch. Please try again.',
        code: 'invalid_session',
      }), { status: 403 })
    }
    const deleted = await env.DB.prepare('DELETE FROM oauth_transactions WHERE id = ?').bind(tx.id).run()
    if ((deleted?.meta?.changes ?? 0) !== 1) {
      return htmlResponse(renderErrorPage({
        message: 'This authorization request was already completed.',
        code: 'invalid_request',
      }), { status: 400 })
    }
    const currentClient = await findOAuthClient(env, tx.client_id)
    if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
      return htmlResponse(renderErrorPage({
        message: 'The requesting application is no longer authorized.',
        code: 'invalid_client',
      }), { status: 400 })
    }
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: 'access_denied',
      state: tx.state,
      iss: issuer,
    }))
  }

  if (!session || tx.session_id === null || session.id !== tx.session_id) {
    return htmlResponse(renderErrorPage({
      message: 'Your sign-in session has changed or expired. Please sign in again.',
      code: 'invalid_session',
    }), { status: 403 })
  }

  if (decision === 'switch_account') {
    const nowIso = new Date(nowMs).toISOString()
    await env.DB.prepare(
      'UPDATE browser_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
    ).bind(nowIso, session.id).run()
    const nextCsrf = randomToken(24)
    await env.DB.prepare(
      'UPDATE oauth_transactions SET session_id = NULL, csrf_token = ? WHERE id = ? AND session_id = ?',
    ).bind(nextCsrf, tx.id, session.id).run()
    return redirectWithCookies(
      `${issuer}/oauth2/authorize?tx=${encodeURIComponent(tx.id)}`,
      [clearSessionCookie(issuer)],
    )
  }

  // decision === 'allow'
  const consumed = await env.DB.prepare(
    'DELETE FROM oauth_transactions WHERE id = ? AND session_id = ?',
  ).bind(tx.id, session.id).run()
  if ((consumed?.meta?.changes ?? 0) !== 1) {
    return htmlResponse(renderErrorPage({
      message: 'This authorization request was already completed.',
      code: 'invalid_request',
    }), { status: 400 })
  }

  const user = await loadUserSummary(env.DB, session.user_id)
  const currentClient = await findOAuthClient(env, tx.client_id)
  if (!currentClient || !currentClient.redirect_uris.includes(tx.redirect_uri)) {
    return htmlResponse(renderErrorPage({
      message: 'The requesting application is no longer authorized.',
      code: 'invalid_client',
    }), { status: 400 })
  }
  if (!user) {
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: 'access_denied',
      state: tx.state,
      iss: issuer,
    }))
  }

  // Fail closed at the exact moment of grant issuance: if the admin narrowed this client's
  // allowed_scopes while consent was pending, the granted scopes no longer match what the
  // user approved. The transaction is already consumed; the client must restart authorization
  // and will be re-validated against current config (RFC 6749 §4.1.2.1).
  if (!isScopeSubsetAllowed(tx.scope, currentClient)) {
    return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
      error: 'invalid_scope',
      state: tx.state,
      iss: issuer,
    }))
  }

  const rawCode = await issueOAuthCode(env.DB, {
    clientId: currentClient.client_id,
    userId: user.id,
    redirectUri: tx.redirect_uri,
    scope: tx.scope,
    nonce: tx.nonce,
    codeChallenge: tx.code_challenge,
    codeChallengeMethod: tx.code_challenge_method,
    authTime: session.auth_time,
    nowMs,
  })
  const finalClient = await findOAuthClient(env, tx.client_id)
  if (!finalClient || !finalClient.redirect_uris.includes(tx.redirect_uri)) {
    await env.DB.prepare('DELETE FROM oauth_codes WHERE code_hash = ?').bind(await sha256Hex(rawCode)).run()
    return htmlResponse(renderErrorPage({
      message: 'The requesting application is no longer authorized.',
      code: 'invalid_client',
    }), { status: 400 })
  }
  return redirectWithCookies(appendRedirectParams(tx.redirect_uri, {
    code: rawCode,
    state: tx.state,
    iss: issuer,
  }))
}

export async function handleOAuth2Token(request, env, { issuer, nowMs, loadUserSummary }) {
  if (!env?.DB) return oauthJsonResponse({ error: 'server_error' }, { status: 503 })
  let signing
  try { signing = await parseSigningConfig(env) } catch {
    return oauthJsonResponse({ error: 'server_error' }, { status: 503 })
  }

  const parsed = await readFormBody(request, { allowJson: true })
  if (!parsed.ok) return oauthJsonResponse({ error: parsed.error }, { status: parsed.status })
  const body = parsed.value

  const basic = parseBasicAuth(request)
  if (basic.present && !basic.ok) {
    return oauthJsonResponse({ error: 'invalid_client' }, {
      status: 401,
      extraHeaders: { 'www-authenticate': 'Basic realm="dsbot-oauth"' },
    })
  }

  const bodyClientId = body.client_id ?? ''
  const bodyClientSecret = body.client_secret ?? ''

  // RFC 6749 §2.3: Reject multiple client authentication methods in the same request.
  if (basic.present && bodyClientSecret !== '') {
    return oauthJsonResponse({ error: 'invalid_request', error_description: 'Multiple client authentication methods used' }, { status: 400 })
  }
  if (basic.present && bodyClientId !== '' && bodyClientId !== basic.clientId) {
    return oauthJsonResponse({ error: 'invalid_request', error_description: 'Mismatched client_id' }, { status: 400 })
  }

  const clientId = basic.present ? basic.clientId : bodyClientId
  const clientSecret = basic.present ? basic.clientSecret : bodyClientSecret
  const usedAuthMethod = basic.present
    ? 'client_secret_basic'
    : (bodyClientSecret !== '' ? 'client_secret_post' : 'none')

  // RFC 6749 §5.2 / RFC 9110 §15.5.2: HTTP 401 requires WWW-Authenticate (Basic auth);
  // non-Basic client authentication failures use HTTP 400 invalid_client.
  const invalidClient = () => oauthJsonResponse({ error: 'invalid_client' }, {
    status: basic.present ? 401 : 400,
    extraHeaders: basic.present ? { 'www-authenticate': 'Basic realm="dsbot-oauth"' } : {},
  })

  const client = await findOAuthClient(env, clientId)
  if (!client) return invalidClient()

  if (client.token_endpoint_auth_method === 'none') {
    if (usedAuthMethod !== 'none') return invalidClient()
  } else {
    if (client.token_endpoint_auth_method === 'client_secret_basic' && usedAuthMethod !== 'client_secret_basic') {
      return invalidClient()
    }
    if (client.token_endpoint_auth_method === 'client_secret_post' && usedAuthMethod !== 'client_secret_post') {
      return invalidClient()
    }
    if (usedAuthMethod === 'none') return invalidClient()
    const secretOk = await verifyClientSecret(client, clientSecret)
    if (!secretOk) return invalidClient()
  }

  const grantType = body.grant_type ?? ''
  if (grantType !== 'authorization_code') {
    return oauthJsonResponse({ error: 'unsupported_grant_type' }, { status: 400 })
  }

  const code = body.code ?? ''
  const redirectUri = body.redirect_uri ?? ''
  const codeVerifier = body.code_verifier ?? ''
  if (!code || !redirectUri) {
    return oauthJsonResponse({ error: 'invalid_request' }, { status: 400 })
  }

  const codeHash = await sha256Hex(code)
  const row = await env.DB.prepare(
    `SELECT code_hash, client_id, user_id, redirect_uri, scope, nonce,
            code_challenge, code_challenge_method, auth_time, expires_at, used_at
     FROM oauth_codes
     WHERE code_hash = ?`,
  ).bind(codeHash).first()

  if (
    !row
    || row.used_at !== null
    || row.expires_at < nowMs
    || row.client_id !== client.client_id
    || row.redirect_uri !== redirectUri
  ) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }

  if (client.token_endpoint_auth_method === 'none' && !row.code_challenge) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }
  if (row.code_challenge) {
    if (!codeVerifier) return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
    const pkceOk = await verifyPkceS256(codeVerifier, row.code_challenge)
    if (!pkceOk) return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  } else if (codeVerifier !== '') {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }

  const nowIso = new Date(nowMs).toISOString()
  const consume = await env.DB.prepare(
    'UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at >= ?',
  ).bind(nowIso, codeHash, nowMs).run()
  if ((consume?.meta?.changes ?? 0) !== 1) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }

  // The grant is now consumed and can never be replayed. Re-read the client record AFTER
  // atomic consumption so any revocation committed before consumption (scope narrowing,
  // redirect_uri removal, or client disabling) takes effect before minting tokens.
  const currentClient = await findOAuthClient(env, client.client_id)
  if (!currentClient) return invalidClient()
  if (!currentClient.redirect_uris.includes(row.redirect_uri)) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }
  if (!isScopeSubsetAllowed(row.scope, currentClient)) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }

  const user = await loadUserSummary(env.DB, row.user_id)
  if (!user) return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })

  const nowSec = Math.floor(nowMs / 1000)
  const scopes = row.scope.split(/\s+/).filter(Boolean)

  // Isolate OAuth provider tokens from first-party `dsbot-cloud` tokens via dedicated audience,
  // `token_use`, and RFC 9068 `at+jwt` header typ.
  const accessToken = await signAccessToken(signing.privateJwk, {
    iss: issuer,
    sub: user.id,
    aud: `${issuer}/oauth2/userinfo`,
    client_id: client.client_id,
    token_use: 'oauth_access',
    scope: row.scope,
    iat: nowSec,
    nbf: nowSec,
    exp: nowSec + OAUTH_ACCESS_TOKEN_TTL_SEC,
    jti: `oat_${randomToken(12)}`,
  }, { typ: 'at+jwt' })

  const responseBody = {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TOKEN_TTL_SEC,
    scope: row.scope,
  }

  if (scopes.includes('openid')) {
    const oidcClaims = buildOidcClaims(user, scopes)
    responseBody.id_token = await signAccessToken(signing.privateJwk, {
      iss: issuer,
      aud: client.client_id,
      token_use: 'id_token',
      iat: nowSec,
      exp: nowSec + OAUTH_ID_TOKEN_TTL_SEC,
      auth_time: row.auth_time,
      ...(row.nonce ? { nonce: row.nonce } : {}),
      ...oidcClaims,
    }, { typ: 'JWT' })
  }

  // Re-read the client record right before emitting the response (after atomic consumption,
  // user lookup, and token signing) so no revocation committed mid-request can slip through.
  const finalClient = await findOAuthClient(env, client.client_id)
  if (!finalClient) return invalidClient()
  if (!finalClient.redirect_uris.includes(row.redirect_uri)) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }
  if (!isScopeSubsetAllowed(row.scope, finalClient)) {
    return oauthJsonResponse({ error: 'invalid_grant' }, { status: 400 })
  }

  return oauthJsonResponse(responseBody, { status: 200 })
}

export async function handleOAuth2UserInfo(request, env, { issuer, nowMs, loadUserSummary }) {
  if (!env?.DB) return oauthJsonResponse({ error: 'server_error' }, { status: 503 })
  let signing
  try { signing = await parseSigningConfig(env) } catch {
    return oauthJsonResponse({ error: 'server_error' }, { status: 503 })
  }

  const header = request.headers.get('authorization') ?? ''
  const match = header.match(/^Bearer\s+(\S+)$/i)
  const unauthorized = (description) => oauthJsonResponse({ error: 'invalid_token', error_description: description }, {
    status: 401,
    extraHeaders: { 'www-authenticate': 'Bearer error="invalid_token"' },
  })
  if (!match) return unauthorized('Missing Bearer token')

  const verified = await verifyAccessToken(match[1], signing.publicKeys, {
    issuer,
    audience: `${issuer}/oauth2/userinfo`,
    expectedTyp: 'at+jwt',
    nowSec: Math.floor(nowMs / 1000),
  })
  if (!verified.ok) return unauthorized('Invalid or expired access token')

  const claims = verified.claims
  if (
    claims.token_use !== 'oauth_access'
    || typeof claims.scope !== 'string'
    || typeof claims.client_id !== 'string'
  ) {
    return unauthorized('Invalid access token claims')
  }

  const client = await findOAuthClient(env, claims.client_id)
  if (!client) return unauthorized('OAuth client is no longer active')

  const user = await loadUserSummary(env.DB, claims.sub)
  if (!user) return unauthorized('User not found')

  const scopes = claims.scope
    .split(/\s+/)
    .filter(scope => scope && client.allowed_scopes.includes(scope))
  return oauthJsonResponse(buildOidcClaims(user, scopes), { status: 200 })
}
