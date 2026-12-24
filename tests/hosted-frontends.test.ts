import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';
import { MongoClient } from 'mongodb';
import sharp from 'sharp';
import { createApp } from './frontendFixture.js';
import { mountHostedFrontends } from './frontendFixture.js';
import { studioCollections } from '../server/database.js';
import { hashPassword } from '../server/password.js';

async function fixtures() {
  const root = await mkdtemp(join(tmpdir(), 'shree-frontends-'));
  const studio = join(root, 'studio');
  const portfolio = join(root, 'portfolio');
  await mkdir(join(portfolio, 'images'), { recursive: true });
  await mkdir(studio);
  await mkdir(join(studio, 'assets'));
  await Promise.all([
    writeFile(join(studio, 'index.html'), '<h1>Studio fixture</h1>'),
    writeFile(join(studio, 'build-info.json'), '{"studioCommit":"fixture"}'),
    writeFile(join(studio, 'assets', 'index-Ab1Cd2Ef.js'), 'export {};'),
    writeFile(join(portfolio, 'index.html'), '<h1>Portfolio fixture</h1>'),
    writeFile(join(portfolio, 'images', 'photo.jpg'), 'image fixture'),
  ]);
  return { root, studio, portfolio };
}

async function listen(app: ReturnType<typeof express>) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

test('serves the two browser apps without masking API and asset errors', async () => {
  const { root, studio, portfolio } = await fixtures();
  const app = express();
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown API route' });
  });
  mountHostedFrontends(app, { studio, portfolio });
  const { server, base } = await listen(app);
  try {
    for (const [path, title] of [
      ['/studio/login?next=%2Fdashboard', 'Studio fixture'],
      ['/bookings/a-booking', 'Studio fixture'],
      ['/portfolio/', 'Portfolio fixture'],
      ['/portfolio/story/story-slug', 'Portfolio fixture'],
      ['/portfolio/studio/login?switch=1', 'Portfolio fixture'],
    ]) {
      const response = await fetch(base + path, {
        headers: { Accept: 'text/html' },
      });
      assert.equal(response.status, 200, path);
      assert.match(await response.text(), new RegExp(title));
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
    }
    assert.equal(
      await (await fetch(base + '/images/photo.jpg')).text(),
      'image fixture',
    );
    const robots = await fetch(base + '/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(await robots.text(), /^User-agent: \*\nDisallow: \/\n$/);
    const version = await fetch(base + '/build-info.json');
    assert.equal(version.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await version.json(), { studioCommit: 'fixture' });
    const bundle = await fetch(base + '/assets/index-Ab1Cd2Ef.js');
    assert.equal(bundle.status, 200);
    assert.equal(
      bundle.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );
    for (const path of [
      '/assets/missing.js',
      '/portfolio/assets/missing.js',
      '/images/missing.jpg',
      '/brand/missing.png',
    ]) {
      assert.equal(
        (await fetch(base + path, { headers: { Accept: 'text/html' } })).status,
        404,
        path,
      );
    }
    assert.deepEqual(await (await fetch(base + '/api/missing')).json(), {
      error: 'Unknown API route',
    });
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});

