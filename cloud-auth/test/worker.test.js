import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk, sha256Base64Url, verifyAccessToken } from '../src/crypto.js'
import { handleRequest, resetRateLimits } from '../src/index.js'

const SCHEMA = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')
const ISSUER = 'https://auth.dsbot.app'

// Real SQLite-backed Cloudflare D1 adapter executing the actual schema.sql.
function createD1() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec(SCHEMA)
  return {
    prepare(sql) {
      const stmt = sqlite.prepare(sql)
      return {
        bind(...args) {
          return {
            async run() {
              const info = stmt.run(...args)
              return { success: true, meta: { changes: Number(info.changes ?? 0) } }
            },
            async first() {
              return stmt.get(...args) ?? null
            },
            async all() {
              return { results: stmt.all(...args) }
            },
          }
        },
      }
    },
    close() { sqlite.close() },
  }
}

async function makeEnv(overrides = {}) {
  const jwk = await generateSigningJwk()
  return {
    DB: createD1(),
    AUTH_ISSUER: ISSUER,
    AUTH_AUDIENCE: 'dsbot-cloud',
    AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
    ALLOWED_WEB_ORIGINS: 'https://relay.dsbot.app,https://dsbot.app',
    GOOGLE_CLIENT_ID: 'google-cid',
    GOOGLE_CLIENT_SECRET: 'google-csec',
    GITHUB_CLIENT_ID: 'github-cid',
    GITHUB_CLIENT_SECRET: 'github-csec',
    ZHIHU_CLIENT_ID: 'zhihu-cid',
    ZHIHU_CLIENT_SECRET: 'zhihu-csec',
    ZHIHU_AUTH_URL: 'https://oauth.zhihu.example/authorize',
    ZHIHU_TOKEN_URL: 'https://oauth.zhihu.example/token',
    ZHIHU_USERINFO_URL: 'https://oauth.zhihu.example/me',
    ZHIHU_SCOPE: 'profile',
    ...overrides,
  }
}

async function pkcePair(verifier = 'v'.repeat(48)) {
  return { verifier, challenge: await sha256Base64Url(verifier) }
}

function makeMockFetch(routes) {
  return async (url, init = {}) => {
    const key = String(url)
    const handler = routes[key]
    if (!handler) return new Response(JSON.stringify({ error: 'unexpected_url', url: key }), { status: 404 })
    return handler(url, init)
  }
}

test('exposes healthz, JWKS, and only configured providers', async () => {
  const env = await makeEnv({ ZHIHU_CLIENT_ID: '' })
  try {
    const health = await handleRequest(new Request(`${ISSUER}/healthz`), env)
    assert.equal(health.status, 200)

    const jwksRes = await handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`), env)
    assert.equal(jwksRes.status, 200)
    const jwks = await jwksRes.json()
    assert.equal(jwks.keys.length, 1)
    assert.equal(jwks.keys[0].kty, 'OKP')
    assert.equal(jwks.keys[0].crv, 'Ed25519')
    assert.equal(jwks.keys[0].d, undefined)

    const provRes = await handleRequest(new Request(`${ISSUER}/v1/providers`), env)
    assert.equal(provRes.status, 200)
    const prov = await provRes.json()
    assert.deepEqual(prov.providers.map(p => p.id), ['google', 'github'])
  } finally {
    env.DB.close()
  }
})

test('rejects disallowed redirect URIs and invalid PKCE challenges', async () => {
  const env = await makeEnv()
  const { challenge } = await pkcePair()
  try {
    const badDesktop = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent('http://evil.example/callback')}&code_challenge=${challenge}&code_challenge_method=S256`,
    ), env)
    assert.equal(badDesktop.status, 400)

    const badWeb = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=web&redirect_uri=${encodeURIComponent('https://evil.example/web/')}&code_challenge=${challenge}&code_challenge_method=S256`,
    ), env)
    assert.equal(badWeb.status, 400)

    const badPkce = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent('http://127.0.0.1:41234/callback')}&code_challenge=short&code_challenge_method=S256`,
    ), env)
    assert.equal(badPkce.status, 400)
  } finally {
    env.DB.close()
  }
})

