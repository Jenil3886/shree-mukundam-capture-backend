# Local encrypted backup and isolated recovery

Run from the backend repository in zsh on the development Mac. Keep MongoDB running. Use Node 24, MongoDB Database Tools, mongod, mongosh, tar and OpenSSL. Use an encrypted local volume with room for the dump, PDFs, encrypted archive and temporary plaintext. The paths below are for a local rehearsal. Losing this Mac can lose every local copy.

Use steps 1 and 2 followed by step 6 to enable the page on an empty store. Use steps 3–5 for each capture, independent check and recovery exercise. The Owner can also verify from Studio after step 6.

## 1. Prepare the operator files

Use a private home directory outside shared or synced folders. Run this once. The exclusive writes prevent replacing a key or URI. Keep a separate escrow copy of the key in an approved password manager. Never put the key or URI in Git, frontend settings, command arguments or the backup directory. Keep previous keys for previous archives.

```sh
umask 077
export OPS="$HOME/.shree-ops"
mkdir -p "$OPS/scratch" "$HOME/.shree-backups" "$HOME/.shree-keys"
chmod 700 "$OPS" "$OPS/scratch" "$HOME/.shree-backups" "$HOME/.shree-keys"
node --input-type=module <<'NODE'
import { writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
writeFileSync(process.env.HOME+'/.shree-keys/local.hex',randomBytes(32).toString('hex'),{mode:0o600,flag:'wx'})
NODE
node --env-file=.env --input-type=module <<'NODE'
import { writeFileSync } from 'node:fs'
const uri=process.env.MONGODB_URI
const url=new URL(uri)
if(url.protocol!=='mongodb:' || !['localhost','127.0.0.1'].includes(url.hostname) || url.username || url.password) throw Error('Use a dedicated local read-only URI file')
writeFileSync(process.env.OPS+'/source.uri',uri,{mode:0o600,flag:'wx'})
NODE
```

The URI step is for the local unauthenticated loopback replica only. For an authenticated local replica, create `$OPS/source.uri` privately with a dedicated read-only MongoDB URI on one line and mode 600.

## 2. Set paths in the operator shell

Repeat this block in each new shell. It reads the local database name and actual archive directory without printing credentials. Check that the database and directory match this development instance before proceeding.

```sh
umask 077
export OPS="$HOME/.shree-ops"
export SHREE_BACKUP_DESTINATION="$HOME/.shree-backups"
export SHREE_BACKUP_KEY_FILE="$HOME/.shree-keys/local.hex"
export SHREE_BACKUP_MONGO_URI_FILE="$OPS/source.uri"
export SHREE_BACKUP_SCRATCH="$OPS/scratch"
export SHREE_BACKUP_MONGO_DB="$(node --env-file=.env -p 'process.env.MONGODB_DB || ""')"
export SHREE_BACKUP_DOCUMENTS="$(node --env-file=.env -p 'process.env.QUOTATION_STORAGE_DIR?.trim() || process.cwd()+"/.local/quotation-artifacts"')"
printf '%s\n' "$SHREE_BACKUP_MONGO_DB" "$SHREE_BACKUP_DOCUMENTS"
```

If a second destination is configured, also export SHREE_BACKUP_SECONDARY with its canonical absolute path in every operator shell. All operators must use the same approved roots so they share the locks. The CLI writes to the primary root only.

## 3. Capture manually

Stop the backend with Control-C and pause every other document or database writer first. Confirm the source is idle. Leave the database online.

```sh
SHREE_BACKUP_WRITERS_STOPPED=yes node scripts/backup.mjs backup
```

Each phase appears on stderr. Require exit code zero and `backup.success`. Save the emitted SHA-256 separately. The tool checks stable source fingerprints, document references and authenticated encrypted readback before publication. A failure retains previous archives. Investigate any lock or partial file before retrying. Resume writers after capture.

## 4. Verify without restoring

Use the latest verified archive, or explicitly set SHREE_RESTORE_ARCHIVE to an older absolute archive path with its matching key.

