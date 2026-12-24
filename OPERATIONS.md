# Shree Capture operations

Use Node.js 24.24.0. Start the writable local MongoDB replica set first, then run
`npm run dev` independently in the API, Studio and website repositories. The
defaults are API 3001, Studio 5181 and website 5175. Use matching localhost
origins. Stop each process in its own terminal. Production uses `npm start` on
the approved host. The backend owns database access, secrets, and document
issuance. The frontend environment templates contain build-time public values.

- [API environment and startup](README.md)
- [Authentication and session handling](AUTHENTICATION-ARCHITECTURE.md)
- [Document storage and Linux runtime](DOCUMENT-RUNTIME.md)
- [Render deployment and rollback](RENDER-SAME-ORIGIN.md)

## Availability and failures

| Signal | Meaning |
| --- | --- |
| `/livez` | HTTP process can respond. |
| `/readyz` and `/healthz` | Application initialization completed and a bounded MongoDB ping succeeded. Concurrent probes share one ping. |
| Studio Settings → System Health | Owner view of the latest verified checks, configuration gaps, document volume capacity and reported backup outcomes. |
| `http.metrics` | Production totals per minute, with completed requests, 5xx, login failures, disconnects and cumulative latency buckets. Long-lived session streams are excluded. |
| `http.request`, `http.request.failure` | Correlate a failed request or slow response by request ID. |
| `mongo.readiness.*`, `documents.*`, `artifact.*`, `email.*`, `photos.*` | Dependency transitions and operational failures. |
| `backup.failure`, `backup.success` | Backup operator output. Have the job runner retain stdout and stderr. |
| `frontend.error` | Opt-in category-only browser events. Enable `VITE_FRONTEND_ERROR_REPORTING=1` in the intended frontend builds and `SHREE_FRONTEND_ERROR_REPORTING=1` in the API. |

Email and Cloudinary status uses recent successful verification or a real
operation. Configured providers start Unverified and return to that state after 24 hours without an observation. Only the Owner's Verify action initiates a provider probe. SMTP requires authenticated TLS and Cloudinary uses the authenticated Admin API ping. A failed manual check reports Unavailable. Rate limiting or a failed normal operation reports Degraded. Checks have a 15-second response deadline and a 30-second per-provider cooldown.
Renderer status comes from startup preflight and subsequent rendering outcomes.
Do a manual refresh to read current state. The page never sends a test email,
uploads an image or launches Chromium. It checks the document volume with
bounded-frequency filesystem metadata calls. Used bytes refer to the
filesystem containing the archive and can include other files on the mount.
Filesystem warning and critical defaults are 80% and 95% used. Configure SHREE_STORAGE_WARNING_PERCENT and SHREE_STORAGE_CRITICAL_PERCENT in the API environment. Volume metadata is cached for one minute. Combined quotation and package PDF sizes use a five-minute cache and a flat scan limited to 2,000 entries and a 500 ms work budget. Incomplete measurements are omitted.

Backup status comes from the tool's private status report. A previously
successful report becomes Degraded after 26 hours or when followed by a
failure. Unverified means the report has yet to be received or verified.

During an incident, record the time, app version, affected screen and request ID
if available. Check readiness and the Render service metrics first. Review
related events by request ID and timestamp. Review queue or archive failures in
the relevant operational view. For an uncertain payment, booking or document
write, reload the relevant record and reconcile with the audit trail before
retrying. Where the form supports replay, retry from the original form so the
same request identity is reused. Restore an unavailable historical PDF from
verified original bytes. Keep customer names, links, payment details, URLs
containing credentials and raw browser exceptions out of incident notes.