test('full Google desktop PKCE sign-in, /v1/me, refresh rotation, replay revocation, and logout', async () => {
  const env = await makeEnv()
  const now = Date.parse('2026-11-30T08:00:00Z')
  const { verifier, challenge } = await pkcePair('google-pkce-verifier-' + 'a'.repeat(32))
  const redirectUri = 'http://127.0.0.1:45123/callback'

  try {
    // 1. Start OAuth
    const startRes = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&client_state=st1`,
    ), env, { nowMs: now })
    assert.equal(startRes.status, 302)
    const googleAuth = new URL(startRes.headers.get('location'))
    assert.equal(googleAuth.origin, 'https://accounts.google.com')
    assert.equal(googleAuth.searchParams.get('scope'), 'openid email profile')
    const state = googleAuth.searchParams.get('state')
    assert.ok(state)

    // 2. Callback
    const fetchFn = makeMockFetch({
      'https://oauth2.googleapis.com/token': () => new Response(JSON.stringify({ access_token: 'g-access' }), { status: 200 }),
      'https://openidconnect.googleapis.com/v1/userinfo': () => new Response(JSON.stringify({
        sub: 'google-sub-1',
        name: 'Alice',
        email: 'Alice@Example.com',
        email_verified: true,
        picture: 'https://lh3.googleusercontent.com/a/alice',
      }), { status: 200 }),
    })
    const cbRes = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state)}`,
    ), env, { nowMs: now + 5_000, fetchFn })
    assert.equal(cbRes.status, 302)
    const appRedirect = new URL(cbRes.headers.get('location'))
    assert.equal(appRedirect.origin, 'http://127.0.0.1:45123')
    assert.equal(appRedirect.searchParams.get('state'), 'st1')
    const oneTimeCode = appRedirect.searchParams.get('code')
    assert.ok(oneTimeCode)

    // 3. Wrong PKCE verifier fails without breaking valid exchange
    const badExchange = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: oneTimeCode,
        redirect_uri: redirectUri,
        code_verifier: 'wrong-verifier-'.padEnd(50, 'x'),
      }),
    }), env, { nowMs: now + 6_000 })
    assert.equal(badExchange.status, 400)

    // 4. Valid PKCE exchange succeeds
    const tokenRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: oneTimeCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        device_label: 'MacBook',
      }),
    }), env, { nowMs: now + 7_000 })
    assert.equal(tokenRes.status, 200)
    const tokens = await tokenRes.json()
    assert.equal(tokens.token_type, 'Bearer')
    assert.equal(tokens.user.displayName, 'Alice')
    assert.equal(tokens.user.email, 'alice@example.com')
    assert.deepEqual(tokens.user.providers, ['google'])

    // 5. Reusing authorization_code is rejected
    const replayCode = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: oneTimeCode,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    }), env, { nowMs: now + 8_000 })
    assert.equal(replayCode.status, 400)

    // 6. Verify JWT via JWKS & /v1/me
    const jwks = await (await handleRequest(new Request(`${ISSUER}/.well-known/jwks.json`), env)).json()
    const verified = await verifyAccessToken(tokens.access_token, jwks.keys, {
      issuer: ISSUER,
      audience: 'dsbot-cloud',
      nowSec: Math.floor((now + 10_000) / 1000),
    })
    assert.equal(verified.ok, true)
    assert.equal(verified.claims.sub, tokens.user.id)

    const meRes = await handleRequest(new Request(`${ISSUER}/v1/me`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    }), env, { nowMs: now + 10_000 })
    assert.equal(meRes.status, 200)
    assert.equal((await meRes.json()).user.id, tokens.user.id)

    // 7. Refresh token rotation
    const refreshRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }),
    }), env, { nowMs: now + 20_000 })
    assert.equal(refreshRes.status, 200)
    const rotated = await refreshRes.json()
    assert.notEqual(rotated.refresh_token, tokens.refresh_token)

    // 8. Replaying old refresh token revokes the entire family (including the newest token)
    const replayRefresh = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }),
    }), env, { nowMs: now + 25_000 })
    assert.equal(replayRefresh.status, 401)

    const descendantAfterReplay = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: rotated.refresh_token }),
    }), env, { nowMs: now + 26_000 })
    assert.equal(descendantAfterReplay.status, 401)
  } finally {
    env.DB.close()
  }
})

