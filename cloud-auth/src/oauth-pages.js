// Server-rendered HTML views for DS Bot Cloud Auth OAuth 2.0 / OIDC authorization flows.
// Zero client-side JavaScript; all dynamic strings are strictly HTML-escaped.

const SCOPE_META = Object.freeze({
  openid: {
    label: 'Verify your DS Bot account',
    icon: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.75 13 3.7v4.1c0 3.1-2.1 5.45-5 6.45-2.9-1-5-3.35-5-6.45V3.7L8 1.75Z"/><path d="m5.8 8.1 1.5 1.5 3-3.1"/></svg>',
  },
  profile: {
    label: 'Display name and avatar',
    icon: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="5.5" r="2.75"/><path d="M2.75 13.5c.85-2.3 2.75-3.5 5.25-3.5s4.4 1.2 5.25 3.5"/></svg>',
  },
  email: {
    label: 'Verified email address',
    icon: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3.25" width="12" height="9.5" rx="2"/><path d="m2.75 4.5 5.25 3.9 5.25-3.9"/></svg>',
  },
})

const DEFAULT_SCOPE_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 5.5v3l2 1.2"/></svg>'

// Official DS Bot whale mark matching app/assets/icon.svg (scaled into a 100x100 viewBox).
const DSBOT_WHALE_PATHS = `<defs><mask id="dsb-whale-eyes" maskUnits="userSpaceOnUse" x="-10" y="-10" width="120" height="120"><rect x="-10" y="-10" width="120" height="120" fill="#fff"/><g transform="translate(72.5 48.4) rotate(-15.8)"><rect x="-4.65" y="-11.5" width="9.3" height="23" rx="4.65" fill="#000"/></g><g transform="translate(85.6 43.4) rotate(-21.2)"><rect x="-3.5" y="-11.45" width="7" height="22.9" rx="3.5" fill="#000"/></g></mask></defs><g mask="url(#dsb-whale-eyes)" fill-rule="evenodd"><path d="M65.3 20.9l5.1 .1 4.8 .9 4.8 1.7 4.3 2.3 3.8 3.1 3 3.4 2.3 3.8 1.6 4.3 .9 4.3 0 4.8-.8 4.8-1.4 4.3-2.3 4.3-3.2 4.3-3.4 3.3-4.3 3.1-7.2 3.5-7.6 1.7-7.2 .1-9.6-1.6-3.3-1-2.9-1.7-8.8-8.9-6-4.7-3.3-.5-7.7 1.1-4.8-.1-4.7-1.2-1.9-1.2-1-1-.5-1.5 .4-1.4 1.1-1.3 1.9-1.3 4.7-1.5 7.7-.6 1.1-.5 .7-1 0-1.4-2.8-7.2-1.2-5.3-.1-4.3 .4-1.4 .9-1.2 1.9-.2 2 1 2.2 2.3 2.2 3.4 3.2 7.6 1.9 9.7 .5-.1 1.1-7.2 1.8-4.8 3.2-5.2 3.9-4.3 4.9-3.9 5.6-2.9 5.8-1.9z" fill="#4D6BFE"/><path d="M93.3 55.8l1-.3 .1 1.2-2.4 5.3-3.4 4.8-3.8 3.8-4.8 3.4-5.7 2.8-4.8 1.5-4.8 .4 20.1-17.4 5.2-3.7z" fill="#fff"/><path d="M88.6 29.5l2.4 2.9 1.9 2.8 2.4 6.3 .5 3.3 .1 5.3-1.5 6.6-1.9 4.3-2 3.3-4.8 5.4-5.7 4.3-7.2 3.3-6.2 1.5-6.7 .1-3.3-.2-9.6-1.8-3.3-1.5-2.4-1.9-8.6-8.9-5.3-3.9-3.3-.1-2.9 .2-3.3 .8-5.8 0-4.3-1-2.9-1.9 .6-.6 3.8-1.3 10.5-2.5 4.3 .9 1.4-.1 2.2-1.7 .5-1.4-.3-1.5-1.2-1.4-2.2-1.4-1.2-1.9-.6-12 .4-3.3 .5-.5 2.9 3.8 2.4 4.8 1.9 5.7 .7 5.8 .7 2.8 2.1 2.4 2.7 5.5 3.8 4.3 2.9 2.2 3.3 1 3.4-.4 6.2-3 7.1-4.5 7.3-5.6 6.6-5.9 5.9-6.5 3.7-5.3 1.7-4.2 .1-2.9z" fill="#000" fill-opacity=".13"/><path d="M55.6 22.8l1.9-.3 1.5 .3 .6 1 .1 .9-2 4.3-3.8 5.3-5.8 6.2-5.4 4.4-4.8 2.3-1.4 0-1.2-.5-.8-1.9 .5-3.3 2.5-4.8 3.3-4.3 2.4-2.4 5.3-3.9z" fill="#fff" fill-opacity=".16"/></g>`

