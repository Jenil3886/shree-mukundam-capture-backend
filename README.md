# Shree Mukundam Capture API

## Run locally

Use Node.js 24.24.0. Start your development MongoDB replica set separately
and keep its existing data directory. Copy `.env.example` to `.env` once.
Set `MONGODB_URI` to that loopback instance and `MONGODB_DB` to the
intended existing database. This workspace uses `shree_mukundam` on port 27017. The previous managed workspace on port 27018 was separate.
Keep `SITE_ORIGIN=http://localhost:5175` and
`STUDIO_ORIGIN=http://localhost:5181` for the default browser URLs.

```sh
npm ci
npm run dev
```

This runs only Express on port 3001. Run `npm run dev` separately in each
frontend repository. Both frontends call `http://localhost:3001/api`
directly. `/livez` checks the HTTP process and `/readyz` and `/healthz` check application readiness and MongoDB.
Use Ctrl+C in the API terminal to stop Express independently.

For first-owner setup on an empty local database, set `STUDIO_ADMIN_EMAILS`
to the single approved address. This is an allowlist for setup and preserves
existing owners. `INITIAL_ADMIN_EMAIL` is for the hosted setup invitation flow.
Email delivery supports SMTP (the default) and a backend-only Brevo HTTPS API provider. See [EMAIL-PROVIDERS.md](EMAIL-PROVIDERS.md) for setup, approval gates, production findings and verification. Configure `EMAIL_PROVIDER=smtp`, `SMTP_URL` and `SMTP_FROM` to use SMTP. To test locally without
sending email, explicitly set `SHREE_DEV_MAIL_DIR` to a private absolute path
whose parent exists. The backend writes the messages to that directory.
Treat the captured links as credentials and keep the directory out of Git.
Cloudinary settings remain optional for uploads.

See the [authentication and API architecture](AUTHENTICATION-ARCHITECTURE.md)
and [first-party hosted deployment guide](RENDER-SAME-ORIGIN.md). The
[operations runbook](OPERATIONS.md) covers backups, recovery, monitoring,
credential rotation, and release checks.

## Environment modes

`npm run dev` reads `NODE_ENV` from the backend environment. Set it to
`development`, `production`, or `test` and restart the same command. Node
loads `.env` when present. An already exported variable takes precedence,
including an explicitly empty value. For example, `NODE_ENV=production npm run dev`
temporarily overrides the file. The hosted `npm start` command still pins
production. The test scripts explicitly select test mode.

`MONGODB_URI`, `MONGODB_DB`, `SITE_ORIGIN` and `STUDIO_ORIGIN` are explicit
in every mode. SMTP and Cloudinary continue to use the configured values.
Development and test only accept a loopback MongoDB target. To verify production
locally, explicitly select a disposable MongoDB replica set and database,
HTTPS localhost browser origins, and a trusted certificate. Express still
listens on HTTP and expects HTTPS termination in front of it, as on the hosted
service. Use a localhost SMTPS or STARTTLS fixture with a trusted certificate
for mail verification. Leave the production service credentials out of the
local test environment. The private file mailbox is available in development and test. See
[document runtime setup](DOCUMENT-RUNTIME.md) for PDF generation in both modes. Production uses Secure session cookies,
exact CORS and request-origin checks, and the existing quotation issuance gates.

To run targeted backend tests with the same isolation check as `npm test`,
set `IAM_TEST_MONGODB_URI` to your disposable loopback replica set and run:

```sh
NODE_ENV=test node --import tsx --import ./tests/localEnvironment.ts --test tests/environment.test.ts
```

## Local sample packages

**Estimates → Sample Packages** can author and manage packages for Studio Owners and
Managers. The existing structured quotation flag controls **Use Package**. Preview and
publishing require the quotation PDF runtime. The public portfolio reads
`GET /api/packages?page=1` without a Studio session. Set `STUDIO_PUBLIC_PACKAGES=false` on the
API to suppress Public variants from the catalogue, direct Public links and category
PDFs. Explicit Link-only shares remain available until withdrawn.

For manual package verification, use a disposable local MongoDB database
with `MONGODB_URI` and `MONGODB_DB`. Enable
`STUDIO_STRUCTURED_ESTIMATES=true` for estimate conversion, and install
Chrome or Chromium. The backend ships the document assets and discovers the
browser by default. See [document runtime setup](DOCUMENT-RUNTIME.md).
Start the applications independently. For the browser integration fixture,
build the frontends using `VITE_API_BASE_URL=/api npm run build` and supply
`IAM_TEST_MONGODB_URI`, `STUDIO_TEST_ROOT` and `STUDIO_TEST_CHROME` to
`NODE_ENV=test node --import tsx --import ./tests/localEnvironment.ts --test tests/samplePackages.test.ts`.

Before local publication, approve a synthetic quotation configuration in Studio
with a contact and tax wording. Use clearly labeled sample prices and scope.

## Studio setup and accounts

The Studio sign-in page calls `GET /api/workspace/access/bootstrap-status`.
An eligible empty workspace shows **Set up your Studio**. Submit the approved
email and follow the link to set and confirm a password. The link expires after
30 minutes. The server creates the first Owner, invalidates all remaining setup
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

Set `STUDIO_ADMIN_EMAILS` to the existing approved address before initial
setup. The API reads the allowlist at startup and inherited variables take
precedence over `.env`. The old `STUDIO_BOOTSTRAP_OWNER_EMAIL` setting is retired.

Setup checks the full address after trimming and lowercasing. An unauthorized
address is rejected before any mail request. A successful response means the
mail provider accepted the message. Use the response’s `X-Request-ID` to
correlate `setup-address-rejected`, `smtp-accepted` or `smtp-send-failed` events
in service logs. For environment values and mail provider settings, see the
[first-party Studio deployment guide](RENDER-SAME-ORIGIN.md).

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
