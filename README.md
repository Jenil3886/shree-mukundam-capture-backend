# Shree Mukundam Capture API

Use Node.js 24 LTS (pinned to 24.24.0 with `.node-version`) and npm. Copy
`.env.example` to `.env`, start MongoDB or configure an Atlas database, then run
`npm ci` and `npm run dev`. The API listens on `0.0.0.0` at
`http://localhost:3001/api` by default. `GET /healthz` pings MongoDB and returns
200 only while the database is reachable. Start the frontend
separately. Set `SITE_ORIGIN` for the public portfolio and `STUDIO_ORIGIN` for
the private Studio app. The local defaults are `http://localhost:5175` and
`http://localhost:5181` respectively. Use `localhost` for both frontends and the API.

- `MONGODB_URI` and `MONGODB_DB` select the database. Its user needs read and
  write access and permission to create collections and indexes.
- `SMTP_URL` and `SMTP_FROM` configure a mail provider and verified sender.
  Use `smtps://USER:PASSWORD@HOST:465` or `smtp://USER:PASSWORD@HOST:587`.
  URL-encode credentials and disable sign-in link rewriting so the fragment
  is preserved. Links expire after 20 minutes and work once.
- Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and
  `CLOUDINARY_API_SECRET` for your Cloudinary product environment.

In production, run `npm run build` followed by `npm start`. Terminate TLS at
the hosting platform or reverse proxy. Serve the frontend and API on the same
HTTPS site, using either a reverse proxy for `/api` or same-site subdomains.
The API uses a host-only Secure session cookie and accepts credentials from
the configured frontend origins. Set `STUDIO_ORIGIN` explicitly for the private
Studio app in production. Configure `TRUST_PROXY_HOPS` only when the
proxy replaces incoming forwarding headers.

## Render Node Web Service

Create a Node Web Service for this repository. Set:

- Build Command: `npm ci --include=dev && npm run build`
- Start Command: `npm start`
- Environment: `NODE_ENV=production`
- Health Check Path: `/healthz`

The project’s `.npmrc` includes the TypeScript compiler and type definitions
when npm installs dependencies with `NODE_ENV=production`. If a build fails
with `TS2688` for `node`, check that Render runs the build command above from
the backend directory containing `package.json` and `.npmrc`.

Node is pinned to 24.24.0, a Render-supported LTS release, and `npm start`
serves the compiled `build/server/index.js`. Render provides `PORT`; the server
binds to `0.0.0.0`. Set these required variables in Render:

- `MONGODB_URI`: MongoDB Atlas URI with access from Render's outbound IP range.
- `MONGODB_DB`: production database name.
- `SITE_ORIGIN`: exact HTTPS public website origin.
- `STUDIO_ORIGIN`: exact HTTPS Studio origin.

`TRUST_PROXY_HOPS=1` is appropriate for Render's proxy. `SESSION_COOKIE_SAME_SITE=lax`
works when the Studio and API use the same site (for example, `studio.example.com`
and `api.example.com`) or a same-origin `/api` reverse proxy. If they are on
different registrable domains, set `SESSION_COOKIE_SAME_SITE=none`; Secure cookies
then require HTTPS. Browsers may block third-party cookies even with `SameSite=None`,
so a same-site custom API domain or reverse proxy is the reliable deployment shape.
Both frontends send `credentials: 'include'`. Set both `VITE_API_BASE_URL`
values to the same API host plus `/api`, for example
`https://api.example.com/api`, so the browser can share its host-only cookie.
Set `VITE_STUDIO_URL` on the public frontend and `VITE_PORTFOLIO_URL` in Studio
to the corresponding HTTPS origins for setup and recovery. CORS allows the
configured origins. Only the Studio origin can make cross-origin workspace
requests. If using separate same-origin proxies, scope the public proxy to
photos, enquiries and the portfolio session endpoints. Separate proxy hosts
have separate cookies, so the Owner may need to sign in on both sites.

`SMTP_URL` and `SMTP_FROM` enable first-time setup and password recovery.
`SMTP_FROM` must be a verified sender. On
Render Free, choose a provider that supports STARTTLS on port 2525 and set
`SMTP_URL=smtp://USER:PASSWORD@SMTP_HOST:2525`. Paid services can also use
`smtp://USER:PASSWORD@SMTP_HOST:587` (STARTTLS) or
`smtps://USER:PASSWORD@SMTP_HOST:465` (implicit TLS). Render blocks port 25.
Use URL-encoded credentials and turn off click tracking for access emails so
the link fragment reaches the Studio directly. Existing Studio email/password
sign-in works without SMTP. Cloudinary variables enable persistent photo uploads.

