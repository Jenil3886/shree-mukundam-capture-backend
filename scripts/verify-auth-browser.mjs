/* global URL, fetch, console, document, Event, process, window */
import { createServer, request as httpsRequest } from 'node:https';
import {
  readFile,
  realpath,
  mkdtemp,
  mkdir,
  writeFile,
  rm,
} from 'node:fs/promises';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

const requireBackend = createRequire(resolve(process.cwd(), 'package.json'));
const requireStudio = createRequire(
  resolve(process.cwd(), '../shree-mukundam-studio/package.json'),
);
const { chromium } = requireStudio('playwright-core');
const { MongoClient } = requireBackend('mongodb');
const sharp = requireBackend('sharp');
const { createApp } = await import(pathToFileURL(resolve('server/app.ts')));
const express = requireBackend('express');
const { mountHostedFrontends } = await import(
  pathToFileURL(resolve('tests/frontendFixture.ts'))
);
const { blankWorkspace } = await import(
  pathToFileURL(resolve('server/workspaceCommands.ts'))
);
const { hashPassword } = await import(
  pathToFileURL(resolve('server/password.ts'))
);
const {
  STUDIO_TEST_CHROME,
  AUTH_TEST_FRONTENDS,
  AUTH_TEST_TLS_DIR,
  IAM_TEST_MONGODB_URI,
  AUTH_TEST_ARTIFACTS,
} = process.env;
if (
  !STUDIO_TEST_CHROME ||
  !AUTH_TEST_FRONTENDS ||
  !AUTH_TEST_TLS_DIR ||
  !IAM_TEST_MONGODB_URI
)
  throw new Error(
    'Set STUDIO_TEST_CHROME, AUTH_TEST_FRONTENDS, AUTH_TEST_TLS_DIR and IAM_TEST_MONGODB_URI. See AUTHENTICATION-ARCHITECTURE.md.',
  );
const { isLoopbackMongoUri } = await import(
  pathToFileURL(resolve('server/environment.ts'))
);
if (!isLoopbackMongoUri(IAM_TEST_MONGODB_URI))
  throw new Error(
    'HTTPS verification requires a disposable loopback replica set.',
  );
const tls = {
  key: await readFile(resolve(AUTH_TEST_TLS_DIR, 'key.pem')),
  cert: await readFile(resolve(AUTH_TEST_TLS_DIR, 'cert.pem')),
};
const publicServer = createServer(tls, (_req, res) =>
  res.end('<!doctype html><title>Public fixture</title>'),
);
publicServer.listen(0, '127.0.0.1');
await once(publicServer, 'listening');
const publicOrigin =
  'https://public.example.test:' + publicServer.address().port;
const apiServer = createServer(tls);
apiServer.listen(0, '127.0.0.1');
await once(apiServer, 'listening');
const apiPort = apiServer.address().port;
const apiOrigin = 'https://api.test:' + apiPort;
const backupFolder = await mkdtemp(
  resolve(await realpath(tmpdir()), 'shree-proxy-backup-'),
);
for (const dir of ['archives', 'scratch', 'documents'])
  await mkdir(resolve(backupFolder, dir), { mode: 0o700 });
await writeFile(resolve(backupFolder, 'key'), randomBytes(32).toString('hex'), {
  mode: 0o600,
});
await writeFile(resolve(backupFolder, 'uri'), IAM_TEST_MONGODB_URI, {
  mode: 0o600,
});

