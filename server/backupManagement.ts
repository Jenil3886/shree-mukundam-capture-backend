import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  opendir,
  realpath,
  rename,
  rmdir as rmDir,
  statfs,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Router } from 'express';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { withinLimit } from './authRateLimit.js';
import { checkPassword } from './password.js';
import { serviceLog } from './serviceLog.js';

export interface BackupDestination {
  name: string;
  path: string;
  type: 'Local';
}
export interface BackupConfig {
  locations: BackupDestination[];
  key?: string;
  scratch?: string;
  minimum: number;
  days: number;
}
export function backupConfig(env: NodeJS.ProcessEnv): BackupConfig | undefined {
  const root = env.SHREE_BACKUP_DESTINATION?.trim();
  if (!root) return;
  const paths = [root, env.SHREE_BACKUP_SECONDARY?.trim()].filter(
    (p): p is string => !!p,
  );
  const minimum = Number(env.SHREE_BACKUP_MIN_VERIFIED ?? 1);
  const days = Number(env.SHREE_BACKUP_RETENTION_DAYS ?? 0);
  if (
    !Number.isSafeInteger(minimum) ||
    minimum < 0 ||
    minimum > 100 ||
    !Number.isSafeInteger(days) ||
    days < 0 ||
    days > 36500 ||
    paths.some((p) => !isAbsolute(p) || resolve(p) === '/') ||
    new Set(paths.map((p) => resolve(p))).size !== paths.length
  )
    throw Error('Invalid backup destination or retention policy.');
  return {
    locations: paths.map((path, i) => ({
      path: resolve(path),
      name: i ? 'Secondary storage' : 'Local storage',
      type: 'Local',
    })),
    key: env.SHREE_BACKUP_KEY_FILE,
    scratch: env.SHREE_BACKUP_SCRATCH,
    minimum,
    days,
  };
}
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const archive =
  /^shree-(\d{4}-\d{2}-\d{2}T\d{6}\.\d{3}Z)-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.shreebackup$/;
const date = z.iso.datetime();
const history = z
  .array(
    z.object({
      at: date,
      kind: z.enum([
        'capture',
        'verify',
        'restore-rehearsal',
        'failed',
        'deleted',
      ]),
    }),
  )
  .max(20);
