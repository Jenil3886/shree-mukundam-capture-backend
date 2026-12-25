import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Collection, MongoClient } from 'mongodb';
import { fixture } from './crewFixture.js';

const mongo = process.env.IAM_TEST_MONGODB_URI;
const baseline = process.env.SHREE_RELIABILITY_BASELINE;
const host = '127.0.0.1';

async function bind(server: ReturnType<typeof createServer>) {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function until<T>(read: () => Promise<T | false>) {
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    const value = await read();
    if (value !== false) return value;
    await delay(35);
  }
  throw new Error('Local service did not reach the expected state.');
}

test(
  'startup, Mongo network interruptions, health and graceful shutdown',
  {
    skip: !mongo,
    timeout: 45_000,
  },
  async (t) => {
    const uri = new URL(mongo!);
    assert.match(uri.hostname, /^(127\.0\.0\.1|localhost)$/);
    assert.equal(uri.protocol, 'mongodb:');
    const root = await mkdtemp(join(tmpdir(), 'shree-service-reliability-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const frontend of ['portfolio', 'studio']) {
      const dir = join(root, frontend);
      await mkdir(dir);
      await writeFile(join(dir, 'index.html'), '<h1>Reliability fixture</h1>');
    }
    const sockets = new Set<Socket>();
    let forward = false;
    const gate = createServer((incoming) => {
      sockets.add(incoming);
      incoming.once('close', () => sockets.delete(incoming));
      incoming.on('error', () => incoming.destroy());
      if (!forward) return;
      const outgoing = connect(Number(uri.port), host);
      incoming.pipe(outgoing).pipe(incoming);
      incoming.once('close', () => outgoing.destroy());
      outgoing.on('error', () => incoming.destroy());
      outgoing.once('close', () => incoming.destroy());
    });
    const gatePort = await bind(gate);
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      gate.close();
    });
    const reserve = createServer();
    const port = await bind(reserve);
    await new Promise<void>((resolve) => reserve.close(() => resolve()));
    const databaseName = 'crew_test_' + randomUUID().replaceAll('-', '');
    const cleanup = new MongoClient(mongo!);
    t.after(async () => {
      await cleanup.db(databaseName).dropDatabase();
      await cleanup.close();
    });
    const started = performance.now();
    const child = spawn(
      process.execPath,
      baseline ? [baseline] : ['--import', 'tsx', 'server/index.ts'],
      {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          HOST: host,
          PORT: String(port),
          SITE_ORIGIN: 'https://public.example.test',
          STUDIO_ORIGIN: 'https://studio.example.test',
          MONGODB_DB: databaseName,
          MONGODB_URI:
            'mongodb://' + host + ':' + gatePort + '/?directConnection=true',
          HOSTED_FRONTENDS_DIR: root,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let logs = '';
    child.stdout.on('data', (chunk) => (logs += String(chunk)));
    child.stderr.on('data', (chunk) => (logs += String(chunk)));
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exited;
      t.diagnostic(logs.trim());
    });

    const base = 'http://' + host + ':' + port;
    const get = (path: string, headers?: HeadersInit) =>
      fetch(base + path, { headers, signal: AbortSignal.timeout(4_000) });
    const openAt = async () => {
      await until(() =>
        get('/livez')
          .then((r) => r.ok)
          .catch(() => false),
      );
      return Math.round(performance.now() - started);
    };
    const listening = openAt();
    // Leave the Mongo driver waiting long enough to exercise its retry path.
    await delay(5_800);
    if (!baseline) {
      assert.ok((await listening) < 5_000);
      assert.equal((await get('/readyz')).status, 503);
      const starting = await get('/api/workspace/session');
      assert.equal(starting.status, 503);
      assert.ok(starting.headers.get('x-request-id'));
      assert.equal(
        (await get('/studio/login', { Accept: 'text/html' })).status,
        503,
      );
    }
    forward = true;
    for (const socket of sockets) socket.destroy();
    if (baseline) {
      const [code] = await exited;
      assert.equal(code, 1);
      await assert.rejects(listening);
      t.diagnostic(
        'Baseline exited before opening its listener under delayed MongoDB.',
      );
      return;
    }
    await until(() =>
      get('/readyz')
        .then((r) => r.ok)
        .catch(() => false),
    );
    const readyAt = Math.round(performance.now() - started);
    t.diagnostic('Startup completed in ' + readyAt + ' ms');
    const timings = await Promise.all(
      Array.from({ length: 30 }, async () => {
        const start = performance.now();
        const response = await get('/api/photos');
        assert.equal(response.status, 200);
        await response.json();
        return {
          latency: performance.now() - start,
          requestId: response.headers.get('x-request-id'),
        };
      }),
    );
    assert.equal(new Set(timings.map((item) => item.requestId)).size, 30);
    const p95 = timings.map(({ latency }) => latency).sort((a, b) => a - b)[28];

    t.diagnostic('Concurrent reads completed');
    forward = false;
    for (const socket of sockets) socket.destroy();
    const outage = performance.now();
    const [readiness, live] = await Promise.all([
      get('/healthz'),
      get('/livez'),
    ]);
    assert.equal(readiness.status, 503);
    assert.equal(live.status, 200);
    const outageMs = Math.round(performance.now() - outage);
    t.diagnostic('Health probes returned in ' + outageMs + ' ms');
    const failure = await fetch(base + '/api/photos', {
      signal: AbortSignal.timeout(8_000),
    });
    assert.equal(failure.status, 503);
    const id = failure.headers.get('x-request-id');
    assert.ok(id);
    await until(async () => logs.includes(id));
    forward = true;
    for (const socket of sockets) socket.destroy();
    await until(() =>
      get('/healthz')
        .then((r) => r.ok)
        .catch(() => false),
    );
    assert.equal((await get('/api/photos')).status, 200);

    const stopping = performance.now();
    child.kill('SIGTERM');
    assert.equal((await exited)[0], 0);
    t.diagnostic(
      JSON.stringify({
        listeningMs: await listening,
        readyMs: readyAt,
        concurrentReads: timings.length,
        readP95Ms: Math.round(p95),
        outageProbeMs: outageMs,
        gracefulShutdownMs: Math.round(performance.now() - stopping),
      }),
    );
  },
);

