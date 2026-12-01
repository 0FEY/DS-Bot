# DS Bot Cloud Auth

Open-source, zero-dependency Cloudflare Worker + D1 account service for DS Bot cloud services (starting with the remote control Relay at `relay.dsbot.app`).

Design doc: [docs/plans/2026-11-30-cloud-auth.md](../docs/plans/2026-11-30-cloud-auth.md).

## What it does

- Signs users in with **Google** (`openid email profile`), **GitHub** (`read:user user:email`, separate from the GitHub connector app), or **Zhihu** (pluggable OAuth 2.0 adapter with nullable email).
- Uses PKCE (`S256`) and one-time authorization codes for desktop loopback (`http://127.0.0.1:<port>/callback`), mobile deep links (`dsbot://auth/callback`), and allowlisted web remote origins.
- Issues short-lived **Ed25519 (`EdDSA`) JWT** access tokens verified locally by `link/server` via `/.well-known/jwks.json`, plus rotating refresh tokens stored hashed in D1 with replay-family revocation.

## Test

Requires Node 24:

```sh
npm test
```

## Deploy (Cloudflare Workers + D1)

1. Copy `wrangler.example.jsonc` to a local untracked config (for example `wrangler.jsonc`) and fill in your D1 database id and route (`auth.dsbot.app`).
2. Apply the D1 schema:

   ```sh
   wrangler d1 execute dsbot-cloud-auth --remote --file=schema.sql
   ```

3. Generate an Ed25519 signing JWK (never commit the output) and store it as a Worker secret:

   ```sh
   node -e 'import("./src/crypto.js").then(async m => console.log(JSON.stringify(await m.generateSigningJwk())))' | wrangler secret put AUTH_JWT_PRIVATE_JWK
   ```

4. Configure OAuth provider secrets (only configured providers appear in `/v1/providers`):

   - **Google** (callback `https://auth.dsbot.app/oauth/google/callback`): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - **GitHub** (callback `https://auth.dsbot.app/oauth/github/callback`): `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`
   - **Zhihu** (callback `https://auth.dsbot.app/oauth/zhihu/callback`): `ZHIHU_CLIENT_ID`, `ZHIHU_CLIENT_SECRET`, `ZHIHU_AUTH_URL`, `ZHIHU_TOKEN_URL`, `ZHIHU_USERINFO_URL` (and optional `ZHIHU_SCOPE`)

5. Deploy with `wrangler deploy`.
6. **Production rate-limiting contract (required)**: In addition to the Worker's built-in per-isolate write quota (`AUTH_RATE_LIMIT_MAX`, default `120` requests/min per IP per write group), configure Cloudflare edge Rate Limiting rules for `auth.dsbot.app`:
   - `GET /v1/oauth/*/start` and `GET /oauth/*/callback`: e.g. 30 requests / minute per IP.
   - `POST /v1/token` and `POST /v1/logout`: e.g. 60 requests / minute per IP.
