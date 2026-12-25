# Photography package export and import

Implemented locally for Owner review. No production data has been changed, and
these changes have not been committed, pushed or deployed.

## Use

On **Estimates → Packages**, Owners see **Export Packages** and **Import Packages**.

- Export all packages (including archived packages), or check package rows and
  export the selection. Selection is retained across library pages/filters until
  cleared. The download is `Shree-Capture-Packages-v1.json`.
- Import the JSON file, inspect the backend-generated preview, and choose Import
  for new packages or Skip / Update existing draft for matching packages.
- Existing packages default to Skip. Updates require an additional confirmation.
  A stale preview must be validated again. Ambiguous destination matches and
  repeated package identities within a file must be skipped or resolved first.
- Confirm import, review the result and return to the refreshed library. Archived
  imports appear under the Archived filter. Cancelling a preview writes nothing.

## What moves

The version-1 format is identified by `format: shree-photography-packages` and
contains only these bounded sections:

- Categories referenced by selected packages.
- Latest package configuration: functions/events, preset/custom crew requirements,
  equipment/service requirements, variants, deliverables and specifications,
  notes, exclusions, delivery configuration, optional/additional services,
  proposal content/thumbnails, prices, tax configuration, payment milestones,
  terms and visibility preferences.
- Exact catalogue snapshots referenced by those configurations, including required
  service variants, payment and terms templates. Referenced template dependencies
  are included transitively; missing, incompatible or cyclic references fail
  validation before any import writes.
- Optional package-level estimated cost configuration, when present. This is
  pricing configuration, not actual expenses, payments or ledger transactions.

No clients, bookings, quotes, issued estimates, users, passwords, sessions,
authentication tokens, public share tokens, PDF archives, financial transactions
or source operational/privacy approvals are transferred. Only the latest editable
configuration moves; source package history is not migrated.

Visibility preference is retained in package data, but every new import is an
unpublished draft with no current share version or website version. Updating an
existing package appends a draft and preserves its existing public/share pointers,
issued snapshots and historical PDFs. Import never publishes or unpublishes an
existing version.

Studio-wide contact, tax and default payment settings are not replaced. Packages
configured to inherit Studio defaults continue to use the destination's defaults.
New catalogue dependencies do not become the approved Studio standard or get
included by default in unrelated new estimates. Destination Owner review is
required for delivery commitments and sensitive services before publication.

## Mapping, conflicts and consistency

Package source keys and catalogue references are portable lookup keys, not
expected destination MongoDB IDs. Destination package, category, row and catalogue
IDs are generated/remapped; references between functions, requirements, services,
variants and delivery/payment deadlines are rewritten consistently.

- Categories match normalized names.
- Packages match recorded import provenance, then normalized category/name.
  Identical configurations are shown as existing; differences are conflicts.
  Multiple possible destination packages are never guessed automatically.
- Catalogue definitions compare their complete settings while ignoring their
  document-local row IDs. Equivalent destination definitions are reused even
  when their IDs differ. A same-named definition with different settings is
  preserved; import stages a separately named `(import …)` definition. The
  preview lists dependency reuse and separate configurations.
- A MongoDB snapshot transaction captures export consistently, with its audit
  record. Import writes selected package/category/catalogue changes, provenance,
  receipt and success audit in one majority-committed transaction.
- A coordination row serializes imports. Preview fingerprints and destination
  revision checks reject stale plans. Request receipts make a repeated successful
  request idempotent. The same file with a new request ID resolves to existing
  packages rather than creating duplicates.
- A failure rolls back the entire import. Failure activity is recorded separately
  without storing or logging file contents. Only selected packages' dependencies
  are inserted; skipped packages do not create orphan catalogue items.

All endpoints require an authenticated Owner and retain existing Origin/CSRF and
private/no-store protections:

```
POST /api/workspace/packages/transfer/export
POST /api/workspace/packages/transfer/preview
POST /api/workspace/packages/transfer/import
```

Normal package routes retain their existing body limits. Transfer JSON is bounded
to 8 MiB, 200 packages and 1,000 catalogue snapshots, with a narrow 9 MiB request
parser allowance for the JSON request envelope. Large libraries should transfer
selected groups. Preview bounds destination reads to 5,000 heads and 2,000 each
of categories/current catalogue definitions. Files use strict, versioned schemas;
unknown sections such as `users` or `clients` are rejected.

Import coordination uses three small metadata collections:
`packageTransferLocks`, `packageTransferOrigins`, `packageTransferReceipts`.
Existing package collections and the existing MongoDB transaction architecture
are preserved. No new service, dependency, proxy or startup command is introduced.

## Verification

A read-only inspection of the actual local database found 19 package heads,
31 versions, 9 categories, 3 package costs and 36 catalogue revisions. All 19
latest package configurations pass the current schema/business validation, and
all 3 referenced catalogue snapshots exist. This inspection did not change the
actual local library.

Two separate randomly named test databases on a loopback replica set represent
source and destination. Tests cover complete pricing/crew/specification/config
transfer, equivalent dependencies with different IDs, conflicting catalogue
settings, reference/variant/deadline mapping, actual estimate creation from the
imported package, explicit updates, idempotent replay, repeat-file duplicate
protection, concurrent imports, stale previews, forced mid-transaction failure,
immutable issued package/estimate snapshots, no website publication and Activity
Log entries. Authorization is checked for anonymous, manager, editor and portfolio
roles. Invalid/unknown sections and missing dependencies are rejected.

The browser test uses independent cookie contexts and the actual Studio build
against those two fixture backends. It checks selected export/download, upload,
preview/cancel, confirmed import, repeat preview, explicit update confirmation,
invalid JSON, desktop/light and mobile/dark layouts.

Artifacts and final check results are recorded in
`../output/package-transfer/IMPLEMENTATION.md`.

## Release after separate Owner approval

1. Review and approve these changes. Do not transfer packages into production as
   part of implementation review.
2. Deploy the backward-compatible backend routes before the Studio UI. No website
   change or Render environment/rewrite change is required; existing `/api/*`
   routing covers the new endpoints.
3. Export from the local Owner session, then import/preview from the production
   Owner session. Confirm only the intended packages. Review destination defaults
   and readiness before issuing or publishing anything.
4. Retain the export file privately for review. An application rollback must not
   delete imported configurations or package history automatically.

Independent development commands remain `npm run dev` on website5175, Studio5181
and backend3001. Restart the existing backend dev command to load new routes;
no extra launcher or process supervisor is needed.
