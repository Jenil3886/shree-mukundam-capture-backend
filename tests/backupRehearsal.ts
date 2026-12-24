import { backupStatus } from '../server/systemHealth.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  rename,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { MongoClient, type Db } from 'mongodb';
import { createApp } from '../server/app.js';
import { isLoopbackMongoUri } from '../server/environment.js';
import {
  privateLocalStorage,
  type QuotationRuntime,
} from '../server/quotationArtifacts.js';
import { checksum } from '../server/quotationContent.js';

const execute = promisify(execFile);

export async function rehearseBackup(
  t: TestContext,
  fixture: {
    db: Db;
    temp: string;
    password: string;
    restart(whileOffline: () => Promise<void>): Promise<void>;
  },
  quote: { id: string; hash: string },
  restoreUri: string,
) {
  const sourceUri = process.env.IAM_TEST_MONGODB_URI!;
  assert.ok(isLoopbackMongoUri(sourceUri));
  assert.ok(isLoopbackMongoUri(restoreUri));
  assert.notEqual(new URL(sourceUri).port, new URL(restoreUri).port);
  assert.match(fixture.db.databaseName, /^crew_test_[a-f0-9]{32}$/);
  const start = performance.now();
  const folder = await mkdtemp(join(tmpdir(), 'shree-restore-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const destination = join(folder, 'backup');
  const scratch = join(folder, 'scratch');
  const documents = join(folder, 'restored-documents');
  const key = join(folder, 'backup-key');
  const uri = join(folder, 'source-uri');
  const name = 'shree_restore_' + randomUUID().replaceAll('-', '');
  await mkdir(destination, { mode: 0o700 });
  await mkdir(scratch, { mode: 0o700 });
  await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 });
  await writeFile(uri, sourceUri, { mode: 0o600 });
  const env = {
    PATH: process.env.PATH,
    SHREE_BACKUP_KEY_FILE: key,
    SHREE_BACKUP_SCRATCH: scratch,
    SHREE_BACKUP_DESTINATION: destination,
    SHREE_BACKUP_DOCUMENTS: fixture.temp,
    SHREE_BACKUP_MONGO_URI_FILE: uri,
    SHREE_BACKUP_MONGO_DB: fixture.db.databaseName,
    SHREE_BACKUP_WRITERS_STOPPED: 'yes',
    SHREE_RESTORE_MONGO_URI: restoreUri,
    SHREE_RESTORE_MONGO_DB: name,
    SHREE_RESTORE_OUTPUT: documents,
  };
  const run = async (operation: string, overrides = {}) => {
    try {
      const { stdout } = await execute(
        process.execPath,
        ['scripts/backup.mjs', operation],
        {
          env: { ...env, ...overrides },
          timeout: 90_000,
        },
      );
      return JSON.parse(stdout);
    } catch (error) {
      if (error && typeof error === 'object' && 'stderr' in error)
        throw new Error(String(error.stderr), { cause: error });
      throw error;
    }
  };
  let backup;
  await fixture.restart(async () => {
    await mkdir(join(destination, '.backup.lock'));
    await assert.rejects(run('backup'), /"phase":"lock"/);
    await rm(join(destination, '.backup.lock'), { recursive: true });
    backup = await run('backup');
  });
  assert.ok(backup && backup.verifiedQuotes >= 2);
  const backupMs = Math.round(performance.now() - start);
  const archive = join(destination, backup.archive);
  const published = JSON.parse(
    await readFile(join(destination, 'status.json'), 'utf8'),
  );
  assert.ok(published.lastSuccess && !published.lastFailure);
  const report = join(destination, 'status.json');
  assert.equal((await backupStatus(report)).status, 'operational');
  const verified = await run('verify', { SHREE_RESTORE_ARCHIVE: archive });
  assert.equal(verified.archiveSha256, backup.archiveSha256);
  await assert.rejects(
    run('backup', { SHREE_BACKUP_WRITERS_STOPPED: 'no' }),
    /Quiesce/,
  );
  assert.equal((await backupStatus(report)).status, 'degraded');
  const encrypted = await readFile(archive);
  const tampered = join(folder, 'wrong-tag.shreebackup');
  encrypted[encrypted.length - 1] ^= 1;
  await writeFile(tampered, encrypted, { mode: 0o600 });
  await assert.rejects(
    run('restore-rehearsal', { SHREE_RESTORE_ARCHIVE: tampered }),
    /"phase":"restore_verify_archive"/,
  );
  await assert.rejects(run('verify', { SHREE_RESTORE_ARCHIVE: tampered }));
  const restoreStarted = performance.now();
  const restored = await run('restore-rehearsal', {
    SHREE_RESTORE_ARCHIVE: archive,
  });
  await rename(archive, archive + '.moved');
  assert.equal((await backupStatus(report)).status, 'unavailable');
  await rename(archive + '.moved', archive);
  const restoreMs = Math.round(performance.now() - restoreStarted);
  assert.equal(restored.collections, backup.collections);
  assert.equal(restored.verifiedQuotes, backup.verifiedQuotes);

  const mongo = new MongoClient(restoreUri);
  const db = mongo.db(name);
  t.after(() => mongo.close());
  assert.equal(await db.collection('workspaceSessions').countDocuments(), 0);
  // The CLI compares every restored BSON record before the application starts.
  // Re-open the original PDF through the protected route with the restored Owner.
  const http = createServer();
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  let renders = 0;
  const runtime: QuotationRuntime = {
    origin,
    storage: privateLocalStorage(documents),
    renderer: {
      version: 'rehearsal-read-only',
      async render() {
        renders++;
        throw new Error('Recovered PDFs must come from the archive.');
      },
    },
  };
  const app = await createApp({
    db,
    quotationRuntime: runtime,
    auth: { origin, studioOrigin: origin, secure: false, sameSite: 'lax' },
    workspaceAccess: { adminEmails: new Set() },
  });
  http.on('request', app);
  t.after(() => {
    app.emit('shutdown');
    http.closeAllConnections();
    http.close();
  });
  const pdf = origin + '/api/workspace/quotations/' + quote.id + '/1/pdf';
  assert.equal((await fetch(pdf)).status, 401);
  const login = await fetch(origin + '/api/workspace/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'owner@example.test',
      password: fixture.password,
    }),
  });
  assert.equal(login.status, 200);
  assert.equal((await login.json()).role, 'owner');
  const response = await fetch(pdf, {
    headers: { Cookie: login.headers.get('set-cookie')!.split(';')[0] },
  });
  assert.equal(response.status, 200);
  assert.equal(checksum(Buffer.from(await response.arrayBuffer())), quote.hash);
  assert.equal(renders, 0);
  await assert.rejects(
    run('restore-rehearsal', { SHREE_RESTORE_ARCHIVE: archive }),
    /"phase":"restore_target"/,
  );
  t.diagnostic(
    JSON.stringify({
      backupMs,
      restoreMs,
      historicalDownload: true,
      tamperingRejected: true,
      overlapRejected: true,
      ...restored,
    }),
  );
}