```sh
export SHREE_RESTORE_ARCHIVE="$(node -p 'const d=process.env.SHREE_BACKUP_DESTINATION; d+"/"+require(d+"/status.json").verified.archive')"
node scripts/backup.mjs verify
```

Require `verify.success` and compare the reported digest with the saved SHA-256. This authenticates the archive and compares the dump and document checksums in private scratch. It makes no database connection and does not reset the backup age.

## 5. Rehearse recovery

Use an unused port and a new temporary database directory. The example uses 37949. Confirm that the local source uses a different port. In a second terminal run the following and leave mongod in the foreground.

```sh
umask 077
REPLICA="$(mktemp -d "$HOME/.shree-ops/restore-db.XXXXXXXX")"
mongod --bind_ip 127.0.0.1 --port 37949 --replSet shreeRestore --dbpath "$REPLICA"
```

Only after that fresh server starts successfully, return to the operator shell from step 4.

```sh
mongosh --quiet --host 127.0.0.1 --port 37949 --eval 'rs.initiate({_id:"shreeRestore",members:[{_id:0,host:"127.0.0.1:37949"}]})'
mongosh --quiet --host 127.0.0.1 --port 37949 --eval 'print(db.hello().isWritablePrimary)'
```

Wait for true before continuing. Always generate new output names.

```sh
export SHREE_RESTORE_MONGO_URI='mongodb://127.0.0.1:37949/?directConnection=true'
export SHREE_RESTORE_MONGO_DB="shree_restore_$(openssl rand -hex 8)"
export SHREE_RESTORE_OUTPUT="$OPS/$SHREE_RESTORE_MONGO_DB-pdfs"
node scripts/backup.mjs restore-rehearsal
```

Require `restore-rehearsal.success` and compare collection, document and verified reference counts. The tool compares restored records with the manifest. Stop the disposable mongod with Control-C. Protect the restored database and PDFs as sensitive plaintext. No scheduled jobs, uploads or automatic retention deletion are enabled.

## 6. Enable Studio management

Use the shell from step 2 to print the exact backend environment lines for this Mac. These lines contain paths only. Copy the results to the backend `.env` once, replacing duplicate settings. Do not use a frontend environment file. Use canonical absolute paths without symlinks. The API must run under the local owner of the directories. Keep the destination outside the repositories, web roots, document store, scratch and key directories. Use dedicated locations on encrypted storage. Directories must be mode 700 and secrets mode 600.

```sh
printf 'SHREE_BACKUP_DESTINATION="%s"\n' "$SHREE_BACKUP_DESTINATION"
printf 'SHREE_BACKUP_STATUS_FILE="%s/status.json"\n' "$SHREE_BACKUP_DESTINATION"
printf 'SHREE_BACKUP_KEY_FILE="%s"\n' "$SHREE_BACKUP_KEY_FILE"
printf 'SHREE_BACKUP_SCRATCH="%s"\n' "$SHREE_BACKUP_SCRATCH"
printf 'SHREE_BACKUP_MIN_VERIFIED=1\nSHREE_BACKUP_RETENTION_DAYS=0\n'
```

The default policy requires one remaining distinct verified archive and imposes no additional minimum age. Manage minimum count (including zero), retention days and last-backup protection in Studio → Schedule and retention. Saving requires the current Owner password and takes effect immediately. The database stores the policy securely and startup environment values apply only until a policy is saved. For a second local folder, create another private directory, set `SHREE_BACKUP_SECONDARY` to its canonical absolute path in both the operator shell and backend environment and restart. Use the same database and key. No replication or remote access is performed. Avoid adding a destination that is frequently disconnected because destructive operations require all configured locations to be accessible.

Start the backend with `npm run dev`. Start Studio independently with `npm run dev` in its repository. Sign in as Owner and open Settings → Backup & Recovery or System Health → Manage backups.

