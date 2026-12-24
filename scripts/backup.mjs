/* global AbortSignal, Buffer, console, process */
// Offline operator tool. Run with Node 24 and MongoDB Database Tools on PATH.
import { spawn } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import {
  dirname,
  basename,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BSON, MongoClient } from 'mongodb';
import backendPackage from '../package.json' with { type: 'json' };

const header = Buffer.from('SHREEBK1');
const ignored = [
  'workspaceSessions',
  'workspaceAccessLinks',
  'studioLoginLimits',
  'quoteVerification',
];
const pdfName = /^[a-f0-9]{64}\.pdf$/;
const dbName = /^[a-zA-Z0-9_-]{1,63}$/;
const env = process.env;
const startedAt = new Date().toISOString();
const operationId = randomUUID();
let phase = 'configuration';
function progress(step) {
  phase = step;
  if (import.meta.main)
    console.error(
      JSON.stringify({ event: 'backup.progress', phase, operationId }),
    );
}

class OperatorError extends Error {}

function safeError(message) {
  return new OperatorError(message);
}

function envPath(name) {
  const path = env[name];
  if (!path || !isAbsolute(path))
    throw safeError(name + ' requires an absolute path.');
  return path;
}

function overlaps(a, b) {
  const within = (parent, child) => {
    const path = relative(parent, child);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  };
  return within(a, b) || within(b, a);
}

async function restrictedFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || (info.mode & 0o077) !== 0)
    throw safeError(
      'Credential files must be regular files readable only by the operator.',
    );
  return (await readFile(path, 'utf8')).trim();
}

function tool(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { PATH: env.PATH, LANG: 'C', TZ: 'UTC', COPYFILE_DISABLE: '1' },
      stdio: 'ignore',
      signal: AbortSignal.timeout(3_600_000),
    });
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(safeError(command + ' exited unsuccessfully.')),
    );
  });
}

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function records(db) {
  const collections = (
    await db
      .listCollections({ type: 'collection' }, { nameOnly: true })
      .toArray()
  )
    .map(({ name }) => name)
    .filter((name) => !ignored.includes(name) && !name.startsWith('system.'))
    .sort();
  const results = [];
  for (const name of collections) {
    const hash = createHash('sha256');
    let count = 0;
    const cursor = db
      .collection(name)
      .find({}, { sort: { _id: 1 }, promoteValues: false });
    for await (const document of cursor) {
      hash.update(BSON.serialize(document));
      count++;
    }
    results.push({ name, count, sha256: hash.digest('hex') });
  }
  return results;
}

async function artifacts(directory, destination) {
  const files = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!pdfName.test(name)) continue;
    const source = join(directory, name);
    const info = await lstat(source);
    if (!info.isFile())
      throw safeError('An archived PDF is not a regular file.');
    const path = destination ? join(destination, name) : source;
    if (destination) await copyFile(source, path);
    files.push({ name, bytes: info.size, sha256: await sha256(path) });
  }
  return files;
}

async function verifyReferences(db, files) {
  const byName = new Map(files.map((file) => [file.name, file]));
  const quotes = db.collection('quoteArtifacts').find(
    { state: { $in: ['ready', 'damaged'] } },
    {
      projection: {
        key: 1,
        checksum: 1,
        expectedChecksum: 1,
        byteCount: 1,
        objectVersion: 1,
      },
    },
  );
  let verifiedQuotes = 0;
  for await (const quote of quotes) {
    const file = byName.get(quote.key + '.pdf');
    if (
      !file ||
      !quote.checksum ||
      quote.objectVersion !== quote.key ||
      file.sha256 !== quote.checksum ||
      file.bytes !== quote.byteCount
    )
      throw safeError(
        'An archived quotation failed checksum, size or version verification.',
      );
    verifiedQuotes++;
  }
  const versions = db
    .collection('samplePackageVersions')
    .find({ pdfKey: { $type: 'string' } }, { projection: { pdfKey: 1 } });
  let verifiedPackages = 0;
  for await (const version of versions) {
    if (!byName.has(version.pdfKey + '.pdf'))
      throw safeError('An archived package PDF is missing.');
    verifiedPackages++;
  }
  return { verifiedQuotes, verifiedPackages };
}

async function encrypt(key, input, output) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  await writeFile(output, Buffer.concat([header, iv]), {
    flag: 'wx',
    mode: 0o600,
  });
  await pipeline(
    createReadStream(input),
    cipher,
    createWriteStream(output, { flags: 'a' }),
  );
  const file = await open(output, 'a');
  try {
    await file.write(cipher.getAuthTag());
    await file.sync();
  } finally {
    await file.close();
  }
}

