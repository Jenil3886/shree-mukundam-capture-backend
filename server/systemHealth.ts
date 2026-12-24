import { constants } from 'node:fs';
import { access, open, statfs, opendir, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Db } from 'mongodb';
import { environmentMode } from './environment.js';
import { applicationVersion, errorDetails, serviceLog } from './serviceLog.js';

type Status =
  'operational' | 'degraded' | 'unavailable' | 'not-configured' | 'unverified';
type Service = { status: Status; checkedAt?: string };

function cached<T>(check: () => Promise<T>, ttl: number) {
  let entry: Promise<T> | undefined;
  let expiresAt = 0;
  return () => {
    if (!entry || Date.now() >= expiresAt) {
      expiresAt = Infinity;
      entry = check().finally(() => {
        expiresAt = Date.now() + ttl;
      });
    }
    return entry;
  };
}

function timestamp(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  )
    return;
  const time = Date.parse(value);
  if (time <= Date.now() && new Date(time).toISOString() === value)
    return value;
}

export async function backupStatus(path?: string) {
  const checkedAt = new Date().toISOString();
  if (!path) return { status: 'not-configured' as const, checkedAt };
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (info.size > 2048 || !info.isFile())
        return { status: 'unverified' as const, checkedAt };
      const buffer = Buffer.alloc(2049);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead > 2048) return { status: 'unverified' as const, checkedAt };
      const record = JSON.parse(buffer.toString('utf8', 0, bytesRead));
      const verified = record?.verified;
      let lastSuccess;
      if (
        typeof verified?.archive === 'string' &&
        /^shree-[0-9T.Z-]+-[a-f0-9-]{36}\.shreebackup$/.test(
          verified.archive,
        ) &&
        /^[a-f0-9]{64}$/.test(verified.archiveSha256)
      ) {
        const archive = await lstat(
          join(dirname(path), verified.archive),
        ).catch(() => undefined);
        if (
          archive?.isFile() &&
          archive.size > 36 &&
          archive.size === verified.size &&
          archive.mtimeMs === verified.mtimeMs
        )
          lastSuccess = timestamp(record.lastSuccess);
      }
      const lastFailure = timestamp(record?.lastFailure);
      const stale =
        lastSuccess && Date.now() - Date.parse(lastSuccess) > 26 * 3_600_000;
      const status: Status =
        lastFailure && (!lastSuccess || lastFailure >= lastSuccess)
          ? lastSuccess
            ? 'degraded'
            : 'unavailable'
          : stale
            ? 'degraded'
            : lastSuccess
              ? 'operational'
              : verified
                ? 'unavailable'
                : 'unverified';
      return { status, checkedAt, lastSuccess, lastFailure };
    } finally {
      await file.close();
    }
  } catch {
    return { status: 'unverified' as const, checkedAt };
  }
}

export async function measureArchive(directory: string) {
  let count = 0,
    bytes = 0,
    entries = 0;
  const deadline = Date.now() + 500;
  try {
    for await (const entry of await opendir(directory)) {
      if (++entries > 2000 || Date.now() > deadline) return;
      if (!/^[a-f0-9]{64}\.pdf$/.test(entry.name)) continue;
      const file = await lstat(join(directory, entry.name));
      if (!file.isFile()) continue;
      count++;
      bytes += file.size;
    }
    return { count, bytes, checkedAt: new Date().toISOString() };
  } catch {
    return;
  }
}

export function storageLevel(
  percent: number,
  warning: number,
  critical: number,
) {
  return percent >= critical
    ? 'critical'
    : percent >= warning
      ? 'warning'
      : 'normal';
}