## Private Studio Owner

Set `STUDIO_BOOTSTRAP_OWNER_EMAIL=gajerajenil44@gmail.com` and configure
`SMTP_URL`, `SMTP_FROM`, and the exact HTTPS `STUDIO_ORIGIN`. Use MongoDB Atlas
or a replica set that supports transactions. Use a single, consistent bootstrap
email across all backend instances. The Studio frontend host must serve its SPA
entry point for `/studio/*`, and both frontend builds need the correct
`VITE_API_BASE_URL`.

From `/studio/login`, choose **First-time setup**, enter the approved address,
and choose **Email setup link**. The email opens **Set password**. Enter the
new password twice, save, and choose **Open Studio**. Setup is eligible only
when there is no Owner and the approved email has no workspace account.
Keep existing accounts intact. If an Owner already exists, use
**Forgot password?** with that account’s email. Active editors can recover
their existing access through the same form.

Links expire after 20 minutes and can only be used once. Setup and recovery
commit the credential change, link consumption and replacement session together.
Password recovery also invalidates all prior sessions and outstanding reset
links for that account. The request confirmation is intentionally generic.
Connection or authentication failures during SMTP verification show an error
in the form. For requests that reach the form confirmation, use the
`X-Request-Id` response header to find the eligibility, link creation and SMTP
events in the backend logs. These events omit addresses and tokens. An
`smtp-accepted` event records provider acceptance. Check the provider or the
recipient inbox to confirm final delivery.

The legacy CLI is retained for existing installations. Its previous configured
Owner email was `gajerajenil08@gmail.com`. Run the status command only against
the database you intend to inspect. The browser flow uses the configured
bootstrap email and will not rename an existing CLI-provisioned Owner.

```sh
npm run studio:owner
npm run studio:owner -- --status
npm run studio:owner:reset
```

Use browser setup for new installations. The CLI still prompts for passwords
without echo. Studio passwords must have at least 8 characters and at most
256 UTF-8 bytes.

Studio uses `/api/workspace/login`, `/session` and `/logout`. The public photo
editor uses `/api/studio/login`, `/session` and `/logout` with the same Owner
account and session. The eight-hour cookie is HTTP-only and Secure in
production. Login and logout require JSON and the origin for the corresponding
frontend. Photo replacement requires the Owner role. The former portfolio
magic-link login and its allowlist have been retired. Deploy the backend and
public frontend together so the public sign-in form sends a password.

## Studio business records

Studio loads the authorized workspace from `GET /api/workspace/records`.
Writes use `POST /api/workspace/commands` with a revision and a unique
request ID. MongoDB commits each operation and its replay receipt together,
so retrying a confirmed but unanswered payment returns the same receipt.
Use an isolated `MONGODB_DB` for tests or demonstrations. The first write
creates an empty workspace filled only with the records entered by users.

The Owner has access to all records, issued document snapshots and editor
account management. Editors sign in with separate credentials and can only
see and update assigned selections and designs. Approval, printing and
delivery require the Owner. The authenticated document endpoint returns the
selected immutable snapshot for printing or browser PDF export.

The workspace and replay journal currently share one MongoDB document. Plan
to split ledgers and archival records into collections before this document
approaches MongoDB's BSON size limit. The persisted workspace is a single
studio, shared by its authorized accounts.

## Photo persistence

The server seeds missing placements from `server/seedData.ts`, a snapshot
of the frontend's placement IDs and bundled image metadata. No frontend files
are needed at server startup. Bundled `/images/...` sources stay on the frontend
origin. Update the snapshot when registering new placements and preserve IDs
for existing placements. Seeding never overwrites a saved replacement.

Uploads accept static JPEG, PNG and WebP up to 8 MB and 40 megapixels. A save
replaces a MongoDB placement only when the submitted revision still matches.
Before removing a superseded Cloudinary asset, the server checks for other
references. If an upload or write outcome is uncertain, the server retains
the asset and logs its public ID. Confirm that no placement references it
before manual cleanup.

Run `npm run format`, `npm run format:check`, `npm run lint`,
`npm run typecheck`, and `npm run build` to verify the API.
