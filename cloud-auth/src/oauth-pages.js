// Server-rendered HTML views for DS Bot Cloud Auth OAuth 2.0 / OIDC authorization flows.
// Zero client-side JavaScript; all dynamic strings are strictly HTML-escaped.

const SCOPE_DESCRIPTIONS = Object.freeze({
  openid: 'Verify your DS Bot account ID (sub)',
  profile: 'Read your display name and avatar',
  email: 'Read your verified email address (if available)',
})

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function htmlResponse(html, { status = 200, redirectOrigin = null, extraHeaders = {} } = {}) {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'"
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src https:',
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ')

  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    // Use same-origin (not no-referrer) so browsers send the real Origin header on same-origin
    // consent form POSTs instead of "Origin: null", while still stripping Referer cross-origin.
    'referrer-policy': 'same-origin',
    'content-security-policy': csp,
  })
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) headers.set(k, String(v))
  }
  return new Response(html, { status, headers })
}

function pageShell(title, bodyHtml) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — DS Bot Account</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --card: #ffffff;
      --border: #e2e6ec;
      --text: #111827;
      --muted: #6b7280;
      --primary: #2563eb;
      --primary-hover: #1d4ed8;
      --secondary-bg: #f3f4f6;
      --secondary-hover: #e5e7eb;
      --danger: #dc2626;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1117;
        --card: #171a23;
        --border: #2a2f3d;
        --text: #f3f4f6;
        --muted: #9ca3af;
        --primary: #3b82f6;
        --primary-hover: #2563eb;
        --secondary-bg: #232836;
        --secondary-hover: #2d3344;
        --danger: #f87171;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px 24px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
    }
    .brand {
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--muted);
      margin: 0 0 8px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 650;
    }
    .sub {
      margin: 0 0 20px;
      font-size: 14px;
      color: var(--muted);
    }
    .sub strong { color: var(--text); }
    .user-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 12px;
      border-radius: 10px;
      background: var(--secondary-bg);
      margin-bottom: 18px;
    }
    .avatar {
      width: 38px;
      height: 38px;
      border-radius: 999px;
      object-fit: cover;
      background: var(--border);
      flex: 0 0 auto;
    }
    .user-meta { min-width: 0; flex: 1; }
    .user-name { font-size: 14px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .user-email { font-size: 12px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .scopes {
      margin: 0 0 22px;
      padding: 0 0 0 18px;
      font-size: 14px;
    }
    .scopes li { margin-bottom: 6px; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row { display: flex; gap: 10px; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      padding: 10px 14px;
      border-radius: 9px;
      border: 1px solid transparent;
      font-size: 14px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }
    .btn-primary {
      background: var(--primary);
      color: #ffffff;
    }
    .btn-primary:hover { background: var(--primary-hover); }
    .btn-secondary {
      background: var(--secondary-bg);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-secondary:hover { background: var(--secondary-hover); }
    .link-btn {
      background: none;
      border: none;
      color: var(--muted);
      font-size: 13px;
      padding: 6px 0 0;
      cursor: pointer;
      text-decoration: underline;
    }
    .footer-note {
      margin: 16px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .err-code {
      display: inline-block;
      margin-top: 8px;
      padding: 2px 8px;
      border-radius: 6px;
      background: var(--secondary-bg);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      color: var(--danger);
    }
  </style>
</head>
<body>
  <main class="card">
    <p class="brand">DS Bot Account</p>
    ${bodyHtml}
  </main>
</body>
</html>`
}

function renderScopeList(scopes) {
  const items = scopes.map((scope) => {
    const label = SCOPE_DESCRIPTIONS[scope] ?? scope
    return `<li>${escapeHtml(label)}</li>`
  }).join('')
  return `<ul class="scopes">${items}</ul>`
}

export function renderProviderChooserPage({ client, redirectHost, scopes, providers, txId, csrfToken }) {
  const providerButtons = providers.length > 0
    ? providers.map((provider) => (
      `<a class="btn btn-primary" href="/oauth2/login/${encodeURIComponent(provider.id)}?tx=${encodeURIComponent(txId)}">Continue with ${escapeHtml(provider.label)}</a>`
    )).join('')
    : '<p class="sub">No sign-in providers are currently configured.</p>'

  const body = `
    <h1>Sign in to DS Bot</h1>
    <p class="sub">To continue to <strong>${escapeHtml(client.name)}</strong> (${escapeHtml(redirectHost)}), sign in with your DS Bot account.</p>
    ${renderScopeList(scopes)}
    <div class="stack">
      ${providerButtons}
      <form method="POST" action="/oauth2/authorize">
        <input type="hidden" name="tx" value="${escapeHtml(txId)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Cancel</button>
      </form>
    </div>
    <p class="footer-note">You will return to ${escapeHtml(redirectHost)} after authorizing.</p>
  `
  return pageShell('Sign in', body)
}

export function renderConsentPage({ client, redirectHost, scopes, user, txId, csrfToken }) {
  const displayName = user.displayName || 'DS Bot User'
  const secondary = user.email || (user.providers?.length ? `Signed in with ${user.providers.join(', ')}` : user.id)
  const avatarHtml = user.avatarUrl
    ? `<img class="avatar" src="${escapeHtml(user.avatarUrl)}" alt="">`
    : '<div class="avatar" aria-hidden="true"></div>'

  const body = `
    <h1>Authorize ${escapeHtml(client.name)}</h1>
    <p class="sub"><strong>${escapeHtml(client.name)}</strong> (${escapeHtml(redirectHost)}) wants to access your DS Bot account.</p>
    <div class="user-box">
      ${avatarHtml}
      <div class="user-meta">
        <div class="user-name">${escapeHtml(displayName)}</div>
        <div class="user-email">${escapeHtml(secondary)}</div>
      </div>
    </div>
    ${renderScopeList(scopes)}
    <form method="POST" action="/oauth2/authorize" class="stack">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="row">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
      </div>
      <button class="link-btn" type="submit" name="decision" value="switch_account">Use a different account</button>
    </form>
    <p class="footer-note">Redirect target: ${escapeHtml(redirectHost)}</p>
  `
  return pageShell(`Authorize ${client.name}`, body)
}

export function renderErrorPage({ title = 'Authorization error', message, code }) {
  const body = `
    <h1>${escapeHtml(title)}</h1>
    <p class="sub">${escapeHtml(message)}</p>
    ${code ? `<span class="err-code">${escapeHtml(code)}</span>` : ''}
  `
  return pageShell(title, body)
}