export const DSBOT_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120"><defs><linearGradient id="p" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eef1f7"/></linearGradient></defs><rect x="6" y="6" width="108" height="108" rx="28" fill="url(#p)" stroke="rgba(20,20,40,.12)" stroke-width="2"/><g transform="translate(11 12)">${DSBOT_WHALE_PATHS}</g></svg>`

function renderBrandMark(size = 54) {
  return `<div class="brand-badge" style="width:${size}px;height:${size}px" aria-hidden="true"><svg viewBox="2 10 96 84" width="${Math.round(size * 0.76)}" height="${Math.round(size * 0.67)}" aria-hidden="true">${DSBOT_WHALE_PATHS}</svg></div>`
}

// Provider marks match ds-bot/src/client/cloud-account.js & connector-marks.js.
const PROVIDER_ICONS = Object.freeze({
  google: '<svg viewBox="0 0 16 16" width="17" height="17" fill="#4285F4" aria-hidden="true"><path d="M15.545 6.558a9.42 9.42 0 0 1 .139 1.626c0 2.434-.87 4.492-2.384 5.885h.002C11.978 15.292 10.158 16 8 16A8 8 0 1 1 8 0a7.689 7.689 0 0 1 5.352 2.082l-2.284 2.284A4.347 4.347 0 0 0 8 3.166c-2.087 0-3.86 1.408-4.492 3.304a4.792 4.792 0 0 0 0 3.063h.003c.635 1.893 2.405 3.301 4.492 3.301 1.078 0 2.004-.276 2.722-.764h-.003a3.702 3.702 0 0 0 1.599-2.431H8v-3.08h7.545z"/></svg>',
  github: '<svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>',
  zhihu: '<svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="#0066FF" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 2.5 2.4 6M2.8 4.6h4.4M2 8.2h5.4M5 4.6c-.1 3.6-1 6.3-3 8.5M5.2 9.3l2.2 2.4M9.2 4.2h4.4v7.6H9.2z"/></svg>',
})

const LOCK_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.75"/><path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7"/></svg>'
const BRIDGE_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 5.5h9.5m0 0L10 3m2.5 2.5L10 8"/><path d="M13 10.5H3.5m0 0L6 8m-2.5 2.5L6 13"/></svg>'
const ALERT_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 5v3.5M8 11.25h.01"/></svg>'

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function initialOf(value, fallback = 'D') {
  const trimmed = String(value ?? '').trim()
  const ch = trimmed ? Array.from(trimmed)[0] : fallback
  return ch.toUpperCase()
}

export function htmlResponse(html, { status = 200, redirectOrigin = null, extraHeaders = {} } = {}) {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'"
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src 'self' https:",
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

function pageShell(title, bodyHtml, footerHtml = '') {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" href="/dsbot-icon.svg">
  <title>${escapeHtml(title)} — DS Bot Account</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7fb;
      --bg-halo: rgba(77, 107, 254, 0.09);
      --surface: #ffffff;
      --surface-subtle: #f4f6fa;
      --surface-hover: #eef1f7;
      --badge-top: #ffffff;
      --badge-bottom: #eef1f7;
      --ink: #141414;
      --ink-2: rgba(20, 20, 20, 0.62);
      --ink-3: rgba(20, 20, 20, 0.44);
      --line: rgba(20, 20, 20, 0.08);
      --line-strong: rgba(20, 20, 20, 0.14);
      --accent: #4d6bfe;
      --accent-hover: #3b59f5;
      --accent-soft: rgba(77, 107, 254, 0.10);
      --danger: #e02135;
      --danger-soft: rgba(224, 33, 53, 0.10);
      --card-shadow: 0 1px 2px rgba(15, 23, 42, 0.04), 0 18px 44px -14px rgba(15, 23, 42, 0.10);
      --badge-shadow: 0 1px 2px rgba(15, 23, 42, 0.06), 0 8px 20px -6px rgba(77, 107, 254, 0.20);
      --btn-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #101116;
        --bg-halo: rgba(91, 123, 255, 0.14);
        --surface: #171920;
        --surface-subtle: #1f222c;
        --surface-hover: #262a36;
        --badge-top: #232735;
        --badge-bottom: #191c26;
        --ink: #f2f2f2;
        --ink-2: rgba(242, 242, 242, 0.64);
        --ink-3: rgba(242, 242, 242, 0.44);
        --line: rgba(242, 242, 242, 0.09);
        --line-strong: rgba(242, 242, 242, 0.16);
        --accent: #5b7bff;
        --accent-hover: #4d6bfe;
        --accent-soft: rgba(91, 123, 255, 0.16);
        --danger: #ff6b7a;
        --danger-soft: rgba(255, 107, 122, 0.14);
        --card-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 22px 52px -14px rgba(0, 0, 0, 0.60);
        --badge-shadow: 0 2px 6px rgba(0, 0, 0, 0.35), 0 10px 24px -8px rgba(91, 123, 255, 0.28);
        --btn-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 28px 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
      background-color: var(--bg);
      background-image: radial-gradient(640px 360px at 50% 0%, var(--bg-halo), transparent 72%);
      color: var(--ink);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      width: 100%;
      max-width: 408px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 14px;
    }
    .card {
      width: 100%;
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 20px;
      padding: 30px 26px 24px;
      box-shadow: var(--card-shadow);
    }
    .hero {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      margin-bottom: 22px;
    }
    .brand-row {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      margin-bottom: 16px;
    }
    .brand-badge {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 15px;
      background: linear-gradient(180deg, var(--badge-top), var(--badge-bottom));
      border: 1px solid var(--line-strong);
      box-shadow: var(--badge-shadow);
      flex: 0 0 auto;
    }
    .app-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 46px;
      height: 46px;
      border-radius: 14px;
      background: var(--surface-subtle);
      border: 1px solid var(--line-strong);
      color: var(--ink);
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.02em;
      flex: 0 0 auto;
    }
    .bridge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border-radius: 999px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      color: var(--ink-3);
      flex: 0 0 auto;
    }
    .status-dot {
      position: absolute;
      right: -4px;
      bottom: -4px;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--surface);
      border: 1px solid var(--line);
      color: var(--danger);
      box-shadow: var(--btn-shadow);
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: 1.3;
    }
    .sub {
      margin: 0;
      font-size: 13.5px;
      color: var(--ink-2);
      line-height: 1.5;
    }
    .sub strong {
      color: var(--ink);
      font-weight: 550;
    }
    .host-pill {
      display: inline-flex;
      align-items: center;
      margin-top: 8px;
      padding: 3px 10px;
      border-radius: 999px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      font-size: 12px;
      color: var(--ink-2);
    }
    .user-box {
      display: flex;
      align-items: center;
      gap: 11px;
      padding: 10px 12px;
      border-radius: 12px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      margin-bottom: 14px;
    }
    .avatar {
      width: 36px;
      height: 36px;
      border-radius: 999px;
      object-fit: cover;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      font-weight: 600;
      flex: 0 0 auto;
      border: 1px solid var(--line);
    }
    .user-meta { min-width: 0; flex: 1; }
    .user-name {
      font-size: 13.5px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .user-email {
      font-size: 12px;
      color: var(--ink-2);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .switch-btn {
      height: 28px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--line-strong);
      background: var(--surface);
      color: var(--ink-2);
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      flex: 0 0 auto;
      transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
    }
    .switch-btn:hover {
      background: var(--surface-hover);
      color: var(--ink);
    }
    .perm-box {
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--surface-subtle);
      border: 1px solid var(--line);
      margin-bottom: 20px;
    }
    .perm-title {
      margin: 0 0 9px;
      font-size: 12px;
      font-weight: 500;
      color: var(--ink-2);
    }
    .scopes {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .scopes li {
      display: flex;
      align-items: center;
      gap: 9px;
      font-size: 13px;
      color: var(--ink);
      line-height: 1.4;
    }
    .scope-ic {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: var(--surface);
      border: 1px solid var(--line);
      color: var(--ink-2);
      flex: 0 0 auto;
    }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row {
      display: grid;
      grid-template-columns: 1fr 1.25fr;
      gap: 10px;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      width: 100%;
      height: 44px;
      padding: 0 16px;
      border-radius: 11px;
      border: 1px solid transparent;
      font-size: 14px;
      font-weight: 550;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    }
    .btn:focus-visible,
    .switch-btn:focus-visible,
    .cancel-btn:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }
    .btn-provider {
      background: var(--surface);
      color: var(--ink);
      border-color: var(--line-strong);
      box-shadow: var(--btn-shadow);
    }
    .btn-provider:hover {
      background: var(--surface-subtle);
      border-color: var(--accent);
    }
    .btn-primary {
      height: 42px;
      background: var(--accent);
      color: #ffffff;
      box-shadow: 0 1px 2px rgba(77, 107, 254, 0.25);
    }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary {
      height: 42px;
      background: var(--surface-subtle);
      color: var(--ink);
      border-color: var(--line-strong);
    }
    .btn-secondary:hover { background: var(--surface-hover); }
    .cancel-form {
      margin-top: 6px;
      text-align: center;
    }
    .cancel-btn {
      background: none;
      border: none;
      border-radius: 8px;
      color: var(--ink-2);
      font-size: 13px;
      font-weight: 500;
      padding: 6px 14px;
      cursor: pointer;
      transition: color 140ms ease, background-color 140ms ease;
    }
    .cancel-btn:hover {
      color: var(--ink);
      background: var(--surface-subtle);
    }
    .outer-note {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 0;
      font-size: 12px;
      color: var(--ink-3);
      text-align: center;
    }
    .err-box {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
    }
    .err-code {
      display: inline-block;
      margin-top: 14px;
      padding: 4px 10px;
      border-radius: 8px;
      background: var(--danger-soft);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      color: var(--danger);
    }
    @media (prefers-reduced-motion: reduce) {
      .btn, .switch-btn, .cancel-btn { transition: none; }
    }
    @media (max-width: 440px) {
      .card { padding: 26px 20px 22px; border-radius: 18px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <main class="card">
      ${bodyHtml}
    </main>
    ${footerHtml}
  </div>
</body>
</html>`
}

