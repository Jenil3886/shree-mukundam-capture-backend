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
requests. For account switching across both apps, point both frontends to
the same API host so they share its host-only cookie. Separate proxy hosts
have separate cookie jars and cannot share the browser session.
Authenticated tabs recheck on a session change event, with polling and
focus checks as fallback. Keep the API session event streams unbuffered
when using a reverse proxy.

`SMTP_URL` and `SMTP_FROM` enable first-time setup and password recovery.
`SMTP_FROM` must be a verified sender. On
Render Free, choose a provider that supports STARTTLS on port 2525 and set
`SMTP_URL=smtp://USER:PASSWORD@SMTP_HOST:2525`. Paid services can also use
`smtp://USER:PASSWORD@SMTP_HOST:587` (STARTTLS) or
`smtps://USER:PASSWORD@SMTP_HOST:465` (implicit TLS). Render blocks port 25.
Use URL-encoded credentials and turn off click tracking for access emails so
the link fragment reaches the Studio directly. Existing Studio email/password
sign-in works without SMTP. Cloudinary variables enable persistent photo uploads.

## Studio setup and accounts

The Studio sign-in page calls `GET /api/workspace/access/bootstrap-status`.
An empty `users` collection shows **Set up your Studio**. Submit the approved
email and follow the link to set and confirm a password. The link expires after
20 minutes. The server creates the first Owner, invalidates all remaining setup
links, and starts a normal session in a single transaction. Once any user
exists, Studio shows password sign-in instead. Use **Forgot password?** for
recovery and **Team & Access** to invite additional members.

On first startup, the backend copies password accounts from `workspaceAccounts`
to `users` and records completion in the same transaction. It preserves IDs,
password hashes, roles, roster references, account revisions and timestamps.
The unique `emailNormalized` index rejects conflicting addresses. Resolve any
conflict before retrying startup. The original collection is retained for
reference. The historic `studioAdmins` collection only records prior
magic-link sign-ins. It does not contain password accounts and does not count
toward bootstrap. Business records and audit events stay in their original
collections.

`workspaceSessions` keeps the active session records and their expiry.
`workspaceAccessLinks` keeps hashed bootstrap and recovery links.
`workspaceInvitations` keeps hashed invitation links and invitation history.
`workspaceAccessLocks` serializes account operations and tracks migration.
The retired magic-link sessions and links are no longer read by the backend.

### Render settings

Set `STUDIO_ADMIN_EMAILS=gajerajenil08@gmail.com` on the backend service.
The backend reads this allowlist at startup. Locally, an inherited variable
takes precedence over `.env`. Restart the local backend after editing either.
On Render, a service-level value takes precedence over linked environment
groups. Apply the new value with a deploy. The old
`STUDIO_BOOTSTRAP_OWNER_EMAIL` setting is retired.

Setup checks the complete address after trimming whitespace and lowercasing.
Unauthorised addresses return an error before SMTP is called. Setup success
means SMTP accepted the message. Check the provider logs or inbox to confirm
delivery. The response's `X-Request-Id` correlates with backend events such as
`setup-address-rejected`, `smtp-accepted`, or `smtp-send-failed`.

Keep the existing `MONGODB_URI` and `MONGODB_DB` for the intended database.
MongoDB Atlas or a MongoDB replica set with transactions is required.
Set `NODE_ENV=production`, `HOST=0.0.0.0` and `TRUST_PROXY_HOPS=1`.
Render provides `PORT`. Use the exact deployed HTTPS origins for
`STUDIO_ORIGIN` and `SITE_ORIGIN`. Set `SMTP_URL` and `SMTP_FROM` using
your mail provider’s credentials and verified sender address.

Set `SESSION_COOKIE_SAME_SITE=lax` for same-site deployments or `none`
when the browser must send cookies cross-site. Prefer frontends and API on
the same site for compatibility with browsers that block third-party cookies.
Set both frontend builds’ `VITE_API_BASE_URL` to the shared HTTPS backend URL
ending in `/api`. Set the public frontend’s `VITE_STUDIO_URL` to the Studio
origin, and Studio’s `VITE_PORTFOLIO_URL` to the public origin.

Deploy the backend and Studio changes together so the new sign-in screen can
read bootstrap status. The public editor uses the same accounts and sessions
through `/api/studio`. Its photo mutations require portfolio write permission.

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
