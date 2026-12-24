# Document runtime

## Local configuration

Use Node.js 24.24.0 and the backend [.env.example](.env.example). Install a
current Google Chrome or Chromium and run `npm run dev`. The backend checks
standard macOS app locations and Chromium and Chrome commands on `PATH`.
Set `QUOTATION_CHROME` to an absolute executable path for another installation.

Assets live in `assets/documents` and are copied into `build/assets/documents`
by `npm run build`. Source and compiled entry points resolve their own packaged
assets independently of the current working directory. The default archive
for development is the backend's `.local/quotation-artifacts` directory.

Use [.env.production.example](.env.production.example) for a local production
rehearsal. Supply an explicitly isolated replica-set database, an existing
private storage directory, and a trusted HTTPS edge for the canonical localhost
origin. Run `npm run build` then `npm start`. Mail and Cloudinary can be left
blank for a PDF test using an existing synthetic account. Neither command
derives credentials or a database name from the mode.

| Variable                      | Use                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `QUOTATION_STORAGE_DIR`       | Optional absolute directory in development. In production, set this to an existing, writable private persistent directory to enable the runtime. |
| `QUOTATION_CHROME`            | Optional executable override, with browser discovery as the default.                                                                             |
| `STUDIO_STRUCTURED_ESTIMATES` | Existing independent opt-in for structured estimate operations.                                                                                  |
| `STUDIO_PUBLIC_PACKAGES`      | Existing website catalogue visibility control.                                                                                                   |
| `QUOTATION_ORIGIN`            | Backend portal origin, `https://shree-capture-api.onrender.com` in production and `http://localhost:3001` in development. Independent of Studio. |
| `QUOTATION_REQUIRED`          | Set `1` in production to fail startup when the portal origin or persistent archive is missing.                                                   |

Remove `STUDIO_QUOTATIONS_LOCAL`,
`QUOTATION_RENDERER_VERSION`, `QUOTATION_LOGO`, `QUOTATION_SERIF`,
`QUOTATION_SANS`, and `QUOTATION_GUJARATI` after switching to the packaged
runtime. Preserve the existing archive directory through `QUOTATION_STORAGE_DIR`
if it contains issued PDFs. If moving hosts, copy and reconcile the original
archive bytes before pointing the service at the new mount.

## Render deployment

For an API-only service, the build is `npm ci --include=dev && npm run build`
and the start command is `npm start`. See [the hosting guide](RENDER-SAME-ORIGIN.md).
The API has no frontend build dependency.

Use a Linux image with system Chromium, its sandbox package, and its shared
libraries installed. `Dockerfile.documents` provides the backend-only Docker
variant using Debian's package manager and a non-root user. For Render Docker,
select that Dockerfile and keep its default start command. A native Node runtime is suitable
when a maintained, sandboxed Chromium installation is already available on
`PATH` or via `QUOTATION_CHROME`. The image or runtime must permit Chromium's
sandbox. Verify this on staging before rollout.

Attach a paid Render persistent disk at `/var/data/shree-documents` and set
`QUOTATION_STORAGE_DIR` to that mount. Provision the directory so the service
user can read, create and link files there. Keep the mount outside all static
roots. This adapter is for a single instance on one disk. For multiple writers
on separate hosts, use a private, versioned, encrypted object store with
atomic create and version-pinned reads. The existing storage interface can
support it once a production provider and rollout are approved.

Configure `/healthz` as the Render health check. Before reporting ready, a
PDF-enabled instance loads the bundled brand assets, prints a small
English/Gujarati document, validates the PDF, and checks atomic linking on
the archive filesystem. The startup log records `quotation.readiness` with
`ready` and the renderer version, or `disabled` when no production archive
is configured. A failed probe fails startup. Health polling does not start
extra browser processes.

## Preservation and release checks

- Retain original artifact bytes and MongoDB metadata. Production reads use the
  existing download permissions and version/checksum validation. Snapshot and
  restore-test both stores using the [operations runbook](OPERATIONS.md#backup-and-restore). Keep the prior renderer and deployment available
  until pending artifacts have drained. If historical bytes are missing,
  restore the original artifact through the existing reconciliation procedure.
- Production quotation issuance still requires separate launch authorization.
  Packaging the runtime makes previews and existing archived downloads
  available. The approval and verification requirements remain in force.
- The older Studio document register and team ledger use their existing
  authenticated browser print layouts for bookings, invoices, receipts,
  statements, and salary slips. These paths remain separate from the backend
  quotation and package renderer.
- On isolated Linux staging, verify an English/Gujarati preview, an archived
  download before and after restart, access denial without a valid credential,
  and Chromium launch with the sandbox enabled before approving rollout.
  Verify non-root execution, mounted disk permissions and capacity, and
  recovery of the same archived bytes after a service restart.

Official operational references are [Render persistent disks](https://render.com/docs/disks),
[Render health checks](https://render.com/docs/health-checks), and
[Chromium Linux sandboxing](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/sandbox/linux/).