const receipt = z.object({
  format: z.literal('studio-backup-1'),
  at: date,
  kind: z.string(),
  history,
  ino: z.number(),
  mtimeMs: z.number(),
  size: z.number(),
  created: date.optional(),
  database: z.string().optional(),
  collections: z.number().optional(),
  documents: z.number().optional(),
  archiveSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const planSchema = z
  .object({
    frequency: z.enum(['Manual', 'Daily', 'Weekly']),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    day: z.enum(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']),
    location: z.number().int().min(0).max(1),
  })
  .strict();
const defaultPlan = {
  frequency: 'Manual',
  time: '02:00',
  day: 'Sun',
  location: 0,
};
type Item = {
  id: string;
  name: string;
  location: number;
  created: string;
  size: number;
  state: string;
  checked?: string;
  collections?: number;
  documents?: number;
  history: z.infer<typeof history>;
  present: boolean;
  canVerify: boolean;
  canDelete: boolean;
  reason: string;
  requiresOverride?: boolean;
  lastVerified?: boolean;
  digest?: string;
  fingerprint: string;
};
type Evidence = {
  archiveSha256: string;
  created: string;
  database: string;
  collections: number;
  documents: number;
};
type Engine = {
  inspectBackup: (
    path: string,
    key: string,
    scratch: string,
    database: string,
  ) => Promise<Evidence>;
  recordCheck: (
    path: string,
    details: Partial<Evidence>,
    kind: string,
  ) => Promise<void>;
};
const engine = () =>
  import(
    new URL(
      import.meta.url.endsWith('.ts')
        ? '../scripts/backup.mjs'
        : '../../scripts/backup.mjs',
      import.meta.url,
    ).href
  ) as Promise<Engine>;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
async function readSmall(path: string) {
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw Error();
    const bytes = Buffer.alloc(16385);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead > 16384) throw Error();
    return bytes.toString('utf8', 0, bytesRead);
  } finally {
    await file.close();
  }
}
async function readJson(path: string) {
  try {
    return JSON.parse(await readSmall(path));
  } catch {
    return undefined;
  }
}
async function directory(path: string) {
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    !isAbsolute(path) ||
    (await realpath(path)) !== resolve(path) ||
    stat.uid !== process.getuid?.()
  )
    throw Error('Private directory required');
  await access(path, constants.R_OK | constants.W_OK | constants.X_OK);
}
const stamp = (s: {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}) => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join('.');
class Refusal extends Error {}
function refuse(message: string): never {
  throw new Refusal(message);
}
export function backupManagement(
  config: BackupConfig | undefined,
  collections: StudioCollections,
  database: string,
  documents?: string,
) {
  const locations = config?.locations ?? [];
  async function policy() {
    const saved = await collections.backupPolicy.findOne({ _id: 'studio' });
    return (
      saved ?? {
        minimum: config?.minimum ?? 1,
        days: config?.days ?? 0,
        protectLast: true,
      }
    );
  }
  const router = Router();
  const safeRoot = async (root: string) => {
    await directory(root);
    for (const protectedPath of [
      documents,
      config?.key,
      config?.scratch,
      process.cwd(),
    ]) {
      if (!protectedPath) continue;
      const other = resolve(protectedPath);
      if (
        root === other ||
        other.startsWith(root + sep) ||
        root.startsWith(other + sep)
      )
        throw Error();
    }
  };
  async function keysReady() {
    if (!config?.key || !config.scratch || !isAbsolute(config.key))
      return false;
    try {
      await directory(config.scratch);
      const info = await lstat(config.key);
      return (
        info.isFile() &&
        info.nlink === 1 &&
        !(info.mode & 0o077) &&
        (await realpath(config.key)) === config.key
      );
    } catch {
      return false;
    }
  }
  async function scan(location: number, ready: boolean) {
    const dest = locations[location],
      root = dest.path;
    const items: Item[] = [];
    const base = {
      ...dest,
      accessible: false,
      available: undefined as number | undefined,
      job: '',
      lastFailure: undefined as string | undefined,
    };
    try {
      await safeRoot(root);
      const disk = await statfs(root);
      base.available = disk.bavail * disk.bsize;
      const names = new Set<string>();
      const files = new Set<string>();
      for await (const entry of await opendir(root)) {
        if (entry.name === '.backup.lock') {
          base.job = 'Locked';
          const lock = join(root, entry.name);
          if ((await lstat(lock)).isDirectory()) {
            const job = await readSmall(join(lock, 'job')).catch(() => '');
            if (
              [
                'backup',
                'verify',
                'restore-rehearsal',
                'delete',
                'download',
                'plan',
              ].includes(job)
            )
              base.job = job;
          }
        }
        const name = entry.name
          .replace(/\.json$/, '')
          .replace(/^\.(.+)\.partial$/, '$1');
        if (!archive.test(name)) continue;
        if (entry.name === name + '.json' && !entry.isFile()) continue;
        names.add(name);
        files.add(entry.name);
      }
      const status = await readJson(join(root, 'status.json'));
      base.lastFailure = date.safeParse(status?.lastFailure).data;
      if (
        typeof status?.verified?.archive === 'string' &&
        archive.test(status.verified.archive)
      )
        names.add(status.verified.archive);
      for (const name of names) {
        const path = join(root, name);
        const match = archive.exec(name)!;
        const created = match[1].replace(/T(\d\d)(\d\d)(\d\d)/, 'T$1:$2:$3');
        if (!Number.isFinite(Date.parse(created))) continue;
        const rec = receipt.safeParse(await readJson(path + '.json')).data;
        const partial = !files.has(name) && files.has('.' + name + '.partial');
        if (!files.has(name) && !partial && rec?.kind === 'deleted') continue;
        const row: Item = {
          id: match[2],
          name,
          created,
          location,
          size: 0,
          state: 'Missing',
          history: rec?.history ?? [],
          present: false,
          canVerify: false,
          canDelete: false,
          reason: 'Verify this archive first.',
          fingerprint: '',
        };
        items.push(row);
        if (!files.has(name) && !partial) continue;
        const actual = partial ? join(root, '.' + name + '.partial') : path;
        const stat = await lstat(actual);
        if (!stat.isFile() || stat.nlink !== 1) {
          row.state = 'Blocked';
          continue;
        }
        row.size = stat.size;
        if (partial || stat.size <= 36) {
          row.state = 'Incomplete';
          continue;
        }
        const file = await open(path, flags);
        try {
          const prefix = Buffer.alloc(8);
          await file.read(prefix);
          if (prefix.toString() !== 'SHREEBK1') {
            row.state = 'Corrupted';
            continue;
          }
        } finally {
          await file.close();
        }
        row.fingerprint = stamp(stat);
        row.present = true;
        row.canVerify = ready;
        row.state = 'Unverified';
        if (rec) {
          row.checked = rec.at;
          if (
            rec.ino === stat.ino &&
            rec.size === stat.size &&
            rec.mtimeMs === stat.mtimeMs
          ) {
            if (rec.kind === 'failed') row.state = 'Failed';
            else if (
              rec.archiveSha256 &&
              rec.database === database &&
              rec.created === created &&
              ['verify', 'capture', 'restore-rehearsal'].includes(rec.kind)
            ) {
              row.state = 'Verified';
              row.digest = rec.archiveSha256;
              row.collections = rec.collections;
              row.documents = rec.documents;
            }
          } else if (rec.kind !== 'deleted') row.state = 'Changed';
        }
      }
      return { ...base, accessible: true, items };
    } catch {
      return { ...base, items: [] as Item[] };
    }
  }
  async function inventory() {
    const { minimum, days, protectLast } = await policy();
    const ready = await keysReady();
    const scans = await Promise.all(locations.map((_, i) => scan(i, ready)));
    const items = scans
      .flatMap((s) => s.items)
      .sort((a, b) => b.created.localeCompare(a.created));
    const busy = scans.find((s) => s.job)?.job;
    const available = items.filter((i) => i.present);
    const verified = items.filter((i) => i.state === 'Verified');
    const success = verified[0]?.created;
    const failure = scans
      .map((s) => s.lastFailure)
      .filter(Boolean)
      .sort()
      .at(-1);
    const inaccessible = scans.some((s) => !s.accessible);
    for (const item of verified) {
      const remaining = verified.filter((i) => i !== item);
      item.lastVerified = remaining.length === 0;
      item.requiresOverride =
        new Set(remaining.map((i) => i.digest)).size < minimum ||
        (protectLast && item.lastVerified);
      item.reason = !ready
        ? 'Verification key or scratch unavailable.'
        : inaccessible
          ? 'Check all destinations first.'
          : busy
            ? 'An operation is active.'
            : Date.now() - Date.parse(item.created) < days * 86400000
              ? 'Protected by retention period.'
              : '';
      item.canDelete = !item.reason;
    }
    const status = !locations.length
      ? 'not-configured'
      : !success
        ? failure ||
          inaccessible ||
          items.some((i) =>
            ['Missing', 'Failed', 'Corrupted', 'Changed'].includes(i.state),
          )
          ? 'unavailable'
          : 'unverified'
        : inaccessible ||
            !ready ||
            items.length !== verified.length ||
            new Set(verified.map((i) => i.digest)).size < minimum ||
            Date.now() - Date.parse(success) > 93600000 ||
            (failure && failure >= success)
          ? 'degraded'
          : 'operational';
    const summary = {
      status,
      lastSuccess: success,
      lastFailure: failure,
      count: available.length,
      bytes: items.reduce((a, i) => a + i.size, 0),
      verified: verified.length,
      issues: items.length - verified.length,
      latestCheck: items
        .map((i) => i.checked)
        .filter(Boolean)
        .sort()
        .at(-1),
      checkedAt: new Date().toISOString(),
    };
    const destinations = scans.map(({ items, ...dest }) => ({
      ...dest,
      count: items.filter((i) => i.present).length,
      bytes: items.reduce((n, i) => n + i.size, 0),
      latest: items
        .filter((i) => i.state === 'Verified')
        .map((i) => i.created)
        .sort()
        .at(-1),
    }));
    return {
      items,
      summary,
      destinations,
      ready,
      busy,
      minimum,
      days,
      protectLast,
    };
  }
  // Bind confirmations to one location and one observed file identity.
  const token = (item: Item) =>
    hash(
      [locations[item.location].path, item.name, item.fingerprint].join('|'),
    );
  async function overview() {
    const data = await inventory();
    const plan = data.destinations[0]?.accessible
      ? planSchema.safeParse(
          await readJson(join(locations[0].path, '.studio-plan.json')),
        ).data
      : undefined;
    return {
      ...data,
      plan: plan ?? defaultPlan,
      items: data.items.map((item) => {
        const { digest, fingerprint, ...safe } = item;
        void digest;
        void fingerprint;
        return { ...safe, token: token(item) };
      }),
    };
  }
  async function locked(job: string, fn: () => Promise<void>) {
    const held: string[] = [];
    try {
      for (const { path } of locations) {
        await safeRoot(path);
        const lock = join(path, '.backup.lock');
        await mkdir(lock, { mode: 0o700 }).catch(() =>
          refuse('Backup storage is locked or unavailable.'),
        );
        held.push(lock);
        await writeFile(join(lock, 'job'), job, { mode: 0o600, flag: 'wx' });
      }
      await fn();
    } finally {
      for (const path of held.reverse()) {
        await unlink(join(path, 'job')).catch(() => {});
        await rmDir(path);
      }
    }
  }
  async function current(row: Item) {
    const root = locations[row.location].path;
    await safeRoot(root);
    const path = join(root, row.name);
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || stamp(info) !== row.fingerprint)
      refuse('Archive changed. Refresh and review it again.');
    return path;
  }
  async function updateReference(location: number) {
    const root = locations[location].path;
    const result = await scan(location, true);
    if (!result.accessible) throw Error();
    const latest = result.items
      .filter((row) => row.state === 'Verified')
      .sort((a, b) => b.created.localeCompare(a.created))[0];
    const file = join(root, 'status.json');
    const previous = await readJson(file);
    if (
      previous &&
      !previous.lastSuccess &&
      !previous.lastFailure &&
      !previous.managed
    )
      throw Error();
    const info = latest ? await lstat(await current(latest)) : undefined;
    const next = {
      managed: true,
      lastFailure: result.lastFailure,
      lastSuccess: latest?.created,
      verified: latest && {
        archive: latest.name,
        archiveSha256: latest.digest,
        size: latest.size,
        mtimeMs: info?.mtimeMs,
      },
    };
    const pending = file + '.' + randomUUID();
    await writeFile(pending, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    await rename(pending, file);
  }
  async function verify(row: Item) {
    if (!row.canVerify || !config?.key || !config.scratch)
      refuse('Verification is unavailable.');
    const path = await current(row);
    const tool = await engine();
    let result: Evidence;
    try {
      result = await tool.inspectBackup(
        path,
        config.key,
        config.scratch,
        database,
      );
      if (result.created !== row.created) throw Error();
    } catch {
      await current(row);
      await tool.recordCheck(path, {}, 'failed');
      await updateReference(row.location);
      refuse(
        'Verification failed. Check the key, archive integrity and available scratch space.',
      );
    }
    await current(row);
    await tool.recordCheck(path, result, 'verify');
    return result;
  }
  router.get('/', async (_req, res) => {
    res.json(await overview());
  });
  router.post('/policy', async (req, res) => {
    const parsed = z
      .object({
        minimum: z.number().int().min(0).max(100),
        days: z.number().int().min(0).max(36500),
        protectLast: z.boolean(),
        password: z.string().min(1).max(256),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.sendStatus(400);
      return;
    }
    const actor = String(res.locals.workspaceActor.email);
    try {
      if (!(await withinLimit(collections.limits, 'reauth:' + actor, 15)))
        refuse('Too many attempts. Try again later.');
      const owner = await collections.users.findOne({
        _id: actor,
        role: 'owner',
        revision: res.locals.accountRevision,
      });
      if (
        !owner ||
        !(await checkPassword(owner.passwordHash, parsed.data.password))
      )
        refuse('Check your current password.');
      await locked('plan', async () => {
        const { minimum, days, protectLast } = parsed.data;
        await collections.backupPolicy.updateOne(
          { _id: 'studio' },
          {
            $set: {
              minimum,
              days,
              protectLast,
              updatedAt: new Date(),
              updatedBy: actor,
            },
          },
          { upsert: true },
        );
        await collections.workspaceAudit.insertOne({
          actor,
          action: 'backup.policy',
          target: JSON.stringify({ minimum, days, protectLast }),
          timestamp: new Date(),
          result: 'success',
          category: 'security',
        });
      });
      res.json(await overview());
    } catch (error) {
      await collections.workspaceAudit
        .insertOne({
          actor,
          action: 'backup.policy',
          timestamp: new Date(),
          result: 'failure',
          category: 'security',
        })
        .catch(() => {});
      res
        .status(409)
        .json({
          message:
            error instanceof Refusal
              ? error.message
              : 'Could not save backup protection settings.',
        });
    }
  });
  router.post('/plan', async (req, res) => {
    const parsed = planSchema.safeParse(req.body);
    if (!parsed.success || !locations[parsed.data.location]) {
      res.sendStatus(400);
      return;
    }
    try {
      await locked('plan', async () => {
        const root = locations[0].path;
        const file = join(root, '.studio-plan.json');
        const pending = file + '.' + randomUUID();
        await writeFile(pending, JSON.stringify(parsed.data), {
          mode: 0o600,
          flag: 'wx',
        });
        await rename(pending, file);
      });
      res.json(await overview());
    } catch {
      res.status(409).json({
        message: 'Could not save the plan. Check the destination and job lock.',
      });
    }
  });
  router.all('/:token/:action', async (req, res) => {
    const { action, token: id } = req.params;
    if (
      !/^[a-f0-9]{64}$/.test(id) ||
      !(
        (req.method === 'GET' && action === 'download') ||
        (req.method === 'POST' && ['verify', 'delete'].includes(action))
      )
    ) {
      res.sendStatus(404);
      return;
    }
    const actor = String(res.locals.workspaceActor.email);
    let removed = false;
    let confirmedAt = 0;
    const audit = async (
      label: string,
      result: 'success' | 'failure',
      target: string,
    ) => {
      await collections.workspaceAudit.insertOne({
        category: 'security',
        actor,
        target,
        action: 'backup.' + label,
        result,
        timestamp: new Date(),
      });
    };
    let target = id.slice(0, 12);
    try {
      const data = await inventory();
      const row = data.items.find((i) => i.present && token(i) === id);
      if (!row) refuse('Archive unavailable or changed. Refresh the list.');
      target = locations[row.location].name + ' · ' + row.id;
      if (action === 'delete') {
        if (!row.canDelete) refuse(row.reason);
        if (
          req.body?.confirm !== row.id ||
          typeof req.body?.password !== 'string' ||
          Buffer.byteLength(req.body.password) > 256
        )
          refuse('Confirm the backup ID and current password.');
        if (!(await withinLimit(collections.limits, 'reauth:' + actor, 15)))
          refuse('Too many attempts. Try again later.');
        const user = await collections.users.findOne({
          _id: actor,
          role: 'owner',
        });
        if (
          !user ||
          !(await checkPassword(user.passwordHash, req.body.password))
        )
          refuse('Check your current password.');
        confirmedAt = Date.now();
      }
      await locked(action, async () => {
        const path = await current(row);
        if (action === 'download') {
          if (row.state !== 'Verified')
            refuse('Verify the backup before downloading.');
          const file = await open(path, flags);
          try {
            if (stamp(await file.stat()) !== row.fingerprint)
              refuse('Archive changed.');
            await audit('download-start', 'success', target);
            res
              .attachment(row.name)
              .type('application/octet-stream')
              .set('Content-Length', String(row.size));
            await pipeline(file.createReadStream(), res);
          } finally {
            await file.close();
          }
        } else if (action === 'verify') {
          await verify(row);
          await updateReference(row.location);
        } else {
          const fresh = await inventory();
          const live = fresh.items.find((i) => token(i) === id);
          if (
            !live ||
            live.state !== 'Verified' ||
            fresh.destinations.some((d) => !d.accessible)
          )
            refuse('Refresh and review backup status.');
          const evidence = await verify(live);
          const copies = new Set<string>();
          const survivors: Item[] = [];
          for (const other of fresh.items) {
            if (other === live || other.state !== 'Verified') continue;
            const result = await verify(other);
            copies.add(result.archiveSha256);
            survivors.push(other);
            if (copies.size >= fresh.minimum) break;
          }
          const { minimum, days, protectLast } = fresh;
          const last =
            fresh.items.filter((i) => i !== live && i.state === 'Verified')
              .length === 0;
          if (last && req.body?.confirmLast !== true)
            refuse('Confirm that this is your last verified backup.');
          if (
            (copies.size < minimum || (protectLast && last)) &&
            req.body?.overrideProtection !== true
          )
            refuse('Minimum verified backups protected.');
          if (Date.now() - Date.parse(live.created) < days * 86400000)
            refuse('Retention period has not elapsed.');
          const session = await collections.workspaceSessions.findOne({
            _id: res.locals.currentSessionId,
            email: actor,
            accountRevision: res.locals.accountRevision,
            replacedAt: { $exists: false },
            expiresAt: { $gt: new Date() },
          });
          const owner = await collections.users.findOne({
            _id: actor,
            role: 'owner',
            revision: res.locals.accountRevision,
            status: { $nin: ['suspended', 'deactivated'] },
          });
          if (!owner || !session || Date.now() - confirmedAt > 300000)
            refuse('Sign in again before deleting this backup.');
          if (req.body?.overrideProtection === true)
            await audit('delete-override', 'success', target);
          await audit('delete-start', 'success', target);
          for (const survivor of survivors) await current(survivor);
          await current(live);
          const tool = await engine();
          await tool.recordCheck(path, {}, 'deleted');
          try {
            await current(live);
            await unlink(path);
            removed = true;
          } catch (error) {
            await current(live);
            await tool.recordCheck(path, evidence, 'verify');
            throw error;
          }
          await updateReference(row.location);
        }
        await audit(action, 'success', target);
      });
      if (action !== 'download') res.json(await overview());
    } catch (error) {
      serviceLog('warn', 'backup.management.failure', { action, removed });
      await audit(action, 'failure', target).catch(() => {});
      if (!res.headersSent)
        res.status(409).json({
          message: removed
            ? 'Archive deleted. Recheck the inventory and audit log.'
            : error instanceof Refusal
              ? error.message
              : 'Backup operation failed. Refresh and check storage.',
        });
    }
  });
  return { router, summary: async () => (await inventory()).summary };
}