export function systemHealth(
  db: Db,
  options: {
    warning?: number;
    critical?: number;
    email: boolean;
    emailProvider?: string;
    checks?: Partial<Record<'email' | 'cloudinary', () => Promise<unknown>>>;
    cloudinary: boolean;
    renderer: boolean;
    documentDirectory?: string;
    backupStatusFile?: string;
    backupSummary?: () => Promise<{ status: string }>;
  },
) {
  const observed = new Map<'email' | 'cloudinary' | 'renderer', Service>();
  let databaseStatus: Status | undefined;
  const database = cached(async (): Promise<Service> => {
    let status: Status = 'operational';
    try {
      await db.command(
        { ping: 1 },
        { timeoutMS: 2_000, signal: AbortSignal.timeout(2_000) },
      );
      if (databaseStatus === 'unavailable')
        serviceLog('info', 'mongo.readiness.restored', {});
    } catch (error) {
      status = 'unavailable';
      if (databaseStatus !== status)
        serviceLog('warn', 'mongo.readiness.lost', errorDetails(error));
    }
    databaseStatus = status;
    return { status, checkedAt: new Date().toISOString() };
  }, 0);

  const warning = options.warning ?? 80,
    critical = options.critical ?? 95;
  const archive = cached(
    () => measureArchive(options.documentDirectory!),
    300_000,
  );
  let diskStatus: string | undefined;
  const documentStorage = cached(async () => {
    const checkedAt = new Date().toISOString();
    const directory = options.documentDirectory;
    if (!directory) return { status: 'not-configured' as const, checkedAt };
    try {
      await access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
      const disk = await statfs(directory);
      const totalBytes = disk.blocks * disk.bsize;
      const usedBytes = (disk.blocks - disk.bfree) * disk.bsize;
      const availableBytes = disk.bavail * disk.bsize;
      if (
        ![totalBytes, usedBytes, availableBytes].every(Number.isSafeInteger) ||
        totalBytes <= 0
      )
        return { status: 'unverified' as const, checkedAt };
      const level = storageLevel(
        (usedBytes / totalBytes) * 100,
        warning,
        critical,
      );
      const status: Status =
        availableBytes <= 0
          ? 'unavailable'
          : level !== 'normal'
            ? 'degraded'
            : 'operational';
      if (diskStatus !== (status === 'unavailable' ? status : level))
        serviceLog(
          status === 'operational' ? 'info' : 'warn',
          'documents.storage',
          {
            status,
            storageLevel: level,
            totalBytes,
            usedBytes,
            availableBytes,
          },
        );
      diskStatus = status === 'unavailable' ? status : level;
      return {
        status,
        checkedAt,
        totalBytes,
        usedBytes,
        availableBytes,
        level,
        warning,
        critical,
        archive: await archive(),
      };
    } catch (error) {
      if (diskStatus !== 'unavailable')
        serviceLog('warn', 'documents.storage.failure', errorDetails(error));
      diskStatus = 'unavailable';
      return { status: 'unavailable' as const, checkedAt };
    }
  }, 60_000);
  const cooldown = new Map<string, number>();

  function service(name: 'email' | 'cloudinary' | 'renderer'): Service {
    if (!options[name]) return { status: 'not-configured' };
    const latest = observed.get(name);
    if (
      latest?.checkedAt &&
      Date.now() - Date.parse(latest.checkedAt) > 86_400_000 &&
      name !== 'renderer'
    )
      return { ...latest, status: 'unverified' };
    return latest ?? { status: 'unverified' };
  }

  return {
    database,
    documentStorage,
    async verify(name: 'email' | 'cloudinary') {
      const check = options.checks?.[name];
      if (!options[name] || !check) return 409;
      if ((cooldown.get(name) ?? 0) > Date.now()) return 429;
      cooldown.set(name, Infinity);
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          check(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Timeout')), 15000);
          }),
        ]);
        if (result === false) throw new Error('Verification failed');
        observed.set(name, {
          status: 'operational',
          checkedAt: new Date().toISOString(),
        });
      } catch (error) {
        const code =
          (error as { http_code?: number; responseCode?: number })?.http_code ??
          (error as { responseCode?: number })?.responseCode;
        observed.set(name, {
          status: code === 429 || code === 420 ? 'degraded' : 'unavailable',
          checkedAt: new Date().toISOString(),
        });
      } finally {
        clearTimeout(timer);
        cooldown.set(name, Date.now() + 30_000);
      }
      return 200;
    },
    observe(name: 'email' | 'cloudinary' | 'renderer', ok: boolean) {
      observed.set(name, {
        status: ok ? 'operational' : 'degraded',
        checkedAt: new Date().toISOString(),
      });
    },
    async overview() {
      const [mongo, documents, backups] = await Promise.all([
        database(),
        documentStorage(),
        options.backupSummary?.() ?? backupStatus(options.backupStatusFile),
      ]);
      const checkedAt = new Date().toISOString();
      return {
        version: applicationVersion,
        environment: environmentMode(),
        uptimeSeconds: Math.floor(process.uptime()),
        checkedAt,
        services: {
          api: { status: 'operational', checkedAt },
          mongo,
          email: {
            ...service('email'),
            provider: options.emailProvider,
            canVerify: Boolean(options.checks?.email),
          },
          cloudinary: {
            ...service('cloudinary'),
            canVerify: Boolean(options.checks?.cloudinary),
          },
          renderer: service('renderer'),
          documents,
          backups,
        },
      };
    },
  };
}
export type SystemHealth = ReturnType<typeof systemHealth>;