const mongoUri = process.env.IAM_TEST_MONGODB_URI;
test(
  'hosted Studio and editor retain secure sessions, uploads, events and origin checks',
  {
    skip: !mongoUri,
  },
  async () => {
    const { root, studio, portfolio } = await fixtures();
    const client = new MongoClient(mongoUri!);
    const db = client.db('iam_hosted_' + randomUUID().replaceAll('-', ''));
    const studioOrigin = 'https://studio.example.test';
    const publicOrigin = 'https://portfolio.example.test';
    const email = 'owner@example.test';
    const password = 'Fixture-password-123!';
    const startedUpload = Promise.withResolvers<void>();
    const finishUpload = Promise.withResolvers<void>();
    const abort = new AbortController();
    try {
      await client.connect();
      await studioCollections(db).users.insertOne({
        _id: email,
        emailNormalized: email,
        name: 'Fixture Owner',
        role: 'owner',
        status: 'active',
        revision: 1,
        createdAt: new Date(),
        passwordHash: await hashPassword(password),
      });
      const app = await createApp({
        db,
        auth: {
          origin: publicOrigin,
          studioOrigin,
          secure: true,
          sameSite: 'lax',
        },
        workspaceAccess: { adminEmails: new Set([email]) },
        hostedFrontends: { studio, portfolio },
        storage: {
          async upload(bytes) {
            assert.equal((await sharp(bytes).metadata()).format, 'webp');
            startedUpload.resolve();
            await finishUpload.promise;
            return {
              src: 'https://images.example.test/replacement.webp',
              width: 12,
              height: 12,
            };
          },
          async remove() {},
        },
      });
      const { server, base } = await listen(app);
      const login = (path: string, origin = studioOrigin) =>
        fetch(base + path, {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
      try {
        for (const path of [
          '/api/workspace/records',
          '/api/workspace/documents/example',
          '/api/workspace/team-payments/example',
        ]) {
          const privateResponse = await fetch(base + path);
          assert.equal(privateResponse.status, 401, path);
          assert.equal(
            privateResponse.headers.get('x-robots-tag'),
            'noindex, nofollow',
            path,
          );
        }
        assert.equal(
          (await login('/api/workspace/login', publicOrigin)).status,
          403,
        );
        assert.equal(
          (await login('/api/studio/login', 'https://other.example.test'))
            .status,
          403,
        );
        // The same origin may also sign in directly to the visual editor.
        assert.equal((await login('/api/studio/login')).status, 200);
        const response = await login('/api/workspace/login');
        assert.equal(response.status, 200);
        assert.match(
          response.headers.get('X-Request-ID') ?? '',
          /^[0-9a-f-]{36}$/,
        );
        assert.match(
          response.headers.get('Access-Control-Expose-Headers') ?? '',
          /Retry-After/,
        );
        const header = response.headers
          .getSetCookie()
          .find((entry) => entry.startsWith('__Host-workspace='));
        assert.ok(header);
        for (const attribute of [
          'Secure',
          'HttpOnly',
          'SameSite=Lax',
          'Path=/',
        ])
          assert.ok(header.split('; ').includes(attribute), attribute);
        assert.doesNotMatch(header, /;\s*Domain=/i);
        const headers = { Cookie: header.split(';')[0] };
        for (const path of [
          '/api/workspace/session',
          '/api/workspace/records',
          '/api/studio/session',
        ])
          assert.equal(
            (await fetch(base + path, { headers })).status,
            200,
            path,
          );

        const stream = await fetch(base + '/api/workspace/session/changes', {
          headers,
          signal: abort.signal,
        });
        assert.match(
          stream.headers.get('content-type') || '',
          /text\/event-stream/,
        );
        const reader = stream.body!.getReader();
        assert.match(
          Buffer.from((await reader.read()).value!).toString(),
          /event: heartbeat/,
        );

        const image = await sharp({
          create: { width: 12, height: 12, channels: 3, background: '#dddddd' },
        })
          .png()
          .toBuffer();
        const upload = () => {
          const form = new FormData();
          form.set(
            'photo',
            new Blob([new Uint8Array(image)], { type: 'image/png' }),
            'photo.png',
          );
          form.set('alt', 'Fixture photo');
          form.set('crop', 'center');
          form.set('revision', '0');
          return form;
        };
        const photoPath =
          base + '/api/photos/' + encodeURIComponent('home:hero');
        assert.equal(
          (
            await fetch(photoPath, {
              method: 'PUT',
              headers: { ...headers, Origin: 'https://other.example.test' },
              body: upload(),
            })
          ).status,
          403,
        );
        const replace = () =>
          fetch(photoPath, {
            method: 'PUT',
            headers: { ...headers, Origin: studioOrigin },
            body: upload(),
          });
        const firstUpload = replace();
        await startedUpload.promise;
        try {
          const busy = await replace();
          assert.equal(busy.status, 503);
          assert.equal(busy.headers.get('retry-after'), '2');
          assert.ok(busy.headers.get('x-request-id'));
        } finally {
          finishUpload.resolve();
        }
        const replaced = await firstUpload;
        assert.equal(replaced.status, 200);
        assert.equal((await replaced.json()).revision, 1);

        const logout = await fetch(base + '/api/studio/logout', {
          method: 'POST',
          headers: {
            ...headers,
            Origin: studioOrigin,
            'Content-Type': 'application/json',
          },
          body: '{}',
        });
        assert.equal(logout.status, 204);
        assert.match(
          Buffer.from((await reader.read()).value!).toString(),
          /event: changed/,
        );
        assert.equal(
          (await fetch(base + '/api/workspace/session', { headers })).status,
          401,
        );
      } finally {
        abort.abort();
        server.close();
        server.closeAllConnections();
      }
    } finally {
      await db.dropDatabase().catch(() => undefined);
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  'dedicated API redirects legacy UI only and keeps the independent quotation portal',
  { skip: !process.env.IAM_TEST_MONGODB_URI },
  async (t) => {
    const { createApp: createApi } = await import('../server/app.js');
    const mongo = await MongoClient.connect(process.env.IAM_TEST_MONGODB_URI!);
    const db = mongo.db('crew_test_' + randomUUID().replaceAll('-', ''));
    const apiOrigin = 'https://api.example.test',
      studioOrigin = 'https://studio.example.test';
    const app = await createApi({
      db,
      auth: {
        origin: 'https://public.example.test',
        studioOrigin,
        secure: true,
        sameSite: 'lax',
      },
      workspaceAccess: { adminEmails: new Set() },
      quotationRuntime: {
        origin: apiOrigin,
        renderer: {
          version: 'synthetic',
          async render() {
            throw Error('No document generation requested');
          },
        },
        storage: {
          async read() {
            throw Error();
          },
          async find() {
            return undefined;
          },
          async putOnce(key, bytes) {
            return { bytes, version: key };
          },
        },
      },
    });
    const { server, base } = await listen(app);
    t.after(async () => {
      app.emit('shutdown');
      server.closeAllConnections();
      server.close();
      await db.dropDatabase();
      await mongo.close();
    });
    for (const path of [
      '/',
      '/studio/login?next=%2Fdashboard',
      '/settings/backups',
      '/portfolio/?edit=1',
    ]) {
      const response = await fetch(base + path, {
        redirect: 'manual',
        headers: { Accept: 'text/html' },
      });
      assert.equal(response.status, 302);
      assert.equal(
        response.headers.get('location'),
        new URL(path, studioOrigin).href,
      );
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
    assert.equal((await fetch(base + '/assets/not-a-frontend.js')).status, 404);
    assert.equal((await fetch(base + '/api/missing')).status, 404);
    assert.match(
      (await fetch(base + '/api/missing')).headers.get('content-type')!,
      /json/,
    );
    assert.equal((await fetch(base + '/quotation')).status, 200);
    assert.match(
      await (await fetch(base + '/studio/app/sw.js')).text(),
      /unregister/,
    );
    const post = (origin: string) =>
      fetch(base + '/api/quotation/view', {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + 'a'.repeat(43),
        },
        body: '{}',
      });
    assert.equal((await post(studioOrigin)).status, 403);
    assert.equal((await post(apiOrigin)).status, 404);
  },
);