- **Create backup** remains unavailable until writer coordination is implemented. Stop all writers before step 3. The API cannot stream progress while stopped. Check phase output in the terminal. Restart the backend and refresh. The size, successful capture date, collection and PDF counts, and verification receipt appear on the page.
- **Verify** uses the shield icon. It authenticates and extracts the archive in private scratch, checks the source database name, capture time, manifest, compressed dump digest and every PDF checksum. It never loads the archive into the active database. The result and up to 20 recent verification events are retained in an adjacent private receipt. Expand a row to review them. A failed check can mean a wrong key, insufficient scratch space or damaged content. Resolve the cause and verify again. Only an isolated restore establishes that the database can be restored and compared.
- **Download** streams a verified encrypted archive through the signed-in Owner session. Keep the original filename when moving copies. Protect downloads and store the escrowed key separately.
- **Delete** uses the trash icon on the exact copy. Review its ID, filename, destination, size, date and status. Enter the current Owner password, check the confirmation box and choose Delete permanently. The server checks retention again and re-verifies the target and required remaining copies under lock. Duplicate bytes count once toward the minimum. The Owner can override count protection for a single deletion after checking the dedicated override acknowledgement. Deleting the final verified copy also requires acknowledgement that no recovery copy will remain. Age retention still applies until changed in Schedule and retention. The other copies stay intact. Expand a row for the reason a button is disabled. Failed, incomplete, unrecognized or changed files require review and successful verification before deletion. Never delete a source document to free backup space.
- **Schedule and retention** saves a manual, daily or weekly preference in the primary folder. There is no active scheduler, next run or automatic pruning. Minimum count, retention days and last-backup protection are saved through the authenticated backend. Changes apply without restarting. Automatic deletion remains disabled.
- **Recovery** follows step 5. Use a separate authorized plan for live recovery. For a downloaded archive, place it in an owner-only private directory first. Keep the original archive and escrowed key.

### Storage and failure handling

Studio only lists flat, engine-named archives and recognized partial files. A SHA-256 digest in a private receipt is associated with file identity, byte length and modification time. Earlier archives without individual receipts appear unverified until checked. Missing archives with receipts appear as missing. A manually deleted old archive with no remaining receipt or status entry cannot be reconstructed from the filesystem. Keep the reserved `status.json`, `.backup.lock`, `.studio-plan.json` and adjacent `.shreebackup.json` files private. Deleted archives leave a small receipt to distinguish intentional removal from loss. Storage totals count archive bytes, including recognized partial files, and exclude receipts, source PDFs and unrelated files. Actual space reclaimed depends on filesystem snapshots and shared blocks.

When management is enabled, System Health derives totals and the latest verified reference from the same inventory. A failed capture after the last success, a verification issue, insufficient verified copies or a backup older than 26 hours can degrade health. The age threshold is independent of the inactive schedule preference. The status-only integration remains available by setting just SHREE_BACKUP_STATUS_FILE. It cannot perform management actions. Management grants the backend read access to the key and write access to the private backup locations. No key material or source URI is sent to the browser.

A crash or locked destination can leave an outstanding lock or partial file. Check the operator output, affected folder, System Health and Activity Log before retrying. Never clear locks while a worker may be active. Filesystem removal and MongoDB audit updates are separate operations. A lost response or failure after unlink requires refreshing inventory and checking the audit record before retrying.

### Scheduling and production

For local development, keep manual capture until an approved maintenance window can stop and drain every writer. A future local scheduler must enforce that same procedure, check the terminal result, restart safely and report failures. A stored time preference provides no consistency guarantee.

For Render, rehearse against isolated staging first. The [Render persistent disk documentation](https://render.com/docs/disks) explains the service attachment and access limits. A separate job cannot read the web service's attached archive disk. Plan coordinated capture with access to the authoritative documents and a quiescent database. Require approved off-host encrypted storage, separate key custody, restore drills, an agreed retention policy and a tested recovery window. Confirm Cloudinary asset recovery independently. A local archive on the application disk alone cannot cover loss of that disk.
