import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { generateSigningJwk } from '../../cloud-auth/src/crypto.js'
import { handleRequest as handleCloudAuth } from '../../cloud-auth/src/index.js'
import { startRelayServer } from '../../link/server/server.ts'
import * as cloudAuth from '../src/host/cloud-auth.js'
import * as phone from '../src/host/phone.js'

const SCHEMA = readFileSync(new URL('../../cloud-auth/schema.sql', import.meta.url), 'utf8')

function createMemoryD1() {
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
            async first() { return stmt.get(...args) ?? null },
            async all() { return { results: stmt.all(...args) } },
          }
        },
      }
    },
    close() { sqlite.close() },
  }
}

async function startLocalAuthServer() {
  const db = createMemoryD1()
  const jwk = await generateSigningJwk()
  const mockUpstreamFetch = async (url) => {
    const key = String(url)
    if (key === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ access_token: 'mock-g-token' }), { status: 200 })
    }
    if (key === 'https://openidconnect.googleapis.com/v1/userinfo') {
      return new Response(JSON.stringify({
        sub: 'g-1001',
        name: 'Cloud Tester',
        email: 'tester@example.com',
        email_verified: true,
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 })
  }

  let issuer = ''
  const server = createServer((req, res) => {
    void (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? Buffer.concat(chunks) : undefined
      const webReq = new Request(`${issuer}${req.url}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      })
      const env = {
        DB: db,
        AUTH_ISSUER: issuer,
        AUTH_AUDIENCE: 'dsbot-cloud',
        AUTH_JWT_PRIVATE_JWK: JSON.stringify(jwk),
        GOOGLE_CLIENT_ID: 'g-cid',
        GOOGLE_CLIENT_SECRET: 'g-sec',
        GITHUB_CLIENT_ID: 'gh-cid',
        GITHUB_CLIENT_SECRET: 'gh-sec',
      }
      const webRes = await handleCloudAuth(webReq, env, { fetchFn: mockUpstreamFetch })
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()))
      res.end(Buffer.from(await webRes.arrayBuffer()))
    })()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  issuer = `http://127.0.0.1:${server.address().port}`
  return {
    issuer,
    async close() {
      await new Promise(resolve => server.close(resolve))
      db.close()
    },
  }
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const value = predicate()
    if (value) return value
    await new Promise(resolve => setTimeout(resolve, 30))
  }
  throw new Error('Timed out waiting for condition')
}

test('desktop cloud-auth loopback PKCE sign-in unlocks an auth-required Relay and sign-out revokes it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsbot-cloud-auth-test-'))
  const authServer = await startLocalAuthServer()
  const relay = await startRelayServer({
    accountAuth: {
      mode: 'required',
      issuer: authServer.issuer,
      audience: 'dsbot-cloud',
    },
  })

  const secretBag = new Map()
  const cleanups = []
  const rt = {
    home,
    config: { cloudAuthIssuer: authServer.issuer },
    ctx: { effect: (fn) => { cleanups.push(fn()) } },
    state: { revision: 1 },
    load: async () => {},
    readOnly: () => undefined,
    feedTap: () => () => {},
    notifyLive: () => {},
    loadSecrets: async () => {},
    secretValue: (name) => secretBag.get(name),
    secretEndpoint: async (endpoint, body) => {
      if (endpoint === 'secret-set') secretBag.set(body.name, body.value)
      if (endpoint === 'secret-delete') secretBag.delete(body.name)
    },
  }

  try {
    cloudAuth.install(rt)
    phone.install(rt)
    rt.phoneServe(async () => ({ ok: true, value: {} }))

    // 1. Check providers discovery (un-fetched view must not forge fallback providers)
    assert.equal(rt.cloudAuthView().providers, null)
    const status = await rt.cloudAuthEndpoint('cloud-auth-status', { refresh: true })
    assert.equal(status.signedIn, false)
    assert.deepEqual(status.providers.map(p => p.id), ['google', 'github'])

    // 2. Enable phone access against required Relay before sign-in -> authRequired
    await rt.phoneEndpoint('phone-set', { server: relay.url, on: true })
    await waitFor(() => rt.phoneView().authRequired === true)
    assert.equal(rt.phoneView().authError, 'ACCOUNT_AUTH_REQUIRED')

    // 3. Start browser PKCE sign-in and simulate browser redirect through cloud-auth
    const started = await rt.cloudAuthEndpoint('cloud-auth-start', { provider: 'google' })
    assert.ok(started.authorizeUrl.startsWith(`${authServer.issuer}/v1/oauth/google/start?`))

    const step1 = await fetch(started.authorizeUrl, { redirect: 'manual' })
    assert.equal(step1.status, 302)
    const googleUrl = new URL(step1.headers.get('location'))
    const state = googleUrl.searchParams.get('state')

    const step2 = await fetch(`${authServer.issuer}/oauth/google/callback?code=ok&state=${encodeURIComponent(state)}`, { redirect: 'manual' })
    assert.equal(step2.status, 302)
    const loopbackUrl = step2.headers.get('location')
    assert.ok(loopbackUrl.startsWith('http://127.0.0.1:'))

    const step3 = await fetch(loopbackUrl)
    assert.equal(step3.status, 200)
    assert.ok((await step3.text()).includes('Signed in to DS Bot'))

    // 4. Refresh token is in secret store only (never in cloud-auth.json) and Relay comes online
    assert.ok(secretBag.get('CLOUD_AUTH_REFRESH_TOKEN')?.startsWith('dsbr_'))
    const diskJson = readFileSync(join(home, 'cloud-auth.json'), 'utf8')
    assert.equal(diskJson.includes('dsbr_'), false)
    assert.equal(rt.cloudAuthView().signedIn, true)
    assert.equal(rt.cloudAuthView().user.displayName, 'Cloud Tester')

    await waitFor(() => rt.phoneView().status === 'online')
    assert.equal(rt.phoneView().authRequired, undefined)

    // 5. Remote boundaries strip cloudAuth from state, refuse cloud-auth-* endpoints, and refuse plaintext non-loopback ws://
    const stripped = phone.remoteState({ phone: { pairing: { uri: 'x' } }, cloudAuth: rt.cloudAuthView() })
    assert.equal('cloudAuth' in stripped, false)
    assert.equal(phone.remoteAccessError({ kind: 'phone' }, 'cloud-auth-status')?.code, 'bot/refused')
    assert.equal(phone.remoteAccessError({ kind: 'browser' }, 'cloud-auth-signout')?.code, 'bot/refused')
    assert.equal(phone.canSendCloudTokenToRelay('wss://relay.dsbot.app/v1/link'), true)
    assert.equal(phone.canSendCloudTokenToRelay('ws://127.0.0.1:8787/v1/link'), true)
    assert.equal(phone.canSendCloudTokenToRelay('ws://relay.example.com/v1/link'), false)

    // 6. Sign out clears secret store and causes required Relay to drop back to authRequired
    const afterSignOut = await rt.cloudAuthEndpoint('cloud-auth-signout')
    assert.equal(afterSignOut.signedIn, false)
    assert.equal(secretBag.has('CLOUD_AUTH_REFRESH_TOKEN'), false)
    await waitFor(() => rt.phoneView().authRequired === true)
  } finally {
    for (const stop of cleanups) await stop?.()
    await relay.close()
    await authServer.close()
    rmSync(home, { recursive: true, force: true })
  }
})