function renderScopeBox(scopes) {
  const items = scopes.map((scope) => {
    const meta = SCOPE_META[scope]
    const label = meta?.label ?? scope
    const icon = meta?.icon ?? DEFAULT_SCOPE_ICON
    return `<li><span class="scope-ic">${icon}</span><span>${escapeHtml(label)}</span></li>`
  }).join('')
  return `<div class="perm-box"><p class="perm-title">Permissions requested</p><ul class="scopes">${items}</ul></div>`
}

export function renderProviderChooserPage({ client, redirectHost, scopes, providers, txId, csrfToken }) {
  const providerButtons = providers.length > 0
    ? providers.map((provider) => {
      const icon = PROVIDER_ICONS[provider.id] ?? ''
      return `<a class="btn btn-provider" href="/oauth2/login/${encodeURIComponent(provider.id)}?tx=${encodeURIComponent(txId)}">${icon}<span>Continue with ${escapeHtml(provider.label)}</span></a>`
    }).join('')
    : '<p class="sub" style="text-align:center">No sign-in providers are currently configured.</p>'

  const body = `
    <div class="hero">
      <div class="brand-row">${renderBrandMark(56)}</div>
      <h1>Sign in to DS Bot</h1>
      <p class="sub">Continue to <strong>${escapeHtml(client.name)}</strong></p>
      <span class="host-pill">${escapeHtml(redirectHost)}</span>
    </div>
    ${renderScopeBox(scopes)}
    <div class="stack">
      ${providerButtons}
    </div>
    <form class="cancel-form" method="POST" action="/oauth2/authorize">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <button class="cancel-btn" type="submit" name="decision" value="deny">Cancel</button>
    </form>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>DS Bot Account</span></p>`
  return pageShell('Sign in', body, footer)
}

