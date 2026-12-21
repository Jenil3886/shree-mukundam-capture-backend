# Shree Mukundam Capture API

Use the Node.js version pinned in `.node-version`. Install dependencies in
each of the three sibling repositories with `npm ci`. In this API repository,
copy `.env.example` to `.env` and configure a development MongoDB replica set
or dedicated Atlas development database. Start all three services with:

```sh
npm run dev:stack
```

Open [Studio](http://localhost:5181/studio/login) or the
[public portfolio](http://localhost:5175/). The API runs at
`http://127.0.0.1:3001` and `GET /healthz` checks MongoDB. Each service also
supports `npm run dev` from its own directory. Vite dev and preview proxy
relative `/api` requests to the API. Use `localhost` for both browser URLs and
the configured origin allowlists.

See the [authentication and API architecture](AUTHENTICATION-ARCHITECTURE.md)
for local configuration, diagnostics and security boundaries. Use the
[first-party Studio deployment guide](RENDER-SAME-ORIGIN.md) for Render build,
environment and rollback settings.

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
