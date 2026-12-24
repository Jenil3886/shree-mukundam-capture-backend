import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  realpath,
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  rm,
  copyFile,
  symlink,
  rename,
} from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture } from './crewFixture.js';
import { backupConfig } from '../server/backupManagement.js';

test(
  'Owner backup inventory, verification, retention, encrypted stream and scoped deletion',
  { skip: !process.env.IAM_TEST_MONGODB_URI },
  async (t) => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), 'shree-managed-'),
    );
    t.after(() => rm(root, { recursive: true, force: true }));
    const [primary, secondary, scratch, docs, key, uri] = [
      'primary',
      'secondary',
      'scratch',
      'docs',
      'key',
      'uri',
    ].map((s) => join(root, s));
    for (const path of [primary, secondary, scratch, docs])
      await mkdir(path, { mode: 0o700 });
    await writeFile(uri, process.env.IAM_TEST_MONGODB_URI!, { mode: 0o600 });
    await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 });
    const env = {
      PATH: process.env.PATH,
      SHREE_BACKUP_KEY_FILE: key,
      SHREE_BACKUP_DESTINATION: primary,
      SHREE_BACKUP_SECONDARY: secondary,
      SHREE_BACKUP_SCRATCH: scratch,
      SHREE_BACKUP_MONGO_URI_FILE: uri,
      SHREE_BACKUP_DOCUMENTS: docs,
      SHREE_BACKUP_WRITERS_STOPPED: 'yes',
    };
    const config = backupConfig(env)!;
    const studio = process.env.STUDIO_TEST_ROOT;
    const f = await fixture(
      t,
      studio && join(studio, 'dist'),
      undefined,
      undefined,
      {
        backupOptions: config,
      },
    );
    const list = async () => (await f.call('backups')).json();
    const job = async (
      action: string,
      token: string,
      body?: object,
      role = 'owner',
    ) => f.call('backups/' + token + '/' + action, body, role);
    assert.equal(
      (await fetch(f.origin + '/api/workspace/backups')).status,
      401,
    );
    for (const role of ['manager', 'editor', 'portfolio-editor'])
      assert.equal((await f.call('backups', undefined, role)).status, 403);
    assert.equal((await list()).summary.count, 0);
    const plan = {
      frequency: 'Weekly',
      day: 'Tue',
      time: '03:00',
      location: 1,
    };
    assert.equal(
      (await f.call('backups/plan', { ...plan, path: root })).status,
      400,
    );
    assert.equal((await f.call('backups/plan', plan, 'manager')).status, 403);
    assert.equal((await f.call('backups/plan', plan)).status, 200);
    assert.deepEqual((await list()).plan, plan);
    const capture = async () =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            ['scripts/backup.mjs', 'backup'],
            { env: { ...env, SHREE_BACKUP_MONGO_DB: f.db.databaseName } },
          )
        ).stdout,
      );
    const pdf = join(docs, 'a'.repeat(64) + '.pdf');
    await writeFile(pdf, 'synthetic');
    let first, second;
    await f.restart(async () => {
      first = await capture();
      second = await capture();
    });
    assert.ok(first && second);
    const original = join(primary, first.archive);
    const copy = join(secondary, first.archive);
    const partial = join(secondary, '.' + first.archive + '.partial');
    await writeFile(partial, 'partial');
    assert.ok(
      (await list()).items.some(
        (i: { state: string }) => i.state === 'Incomplete',
      ),
    );
    await rm(partial);
    await copyFile(original, copy);
    const unrelated = join(primary, 'other.pdf');
    await writeFile(unrelated, 'untouched');
    const snapshot = await list();
    assert.equal(snapshot.summary.count, 3);
    assert.equal(snapshot.summary.verified, 2);
    assert.equal(snapshot.destinations[1].bytes, (await readFile(copy)).length);
    assert.ok(!JSON.stringify(snapshot).includes(key));
    const candidate = snapshot.items.find(
      (i: { location: number }) => i.location === 1,
    );
    const confirm = { confirm: candidate.id, password: f.password };
    for (const [action, body] of [
      ['download', undefined],
      ['delete', confirm],
      ['verify', {}],
    ] as const)
      assert.equal(
        (await job(action, candidate.token, body, 'manager')).status,
        403,
      );
    assert.equal((await job('delete', '%2e%2e%2ffile', confirm)).status, 404);
    assert.equal((await job('download', candidate.token)).status, 409);
    const check = await job('verify', candidate.token, {});
    assert.equal(check.status, 200);
    assert.equal((await check.json()).summary.verified, 3);
    const download = await job('download', candidate.token);
    assert.equal(download.status, 200);
    assert.deepEqual(
      Buffer.from(await download.arrayBuffer()),
      await readFile(copy),
    );
    assert.equal(
      (await job('delete', candidate.token, { ...confirm, password: 'wrong' }))
        .status,
      409,
    );
    // The streamed response may finish before its audit and lock cleanup.
    const deadline = Date.now() + 5000;
    while ((await list()).busy && Date.now() < deadline) await delay(20);
    assert.equal((await list()).busy, undefined);
    assert.equal(
      (await job('delete', candidate.token, { ...confirm, password: 'wrong' }))
        .status,
      409,
    );
    const lock = join(primary, '.backup.lock');
    await mkdir(lock);
    assert.equal((await job('verify', candidate.token, {})).status, 409);
    assert.equal((await job('delete', candidate.token, confirm)).status, 409);
    await rm(lock, { recursive: true });
    config.days = 7;
    await f.restart();
    assert.equal((await job('delete', candidate.token, confirm)).status, 409);
    config.days = 0;
    config.minimum = 3;
    await f.restart();
    assert.equal((await job('delete', candidate.token, confirm)).status, 409);
    config.minimum = 1;
    await f.restart();
    assert.equal((await job('delete', candidate.token, confirm)).status, 200);
    await assert.rejects(readFile(copy));
    assert.equal(
      (await readFile(original)).subarray(0, 8).toString(),
      'SHREEBK1',
    );
    const latest = (await list()).items[0];
    assert.equal(
      (await job('delete', latest.token, { ...confirm, confirm: latest.id }))
        .status,
      200,
    );
    const last = (await list()).items[0];
    assert.equal(
      (await job('delete', last.token, { ...confirm, confirm: last.id }))
        .status,
      409,
    );
    const health = (await (await f.call('system-health')).json()).services
      .backups;
    assert.equal(
      JSON.parse(await readFile(join(primary, 'status.json'), 'utf8')).verified
        .archive,
      first.archive,
    );
    assert.equal(health.count, 1);
    assert.equal(health.lastSuccess, last.created);
    assert.equal(health.bytes, last.size);
    assert.equal(
      await f.c.workspaceAudit.countDocuments({
        action: 'backup.delete',
        result: 'success',
      }),
      2,
    );
    assert.equal(
      await f.c.workspaceAudit.countDocuments({
        action: 'backup.download',
        result: 'success',
      }),
      1,
    );
    await rename(original, original + '.away');
    assert.equal((await list()).items[0].state, 'Missing');
    await symlink(unrelated, original);
    assert.equal((await list()).items[0].state, 'Blocked');
    assert.equal((await job('delete', last.token, confirm)).status, 409);
    assert.equal(await readFile(unrelated, 'utf8'), 'untouched');
    assert.equal(await readFile(pdf, 'utf8'), 'synthetic');
    await rm(original);
    const bytes = await readFile(original + '.away');
    bytes[bytes.length - 1] ^= 1;
    await writeFile(original, bytes);
    const changed = (await list()).items[0];
    assert.equal(changed.state, 'Changed');
    assert.equal((await job('verify', changed.token, {})).status, 409);
    assert.equal((await list()).items[0].state, 'Failed');
    bytes[bytes.length - 1] ^= 1;
    await writeFile(original, bytes);
    let single = (await list()).items[0];
    assert.equal((await job('verify', single.token, {})).status, 200);
    single = (await list()).items[0];
    assert.equal(single.canDelete, true);
    assert.equal(single.lastVerified, true);
    assert.equal(single.requiresOverride, true);
    const final = {
      confirm: single.id,
      password: f.password,
      overrideProtection: true,
      confirmLast: true,
    };
    assert.equal(
      (await job('delete', single.token, { ...final, confirmLast: false }))
        .status,
      409,
    );
    assert.equal(
      (
        await job('delete', single.token, {
          ...final,
          overrideProtection: false,
        })
      ).status,
      409,
    );
    assert.equal(
      (await job('delete', single.token, { ...final, password: 'incorrect' }))
        .status,
      409,
    );
    assert.equal((await list()).summary.count, 1);
    const protection = {
      minimum: 0,
      days: 0,
      protectLast: true,
      password: f.password,
    };
    assert.equal(
      (await f.call('backups/policy', protection, 'manager')).status,
      403,
    );
    assert.equal(
      (await f.call('backups/policy', { ...protection, password: 'wrong' }))
        .status,
      409,
    );
    assert.equal(
      (await f.call('backups/policy', { ...protection, minimum: -1 })).status,
      400,
    );
    assert.equal((await f.call('backups/policy', protection)).status, 200);
    await f.restart();
    assert.equal((await list()).minimum, 0);
    assert.equal((await list()).protectLast, true);
    if (studio && process.env.STUDIO_TEST_CHROME) {
      const { chromium } = await import(
        join(studio, 'node_modules/playwright-core/index.mjs')
      );
      const browser = await chromium.launch({
        executablePath: process.env.STUDIO_TEST_CHROME,
      });
      try {
        const page = await browser.newPage({
          viewport: { width: 1440, height: 1000 },
        });
        await page.goto(f.origin + '/settings/backups');
        await page.locator('[name=email]').fill('owner@example.test');
        await page.locator('[name=password]').fill(f.password);
        await page
          .getByRole('button', { name: 'Sign in', exact: true })
          .click();
        const remove = page.getByRole('button', {
          name: 'Delete ' + single.id,
          exact: true,
        });
        await remove.click();
        await page
          .getByText(
            'This is your last verified backup. Deleting it will leave your studio without a recovery copy.',
            { exact: true },
          )
          .waitFor();
        await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        assert.equal((await list()).summary.count, 1);
        await page
          .getByText('Schedule and retention', { exact: false })
          .first()
          .click();
        await page
          .getByRole('spinbutton', { name: 'Retention days', exact: true })
          .fill('2');
        const settings = page
          .getByRole('button', { name: 'Save protection settings' })
          .locator('..');
        await settings.locator('input[type=password]').fill(f.password);
        await page
          .getByRole('button', { name: 'Save protection settings' })
          .click();
        await page
          .getByText('Settings saved. Scheduling remains off.')
          .waitFor();
        assert.equal((await list()).days, 2);
        await page
          .getByRole('spinbutton', { name: 'Retention days', exact: true })
          .fill('0');
        await settings.locator('input[type=password]').fill(f.password);
        await page
          .getByRole('button', { name: 'Save protection settings' })
          .click();
        await page
          .getByText('Settings saved. Scheduling remains off.')
          .waitFor();
        await remove.click();
        for (const [width, theme] of [
          [1440, 'light'],
          [390, 'dark'],
        ] as const) {
          await page.setViewportSize({ width, height: 1000 });
          await page.evaluate(
            (t) => (document.documentElement.dataset.appearance = t),
            theme,
          );
          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth),
            width,
          );
          if (process.env.STUDIO_TEST_ARTIFACTS)
            await page.screenshot({
              path: join(
                process.env.STUDIO_TEST_ARTIFACTS,
                'last-backup-' + theme + '.png',
              ),
              fullPage: true,
            });
        }
        const dialog = page.getByRole('dialog');
        await dialog.locator('input[type=password]').fill(f.password);
        for (const checkbox of await dialog
          .locator('input[type=checkbox]')
          .all())
          await checkbox.check();
        await page
          .getByRole('button', { name: 'Delete permanently', exact: true })
          .click();
        await page
          .getByText('No backup archives yet.', { exact: false })
          .waitFor();
      } finally {
        await browser.close();
      }
    } else {
      assert.equal((await job('delete', single.token, final)).status, 200);
    }
    await assert.rejects(readFile(original));
    const empty = await list();
    assert.equal(empty.items.length, 0);
    assert.equal(empty.summary.count, 0);
    assert.equal(empty.summary.bytes, 0);
    assert.equal(empty.summary.verified, 0);
    assert.equal(
      (await (await f.call('system-health')).json()).services.backups.count,
      0,
    );
    assert.equal(
      await f.c.workspaceAudit.countDocuments({
        action: 'backup.delete-override',
        result: 'success',
      }),
      1,
    );
    assert.equal(await readFile(pdf, 'utf8'), 'synthetic');
    assert.ok((await readFile(key)).length > 0);
  },
);