test('Zhihu OAuth works with nullable email and GitHub uses verified /user/emails without cross-provider merge', async () => {
  const env = await makeEnv()
  const now = Date.parse('2026-11-30T09:00:00Z')
  const redirectUri = 'https://relay.dsbot.app/web/'
  const pkce1 = await pkcePair('zhihu-verifier-'.padEnd(50, 'z'))
  const pkce2 = await pkcePair('github-verifier-'.padEnd(50, 'g'))

  try {
    // Zhihu sign-in (no email)
    const zStart = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/zhihu/start?client_type=web&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${pkce1.challenge}&code_challenge_method=S256`,
    ), env, { nowMs: now })
    assert.equal(zStart.status, 302)
    const zState = new URL(zStart.headers.get('location')).searchParams.get('state')

    const zFetch = makeMockFetch({
      'https://oauth.zhihu.example/token': () => new Response(JSON.stringify({ data: { access_token: 'z-tok' } }), { status: 200 }),
      'https://oauth.zhihu.example/me': () => new Response(JSON.stringify({
        data: { uid: 'zh-999', nickname: '知乎用户', avatar_url: 'https://picx.zhimg.com/avatar.jpg' },
      }), { status: 200 }),
    })
    const zCb = await handleRequest(new Request(
      `${ISSUER}/oauth/zhihu/callback?code=zc&state=${encodeURIComponent(zState)}`,
    ), env, { nowMs: now + 1_000, fetchFn: zFetch })
    assert.equal(zCb.status, 302)
    const zCode = new URL(zCb.headers.get('location')).searchParams.get('code')

    const zTokRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://relay.dsbot.app' },
      body: JSON.stringify({ grant_type: 'authorization_code', code: zCode, redirect_uri: redirectUri, code_verifier: pkce1.verifier }),
    }), env, { nowMs: now + 2_000 })
    assert.equal(zTokRes.status, 200)
    assert.equal(zTokRes.headers.get('access-control-allow-origin'), 'https://relay.dsbot.app')
    const zTok = await zTokRes.json()
    assert.equal(zTok.user.email, null)
    assert.equal(zTok.user.displayName, '知乎用户')
    assert.deepEqual(zTok.user.providers, ['zhihu'])

    // GitHub sign-in with verified private email
    const ghStart = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/github/start?client_type=mobile&redirect_uri=${encodeURIComponent('dsbot://auth/callback')}&code_challenge=${pkce2.challenge}&code_challenge_method=S256`,
    ), env, { nowMs: now + 3_000 })
    assert.equal(ghStart.status, 302)
    const ghState = new URL(ghStart.headers.get('location')).searchParams.get('state')

    const ghFetch = makeMockFetch({
      'https://github.com/login/oauth/access_token': () => new Response(JSON.stringify({ access_token: 'gh-tok' }), { status: 200 }),
      'https://api.github.com/user': () => new Response(JSON.stringify({
        id: 4242,
        login: 'octodev',
        name: 'Octo Dev',
        avatar_url: 'https://avatars.githubusercontent.com/u/4242',
      }), { status: 200 }),
      'https://api.github.com/user/emails': () => new Response(JSON.stringify([
        { email: 'unverified@example.com', primary: false, verified: false },
        { email: 'octo@example.com', primary: true, verified: true },
      ]), { status: 200 }),
    })
    const ghCb = await handleRequest(new Request(
      `${ISSUER}/oauth/github/callback?code=ghc&state=${encodeURIComponent(ghState)}`,
    ), env, { nowMs: now + 4_000, fetchFn: ghFetch })
    assert.equal(ghCb.status, 302)
    const ghCode = new URL(ghCb.headers.get('location')).searchParams.get('code')

    const ghTokRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code: ghCode, redirect_uri: 'dsbot://auth/callback', code_verifier: pkce2.verifier }),
    }), env, { nowMs: now + 5_000 })
    assert.equal(ghTokRes.status, 200)
    const ghTok = await ghTokRes.json()
    assert.equal(ghTok.user.email, 'octo@example.com')
    assert.notEqual(ghTok.user.id, zTok.user.id)

    // Logout revokes refresh token
    const outRes = await handleRequest(new Request(`${ISSUER}/v1/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: ghTok.refresh_token }),
    }), env, { nowMs: now + 6_000 })
    assert.equal(outRes.status, 200)

    const afterLogout = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: ghTok.refresh_token }),
    }), env, { nowMs: now + 7_000 })
    assert.equal(afterLogout.status, 401)
  } finally {
    env.DB.close()
  }
})

test('concurrent replay interleaving between rotation and child insert cannot mint a live descendant', async () => {
  resetRateLimits()
  const baseEnv = await makeEnv()
  const now = Date.parse('2026-11-30T10:00:00Z')
  const { verifier, challenge } = await pkcePair('interleave-verifier-'.padEnd(50, 'r'))
  const redirectUri = 'http://127.0.0.1:45129/callback'

  try {
    // Obtain initial refresh token
    const startRes = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`,
    ), baseEnv, { nowMs: now })
    const state = new URL(startRes.headers.get('location')).searchParams.get('state')
    const fetchFn = makeMockFetch({
      'https://oauth2.googleapis.com/token': () => new Response(JSON.stringify({ access_token: 'g-access' }), { status: 200 }),
      'https://openidconnect.googleapis.com/v1/userinfo': () => new Response(JSON.stringify({
        sub: 'google-race-1', name: 'Race User', email: 'race@example.com', email_verified: true,
      }), { status: 200 }),
    })
    const cbRes = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state)}`,
    ), baseEnv, { nowMs: now + 1_000, fetchFn })
    const code = new URL(cbRes.headers.get('location')).searchParams.get('code')
    const tokRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier }),
    }), baseEnv, { nowMs: now + 2_000 })
    assert.equal(tokRes.status, 200)
    const { refresh_token: originalRefresh } = await tokRes.json()

    // Wrap D1 so the first rotation pauses right after UPDATE refresh_tokens SET rotated_at,
    // allowing a concurrent replay request to revoke the family BEFORE the child INSERT runs.
    let paused = false
    let releaseFirstInsert
    let hitPause
    const reachedPause = new Promise(resolve => { hitPause = resolve })
    const allowInsert = new Promise(resolve => { releaseFirstInsert = resolve })

    const racingDb = {
      prepare(sql) {
        const inner = baseEnv.DB.prepare(sql)
        return {
          bind(...args) {
            const bound = inner.bind(...args)
            return {
              async run() {
                const res = await bound.run()
                if (!paused && sql.includes('SET rotated_at = ?')) {
                  paused = true
                  hitPause()
                  await allowInsert
                }
                return res
              },
              first: () => bound.first(),
              all: () => bound.all(),
            }
          },
        }
      },
    }

    const raceEnv = { ...baseEnv, DB: racingDb }
    const makeRefreshReq = () => new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: originalRefresh }),
    })

    // Kick off winner (rotates parent, then pauses before inserting child)
    const firstPromise = handleRequest(makeRefreshReq(), raceEnv, { nowMs: now + 5_000 })
    await reachedPause

    // Concurrent replayer arrives while first request is paused -> detects rotated_at != null -> revokes token_families!
    const replayRes = await handleRequest(makeRefreshReq(), baseEnv, { nowMs: now + 5_100 })
    assert.equal(replayRes.status, 401)

    // Resume first request's child INSERT -> conditional INSERT sees revoked family and fails closed!
    releaseFirstInsert()
    const firstRes = await firstPromise
    assert.equal(firstRes.status, 401)

    // Verify zero unrevoked refresh tokens remain in the family
    const liveCount = await baseEnv.DB.prepare(
      'SELECT COUNT(*) AS n FROM refresh_tokens WHERE revoked_at IS NULL AND rotated_at IS NULL',
    ).bind().first()
    assert.equal(liveCount.n, 0)
  } finally {
    baseEnv.DB.close()
  }
})

test('write endpoints enforce application-level rate limit with 429 and Retry-After', async () => {
  resetRateLimits()
  const env = await makeEnv({ AUTH_RATE_LIMIT_MAX: '2' })
  const now = Date.parse('2026-11-30T11:00:00Z')
  const { challenge } = await pkcePair('rate-limit-verifier-'.padEnd(50, 'q'))
  const url = `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent('http://127.0.0.1:45130/callback')}&code_challenge=${challenge}&code_challenge_method=S256`

  try {
    const r1 = await handleRequest(new Request(url, { headers: { 'cf-connecting-ip': '198.51.100.10' } }), env, { nowMs: now })
    assert.equal(r1.status, 302)
    const r2 = await handleRequest(new Request(url, { headers: { 'cf-connecting-ip': '198.51.100.10' } }), env, { nowMs: now + 100 })
    assert.equal(r2.status, 302)
    const r3 = await handleRequest(new Request(url, { headers: { 'cf-connecting-ip': '198.51.100.10' } }), env, { nowMs: now + 200 })
    assert.equal(r3.status, 429)
    assert.ok(Number(r3.headers.get('retry-after')) >= 1)
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('upsertIdentity updates users.email on verified email change, preserves on null, and recovers from concurrent first-login insert race', async () => {
  resetRateLimits()
  const baseEnv = await makeEnv()
  const now = Date.parse('2026-11-30T12:00:00Z')
  const redirectUri = 'http://127.0.0.1:45131/callback'

  async function loginGoogle(env, profile, ts) {
    const pkce = await pkcePair(`email-race-${ts}-`.padEnd(50, 'x'))
    const startRes = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
    ), env, { nowMs: ts })
    assert.equal(startRes.status, 302)
    const state = new URL(startRes.headers.get('location')).searchParams.get('state')
    const fetchFn = makeMockFetch({
      'https://oauth2.googleapis.com/token': () => new Response(JSON.stringify({ access_token: 'g-tok' }), { status: 200 }),
      'https://openidconnect.googleapis.com/v1/userinfo': () => new Response(JSON.stringify(profile), { status: 200 }),
    })
    const cbRes = await handleRequest(new Request(
      `${ISSUER}/oauth/google/callback?code=g-code&state=${encodeURIComponent(state)}`,
    ), env, { nowMs: ts + 100, fetchFn })
    assert.equal(cbRes.status, 302)
    const code = new URL(cbRes.headers.get('location')).searchParams.get('code')
    const tokRes = await handleRequest(new Request(`${ISSUER}/v1/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pkce.verifier }),
    }), env, { nowMs: ts + 200 })
    assert.equal(tokRes.status, 200)
    return tokRes.json()
  }

  try {
    // 1. Simulate concurrent first-time callback: pause right before INSERT INTO identities
    // so a second concurrent callback inserts (google, g-concurrent) first.
    let paused = false
    let releaseRacer
    let hitPause
    const reachedPause = new Promise(resolve => { hitPause = resolve })
    const allowRacer = new Promise(resolve => { releaseRacer = resolve })

    const racingDb = {
      prepare(sql) {
        const inner = baseEnv.DB.prepare(sql)
        return {
          bind(...args) {
            const bound = inner.bind(...args)
            return {
              async run() {
                if (!paused && sql.includes('INSERT INTO identities')) {
                  paused = true
                  hitPause()
                  await allowRacer
                }
                return bound.run()
              },
              first: () => bound.first(),
              all: () => bound.all(),
            }
          },
        }
      },
    }

    const firstProfile = { sub: 'g-concurrent', name: 'Alice V1', email: 'old@example.com', email_verified: true }
    const racerPromise = loginGoogle({ ...baseEnv, DB: racingDb }, firstProfile, now)
    await reachedPause
    const winner = await loginGoogle(baseEnv, firstProfile, now + 1_000)
    releaseRacer()
    const racer = await racerPromise

    assert.equal(racer.user.id, winner.user.id)
    assert.equal(winner.user.email, 'old@example.com')

    // Verify no orphan users row was left behind
    const userCount = await baseEnv.DB.prepare('SELECT COUNT(*) AS n FROM users').bind().first()
    assert.equal(userCount.n, 1)

    // 2. Returning login with a new verified email must update users.email (not stick to old email)
    const updated = await loginGoogle(
      baseEnv,
      { sub: 'g-concurrent', name: 'Alice V2', email: 'new@example.com', email_verified: true },
      now + 2_000,
    )
    assert.equal(updated.user.id, winner.user.id)
    assert.equal(updated.user.email, 'new@example.com')

    // 3. Returning login with unverified/null email preserves the existing users.email
    const preserved = await loginGoogle(
      baseEnv,
      { sub: 'g-concurrent', name: 'Alice V3', email: 'unverified@example.com', email_verified: false },
      now + 3_000,
    )
    assert.equal(preserved.user.email, 'new@example.com')
  } finally {
    resetRateLimits()
    baseEnv.DB.close()
  }
})