Use Render health checks, dashboards and existing notifications first. For
owner-approved alerts, open one incident after three consecutive failed
readiness observations, after three minutes over the agreed minimum-traffic
error threshold, on a failed scheduled backup, or on a backup older than 26
hours. Group by service and incident type, suppress duplicates until recovery,
and apply a 60-minute repeat interval for open incidents. Use a separate
disk-capacity signal from Render and avoid a duplicate alert from app logs.
Profile resource usage on staged workloads before setting latency or storage
thresholds. [Render metrics](https://render.com/docs/service-metrics)
[Render notifications](https://render.com/docs/notifications)

## Backup and restore

### Choose the approved destination and capture window

Atlas backup coverage varies by tier. Flex takes daily snapshots and retains the
last eight, with no on-demand snapshots. Dedicated clusters can support
on-demand and policy-based snapshots. Free cluster backup availability and
billing depend on eligibility. Confirm the account tier with the owner.
Atlas snapshots cover MongoDB. Issued document files need a separately
coordinated copy. Render's disk is attached to one service instance at runtime.
Its separate cron and one-off jobs cannot read that mount. Establish how an
approved operator or runner will capture the mounted document archive and
transfer encrypted backups off the app host before scheduling live backups.
Render Maintenance Mode blocks public requests while the instance stays up.
Drain in-flight requests and artifact work and account for every other writer
before using it as part of a capture window. Rehearse that arrangement on
staging. [Atlas backup options](https://www.mongodb.com/docs/atlas/backup-restore-cluster/)
[Atlas Flex backup](https://www.mongodb.com/docs/atlas/backup/cloud-backup/flex-cluster-backup/)
[Render persistent disks](https://render.com/docs/disks)
[Render maintenance mode](https://render.com/docs/maintenance-mode)

The local operator tool uses a single quiescent capture with MongoDB Database
Tools. It archives all application BSON collections including audit history,
business records, account records, and numbering. Session cookies already
issued by the source cannot be used in the recovery environment. The archive
omits short-lived sessions, password setup and reset links, verification
challenges, and rate limits. Quotation and package PDFs stored as immutable
objects are included. Cloudinary portfolio media lives in a separate service.
This backup includes its MongoDB placement records. Confirm asset retention
and recovery in the Cloudinary account as a separate owner action.

### Capture

Install matching `mongodump`, `mongorestore`, Node 24 and `tar` on the approved
operator host. Use one authorized runner and a read-only application database
credential. Configure these values in a private operator-only file outside the
checkout and outside all web roots.

| Variable | Value |
| --- | --- |
| `SHREE_BACKUP_MONGO_URI_FILE` | Absolute path to an owner-readable regular file containing only the read-only source URI. |
| `SHREE_BACKUP_MONGO_DB` | Exact application database name. |
| `SHREE_BACKUP_DOCUMENTS` | Absolute path to the private immutable PDF archive. |
| `SHREE_BACKUP_SCRATCH` | Owner-only directory on encrypted storage for temporary plaintext. |
| `SHREE_BACKUP_DESTINATION` | Existing owner-only destination on separate storage with atomic directory creation and hard links. |
| `SHREE_BACKUP_KEY_FILE` | Owner-only regular file with 32 random bytes in hex, held separately from archives. Escrow a recovery copy with the owner. |

Pause all writers, wait for requests and render jobs to drain, and run the
same noninteractive command manually or from an approved daily scheduler.
Set the writers-stopped flag only for the duration of a confirmed capture
window. An unattended schedule must run after its approved writer drain
succeeds and resume the app after capture. Keep the runner and its logs private.

```sh
SHREE_BACKUP_WRITERS_STOPPED=yes node --env-file=/private/ops/backup.env scripts/backup.mjs backup
```

The command checks database fingerprints and original PDF bytes across the
capture, verifies issued quotation checksums and package references, seals
the manifest and files in an authenticated encrypted archive, reads the
archive back, and publishes success. An exclusive destination lock prevents
overlap. A killed worker can leave a lock and an unpublished partial file.
Investigate the job runner and confirm that no worker remains active before
clearing the lock. Treat a failure or overdue report as an incident and retain
the last verified archive.

Follow the [local backup, verification and recovery commands](LOCAL-BACKUP.md).
Point `SHREE_BACKUP_STATUS_FILE` at the operator's private status.json. The report contains success and failure times and verified archive metadata. Allow read-only report and adjacent file metadata access. Keep the key, credentials and scratch private. A detached status copy alone cannot establish that an archive still exists.

Proposed retention is seven daily, four weekly and six monthly copies. Keep
automatic deletion disabled pending owner approval. A daily schedule targets
a recovery point within 24 hours while each run succeeds. Storage growth
depends on archive size, number of retained copies and per-copy egress.

### Restore rehearsal

Use a second writable loopback replica set on a non-default port with a new
`shree_restore_*` database and a new output directory. Use the key that
created the selected archive. The rehearsal refuses occupied targets and
validates the authenticated archive before extraction. Use a disposable
data directory and keep the original source offline from the restore target.

```sh
SHREE_RESTORE_MONGO_URI='mongodb://127.0.0.1:37949/?directConnection=true' \
SHREE_RESTORE_MONGO_DB=shree_restore_rehearsal_01 \
SHREE_RESTORE_ARCHIVE=/private/backups/selected.shreebackup \
SHREE_RESTORE_OUTPUT=/private/isolated/restored-documents \
node --env-file=/private/ops/rehearsal.env scripts/backup.mjs restore-rehearsal
```

Compare the manifest results, then start an isolated API with the restored
database and archive. Use synthetic or approved isolated accounts and disable
external delivery. Verify Owner login and roles, record relationships,
quotation revisions, balances, payment history and numbering. Compare
historical PDF checksums through authorized downloads. Rotate or invalidate
restored pending invitation and public-link credentials before making a
recovered copy reachable wherever the incident requires it. A production
recovery needs separate owner authorization and a staged cutover. The
rehearsal tool cannot write to a remote or occupied recovery target.

The restore time includes decrypting and reading all archive bytes, database
index rebuild, record verification, PDF copy and post-restore checks. Measure
this on production-sized synthetic staging data before agreeing an RTO. The
local timings in the maintenance report are for the synthetic rehearsal only.

## Credential rotation for the owner

1. Approve a window, an operator and a rollback contact. Inventory the
   backend's MongoDB, mail and Cloudinary integrations plus any approved
   backup runner using their own credentials. Confirm staging credentials.
2. Create a least-privilege replacement MongoDB application credential.
   Assign business-database permissions needed for normal startup and writes.
   Update the backend secret environment and rehearse API startup, sign-in,
   reads and a synthetic transaction. Give backup operators a separate,
   read-only credential if using logical dumps.
3. Create a replacement SMTP application credential. Update the backend secret
   environment and verify authentication and approved delivery in isolation.
   Percent-encode special characters when constructing `SMTP_URL`. Verify
   the sender account before retiring the exposed app password.
4. Create a replacement Cloudinary API credential scoped to the same
   authorized environment. Verify upload, read and cleanup with a synthetic
   asset in isolation. Keep existing asset identifiers and URLs.
5. In the owner-approved cutover, apply each replacement through the host's
   secret environment, verify the corresponding service, and revoke the old
   credential promptly. Record completion dates and owners without the values.
   Inspect provider logs for unexpected activity and resolve remaining references
   in local files, deployment configuration, backups and shared notes.

## Maintenance cadence

- Daily, check availability, backup success and critical errors.
- Weekly, review logs, MongoDB and document storage usage, and recurring
  failures. Check available space before release or a large issuance batch.
- Monthly, run an isolated restore, audit dependencies, review active accounts
  and grants, run the complete regression suites, and review hosting costs.
- Before a release, run lint, TypeScript, builds and all regressions in each
  repository. Verify actual desktop and mobile routes, approved rollback,
  matching MongoDB and archive recovery, and Linux or Render staging document
  issuance. Obtain owner approval before any production action.

## Studio backup management

For opt-in Owner inventory, verification, download and permanent removal, follow [the local setup and safeguards](LOCAL-BACKUP.md#6-enable-studio-management). This mode requires a trusted backend with private key and scratch access and write permission on the approved destinations. The status-only deployment above can remain read-only. Retain operator-assisted capture and isolated rehearsal until all writers can be safely stopped.
