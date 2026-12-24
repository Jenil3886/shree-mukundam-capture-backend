/* global console, document, Event, process, window */
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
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
const { hashPassword } = await import(
  pathToFileURL(resolve('server/password.ts'))
);
const {
  STUDIO_TEST_CHROME,
  AUTH_TEST_FRONTENDS,
  AUTH_TEST_TLS_DIR,
  IAM_TEST_MONGODB_URI,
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
const tls = {
  key: await readFile(resolve(AUTH_TEST_TLS_DIR, 'key.pem')),
  cert: await readFile(resolve(AUTH_TEST_TLS_DIR, 'cert.pem')),
};
const publicOrigin = 'https://public.example.test';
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
  const app = await createApp({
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
    hostedFrontends: {
      studio: resolve(AUTH_TEST_FRONTENDS, 'studio'),
      portfolio: resolve(AUTH_TEST_FRONTENDS, 'portfolio'),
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
    app(req, res);
  });
  browser = await chromium.launch({
    executablePath: STUDIO_TEST_CHROME,
    args: [
      '--host-resolver-rules=MAP studio.test 127.0.0.1',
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
    'Chrome verified a closed backend listener and recovery on the same port.',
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
  server.closeAllConnections();
  server.close();
  await db.dropDatabase().catch(() => undefined);
  await client.close();
}