async function decrypt(key, input, output) {
  const file = await open(input, 'r');
  try {
    const { size } = await file.stat();
    const prefix = Buffer.alloc(header.length + 12);
    const tag = Buffer.alloc(16);
    if (size <= prefix.length + tag.length)
      throw safeError('Incomplete backup archive.');
    await file.read(prefix, 0, prefix.length, 0);
    await file.read(tag, 0, tag.length, size - tag.length);
    if (!prefix.subarray(0, header.length).equals(header))
      throw safeError('Unknown backup format.');
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      prefix.subarray(header.length),
    );
    decipher.setAAD(header);
    decipher.setAuthTag(tag);
    await pipeline(
      file.createReadStream({
        autoClose: false,
        start: prefix.length,
        end: size - tag.length - 1,
      }),
      decipher,
      output
        ? createWriteStream(output, { flags: 'wx', mode: 0o600 })
        : new Writable({
            write(_chunk, _encoding, callback) {
              callback();
            },
          }),
    );
  } finally {
    await file.close();
  }
}

async function writeStatus(destination, field, verified) {
  const path = join(destination, 'status.json');
  const pending = join(destination, '.status-' + randomUUID());
  let previous = {};
  try {
    previous = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    /* No prior report. */
  }
  try {
    await writeFile(
      pending,
      JSON.stringify({
        verified: verified ?? previous?.verified,
        lastSuccess: previous?.lastSuccess,
        lastFailure: previous?.lastFailure,
        [field]: new Date().toISOString(),
      }) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

async function backup(key, scratch, destination) {
  if (env.SHREE_BACKUP_WRITERS_STOPPED !== 'yes')
    throw safeError(
      'Quiesce all application and document writers before taking a backup.',
    );
  const sourceName = env.SHREE_BACKUP_MONGO_DB ?? '';
  if (
    !dbName.test(sourceName) ||
    ['admin', 'config', 'local'].includes(sourceName)
  )
    throw safeError('Set the application database name explicitly.');
  const documentDirectory = await realpath(envPath('SHREE_BACKUP_DOCUMENTS'));
  if (
    overlaps(destination, documentDirectory) ||
    overlaps(destination, scratch)
  )
    throw safeError(
      'Backup destination, scratch space and document storage must be separate.',
    );
  const output = join(
    destination,
    `shree-${startedAt.replaceAll(':', '')}-${operationId}.shreebackup`,
  );
  const pending = join(destination, '.' + basename(output) + '.partial');
  let mongo;
  try {
    progress('source');
    const uri = await restrictedFile(envPath('SHREE_BACKUP_MONGO_URI_FILE'));
    mongo = new MongoClient(uri, { serverSelectionTimeoutMS: 5_000 });
    const db = mongo.db(sourceName);
    const before = await records(db);
    if (
      !before.some(({ name, count }) => name === 'workspaceData' && count > 0)
    )
      throw safeError('The source does not contain Studio workspace data.');
    const config = join(scratch, 'mongo.yml');
    await writeFile(config, 'uri: ' + JSON.stringify(uri) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    const stage = join(scratch, 'stage');
    const documents = join(stage, 'documents');
    await mkdir(documents, { recursive: true, mode: 0o700 });
    progress('dump');
    const dump = join(stage, 'database.gz');
    await tool('mongodump', [
      '--config',
      config,
      '--db',
      sourceName,
      '--gzip',
      '--archive=' + dump,
      ...ignored.map((name) => '--excludeCollection=' + name),
    ]);
    progress('verify_source');
    const files = await artifacts(documentDirectory, documents);
    const references = await verifyReferences(db, files);
    if (
      JSON.stringify(before) !== JSON.stringify(await records(db)) ||
      JSON.stringify(files) !==
        JSON.stringify(await artifacts(documentDirectory))
    )
      throw safeError(
        'Source changed during backup. Quiesce its writers and retry.',
      );
    const manifest = {
      format: 1,
      startedAt,
      verifiedAt: new Date().toISOString(),
      database: sourceName,
      collections: before,
      files,
      dumpSha256: await sha256(dump),
      verification: { stableSource: true, ...references },
    };
    await writeFile(
      join(stage, 'manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      { mode: 0o600 },
    );
    const archive = join(scratch, 'bundle.tar');
    progress('archive');
    await tool('tar', [
      '-cf',
      archive,
      '-C',
      stage,
      'manifest.json',
      'database.gz',
      'documents',
    ]);
    await encrypt(key, archive, pending);
    progress('verify_encryption');
    const checked = await inspectBackup(
      pending,
      envPath('SHREE_BACKUP_KEY_FILE'),
      envPath('SHREE_BACKUP_SCRATCH'),
      sourceName,
    );
    await link(pending, output);
    const archiveSha256 = checked.archiveSha256;
    progress('status');
    const { size, mtimeMs } = await lstat(output);
    await recordCheck(
      output,
      {
        archiveSha256,
        documents: files.length,
        collections: before.length,
        created: startedAt,
        database: sourceName,
      },
      'capture',
    );
    await writeStatus(destination, 'lastSuccess', {
      archive: basename(output),
      archiveSha256,
      size,
      mtimeMs,
    });
    return {
      archive: basename(output),
      archiveSha256,
      collections: before.length,
      documents: files.length,
      ...references,
    };
  } finally {
    try {
      await mongo?.close();
    } finally {
      await rm(pending, { force: true });
    }
  }
}

async function restore(key, scratch, input, verifyOnly, expectedDatabase) {
  const name = env.SHREE_RESTORE_MONGO_DB ?? '';
  const uri = env.SHREE_RESTORE_MONGO_URI ?? '';
  if (
    !verifyOnly &&
    (!/^shree_restore_[a-z0-9_]{6,40}$/.test(name) ||
      !/^mongodb:\/\/127\.0\.0\.1:(?!27017(?:[/?]|$))\d{4,5}\/\?directConnection=true$/.test(
        uri,
      ))
  )
    throw safeError(
      'Restore requires a disposable loopback replica set on a non-default port and a new shree_restore_* database.',
    );

  const output = verifyOnly ? undefined : envPath('SHREE_RESTORE_OUTPUT');
  const config = join(scratch, 'restore.yml');
  const archive = join(scratch, 'restore.tar');
  const stage = join(scratch, 'verified');
  const mongo = verifyOnly
    ? undefined
    : new MongoClient(uri, { serverSelectionTimeoutMS: 5_000 });
  try {
    progress('restore_verify_archive');
    await decrypt(key, input, archive);
    await mkdir(stage, { mode: 0o700 });
    // Extract only after successful AEAD verification using the operator's private key.
    await tool('tar', ['-xf', archive, '-C', stage]);
    const dump = join(stage, 'database.gz');
    const manifest = JSON.parse(
      await readFile(join(stage, 'manifest.json'), 'utf8'),
    );
    const documents = join(stage, 'documents');
    const files = await artifacts(documents);
    if (
      manifest.format !== 1 ||
      !dbName.test(manifest.database) ||
      (!verifyOnly && name === manifest.database) ||
      (expectedDatabase && manifest.database !== expectedDatabase) ||
      !manifest.verification?.stableSource ||
      !Array.isArray(manifest.collections) ||
      !manifest.collections.some(
        (row) => row.name === 'workspaceData' && row.count > 0,
      ) ||
      !Number.isFinite(Date.parse(manifest.startedAt)) ||
      manifest.dumpSha256 !== (await sha256(dump)) ||
      JSON.stringify(manifest.files) !== JSON.stringify(files)
    )
      throw safeError('Backup manifest or file checksums did not verify.');
    if (verifyOnly)
      return {
        archiveSha256: await sha256(input),
        documents: files.length,
        collections: manifest.collections.length,
        created: manifest.startedAt,
        database: manifest.database,
      };
    progress('restore_target');
    const db = mongo.db(name);
    const hello = await mongo.db('admin').command({ hello: 1 });
    if (
      !hello.setName ||
      !hello.isWritablePrimary ||
      (await db.listCollections().hasNext())
    )
      throw safeError(
        'The isolated restore destination must be an empty writable replica-set database.',
      );
    await mkdir(output, { mode: 0o700 }); // Refuse every existing output directory.
    await writeFile(config, 'uri: ' + JSON.stringify(uri) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    progress('restore_database');
    await tool('mongorestore', [
      '--config',
      config,
      '--gzip',
      '--archive=' + dump,
      '--stopOnError',
      '--nsInclude=' + manifest.database + '.*',
      '--nsFrom=' + manifest.database + '.*',
      '--nsTo=' + name + '.*',
    ]);
    progress('restore_verify_data');
    if (
      JSON.stringify(manifest.collections) !== JSON.stringify(await records(db))
    )
      throw safeError('Restored records differ from the backup manifest.');
    const references = await verifyReferences(db, files);
    for (const { name: file } of files)
      await copyFile(join(documents, file), join(output, file));
    if (JSON.stringify(files) !== JSON.stringify(await artifacts(output)))
      throw safeError('Restored document checksums do not match.');
    return {
      archiveSha256: await sha256(input),
      created: manifest.startedAt,
      database: manifest.database,
      collections: manifest.collections.length,
      documents: files.length,
      ...references,
    };
  } finally {
    await mongo?.close();
  }
}

// Private, adjacent receipts retain evidence across API restarts. Never store
// document contents, credentials or database URIs here.
export async function recordCheck(path, details, kind) {
  const report = path + '.json';
  let previous;
  try {
    const stat = await lstat(report);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384)
      throw safeError('Unsafe backup receipt.');
    previous = JSON.parse(await readFile(report, 'utf8'));
    if (previous?.format !== 'studio-backup-1')
      throw safeError('Unexpected backup receipt.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const info = await lstat(path);
  const at = new Date().toISOString();
  const history = [{ at, kind }, ...(previous?.history ?? [])].slice(0, 20);
  const pending = report + '.' + randomUUID();
  await writeFile(
    pending,
    JSON.stringify({
      format: 'studio-backup-1',
      ...details,
      history,
      at,
      kind,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ino: info.ino,
    }),
    { flag: 'wx', mode: 0o600 },
  );
  await rename(pending, report);
}

export async function inspectBackup(path, keyPath, scratchRoot, database) {
  const keyText = await restrictedFile(keyPath);
  if (!/^[a-fA-F0-9]{64}$/.test(keyText))
    throw safeError('Invalid backup key.');
  const root = await lstat(scratchRoot);
  if (!root.isDirectory() || root.mode & 0o077)
    throw safeError('Unsafe scratch.');
  const work = await mkdtemp(join(scratchRoot, 'studio-verify-'));
  try {
    return await restore(
      Buffer.from(keyText, 'hex'),
      work,
      path,
      true,
      database,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const operation = process.argv[2];
  process.umask(0o077);
  let scratch, destination, lock;
  const held = [];
  try {
    if (!['backup', 'verify', 'restore-rehearsal'].includes(operation))
      throw safeError(
        'Usage: node scripts/backup.mjs backup | verify | restore-rehearsal',
      );
    const input =
      operation === 'backup'
        ? undefined
        : await realpath(envPath('SHREE_RESTORE_ARCHIVE'));
    {
      destination = input
        ? dirname(input)
        : await realpath(envPath('SHREE_BACKUP_DESTINATION'));
      const info = await lstat(destination);
      if (!info.isDirectory() || info.mode & 0o077)
        throw safeError(
          'Backup destination must be an operator-only directory.',
        );
      phase = 'lock';
      const targets = new Set([destination]);
      for (const name of [
        'SHREE_BACKUP_DESTINATION',
        'SHREE_BACKUP_SECONDARY',
      ]) {
        if (env[name]) targets.add(await realpath(envPath(name)));
      }
      for (const root of [...targets].sort()) {
        const stat = await lstat(root);
        if (!stat.isDirectory() || stat.mode & 0o077)
          throw safeError('Private backup directory required.');
        const path = join(root, '.backup.lock');
        await mkdir(path, { mode: 0o700 });
        held.push(path);
        await writeFile(join(path, 'job'), operation, {
          flag: 'wx',
          mode: 0o600,
        });
      }
      lock = true;
      phase = 'configuration';
    }
    const keyText = await restrictedFile(envPath('SHREE_BACKUP_KEY_FILE'));
    if (!/^[a-fA-F0-9]{64}$/.test(keyText))
      throw safeError('The key file requires 32 random bytes encoded as hex.');
    const key = Buffer.from(keyText, 'hex');
    const scratchRoot = await realpath(envPath('SHREE_BACKUP_SCRATCH'));
    if ((await lstat(scratchRoot)).mode & 0o077)
      throw safeError('Backup scratch must be private to the operator.');
    scratch = await mkdtemp(join(scratchRoot, 'shree-backup-'));
    if (
      operation === 'restore-rehearsal' &&
      overlaps(resolve(envPath('SHREE_RESTORE_OUTPUT')), scratchRoot)
    )
      throw safeError(
        'Rehearsal output must be separate from backup scratch space.',
      );
    const result = await (operation === 'backup'
      ? backup(key, scratch, destination)
      : restore(key, scratch, input, operation === 'verify'));
    if (
      input &&
      /^shree-[0-9TZ.-]+-[a-f0-9-]{36}\.shreebackup$/.test(basename(input))
    ) {
      await recordCheck(input, result, operation);
    }
    delete result.database;
    console.info(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'info',
        event: operation + '.success',
        version: backendPackage.version,
        operationId,
        startedAt,
        ...result,
      }),
    );
  } catch (error) {
    if (lock && operation === 'backup')
      await writeStatus(destination, 'lastFailure').catch(() => {});
    // OperatorError messages are fixed literals. Provider and child output stay private.
    const errorType =
      error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name)
        ? error.name
        : 'UnknownError';
    console.error(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        event:
          (['restore-rehearsal', 'verify'].includes(operation)
            ? operation
            : 'backup') + '.failure',
        version: backendPackage.version,
        operationId,
        startedAt,
        phase,
        errorType,
        ...(error instanceof OperatorError && { reason: error.message }),
      }),
    );
    process.exitCode = 1;
  } finally {
    try {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    } finally {
      for (const path of held.reverse())
        await rm(path, { recursive: true, force: true });
    }
  }
}