export function renderConsentPage({ client, redirectHost, scopes, user, txId, csrfToken }) {
  const displayName = user.displayName || 'DS Bot User'
  const secondary = user.email || (user.providers?.length ? `Signed in with ${user.providers.join(', ')}` : user.id)
  const avatarHtml = user.avatarUrl
    ? `<img class="avatar" src="${escapeHtml(user.avatarUrl)}" alt="">`
    : `<div class="avatar" aria-hidden="true">${escapeHtml(initialOf(displayName, 'D'))}</div>`
  const appInitial = initialOf(client.name, 'A')

  const body = `
    <div class="hero">
      <div class="brand-row">
        ${renderBrandMark(46)}
        <span class="bridge" aria-hidden="true">${BRIDGE_ICON}</span>
        <div class="app-badge" aria-hidden="true">${escapeHtml(appInitial)}</div>
      </div>
      <h1>Authorize ${escapeHtml(client.name)}</h1>
      <p class="sub">Wants to access your DS Bot account</p>
      <span class="host-pill">${escapeHtml(redirectHost)}</span>
    </div>
    <form method="POST" action="/oauth2/authorize">
      <input type="hidden" name="tx" value="${escapeHtml(txId)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">
      <div class="user-box">
        ${avatarHtml}
        <div class="user-meta">
          <div class="user-name">${escapeHtml(displayName)}</div>
          <div class="user-email">${escapeHtml(secondary)}</div>
        </div>
        <button class="switch-btn" type="submit" name="decision" value="switch_account">Switch</button>
      </div>
      ${renderScopeBox(scopes)}
      <div class="row">
        <button class="btn btn-secondary" type="submit" name="decision" value="deny">Deny</button>
        <button class="btn btn-primary" type="submit" name="decision" value="allow">Allow</button>
      </div>
    </form>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>You will return to ${escapeHtml(redirectHost)}</span></p>`
  return pageShell(`Authorize ${client.name}`, body, footer)
}

export function renderErrorPage({ title = 'Authorization error', message, code }) {
  const body = `
    <div class="err-box">
      <div class="brand-row">
        <div class="brand-badge" style="width:54px;height:54px" aria-hidden="true">
          <svg viewBox="2 10 96 84" width="41" height="36" aria-hidden="true">${DSBOT_WHALE_PATHS}</svg>
          <span class="status-dot">${ALERT_ICON}</span>
        </div>
      </div>
      <h1>${escapeHtml(title)}</h1>
      <p class="sub">${escapeHtml(message)}</p>
      ${code ? `<span class="err-code">${escapeHtml(code)}</span>` : ''}
    </div>
  `
  const footer = `<p class="outer-note">${LOCK_ICON}<span>DS Bot Account</span></p>`
  return pageShell(title, body, footer)
}