test('invalid custom Google/GitHub auth URL env vars safely fall back to default HTTPS endpoints', async () => {
  resetRateLimits()
  const env = await makeEnv({
    GOOGLE_AUTH_URL: 'not a valid url',
    GITHUB_AUTH_URL: 'http://insecure-github.example.com/authorize',
  })
  const now = Date.parse('2026-11-30T13:00:00Z')
  const { challenge } = await pkcePair('bad-url-verifier-'.padEnd(50, 'u'))
  const redirectUri = 'http://127.0.0.1:45132/callback'

  try {
    const gRes = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/google/start?client_type=desktop&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`,
    ), env, { nowMs: now })
    assert.equal(gRes.status, 302)
    assert.ok(gRes.headers.get('location').startsWith('https://accounts.google.com/o/oauth2/v2/auth?'))

    const ghRes = await handleRequest(new Request(
      `${ISSUER}/v1/oauth/github/start?client_type=desktop&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256`,
    ), env, { nowMs: now + 100 })
    assert.equal(ghRes.status, 302)
    assert.ok(ghRes.headers.get('location').startsWith('https://github.com/login/oauth/authorize?'))
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})

test('/v1/providers advertises sanitized TRUSTED_RELAY_ORIGINS when configured', async () => {
  resetRateLimits()
  const env = await makeEnv({
    TRUSTED_RELAY_ORIGINS: 'https://relay.corp.example/v1/link, http://insecure.example, invalid-url, http://127.0.0.1:8787',
  })
  try {
    const res = await handleRequest(new Request(`${ISSUER}/v1/providers`), env)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.deepEqual(body.trustedRelays, ['https://relay.corp.example', 'http://127.0.0.1:8787'])
  } finally {
    resetRateLimits()
    env.DB.close()
  }
})
