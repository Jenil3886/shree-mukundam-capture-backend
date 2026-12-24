# Three-service hosting and coordinated release

This guide supersedes the former API-hosted Studio architecture. These are
reviewable local changes. No production configuration or deployment has been applied.

## Architecture

Before, Studio's Render build emitted a redirect to the API, the entry point
also canonicalized to the API, and Express served both frontend bundles.
Frontend workflows invoked the API deploy hook. Backend-generated account links
used the API as `STUDIO_ORIGIN`. The official Studio origin then failed the exact
origin check with 403. Changing SameSite alone cannot make cross-site cookies
reliable on Render's separate public-suffix domains.

After, exactly three services remain.

| Browser URL                                | Responsibility                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `https://shree-capture.onrender.com`       | Public SEO website. Anonymous requests go directly to API.                                             |
| `https://studio-shreecapture.onrender.com` | Full Studio SPA, PWA and existing private `/portfolio/` editor. Browser calls relative `/api`.         |
| `https://shree-capture-api.onrender.com`   | All business logic, MongoDB access, providers, private files, backups, and public `/quotation` portal. |

Studio's edge rewrites `/api/*` to the dedicated API without redirecting the
browser. No new app, server dependency, authentication token store or service
has been added. Building the editor bundles existing website sources into the
Studio static artifact. This is a frontend build dependency only. Pin
`WEBSITE_GIT_REF` to the approved full website SHA. A website editor release
needs a coordinated Studio rebuild; public-only releases do not redeploy API.

Host-only `__Host-workspace` cookies remain Secure, HttpOnly, SameSite=Lax,
Path=/, without Domain. The browser owns them on Studio. The edge must pass
Cookie and Set-Cookie unchanged. Exact Studio Origin, request body, status,
content type, private cache headers and unbuffered streams must survive the
rewrite. CORS and all backend permission, CSRF and password checks remain active.
Do not rewrite Origin to the API, set cookie Domain, switch to token storage,
or cache authenticated responses.

## Release gate

Render documents external rewrite destinations, URL preservation, resource
precedence and ordered matching, but that is insufficient evidence for response
cookies, streaming, disconnects, uploads, cache isolation and download behavior.
A local three-origin HTTPS fixture passes the application contract; it does not
certify Render's edge. Use isolated hosted staging with synthetic accounts and
storage before production. No Render staging services were accessed or deployed
in this implementation. If any required behavior fails, stop and report the
blocker. Do not substitute another architecture without approval.

