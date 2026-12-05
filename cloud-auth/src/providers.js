// OAuth 2.0 provider adapters for DS Bot Cloud Auth: Google, GitHub, and Zhihu.
// Providers are enabled only when their required credentials (and endpoints, for Zhihu)
// are configured in Worker environment variables/secrets.

const FETCH_TIMEOUT_MS = 15_000

const cleanText = (value, max = 160) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed.slice(0, max)
}

const cleanUrl = (value) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 1024) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

const cleanEndpointUrl = (value) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > 1024) return null
  try {
    const parsed = new URL(trimmed)
    const isLoopback = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    return parsed.protocol === 'https:' || isLoopback ? parsed.toString() : null
  } catch {
    return null
  }
}

const cleanEmail = (value) => {
  const text = cleanText(value, 254)
  if (text === null) return null
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) ? text.toLowerCase() : null
}

async function fetchJson(fetchFn, url, init = {}) {
  const res = await fetchFn(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* non-JSON upstream response */ }
  return { ok: res.ok, status: res.status, json }
}

const google = {
  id: 'google',
  label: 'Google',
  isConfigured(env) {
    return Boolean(cleanText(env?.GOOGLE_CLIENT_ID) && cleanText(env?.GOOGLE_CLIENT_SECRET))
  },
  buildAuthorizeUrl(env, { state, callbackUrl }) {
    const url = new URL(cleanEndpointUrl(env?.GOOGLE_AUTH_URL) ?? 'https://accounts.google.com/o/oauth2/v2/auth')
    url.searchParams.set('client_id', env.GOOGLE_CLIENT_ID.trim())
    url.searchParams.set('redirect_uri', callbackUrl)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', 'openid email profile')
    url.searchParams.set('state', state)
    url.searchParams.set('prompt', 'select_account')
    return url.toString()
  },
  async exchangeAndFetchProfile(env, { code, callbackUrl, fetchFn }) {
    const tokenUrl = cleanEndpointUrl(env?.GOOGLE_TOKEN_URL) ?? 'https://oauth2.googleapis.com/token'
    const tokenRes = await fetchJson(fetchFn, tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callbackUrl,
        client_id: env.GOOGLE_CLIENT_ID.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET.trim(),
      }),
    })
    const accessToken = tokenRes.json?.access_token
    if (!tokenRes.ok || typeof accessToken !== 'string' || accessToken === '') {
      throw new Error('Google token exchange failed')
    }
    const userUrl = cleanEndpointUrl(env?.GOOGLE_USERINFO_URL) ?? 'https://openidconnect.googleapis.com/v1/userinfo'
    const userRes = await fetchJson(fetchFn, userUrl, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    })
    const info = userRes.json
    const providerUserId = cleanText(info?.sub, 128)
    if (!userRes.ok || !providerUserId) throw new Error('Google userinfo failed')
    const emailVerified = info?.email_verified === true || info?.email_verified === 'true'
    const email = emailVerified ? cleanEmail(info?.email) : null
    return {
      provider: 'google',
      providerUserId,
      displayName: cleanText(info?.name) ?? cleanText(info?.given_name) ?? (email ? email.split('@')[0] : 'Google User'),
      avatarUrl: cleanUrl(info?.picture),
      email,
      emailVerified,
    }
  },
}

