# Shree Mukundam Capture API

Use the Node.js version pinned in `.node-version`. Install dependencies in
each of the three sibling repositories with `npm ci`. In this API repository,
copy `.env.example` to `.env` and start a local MongoDB replica set.
Development defaults to loopback port 27017 and the `shree_mukundam` database. Start all three services with:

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

## Local sample packages

**Estimates → Sample Packages** can author and manage packages for Studio Owners and
Managers. The existing structured quotation flag controls **Use Package**. Preview and
publishing require the quotation PDF runtime. The public portfolio reads
`GET /api/packages?page=1` without a Studio session. Set `STUDIO_PUBLIC_PACKAGES=false` on the
API to suppress Public variants from the catalogue, direct Public links and category
PDFs. Explicit Link-only shares remain available until withdrawn.

For local end-to-end verification, start a separate loopback MongoDB replica set
and choose a database whose name starts with `shree_packages_local` or
`shree_packages_test`. Package mode enables the existing local PDF renderer and
structured estimate workflow for that database. The normal development database is
separate. Put the artifact directory outside any frontend's static root.

```sh
export SHREE_PACKAGES_LOCAL_MONGO_URI='mongodb://127.0.0.1:27153/?replicaSet=shreePackagesIntegration'
export SHREE_PACKAGES_LOCAL_MONGO_DB=shree_packages_local_review
export QUOTATION_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
export QUOTATION_STORAGE_DIR='/private/tmp/shree-review-package-pdfs'

# Use separate ports when the regular development stack is running.
SHREE_PACKAGE_API_PORT=3017 SHREE_PACKAGE_STUDIO_PORT=5191 SHREE_PACKAGE_SITE_PORT=5193 \
  npm run dev:stack -- --packages
```

Use the actual replica-set name and Chrome executable for your machine. If the port
overrides are omitted, the launcher uses 3001 for the API, 5181 for Studio, and 5175
for the website. It aligns both Vite proxies and backend origins automatically.
The isolated launcher leaves Cloudinary and SMTP disconnected. The browser integration
test provisions a disposable Owner and quotation configuration on the loopback replica
set and removes its fixture database when finished.

```sh
IAM_TEST_MONGODB_URI="$SHREE_PACKAGES_LOCAL_MONGO_URI" \
STUDIO_TEST_ROOT="$(cd ../shree-mukundam-studio && pwd)" \
STUDIO_TEST_CHROME="$QUOTATION_CHROME" \
SAMPLE_PACKAGE_ARTIFACTS="$(pwd)/../output/sample-packages-integration" \
  node --import tsx --test tests/samplePackages.test.ts
```

Build both frontends with `VITE_API_BASE_URL=/api npm run build` before running
the browser integration test. On a fresh isolated development database, provision
a synthetic Owner using the command below from the API repository. It inserts into
the example loopback database only and stops if users already exist. Store the
generated password privately for that local workspace.

```sh
node --import tsx --input-type=module <<'JS'
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { hashPassword } from './server/password.ts';

const mongo = await MongoClient.connect('mongodb://127.0.0.1:27153/?directConnection=true');
try {
  const users = mongo.db('shree_packages_local_review').collection('users');
  if (await users.countDocuments({})) throw new Error('The isolated workspace already has users.');
  const email = 'packages-owner@example.test';
  const password = randomUUID() + 'Aa1!';
  await users.insertOne({
    _id: email, emailNormalized: email, role: 'owner', revision: 1,
    passwordHash: await hashPassword(password), createdAt: new Date(),
  });
  console.log({ email, password });
} finally {
  await mongo.close();
}
JS
```

Before local publication, approve a synthetic quotation configuration in Studio
with a contact and tax wording. Use clearly labeled sample prices and scope.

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