References [Render rewrites](https://render.com/docs/redirects-rewrites),
[Render disks](https://render.com/docs/disks).

## Exact Render service configuration

All repository roots remain blank, Node 24.24.0, branch/revision explicitly
approved. Frontend GitHub workflows now verify their own repository and never
invoke the API deploy hook. Remove obsolete `RENDER_STUDIO_DEPLOY_HOOK` repository
secrets after approval. Configure Render auto-deploy deliberately; do not assume
removing the workflow prevents Render's own auto-deploy.

### Public website, existing Static Site

- Build `npm ci --include=dev && npm run lint && npm run build`
- Publish `dist`. No start command or server health-check path.
- Use `.env.production.example` in the website repo for non-secret values.
- Preserve `VITE_SITE_URL`, verification tokens, canonical host, public photography,
  sitemap, robots and route prerendering. The committed example is the default host.
- Update `VITE_API_BASE_URL=https://shree-capture-api.onrender.com/api`,
  `VITE_STUDIO_URL=https://studio-shreecapture.onrender.com`,
  `VITE_PORTFOLIO_EDITOR_URL=https://studio-shreecapture.onrender.com/portfolio/`,
  `VITE_PUBLIC_SITE_URL=https://shree-capture.onrender.com`.
- Remove obsolete `VITE_STUDIO_CANONICAL_URL`, if present.
- Preserve the explicit route rewrite list in the website README, including
  `/packages/shared` and `/studio/login`. Do not introduce a catch-all 200 rewrite
  that breaks unknown-path SEO 404s.
- Apply noindex to `/studio/login`, revalidate HTML, sitemap, robots and build info.
  Fingerprinted `/assets/*` may remain immutable.

### Studio, existing Static Site

- Build `npm ci --include=dev && npm run lint && npm run build:site`
- Publish `dist`. No start command or server health-check path.
- Add/update `VITE_API_BASE_URL=/api`,
  `VITE_PORTFOLIO_URL=https://shree-capture.onrender.com`,
  `STUDIO_PUBLIC_ORIGIN=https://studio-shreecapture.onrender.com` and
  `VITE_PORTFOLIO_EDITOR_URL=https://studio-shreecapture.onrender.com/portfolio/`.
- Add `WEBSITE_GIT_REF=<approved full 40-character website commit SHA>`.
  `build:site` fetches this existing public repository. No secret is required.
- Remove `VITE_STUDIO_CANONICAL_URL`, any API-host canonical setting, and
  `WEBSITE_SOURCE_DIR` (local build rehearsal only).
- Preserve optional frontend error reporting preferences. No backend secrets here.

Apply these **Rewrite** rules in order. The first rule must be external and
must not be a Redirect. `render.yaml` is a reviewable specification; importing
it is not necessary and must not create duplicate services.

| Source         | Destination                                    |
| -------------- | ---------------------------------------------- |
| `/api/*`       | `https://shree-capture-api.onrender.com/api/*` |
| `/portfolio/*` | `/portfolio/index.html`                        |
| `/*`           | `/index.html`                                  |

Render serves existing files first. Do not package an `api` directory. Apply
`Cache-Control: private, no-store` to `/api/*`, `X-Robots-Tag: noindex, nofollow`
to `/*`, `Cache-Control: no-store` to `/studio/app/sw.js`, and
`Content-Type: application/manifest+json` to `/studio/app/studio.webmanifest`.
Use `Cache-Control: no-store` for `/index.html`, `/portfolio/index.html` and `/build-info.json`.
Preserve the former frontend security headers on Studio `/*` using
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and the existing
report-only CSP shown verbatim in `render.yaml`. Do not replace it with a weaker
policy or unexpectedly enforce a new policy in this hosting change.
The PWA manifest and worker remain scoped to Studio's `/studio/app/`.
Do not expand worker caching to API requests or private account data.

### API, existing dedicated Web Service

- Native Node build `npm ci --include=dev && npm run build`
- Native start `npm start`. Publish directory not applicable.
- Health check `/readyz` (`/healthz` remains equivalent), liveness `/livez`.
- Remove the `sh scripts/build-hosted-frontends.sh` build suffix.
- Remove `HOSTED_FRONTENDS_DIR`, `STUDIO_GIT_REF`, `PORTFOLIO_GIT_REF`,
  `STUDIO_SOURCE_DIR`, `PORTFOLIO_SOURCE_DIR`, and frontend `VITE_*` settings.
- Update `STUDIO_ORIGIN` and `STUDIO_APP_URL` to
  `https://studio-shreecapture.onrender.com`.
- Preserve `SITE_ORIGIN=https://shree-capture.onrender.com`, existing MongoDB
  URI/database, Owner allowlist, SMTP, Cloudinary, cookie and authorization settings,
  feature flags, backup paths, encryption keys, status files and retention policy.
- Use `NODE_ENV=production`, `HOST=0.0.0.0`, `SESSION_COOKIE_SAME_SITE=lax`.
  Render provides `PORT`. Keep the existing audited `TRUST_PROXY_HOPS=1` only
  if the observed chain is still one trusted hop. Verify actual forwarded chain
  from direct and rewritten requests in staging before changing this value.
  Do not trust arbitrary forwarded origins or all proxy hops.
- Add `QUOTATION_ORIGIN=https://shree-capture-api.onrender.com` and
  `QUOTATION_REQUIRED=1`. Preserve `QUOTATION_STORAGE_DIR` pointing at the
  actual existing private persistent archive. The example `/var/data/shree-documents`
  is for a correctly provisioned mount, never a reason to switch away from an
  archive containing historical PDFs.
- Preserve/validate `QUOTATION_CHROME` as an executable installed on that runtime.
  The existing `Dockerfile.documents` supplies sandboxed system Chromium and a
  non-root user. If that Docker runtime is already used, Dockerfile path is
  `Dockerfile.documents`, build context `.`, command `npm start` (default CMD),
  no dashboard Node build command or publish directory. If currently native,
  first validate its maintained Chromium installation. Any runtime conversion
  needs separate approval. Never add `--no-sandbox` to bypass a failed preflight.
- Mount storage outside static roots, writable by the service user. Persistent
  disks require an appropriate paid service. Reuse the existing disk and keys.
  No automatic backup scheduling or deletion is enabled by this change.

`QUOTATION_ORIGIN` separates customer portal URLs from Studio account links.
With required quotation configuration, missing storage/origin fails readiness
instead of silently dropping `/quotation`. Preflight renders a test document and
checks storage before ready. Existing PDF bytes, grants and tokens are untouched.
Never replace historical artifacts with newly generated PDFs.

## Development templates and startup

Use each repo's `.env.example` as a reference. Do not overwrite an existing `.env`.
Backend uses development mode, port 3001, an explicit loopback MongoDB replica set,
`SITE_ORIGIN=http://localhost:5175`, `STUDIO_ORIGIN=http://localhost:5181`,
`QUOTATION_ORIGIN=http://localhost:3001`. Keep actual local database, key and
backup paths. Both frontends use `VITE_API_BASE_URL=http://localhost:3001/api`.
Website uses `VITE_STUDIO_URL=http://localhost:5181`; Studio uses
`VITE_PORTFOLIO_URL=http://localhost:5175`. In each of the three existing terminals,
run `npm run dev`. Ports stay 5175, 5181, 3001 respectively. No shared launcher.

## Compatibility and PWA

The API sends temporary 302 redirects for named legacy Studio GET/HEAD paths to
the configured official origin, preserving path and query. Browser redirect
fragment inheritance preserves password/invitation fragments. API, quotation,
readiness and missing asset routes retain their dedicated behavior. Unknown
backend routes are 404, with no frontend SPA fallback.

The legacy API `/studio/app/sw.js` serves a non-caching retirement worker,
deleting only its own `shree-studio-static-*` caches and unregistering itself.
It does not force navigation or delete drafts, unrelated caches or business data.
Users finish any unsaved work, open the official Studio, sign in again and
reinstall the PWA there if needed. Cookies and installed apps do not migrate
between hosts. Keep compatibility redirects through the agreed transition period.

## Coordinated deployment after separate approval

1. First finish isolated Render staging with all three equivalent services.
   Use synthetic DB, test mailbox, isolated Cloudinary and private disposable
   document/backup directories. Replace all origins/rewrite destinations together.
   Keep production environment groups unlinked. No production customer data.
2. Capture the exact three production revisions, current environment names/values
   privately, route/header rules, runtime, disk mount and service IDs. Preserve
   original secrets. Verify a recoverable coordinated DB/document backup through
   the existing consistency procedure. Do not initiate backups during active writers.
3. Obtain explicit production approval. Pause auto-deploy on affected production
   services before publishing any linked branch, with that approval. Do not change
   production variables, push or call deploy hooks ahead of approval.
4. Use a coordinated maintenance window. The origin switch invalidates old-host
   sessions and temporarily makes the old frontend incompatible with the new API.
   Stage the approved Studio artifact and rewrites, API artifact/config, and public
   links as a coordinated release. Do not advertise a zero-downtime rolling switch.
5. Deploy the dedicated API with official Studio origin and independent quotation
   origin, validated Chromium and the same historical archive. Wait for ready.
   Apply/deploy the official Studio artifact and ordered rewrites, then public
   link updates. Keep all other origins, provider credentials and features intact.
6. Test Owner and team sessions in a fresh third-party-cookie-blocking browser,
   reset/setup/invites, logout/revocation, role denials, private SSE, uploads,
   quote/package sharing, byte-identical archived PDFs, backups, System Health,
   manual provider verification and Activity Log. Follow the staging matrix below.
7. Confirm desktop/mobile, light/dark, install/update PWA, legacy bookmark/token
   redirects, SEO status/metadata and no frontend dependency on API-hosted assets.
   Reopen access only after checks pass. Re-enable auto-deploy deliberately and
   record exact frontend/editor/API revisions.

## Rollback

Keep the previously verified built artifacts and private configuration snapshots.
If release checks fail, close access using the existing operational maintenance
procedure. Restore the prior API artifact, its original frontend-hosting build
configuration and origins, then the prior Studio/public artifacts and route/header
rules as a coordinated rollback. Rebuilding an old combined backend against newer
frontend branch tips is unsafe; use the saved artifact or pin the original tuple.
Do not restore or overwrite databases, PDFs, keys or backup archives for a hosting
rollback. Verify old login, role checks and historical downloads before reopening.
Users may need to sign in/reinstall on the restored canonical host. Do not delete
original service-worker data or drafts as a rollback shortcut.

## Staging acceptance matrix

Test Chrome with third-party cookies blocked and a restrictive WebKit/Safari browser.
Browser address must stay on the official staging Studio origin through all Studio
operations and its private editor; quotation clients intentionally use API portal.

- Login/set-password/reset/invite links use official Studio, survive fragment
  forwarding and enforce expiry/single use. Owner and least-privilege team accounts.
- Login sets a Secure, HttpOnly host-only Studio cookie. Session refresh works
  without a backend-host cookie. Logout/revocation/expiry deny subsequent HTTP and
  SSE reads. No tokens in localStorage. Wrong Origin/content type and unauthorized
  roles still fail. Anonymous website reads/enquiries retain exact-origin policy.
- Edge passes POST/PATCH/DELETE and multipart bytes once, query parameters and
  Cookie/Set-Cookie, errors and redirects intact. No caching of authenticated API
  responses, PDFs, archives or errors; switching accounts cannot reveal prior data.
- SSE delivers heartbeats and expiry promptly, reconnects without duplicate streams,
  and closes upstream when clients disconnect. Test longer than edge idle limits.
- Binary archived PDFs and encrypted backups match source SHA-256, Content-Type,
  disposition and permission rules. Large uploads/downloads meet existing limits.
- Every Studio module, provider verification and backup action works. Only explicit
  Owner provider checks contact sandbox providers. Delete disposable backups only.
- `/quotation` works on backend; use real synthetic grant and issued PDF, test
  negotiation/acceptance and missing/revoked credentials. Restart service and
  confirm original PDF byte equality and persistent archive availability.
- PWA install/update and mobile/desktop themes work. Public canonical metadata,
  robots, sitemap and true 404 behavior are unchanged; private routes stay noindex.

Do not approve production if Render rewrite contract, Linux Chromium sandbox,
persistent storage permissions or any critical business test is unverified.
