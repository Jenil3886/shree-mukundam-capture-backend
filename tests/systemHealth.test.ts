import { privateLocalStorage } from '../server/quotationArtifacts.js';
import { storageLevel, measureArchive } from '../server/systemHealth.js';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './crewFixture.js';

const {
  STUDIO_TEST_ROOT: root,
  STUDIO_TEST_CHROME: chrome,
  STUDIO_TEST_ARTIFACTS: output,
} = process.env;
const enabled = Boolean(process.env.IAM_TEST_MONGODB_URI);

test(
  'System Health is owner-only and reports measured states without configuration values',
  { skip: !enabled },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'shree-health-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const backupStatusFile = join(folder, 'status.json');
    const lastSuccess = new Date().toISOString();
    await writeFile(
      backupStatusFile,
      JSON.stringify({ lastSuccess, secret: 'fixture-credential' }),
      { mode: 0o600 },
    );
    const f = await fixture(
      t,
      root && join(root, 'dist'),
      undefined,
      undefined,
      { backupStatusFile, frontendErrorReporting: true },
    );
    const url = f.origin + '/api/workspace/system-health';
    const anonymous = await fetch(url);
    assert.equal(anonymous.status, 401);
    assert.match(anonymous.headers.get('cache-control')!, /no-store/);
    for (const role of ['manager', 'editor', 'portfolio-editor'])
      assert.equal(
        (await f.call('system-health', undefined, role)).status,
        403,
      );
    assert.equal(
      (await fetch(url, { headers: { Origin: 'http://localhost:5175' } }))
        .status,
      403,
    );
    const response = await f.call('system-health');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control')!, /private.*no-store/);
    const raw = await response.text();
    assert.ok(!raw.includes(folder) && !raw.includes('fixture-credential'));
    const health = JSON.parse(raw);
    assert.match(health.version, /^\d+\.\d+\.\d+$/);
    assert.equal(health.environment, 'test');
    assert.equal(health.services.api.status, 'operational');
    assert.equal(health.services.mongo.status, 'operational');
    assert.equal(health.services.email.status, 'not-configured');
    assert.equal(health.services.cloudinary.status, 'not-configured');
    assert.equal(health.services.renderer.status, 'not-configured');
    assert.equal(health.services.documents.totalBytes, undefined);
    assert.equal(health.services.backups.lastSuccess, undefined);
    assert.equal(health.services.backups.status, 'unverified');
    assert.equal(
      (await f.call('system-health/verify', { provider: 'email' })).status,
      409,
    );
    const telemetry = (origin: string, body: object) =>
      fetch(f.origin + '/api/frontend-errors', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal(
      (
        await telemetry('http://unrelated.test', {
          application: 'studio',
          kind: 'render',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await telemetry(f.origin, {
          application: 'studio',
          kind: 'fixture-credential',
        })
      ).status,
      400,
    );
    assert.equal(
      (await telemetry(f.origin, { application: 'studio', kind: 'render' }))
        .status,
      204,
    );
  },
);
test('Storage boundaries', () => {
  assert.equal(storageLevel(79.9, 80, 95), 'normal');
  assert.equal(storageLevel(80, 80, 95), 'warning');
  assert.equal(storageLevel(95, 80, 95), 'critical');
  assert.equal(storageLevel(70, 60, 90), 'warning');
});
test(
  'Only explicit owner checks contact the selected service',
  { skip: !enabled },
  async (t) => {
    const folder = await mkdtemp(join(tmpdir(), 'health-documents-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    await writeFile(join(folder, 'a'.repeat(64) + '.pdf'), Buffer.alloc(12345));
    await writeFile(join(folder, 'other.pdf'), Buffer.alloc(10));
    assert.equal((await measureArchive(folder))?.bytes, 12345);
    const calls: string[] = [];
    const f = await fixture(
      t,
      root && join(root, 'dist'),
      (origin) => ({
        origin,
        storageDirectory: folder,
        storage: privateLocalStorage(folder),
        renderer: {
          version: 'test',
          async render() {
            throw Error();
          },
        },
      }),
      undefined,
      {
        emailProvider: 'brevo',
        async verifyEmail() {
          calls.push('email');
          return true;
        },
        workspaceAccess: {
          adminEmails: new Set(),
          mail: {
            async verify() {
              calls.push('unexpected verify');
              return true;
            },
            async send() {
              calls.push('send');
            },
          },
        },
        storage: {
          async verify() {
            calls.push('cloudinary');
            throw Error('fixture-credential');
          },
          async upload() {
            calls.push('upload');
            throw Error();
          },
          async remove() {
            calls.push('remove');
          },
        },
      },
    );
    const path = 'system-health/verify';
    const email = { provider: 'email' };
    assert.equal(
      (
        await fetch(f.origin + '/api/workspace/' + path, {
          method: 'POST',
          headers: { Origin: f.origin },
        })
      ).status,
      401,
    );
    for (const role of ['manager', 'editor', 'portfolio-editor'])
      assert.equal((await f.call(path, email, role)).status, 403);
    assert.equal((await f.call(path, { provider: 'other' })).status, 400);
    const initial = (await (await f.call('system-health')).json()).services;
    assert.equal(initial.email.status, 'unverified');
    assert.equal(initial.email.provider, 'brevo');
    assert.equal(initial.cloudinary.status, 'unverified');
    assert.equal(initial.documents.archive.count, 1);
    assert.equal(initial.documents.archive.bytes, 12345);
    assert.equal(
      initial.documents.usedBytes + initial.documents.availableBytes <=
        initial.documents.totalBytes,
      true,
    );
    assert.deepEqual(calls, []);
    const fail = await f.call(path, { provider: 'cloudinary' });
    const body = await fail.text();
    assert.ok(!body.includes('fixture-credential'));
    assert.equal(JSON.parse(body).services.cloudinary.status, 'unavailable');
    assert.equal((await f.call(path, { provider: 'cloudinary' })).status, 429);
    assert.deepEqual(calls, ['cloudinary']);
    await f.restart();
    if (!root || !chrome) {
      assert.equal(
        (await (await f.call(path, email)).json()).services.email.status,
        'operational',
      );
      assert.deepEqual(calls, ['cloudinary', 'email']);
      return;
    }
    const require = createRequire(join(root, 'package.json'));
    const { chromium } =
      require('playwright-core') as typeof import('../../shree-mukundam-studio/node_modules/playwright-core/index.js');
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const desktop = await browser.newPage({
      viewport: { width: 1440, height: 1000 },
      colorScheme: 'light',
    });
    const signIn = async (page: typeof desktop, role: string) => {
      await page.goto(f.origin + '/settings/system-health');
      await page.locator('input[name=email]').fill(role + '@example.test');
      await page.locator('input[name=password]').fill(f.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    };
    const requests: string[] = [];
    desktop.on('request', (request) => {
      if (request.url().includes('/workspace/system-health'))
        requests.push(request.method());
    });
    await signIn(desktop, 'owner');
    await desktop
      .getByRole('heading', { name: 'Services', exact: true })
      .waitFor();
    if (output)
      await desktop.screenshot({
        path: join(output, 'system-health-desktop.png'),
        fullPage: true,
      });
    await desktop.setViewportSize({ width: 768, height: 950 });
    await desktop.getByText('Backup and recovery').waitFor();
    assert.equal(
      await desktop.evaluate(() => document.documentElement.scrollWidth),
      768,
    );
    await desktop.setViewportSize({ width: 390, height: 844 });
    await desktop
      .getByRole('heading', { name: 'System Health', exact: true })
      .waitFor();
    assert.equal(
      await desktop.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    if (output) {
      await desktop.setViewportSize({ width: 390, height: 1250 });
      await desktop.screenshot({
        path: join(output, 'system-health-mobile.png'),
        fullPage: true,
      });
      await desktop.setViewportSize({ width: 390, height: 844 });
    }

    assert.deepEqual(requests, ['GET']);
    if (output) {
      await desktop.evaluate(
        () => (document.documentElement.dataset.appearance = 'dark'),
      );
      for (const width of [390, 1440]) {
        await desktop.setViewportSize({
          width,
          height: width === 390 ? 1250 : 1040,
        });
        await desktop.screenshot({
          path: join(
            output,
            'system-health-' +
              (width === 390 ? 'mobile' : 'desktop') +
              '-dark.png',
          ),
          fullPage: true,
        });
      }
    }
    await desktop.getByRole('button', { name: 'Verify Email service' }).click();
    await desktop
      .locator('.health-row')
      .filter({ hasText: 'Email service' })
      .getByText('Operational')
      .waitFor();
    assert.deepEqual(requests, ['GET', 'POST']);
    assert.deepEqual(calls, ['cloudinary', 'email']);
    await desktop.route('**/api/workspace/system-health', (route) =>
      route.fulfill({ status: 503 }),
    );
    await desktop.getByRole('button', { name: 'Refresh', exact: true }).click();
    await desktop
      .getByText('Showing the last successful check.', { exact: false })
      .waitFor();
    await desktop.unroute('**/api/workspace/system-health');
    await desktop.getByRole('button', { name: 'Refresh', exact: true }).click();
    await desktop.getByRole('alert').waitFor({ state: 'hidden' });
    assert.deepEqual(requests, ['GET', 'POST', 'GET', 'GET']);
    assert.deepEqual(calls, ['cloudinary', 'email']);
    const manager = await browser.newPage();
    await signIn(manager, 'manager');
    await manager.waitForURL((url) => url.pathname === '/settings');
    await manager
      .getByRole('heading', { name: 'Settings', exact: true })
      .waitFor();
    assert.equal(
      await manager.getByRole('link', { name: 'System Health' }).count(),
      0,
    );
  },
);