const server = createServer(tls);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const port = server.address().port;
const host = 'https://studio.test:' + port;
const client = new MongoClient(IAM_TEST_MONGODB_URI);
const db = client.db('iam_browser_' + randomUUID().replaceAll('-', ''));
const email = 'hosted.owner@example.test';
const password = 'Fixture-password-123!';
let browser;
let app;
let outage = false;
let sessionReads = 0;
let mutate = 0;
const mail = new Map();
try {
  await client.connect();
  await db.collection('users').insertOne({
    _id: email,
    emailNormalized: email,
    name: 'Fixture Owner',
    role: 'owner',
    status: 'active',
    revision: 1,
    createdAt: new Date(),
    passwordHash: await hashPassword(password),
  });
  await db.collection('workspaceData').insertOne({
    _id: 'studio',
    revision: 1,
    data: blankWorkspace(),
    replays: [],
  });
  const capture = JSON.parse(
    execFileSync(process.execPath, ['scripts/backup.mjs', 'backup'], {
      env: {
        PATH: process.env.PATH,
        SHREE_BACKUP_DESTINATION: resolve(backupFolder, 'archives'),
        SHREE_BACKUP_KEY_FILE: resolve(backupFolder, 'key'),
        SHREE_BACKUP_SCRATCH: resolve(backupFolder, 'scratch'),
        SHREE_BACKUP_DOCUMENTS: resolve(backupFolder, 'documents'),
        SHREE_BACKUP_MONGO_URI_FILE: resolve(backupFolder, 'uri'),
        SHREE_BACKUP_MONGO_DB: db.databaseName,
        SHREE_BACKUP_WRITERS_STOPPED: 'yes',
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  app = await createApp({
    db,
    auth: {
      origin: publicOrigin,
      studioOrigin: host,
      secure: true,
      sameSite: 'lax',
    },
    workspaceAccess: {
      adminEmails: new Set([email]),
      mail: {
        async verify() {},
        async send(recipient, _subject, text) {
          mail.set(recipient, text);
        },
      },
    },
    backupOptions: {
      locations: [
        {
          name: 'Synthetic archive',
          path: resolve(backupFolder, 'archives'),
          type: 'Local',
        },
      ],
      key: resolve(backupFolder, 'key'),
      scratch: resolve(backupFolder, 'scratch'),
      minimum: 1,
      days: 0,
    },
    storage: {
      async upload(bytes) {
        mutate++;
        assert.equal((await sharp(bytes).metadata()).format, 'webp');
        return {
          src: host + '/portfolio/images/fixture-replacement.webp',
          width: 16,
          height: 16,
        };
      },
      async remove() {},
    },
  });
  apiServer.on('request', app);
  const frontend = express();
  mountHostedFrontends(frontend, {
    studio: resolve(AUTH_TEST_FRONTENDS, 'studio'),
    portfolio: resolve(AUTH_TEST_FRONTENDS, 'portfolio'),
  });
  server.on('request', (req, res) => {
    if (req.url === '/api/workspace/session') {
      sessionReads++;
      if (outage) {
        res.writeHead(503, {
          'Content-Type': 'application/json',
          'Retry-After': '120',
        });
        res.end('{"message":"Fixture unavailable"}');
        return;
      }
    }
    if (!req.url.startsWith('/api/')) {
      frontend(req, res);
      return;
    }
    // Test relay models the static rewrite. No buffering or credential rewriting.
    const upstream = httpsRequest(
      {
        hostname: '127.0.0.1',
        port: apiPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: new URL(apiOrigin).host },
        rejectUnauthorized: false,
      },
      (answer) => {
        res.writeHead(answer.statusCode, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.once('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  browser = await chromium.launch({
    executablePath: STUDIO_TEST_CHROME,
    args: [
      '--host-resolver-rules=MAP studio.test 127.0.0.1, MAP api.test 127.0.0.1, MAP public.example.test 127.0.0.1',
      '--test-third-party-cookie-phaseout',
    ],
  });
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const devtools = await context.newCDPSession(page);
  await devtools.send('Network.enable');
  await devtools.send('Network.setCookieControls', {
    enableThirdPartyCookieRestriction: true,
    disableThirdPartyCookieMetadata: true,
    disableThirdPartyCookieHeuristics: true,
  });
  await page.goto(host + '/estimates/new?fixture=1#draft');
  await page.getByLabel(/Studio email address/i).fill(email);
  await page
    .getByLabel('Password', { exact: true })
    .fill('Fixture-wrong-password-123!');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('alert').waitFor();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL(host + '/estimates/new?fixture=1#draft');
  const name = page.getByLabel('Client name', { exact: true });
  await name.waitFor();
  const sessionCookie = (await context.cookies()).find(
    (entry) => entry.name === '__Host-workspace',
  );
  assert.ok(
    sessionCookie?.secure &&
      sessionCookie.httpOnly &&
      sessionCookie.sameSite === 'Lax',
  );
  assert.equal(sessionCookie.domain, 'studio.test');
  assert.equal(sessionCookie.path, '/');
  assert.equal(
    await page.evaluate(() => document.cookie.includes('__Host-workspace')),
    false,
  );
  assert.equal(new URL(page.url()).origin, host);
  const inventory = await (
    await page.request.get(host + '/api/workspace/backups')
  ).json();
  assert.equal(inventory.summary.count, 1);
  const archive = inventory.items[0];
  assert.equal(
    (
      await page.request.post(
        host + '/api/workspace/backups/' + archive.token + '/verify',
        { headers: { Origin: host }, data: {} },
      )
    ).status(),
    200,
  );
  const encrypted = await page.request.get(
    host + '/api/workspace/backups/' + archive.token + '/download',
  );
  assert.match(encrypted.headers()['cache-control'], /no-store/);
  assert.equal(
    createHash('sha256')
      .update(await encrypted.body())
      .digest('hex'),
    capture.archiveSha256,
  );
  assert.equal(
    (
      await page.request.post(apiOrigin + '/api/workspace/login', {
        headers: { Origin: 'https://unrelated.test' },
        data: { email, password },
      })
    ).status(),
    403,
  );
  const anonymous = await context.newPage();
  await anonymous.goto(publicOrigin);
  const publicResult = await anonymous.evaluate(async (origin) => {
    const response = await fetch(origin + '/api/packages?page=1', {
      credentials: 'omit',
    });
    return {
      status: response.status,
      type: response.headers.get('content-type'),
    };
  }, apiOrigin);
  assert.equal(publicResult.status, 200);
  await anonymous.close();
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );
  }
  console.log(
    'Independent HTTPS Studio → proxy → API verified cookies, encrypted archive checksum, private cache headers, CSRF and public cross-origin data.',
  );
  await page.reload();
  await name.fill('Fixture draft retained through outage');
  const initial = sessionReads;
  await page.waitForTimeout(3000);
  assert.equal(
    sessionReads,
    initial,
    'Session should not poll in a stable visible workspace.',
  );

  outage = true;
  const beforeOutage = sessionReads;
  await page.evaluate(() =>
    window.dispatchEvent(new Event('shree-session-check')),
  );
  await page
    .getByText('Studio is temporarily unavailable. Try again shortly.')
    .waitFor();
  await name.waitFor({ state: 'hidden' });
  assert.equal(page.url(), host + '/estimates/new?fixture=1#draft');
  assert.equal(
    sessionReads,
    beforeOutage + 1,
    'A long Retry-After should suppress automatic retries.',
  );
  outage = false;
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await name.waitFor();
  assert.equal(
    await name.inputValue(),
    'Fixture draft retained through outage',
  );
  console.log(
    'Chrome verified safe deep-link login, refresh, cookie flags, stable request count, Retry-After, outage gate and draft recovery.',
  );

  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
  await page
    .getByText('Could not reach Studio. Check your connection and try again.')
    .waitFor();
  assert.equal(await name.isVisible(), false);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const retry = page.getByRole('button', { name: 'Try again', exact: true });
  if (await retry.isVisible()) await retry.click();
  await name.waitFor();
  assert.equal(
    await name.inputValue(),
    'Fixture draft retained through outage',
  );
  console.log(
    'Chrome verified a closed Studio ingress listener and recovery on the same port.',
  );

  const second = await context.newPage();
  second.setDefaultTimeout(12_000);
  await second.goto(host + '/dashboard');
  await second.getByRole('heading', { name: 'Studio overview' }).waitFor();
  for (const [path, title] of [
    ['/clients', 'Clients'],
    ['/enquiries', 'Enquiries & Follow-ups'],
    ['/estimates', 'Estimates'],
    ['/bookings', 'Bookings'],
    ['/calendar', 'Shoot Calendar'],
    ['/delivery', 'Editing & Delivery'],
    ['/assignments', 'Work Assignments'],
    ['/team-members', 'Team Members'],
    ['/team-payments', 'Team Payments'],
    ['/activity-log', 'Activity Log'],
    ['/payments', 'Payments & Outstanding'],
    ['/expenses', 'Expenses'],
    ['/profit-loss', 'Profit & Loss'],
    ['/settings', 'Settings'],
    ['/profile', 'My Profile'],
    ['/team', 'Team & Access'],
    ['/media', 'Website photos'],
  ]) {
    const response = await second.goto(host + path);
    assert.equal(response.status(), 200, path);
    await second.getByRole('heading', { name: title, exact: true }).waitFor();
    if (path === '/settings') {
      await second
        .getByRole('link', { name: 'Studio Details', exact: true })
        .waitFor();
    }
  }
  console.log(
    'Chrome opened the business module routes in an authenticated owner session.',
  );

  if (AUTH_TEST_ARTIFACTS) {
    await mkdir(AUTH_TEST_ARTIFACTS, { recursive: true });
    await second.goto(host + '/settings/backups');
    await second
      .getByRole('heading', { name: 'Backup & Recovery', exact: true })
      .waitFor();
    await second
      .getByText('Synthetic archive', { exact: true })
      .first()
      .waitFor();
    for (const [label, width, height, appearance] of [
      ['desktop-light', 1440, 1100, 'light'],
      ['mobile-dark', 390, 844, 'dark'],
    ]) {
      await second.setViewportSize({ width, height });
      await second.evaluate((value) => {
        document.documentElement.dataset.appearance = value;
      }, appearance);
      assert.ok(
        await second.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      );
      await second.screenshot({
        path: resolve(AUTH_TEST_ARTIFACTS, label + '.png'),
        fullPage: width > 600,
      });
    }
  }

  const editor = await context.newPage();
  editor.setDefaultTimeout(12_000);
  await editor.goto(host + '/portfolio/?edit=1');
  await editor.getByRole('button', { name: 'Edit mode' }).waitFor();
  await editor.goto(host + '/portfolio/story/evening-pheras-udaipur?edit=1');
  await editor.getByRole('heading', { level: 1 }).waitFor();
  const photoButton = editor
    .getByRole('button', { name: 'Replace photo' })
    .first();
  await photoButton.click();
  const image = await sharp({
    create: { width: 16, height: 16, channels: 3, background: '#dddddd' },
  })
    .png()
    .toBuffer();
  await editor.getByLabel('New photo').setInputFiles({
    name: 'fixture.png',
    mimeType: 'image/png',
    buffer: image,
  });
  await editor.getByLabel('Alt text').fill('Fixture replacement');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await editor.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(mutate, 1);
  await editor.goto(host + '/portfolio/story/evening-pheras-udaipur');
  await editor.getByRole('heading', { level: 1 }).waitFor();
  await editor.getByRole('button', { name: 'Sign out', exact: true }).click();
  await second.getByLabel(/Studio email address/i).waitFor();
  await page
    .getByText('Your Studio session ended. Sign in again to continue.')
    .waitFor();
  await name.waitFor({ state: 'hidden' });
  assert.equal(
    (await editor.request.get(host + '/api/workspace/session')).status(),
    401,
  );
  console.log(
    'Chrome verified first-party portfolio access, one multipart upload, editor deep link and cross-tab logout.',
  );

  await page.getByLabel(/Studio email address/i).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await name.waitFor();
  await db
    .collection('workspaceSessions')
    .updateMany({ email }, { $set: { expiresAt: new Date(0) } });
  await page
    .getByText('Your Studio session ended. Sign in again to continue.')
    .waitFor({ timeout: 25_000 });
  assert.equal(
    (await page.request.get(host + '/api/workspace/session')).status(),
    401,
  );
  console.log(
    'Chrome verified stream-driven expiry without a user-initiated session check.',
  );

  const enquiry = {
    requestId: randomUUID(),
    name: 'Fixture Client',
    phone: '555 010 1234',
    category: 'Portrait',
    city: 'Fixture City',
    date: '',
    requirements: 'Fixture enquiry',
  };
  const options = { headers: { Origin: publicOrigin }, data: enquiry };
  assert.equal(
    (await editor.request.post(host + '/api/enquiries', options)).status(),
    201,
  );
  assert.equal(
    (await editor.request.post(host + '/api/enquiries', options)).status(),
    200,
  );
  assert.equal(
    (
      await editor.request.post(host + '/api/enquiries', {
        ...options,
        headers: { Origin: host },
      })
    ).status(),
    403,
  );
  console.log(
    'Public enquiry submission, replay and exact origin checks passed against the same fixture.',
  );

  async function setPasswordThroughLink(
    tab,
    recipient,
    route,
    title,
    nextPassword,
  ) {
    const deadline = Date.now() + 5_000;
    while (!mail.has(recipient) && Date.now() < deadline) await delay(25);
    const token = mail.get(recipient)?.match(/#token=([A-Za-z0-9_-]{43})/)?.[1];
    assert.ok(
      token,
      'The fixture mail transport should receive a one-time link.',
    );
    await tab.goto(host + route + '#token=' + token);
    await tab.getByLabel('New password', { exact: true }).fill(nextPassword);
    await tab
      .getByLabel('Confirm password', { exact: true })
      .fill(nextPassword);
    await tab.getByRole('button', { name: title, exact: true }).click();
  }
  const resetPassword = 'Fixture-reset-password-234!';
  await page.goto(host + '/studio/forgot-password');
  await page.getByLabel('Studio email address').fill(email);
  await page.getByRole('button', { name: 'Email reset link' }).click();
  await page.getByRole('heading', { name: 'Check your email' }).waitFor();
  await setPasswordThroughLink(
    page,
    email,
    '/studio/reset-password',
    'Reset password',
    resetPassword,
  );
  await page
    .getByRole('heading', { name: 'Password reset complete' })
    .waitFor();
  await page.getByRole('link', { name: 'Open Studio', exact: true }).click();
  await page.getByRole('heading', { name: 'Studio overview' }).waitFor();

  const managerEmail = 'hosted.manager@example.test';
  assert.equal(
    (
      await page.request.post(host + '/api/workspace/team/invitations', {
        headers: { Origin: host },
        data: {
          email: managerEmail,
          name: 'Fixture Manager',
          role: 'manager',
          currentPassword: resetPassword,
        },
      })
    ).status(),
    201,
  );
  const managerContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const manager = await managerContext.newPage();
  manager.setDefaultTimeout(15_000);
  const managerPassword = 'Fixture-manager-password-123!';
  await setPasswordThroughLink(
    manager,
    managerEmail,
    '/studio/invitations/accept',
    'Activate Account',
    managerPassword,
  );
  await manager
    .getByText('Account activated. Sign in with your new password.')
    .waitFor();
  assert.equal(
    (await manager.request.get(host + '/api/workspace/session')).status(),
    401,
  );
  await manager.getByLabel(/Studio email address/i).fill(managerEmail);
  await manager.getByLabel('Password', { exact: true }).fill(managerPassword);
  await manager.getByRole('button', { name: 'Sign in', exact: true }).click();
  await manager.getByRole('heading', { name: 'Studio overview' }).waitFor();
  const managerSession = await manager.request.get(
    host + '/api/workspace/session',
  );
  assert.equal((await managerSession.json()).role, 'manager');
  assert.equal(
    (await manager.request.get(host + '/api/studio/session')).status(),
    403,
  );
  await managerContext.close();
  console.log(
    'Chrome verified password recovery and invitation acceptance with a fixture mail transport and manager scope.',
  );
} finally {
  await browser?.close();
  app?.emit('shutdown');
  apiServer.closeAllConnections();
  apiServer.close();
  publicServer.closeAllConnections();
  publicServer.close();
  server.closeAllConnections();
  server.close();
  await db.dropDatabase().catch(() => undefined);
  await client.close();
  await rm(backupFolder, { recursive: true, force: true });
}