const github = {
  id: 'github',
  label: 'GitHub',
  isConfigured(env) {
    return Boolean(cleanText(env?.GITHUB_CLIENT_ID) && cleanText(env?.GITHUB_CLIENT_SECRET))
  },
  buildAuthorizeUrl(env, { state, callbackUrl }) {
    const url = new URL(cleanEndpointUrl(env?.GITHUB_AUTH_URL) ?? 'https://github.com/login/oauth/authorize')
    url.searchParams.set('client_id', env.GITHUB_CLIENT_ID.trim())
    url.searchParams.set('redirect_uri', callbackUrl)
    url.searchParams.set('scope', 'read:user user:email')
    url.searchParams.set('state', state)
    return url.toString()
  },
  async exchangeAndFetchProfile(env, { code, callbackUrl, fetchFn }) {
    const tokenUrl = cleanEndpointUrl(env?.GITHUB_TOKEN_URL) ?? 'https://github.com/login/oauth/access_token'
    const tokenRes = await fetchJson(fetchFn, tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        code,
        redirect_uri: callbackUrl,
        client_id: env.GITHUB_CLIENT_ID.trim(),
        client_secret: env.GITHUB_CLIENT_SECRET.trim(),
      }),
    })
    const accessToken = tokenRes.json?.access_token
    if (!tokenRes.ok || typeof accessToken !== 'string' || accessToken === '') {
      throw new Error('GitHub token exchange failed')
    }
    const headers = {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'ds-bot-cloud-auth',
    }
    const userUrl = cleanEndpointUrl(env?.GITHUB_USERINFO_URL) ?? 'https://api.github.com/user'
    const userRes = await fetchJson(fetchFn, userUrl, { headers })
    const info = userRes.json
    const rawId = info?.id !== undefined && info?.id !== null ? String(info.id) : ''
    const providerUserId = cleanText(rawId, 128)
    if (!userRes.ok || !providerUserId) throw new Error('GitHub user lookup failed')

    // Fetch verified emails separately: GitHub allows private emails on /user, and
    // only verified addresses may be persisted as email_verified = 1.
    let email = null
    let emailVerified = false
    const emailsUrl = cleanEndpointUrl(env?.GITHUB_EMAILS_URL) ?? 'https://api.github.com/user/emails'
    try {
      const emailsRes = await fetchJson(fetchFn, emailsUrl, { headers })
      if (emailsRes.ok && Array.isArray(emailsRes.json)) {
        const primary = emailsRes.json.find(entry => entry?.primary === true && entry?.verified === true)
        const fallback = emailsRes.json.find(entry => entry?.verified === true)
        const picked = cleanEmail((primary ?? fallback)?.email)
        if (picked) {
          email = picked
          emailVerified = true
        }
      }
    } catch { /* email stays optional if /user/emails is unavailable */ }

    return {
      provider: 'github',
      providerUserId,
      displayName: cleanText(info?.name) ?? cleanText(info?.login) ?? 'GitHub User',
      avatarUrl: cleanUrl(info?.avatar_url),
      email,
      emailVerified,
    }
  },
}

const zhihu = {
  id: 'zhihu',
  label: 'Zhihu',
  isConfigured(env) {
    return Boolean(
      cleanText(env?.ZHIHU_CLIENT_ID)
      && cleanText(env?.ZHIHU_CLIENT_SECRET)
      && cleanEndpointUrl(env?.ZHIHU_AUTH_URL)
      && cleanEndpointUrl(env?.ZHIHU_TOKEN_URL)
      && cleanEndpointUrl(env?.ZHIHU_USERINFO_URL),
    )
  },
  buildAuthorizeUrl(env, { state, callbackUrl }) {
    const url = new URL(env.ZHIHU_AUTH_URL.trim())
    url.searchParams.set('client_id', env.ZHIHU_CLIENT_ID.trim())
    url.searchParams.set('redirect_uri', callbackUrl)
    url.searchParams.set('response_type', 'code')
    const scope = cleanText(env?.ZHIHU_SCOPE, 256)
    if (scope) url.searchParams.set('scope', scope)
    url.searchParams.set('state', state)
    return url.toString()
  },
  async exchangeAndFetchProfile(env, { code, callbackUrl, fetchFn }) {
    const tokenRes = await fetchJson(fetchFn, env.ZHIHU_TOKEN_URL.trim(), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callbackUrl,
        client_id: env.ZHIHU_CLIENT_ID.trim(),
        client_secret: env.ZHIHU_CLIENT_SECRET.trim(),
      }),
    })
    const payload = tokenRes.json?.data && typeof tokenRes.json.data === 'object' ? tokenRes.json.data : tokenRes.json
    const accessToken = payload?.access_token
    if (!tokenRes.ok || typeof accessToken !== 'string' || accessToken === '') {
      throw new Error('Zhihu token exchange failed')
    }
    const userRes = await fetchJson(fetchFn, env.ZHIHU_USERINFO_URL.trim(), {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    })
    const raw = userRes.json?.data && typeof userRes.json.data === 'object' ? userRes.json.data : userRes.json
    const idCandidate = raw?.uid ?? raw?.openid ?? raw?.id ?? raw?.url_token
    const providerUserId = idCandidate !== undefined && idCandidate !== null ? cleanText(String(idCandidate), 128) : null
    if (!userRes.ok || !providerUserId) throw new Error('Zhihu userinfo failed')
    const email = raw?.email_verified === true ? cleanEmail(raw?.email) : null
    return {
      provider: 'zhihu',
      providerUserId,
      displayName: cleanText(raw?.name) ?? cleanText(raw?.nickname) ?? 'Zhihu User',
      avatarUrl: cleanUrl(raw?.avatar_url) ?? cleanUrl(raw?.avatar),
      email,
      emailVerified: Boolean(email),
    }
  },
}

export const PROVIDERS = Object.freeze({ google, github, zhihu })
export const PROVIDER_ORDER = Object.freeze(['google', 'github', 'zhihu'])

export function getProvider(id) {
  return Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null
}

export function listConfiguredProviders(env) {
  return PROVIDER_ORDER
    .map(id => PROVIDERS[id])
    .filter(provider => provider.isConfigured(env))
    .map(provider => ({ id: provider.id, label: provider.label }))
}