test(
  'required production quotation configuration fails readiness instead of silently disabling the portal',
  { skip: !mongo, timeout: 20_000 },
  async (t) => {
    const reserve = createServer();
    const port = await bind(reserve);
    await new Promise<void>((done) => reserve.close(() => done()));
    const databaseName = 'crew_test_' + randomUUID().replaceAll('-', '');
    const client = new MongoClient(mongo!);
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'server/index.ts'],
      {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'production',
          HOST: host,
          PORT: String(port),
          SITE_ORIGIN: 'https://public.example.test',
          STUDIO_ORIGIN: 'https://studio.example.test',
          MONGODB_URI: mongo!,
          MONGODB_DB: databaseName,
          QUOTATION_REQUIRED: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let logs = '';
    child.stdout.on('data', (chunk) => (logs += String(chunk)));
    child.stderr.on('data', (chunk) => (logs += String(chunk)));
    const exited = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
      await exited;
      await client.db(databaseName).dropDatabase();
      await client.close();
    });
    assert.equal((await exited)[0], 1);
    assert.match(logs, /quotation.check/);
    assert.doesNotMatch(logs, /"event":"service.ready"/);
  },
);

test(
  'photo reads distinguish MongoDB pool timeouts from internal failures',
  { skip: !mongo },
  async (t) => {
    const { origin } = await fixture(t);
    // An actual disconnect can also time out during server selection. Exercise
    // the pool checkout path independently of platform-specific socket timing.
    for (const [name, status] of [
      ['MongoWaitQueueTimeoutError', 503],
      ['Error', 500],
    ] as const) {
      const find = t.mock.method(Collection.prototype, 'find', () => {
        throw Object.assign(new Error('private driver detail'), { name });
      });
      try {
        const response = await fetch(origin + '/api/photos');
        assert.equal(response.status, status);
        assert.equal(
          response.headers.get('retry-after'),
          status === 503 ? '2' : null,
        );
        assert.ok(response.headers.get('x-request-id'));
        assert.doesNotMatch(await response.text(), /private driver detail/);
      } finally {
        find.mock.restore();
      }
    }
  },
);
