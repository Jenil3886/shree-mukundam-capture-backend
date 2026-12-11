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
- `STUDIO_ADMIN_EMAILS` accepts comma-separated approved addresses. Change the
  list and restart the server to revoke access for a removed address.
- `SMTP_URL` and `SMTP_FROM` configure a mail provider and verified sender.
  Use `smtps://USER:PASSWORD@HOST:465` or `smtp://USER:PASSWORD@HOST:587`.
  URL-encode credentials and disable sign-in link rewriting so the fragment
  is preserved. Links expire after 15 minutes and work once.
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
Both existing frontends already set `credentials: 'include'`. Configure their
`VITE_API_BASE_URL` at build time to the backend origin plus `/api`, for example
`https://api.example.com/api`, or use `/api` behind a same-origin proxy. CORS only
allows the exact configured `SITE_ORIGIN` and `STUDIO_ORIGIN`; workspace writes
also require the Studio `Origin` and JSON content type as CSRF protection.

Optional `SMTP_URL` and `SMTP_FROM` enable email sign-in links for the portfolio
admin. Without SMTP, password-based Studio owner login and business workflows
continue to work; the email-link endpoint returns a clear 503 message. Optional
Cloudinary variables enable persistent photo uploads. Business data is stored in
MongoDB; the app does not use local disk for persistence.

## Private Studio Owner

Run these commands from this backend repository. They use the MongoDB
configuration in `.env`.

```sh
npm run studio:owner
npm run studio:owner -- --status
npm run studio:owner:reset
```

The first command provisions the Studio Owner account for
`gajerajenil08@gmail.com`. It prompts twice without echo and checks the stored
account before reporting success. Use a password of at least 12 characters
and at most 256 UTF-8 bytes. Running provisioning again reports the existing
role. Use the dedicated reset command if a password must change. Reset
invalidates existing Studio workspace sessions.

Studio sign-in uses `/api/workspace/login`, with authentication status and logout
under the same namespace. The eight-hour workspace cookie is HTTP-only and
uses Secure mode in production. Credentialed state-changing requests require
the configured `STUDIO_ORIGIN` and JSON. Requests from the portfolio origin
continue to use the existing `/api/studio` magic-link and photo endpoints.
Production Studio and API hosts must be HTTPS and same-site, or serve the API
through a same-origin reverse proxy. Password sign-in does not use SMTP.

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
