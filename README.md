# Links (`links.mikeodnis.dev`)

High-throughput, security-verified URL shortener and privacy-first click analytics platform built with **Nuxt 4**, **Nitro**, **Effect v4**, **Hasura GraphQL**, and **Upstash Redis**.

[![CI](https://img.shields.io/github/actions/workflow/status/WomB0ComB0/link-shortener/ci.yml?branch=master&label=CI)](https://github.com/WomB0ComB0/link-shortener/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/WomB0ComB0/link-shortener)](https://github.com/WomB0ComB0/link-shortener/releases)
[![License](https://img.shields.io/github/license/WomB0ComB0/link-shortener)](LICENSE)

## Features

- **Single-hop `302 Found` redirects (`GET /{code}`)**: Intercepted directly at Nitro server middleware (`server/middleware/02-shortlink-redirect.ts`) with a multi-tier **L1 LRU + single-flight + Upstash Redis** cache-aside layer and `410 Gone` handling for expired/disabled links.
- **9-stage synchronous URL security & OSINT pipeline** (inspired by `lissy93/web-check`): Runs on both link creation (`POST /api/links/create`) and edits (`PATCH /api/links/update`) covering syntax/SSRF, DNS private-IP & CNAME-cloaking guards, TLS/SSL certificates & cipher suites, multi-hop redirect chains, phishing/homograph heuristics, malware & Google Safe Browsing, zero-key threat-intel DNSBLs (**Cloudflare Security `1.1.1.2`**, **Quad9 `9.9.9.9`**, optional **Abuse.ch URLhaus**), **IANA RDAP** domain age/`serverHold` suspension + DNSSEC/CAA/SPF/DMARC, and **HTTP security headers (`A+`–`F`)**, drive-by executable `Content-Type`/`Content-Disposition` blocking, and bounded 16 KiB HTML `<meta http-equiv="refresh">` cloaking detection.
- **Distributed API rate limiter**: Upstash Redis-backed per-route policies (**Token Bucket** for `redirect`/`api`, **Sliding Window** for `auth`/`create`/`verify`/`ai`/`slow`), every request charged to its trusted-proxy client-IP bucket plus an extra per-identity bucket (`user:<id>` or hashed `apikey:<sha256-16>`) where applicable (`auth`/`verify` are IP-only; the stricter bucket wins), wrong `sk_` keys capped per client IP (`credential`: 5 per 15 min), wrong passwords capped per client IP in a separate bucket (`login`: 10 per 15 min), per account and client network (`account`: 5 per 15 min, keyed by a hash of the email and the IP or IPv6 /64, so spending it locks out only that network) and per account from all networks (`accountCeiling`: 50 per 5 min); once a budget is spent, `429` without verifying, bans and limits enforced before auth middleware, bounded in-process weighted sliding-window fallback when Redis is degraded, standard **IETF `RateLimit-*` + `RateLimit-Policy`** + `Retry-After` headers, and dedicated limiter telemetry on `/api/health` (token-protected).
- **Unbiased short codes & atomic writes**: Cryptographically unbiased 7-character Base62 rejection sampling (legacy 6-char codes supported), atomic `INSERT` collision retries, custom aliases with reserved-route protection, and owner-authorized edits/deletions with immediate L1 + Redis cache invalidation.
- **Private by default**: Links stay off the public feed unless their owner opts in (`isPublic`, when creating the link or later with the Public switch on its dashboard card). The feed lists destinations without query strings, fragments or credentials, but anyone who opens a public short link reaches the full destination URL.
- **Privacy-first batched click analytics**: Non-blocking bounded in-memory buffer flushed in batches without storing raw IP addresses (`ip_address: null`), stripping referrer query strings and fragments.
- **Authentication & scoped API keys**: Salted `scrypt` password hashing, signed HttpOnly session cookies that are revocable server-side (each token carries the user's `session_version`; logout bumps it, signing out every device; 3-day lifetime renewed while in use), and SHA-256 hashed `sk_` developer API keys.
- **Live Console UI, Dynamic OG & PWA**: Nuxt UI v4 + Tailwind CSS v4, dynamic Satori + `@resvg/resvg-js` `1200x630` OpenGraph cards (`/api/og`, `/opengraph-image`, `/twitter-image`), installable PWA with Web Share Target, and SEO/AEO/GEO endpoints (`/llms.txt`, `/llms-full.txt`, Schema.org JSON-LD).

## How it works

```mermaid
flowchart LR
    Browser[Nuxt / PWA] --> Nitro[Nitro Server]
    Client[API Client] --> Nitro
    Nitro --> RL["Distributed Rate Limiter\n(Upstash Redis + Local Fallback)"]
    RL --> Auth[Auth Middleware]
    Auth --> Verify["9-Stage Security & OSINT Pipeline\n(SSRF Gate -> TLS/Redirects/DNSBL/RDAP -> HTTP/HTML)"]
    Nitro --> Redirect["Single-Hop 302 Middleware\n(L1 LRU + Single-Flight + L2 Redis)"]
    Redirect -.->|Async batch| Analytics[Click Buffer]
    Nitro --> Hasura[Hasura GraphQL]
    Hasura --> Postgres[(PostgreSQL)]
    Nitro --> Redis[(Upstash Redis)]
```

### Link creation & edit flow

1. Request body is validated with **Effect v4 `Schema`** (`CreateShortLinkRequest` / `UpdateShortLinkRequest`).
2. Caller is resolved from a session cookie/Bearer token or an active SHA-256 hashed `sk_` API key (minted while signed in); anything else gets `401`, and every link has an owner.
3. **Phase 1 (SSRF Gate)**: Local URL syntax, protocol, port, credential, and DNS private-IP / CNAME-cloaking validation run before opening any outbound socket.
4. **Phase 2 (Parallel Inspection & OSINT)**: SSL/TLS, multi-hop redirect chain, phishing/homograph heuristics, Google Safe Browsing, Cloudflare Security DNS (`1.1.1.2`) + Quad9 (`9.9.9.9`) + optional Abuse.ch URLhaus, and IANA RDAP age/suspension + DNSSEC/CAA/SPF/DMARC.
5. **Phase 3 (Final Target Content & Cloaking)**: Bounded `16 KiB` SSRF-safe GET inspects security headers (`A+`–`F`), blocks executable `Content-Type`/`Content-Disposition` drive-by downloads, and catches `<meta http-equiv="refresh">` cloaked redirects, re-scanning downstream targets for phishing, malware, and DNSBL hits.
6. Verification fails closed (`503`) on unexpected pipeline failures and blocks high/critical risk (`403`).
7. On creation, random 7-char Base62 codes insert atomically with collision retries; on edit/delete, DB writes happen first followed by immediate L1 + Redis cache invalidation.

### Redirect hot path

`GET /<short-code>` resolves through L1 LRU (`2,000` keys, `3s` TTL) → per-key single-flight coalescing → Upstash Redis (`short:<code>`, negative-cached `404` for `60s`, circuit-broken after 2 failures) → Hasura GraphQL. Every redirect re-checks active/expiry status (`410 Gone`) and CPU-only SSRF/scheme safety, returns `302 Found` (`Cache-Control: private, max-age=90`, `Referrer-Policy: no-referrer`), and enqueues privacy-preserving click metadata asynchronously without blocking the redirect.

## Stack

| Area | Technology |
| --- | --- |
| Application | Nuxt 4, Vue 3, Nitro |
| Styling | Tailwind CSS 4, Nuxt UI v4 |
| Runtime & Validation | TypeScript, **Effect v4** (`effect` + `effect/http`) |
| Persistence | PostgreSQL, Hasura GraphQL (`@urql/core`) |
| Rate Limiting & Cache | Upstash Redis (`@upstash/ratelimit` + L1 LRU + local sliding-window fallback) |
| OpenGraph & PWA | Satori, `@resvg/resvg-js`, `@vite-pwa/nuxt` |
| Testing | Vitest, Playwright |
| Package Manager | Bun `1.4+` |

## Quick start

### Prerequisites

- Node.js 22 or newer
- Bun 1.4 or newer
- A Hasura GraphQL endpoint backed by PostgreSQL
- Upstash Redis credentials

### Install and run

```bash
git clone https://github.com/WomB0ComB0/link-shortener.git
cd link-shortener
bun install
cp .env.example .env
# Fill in the required values in .env
bun run dev
```

The development server runs at <http://localhost:3000>.

Apply the SQL migrations in `migrations/` in order (through `007_add_short_link_visibility.sql`) to PostgreSQL before using authenticated features, then reload the Hasura metadata so new columns are tracked. The app reads `users.session_version` on every signed-in request and `short_links.is_public` on link reads and writes, so apply `006` and `007` before deploying code that needs them. If the code lands first, sign-in keeps working with every session at version 0 (logout then cannot revoke other copies of a token), and the server logs `[schema] users.session_version does not exist: apply migrations/006_add_session_version.sql ...` once; without `is_public`, links are created and listed as private, the public feed is empty, and listing a link answers `503`. Each column is picked up within a minute of its migration and metadata reload, without a restart.

| Table | Purpose |
| --- | --- |
| `users` | Account identity and profile data |
| `short_links` | Destination URLs, aliases, ownership, status, and expiry |
| `clicks` | Privacy-preserving batched redirect analytics (`ip_address: null`) |
| `api_keys` | SHA-256 hashed API-key metadata and lifecycle state |

## Configuration

The complete template is in [`.env.example`](./.env.example). Key variables:

| Variable | Purpose |
| --- | --- |
| `HASURA_GRAPHQL_ENDPOINT` | Hasura GraphQL URL |
| `HASURA_GRAPHQL_ADMIN_SECRET` | Server-side Hasura admin secret |
| `UPSTASH_REDIS_REST_URL` | Upstash Redis REST URL (rate limiting, bans, L2 redirect cache) |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash Redis REST token |
| `JWT_SECRET` | Secret used to sign and verify session tokens |
| `GOOGLE_SAFE_BROWSING_API_KEY` | Optional Google Safe Browsing v4 malware/phishing scanning |
| `URLHAUS_AUTH_KEY` | Optional Abuse.ch URLhaus Auth-Key (complements zero-key Cloudflare/Quad9 DNSBLs) |
| `SECURITY_REQUIRE_SAFE_BROWSING` | When a Safe Browsing lookup fails (quota, timeout, outage), the link is judged on the remaining checks and created with `verification.degradedChecks: ["safe-browsing"]` (destination updates return `degradedChecks`), and the server logs `[security] Safe Browsing unavailable; ...`. Set `true` to refuse links instead while the lookup is down. Quota exhaustion is also logged as `[security] Safe Browsing quota exceeded (HTTP 429)`; alert on both lines |
| `ADMIN_BYPASS_SECRET` | Optional server-side verification bypass secret (`>= 16` chars, constant-time verified) |
| `TRUSTED_PROXY` | Proxy whose client-IP header is trusted: `vercel`, `cloudflare`, `traefik` or `none` (see below) |
| `HEALTH_METRICS_TOKEN` | Optional bearer token (`>= 32` chars) that unlocks dependency and rate-limiter metrics on `/api/health`; without it the endpoint returns only the overall status |

Never commit `.env` or production secrets.

Client-IP rate limits, bans, and the credential cap read the client IP from the header of one trusted proxy only (`lib/get-ip.ts`), chosen by `TRUSTED_PROXY`: `vercel` (`x-vercel-forwarded-for`), `cloudflare` (`cf-connecting-ip`), `traefik` (`x-real-ip`, for any proxy that overwrites it) or `none` (socket address). It defaults to `vercel` for Vercel builds and runtimes, to the dev server's own proxy under `nuxt dev`, and to `none` elsewhere; headers of other proxies are ignored because clients can set them. Set it explicitly in production, for example `TRUSTED_PROXY=traefik` behind the Traefik setup in `docker/docker-compose.yml`.

Loopback clients (`127.0.0.0/8`, `::1`) skip rate limits, bans, and the per-IP credential budgets only on dev builds (`nuxt dev`, which the e2e tests use). Production builds treat them like any other client: behind a reverse proxy on the same host (for example nginx forwarding to `127.0.0.1:3000`), every request arrives from loopback unless `TRUSTED_PROXY` names that proxy, so all clients would share one bucket. The server logs `[ip] Requests arrive through a proxy on this host that TRUSTED_PROXY does not name ...` once when it sees that setup. Configure the proxy to overwrite `X-Real-IP` and set `TRUSTED_PROXY=traefik`, or put the app behind Cloudflare with `TRUSTED_PROXY=cloudflare`.

## HTTP API

### Core Endpoints

| Method & Path | Auth | Rate Limit Tier | Description |
| --- | --- | --- | --- |
| `GET /{code}` | Public | `redirect` (100/60s token bucket) | Single-hop `302 Found` redirect (`404` missing, `410` disabled/expired) |
| `POST /api/links/create` | Session / `sk_` key | `create` (10/60s sliding window) | Run 9-stage verification and create short link |
| `PATCH /api/links/update` | Owner session / `sk_` key | `create` (10/60s sliding window) | Edit destination (re-verified), active flag, expiry, or public-feed listing (`isPublic`) + invalidate cache |
| `DELETE /api/links/delete` | Owner session / `sk_` key | `api` (30/60s token bucket) | Delete link + invalidate cache |
| `GET /api/links/me`, `/api/links/public` | Session / `sk_` key / Public | `api` (30/60s token bucket) | List your own links / links their owners listed publicly (destination without query or fragment) |
| `GET /api/links/health?scope=public\|all` | Public / Session | `api` (30/60s token bucket) | Cached destination health: the public feed, or (`scope=all`, signed in) only your own links |
| `GET /api/links/analytics?shortLinkId={uuid}` | Owner session / `sk_` key | `ai` (20/24h sliding window) | Inspect batched click analytics |
| `GET /api/security/verify?url={url}` | Session / `sk_` key | `verify` (15/60s sliding window, per client IP) and `verifyAccount` (20 per hour per account) | Run 9-stage URL security & OSINT report |
| `POST /api/auth/register`, `/login` | Public | `auth` (5/10s sliding window, per client IP); login failures also spend `login` (per IP), `account` (per email and network) and `accountCeiling` (per email) | Register answers `202` with the same body whether or not the email is taken and never signs in; login sets the HttpOnly session cookie |
| `POST /api/auth/logout`, `GET /api/auth/me` | Session | `api` (30/60s token bucket) | Logout revokes all of the user's sessions; `me` reads the session and renews an aging cookie |
| `POST /api/keys/create`, `GET /list`, `POST /revoke` | Interactive session only | `api` (30/60s token bucket) | Manage SHA-256 hashed `sk_` API keys |
| `GET /api/health` | Public status / `HEALTH_METRICS_TOKEN` for metrics | Exempt (Hasura and Redis are probed at most once per 15 s per instance) | Public: `healthy` (`200`) or `degraded` (`503`). With `Authorization: Bearer <HEALTH_METRICS_TOKEN>`: Hasura/Redis latency, redirect SLO (`p50`/`p95`/`p99`), cache hit ratio, & rate-limiter metrics |
| `GET /api/og`, `/opengraph-image`, `/twitter-image` | Public | Exempt | `1200x630` Live Console OpenGraph PNG cards (`/api/og` renders only the page cards registered in `app/constants/page-cards.ts`, otherwise the site card) |

State-changing requests (`POST`, `PUT`, `PATCH`, `DELETE` on `/api/*`) must send a JSON body (`Content-Type: application/json`, otherwise `415`). Without an `Authorization: Bearer` credential they must also come from the site itself (`Sec-Fetch-Site: same-origin`, or a matching `Origin`), otherwise `403`; this includes login and register. Scripts authenticate with `Authorization: Bearer sk_...`, which skips the origin check; when a Bearer header is present the session cookie is ignored, so the Bearer credential alone authenticates the request. Other schemes (Basic, Negotiate) do not skip the check. In production the session cookie is named `__Host-links_session` (Secure, host-only, `Path=/`).

All rate-limited responses emit both IETF draft headers (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy`) and legacy `X-RateLimit-*` headers, plus RFC 9110 `Retry-After` on `429`.

### Create a link example

```bash
curl -X POST https://links.mikeodnis.dev/api/links/create \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <sk-api-key>' \
  -d '{
    "originalUrl": "https://example.com/a-long-path",
    "customAlias": "example",
    "expiresAt": "2027-01-01T00:00:00.000Z",
    "isPublic": false
  }'
```

## Development & Releases

```bash
bun run dev
bun run build
bun run test
bun run test:e2e -- --project=chromium
bun audit --audit-level=high
```

### Continuous Integration & SemVer Releases

- **CI on push / PR (`master`)**: Frozen Bun install, Vitest server/security suite, production Nuxt/Nitro build, Chromium Playwright E2E, `bun audit --audit-level=high`, CodeQL, dependency review, bundle analysis, and weekly Dependabot updates.
- **SemVer Releases (`.github/workflows/release.yml`)**: Pushing an annotated SemVer tag (`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`) or triggering `workflow_dispatch` runs tests + audit + Nitro build, packages `link-shortener-vX.Y.Z.tar.gz` + `SHA256SUMS.txt`, and publishes a GitHub Release with categorized notes ([`.github/release.yml`](./.github/release.yml)). Audited with `zizmor` (0 findings).

## Project Layout

```text
app/                 Nuxt 4 pages, Live Console UI components, composables, SEO/PWA
server/api/          Nitro API handlers (links, auth, keys, security/verify, health, og)
server/security/     9-stage URL, DNS, SSL, redirect, phishing, malware, DNSBL, RDAP & HTTP checkers
server/cache/        Multi-tier L1 LRU + single-flight + Upstash Redis redirect cache
server/analytics/    Non-blocking privacy-preserving batched click buffer
server/observability/ In-process SLO, cache, and rate-limiter metrics registry
server/middleware/   Security headers, request ID, single-hop redirect, same-origin/JSON guard, distributed rate limiting, then auth (Nitro runs them in file-name order)
server/schemas/      Effect v4 Schema definitions
lib/                 Effect v4 fetcher, distributed api-guard, local fallback limiter, Redis & GraphQL helpers
migrations/          PostgreSQL schema & index migrations
public/              PWA icons, manifest, robots.txt, sitemap.xml, llms.txt & llms-full.txt
.github/workflows/   CI, Security, CodeQL, Bundle Analysis, Playwright, and SemVer Release workflows
```

## Security

Report vulnerabilities privately through GitHub security advisories rather than opening a public issue. Do not include credentials, tokens, or private URLs in bug reports.

## License

Licensed under the Apache License 2.0. See [LICENSE](LICENSE).
