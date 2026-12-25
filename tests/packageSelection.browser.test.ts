import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './crewFixture.js';
import {
  sampleCollections,
  packageInput,
  type PackageInput,
} from '../server/samplePackageModel.js';

const {
  IAM_TEST_MONGODB_URI: uri,
  STUDIO_TEST_ROOT: root,
  STUDIO_TEST_CHROME: chrome,
  STUDIO_TEST_ARTIFACTS: artifacts,
} = process.env;

test(
  'Owner selects all filtered packages across pages, exports exact IDs and clears a mixed selection on desktop and mobile',
  { skip: !uri || !root || !chrome },
  async (t) => {
    const f = await fixture(t, join(root!, 'dist'));
    const c = sampleCollections(f.db);
    const category = randomUUID(),
      otherCategory = randomUUID();
    await c.packageCategories.insertMany([
      {
        _id: category,
        name: 'Selection Wedding',
        key: 'selection-wedding',
        order: 0,
      },
      { _id: otherCategory, name: 'Portrait', key: 'portrait', order: 1 },
    ]);
    const expected: string[] = [];
    const data: PackageInput = {
      name: '',
      categoryId: category,
      description: 'Disposable selection fixture',
      duration: '8 hours',
      coverageDays: 1,
      exclusions: '',
      order: 0,
      visibility: 'private',
      showPrice: true,
      whatsapp: '',
      scope: {
        events: [
          {
            id: randomUUID(),
            name: 'Wedding',
            coverage: ['Photography'],
            requirements: [],
            crewRequirements: [],
          },
        ],
        deliverables: [],
        basePaise: 2500000,
        lines: [],
        discount: { mode: 'fixed', value: 0 },
        tax: { treatment: 'inactive', note: '' },
        milestones: [],
        clauses: [],
      },
    };
    async function add(
      name: string,
      group = category,
      archived = false,
      published = false,
    ) {
      const id = randomUUID();
      await c.packageHeads.insertOne({
        _id: id,
        name,
        categoryId: group,
        order: 0,
        version: 1,
        revision: 1,
        archived,
        token: randomUUID(),
        ...(published && { current: 1 }),
      });
      await c.packageVersions.insertOne({
        _id: id + ':1',
        packageId: id,
        version: 1,
        token: randomUUID(),
        savedAt: new Date(),
        data: packageInput.parse({ ...data, name, categoryId: group }),
      });
      return id;
    }
    for (let n = 0; n < 45; n++)
      expected.push(
        await add('Selection Wedding ' + String(n).padStart(2, '0')),
      );
    await add('Selection Wedding other category', otherCategory);
    await add('Selection Wedding published', category, false, true);
    const archivedId = await add('Selection Wedding archived', category, true);
    await add('Unrelated package');
    const query = new URLSearchParams({
      q: 'Selection Wedding',
      category,
      status: 'draft',
    });
    for (const page of [1, 2]) {
      const response = await f.call('packages?' + query + '&page=' + page);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('cache-control')!, /no-store/);
      const body = await response.json();
      assert.deepEqual(new Set(body.matchingIds), new Set(expected));
      assert.equal(body.packages.length, page === 1 ? 40 : 5);
    }
    const manager = await (
      await f.call('packages?' + query, undefined, 'manager')
    ).json();
    assert.equal(manager.matchingIds, undefined);
    const archived = await (
      await f.call(
        'packages?' +
          new URLSearchParams({
            q: 'Selection Wedding',
            category,
            status: 'archived',
          }),
      )
    ).json();
    assert.deepEqual(archived.matchingIds, [archivedId]);

    const require = createRequire(join(root!, 'package.json'));
    const { chromium } =
      require('playwright-core') as typeof import('../../shree-mukundam-studio/node_modules/playwright-core/index.js');
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();
    await page.goto(f.origin + '/estimates/packages');
    await page.locator('input[name=email]').fill('owner@example.test');
    await page.locator('input[name=password]').fill(f.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page
      .getByRole('heading', { name: 'Photography Packages', exact: true })
      .waitFor();
    await page
      .getByRole('searchbox', { name: 'Search packages' })
      .fill('Selection Wedding');
    await page
      .getByRole('combobox', { name: 'Category', exact: true })
      .selectOption(category);
    await page
      .getByRole('combobox', { name: 'Package status' })
      .selectOption('draft');
    const all = page.getByRole('checkbox', {
      name: 'Select all matching packages',
      exact: true,
    });
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLInputElement>('thead input')?.disabled ===
          false &&
        document.querySelectorAll('tbody input[type=checkbox]').length === 40,
    );
    const first = page.getByRole('checkbox', {
      name: 'Select Selection Wedding 00',
      exact: true,
    });
    await first.check();
    assert.equal(
      await all.evaluate((el) => (el as HTMLInputElement).indeterminate),
      true,
    );
    await all.check();
    await page.getByText('45 selected for export.', { exact: false }).waitFor();
    assert.equal(await all.isChecked(), true);
    await page.getByRole('button', { name: 'Next', exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll('tbody input[type=checkbox]').length === 5,
    );
    assert.equal(await all.isChecked(), true);
    const remaining = page.locator('tbody input[type=checkbox]');
    assert.deepEqual(
      await remaining.evaluateAll((els) =>
        els.map((el) => (el as HTMLInputElement).checked),
      ),
      Array(5).fill(true),
    );
    await remaining.first().uncheck();
    await page.getByText('44 selected for export.', { exact: false }).waitFor();
    assert.equal(
      await all.evaluate((el) => (el as HTMLInputElement).indeterminate),
      true,
    );
    await all.check();
    await page.getByText('45 selected for export.', { exact: false }).waitFor();
    await page
      .getByRole('button', { name: 'Export Packages', exact: true })
      .click();
    assert.equal(
      await page
        .getByRole('radio', { name: 'Selected packages (45)', exact: true })
        .isChecked(),
      true,
    );
    const downloadPromise = page.waitForEvent('download');
    await page
      .getByRole('button', { name: 'Download JSON', exact: true })
      .click();
    const bundle = JSON.parse(
      await readFile((await (await downloadPromise).path())!, 'utf8'),
    );
    assert.deepEqual(
      new Set(bundle.packages.map((item: { key: string }) => item.key)),
      new Set(expected),
    );
    await page.getByRole('button', { name: 'Previous', exact: true }).click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll('tbody input[type=checkbox]').length === 40,
    );
    if (artifacts) {
      await mkdir(artifacts, { recursive: true });
      await page.screenshot({
        path: join(artifacts, 'selection-desktop-light.png'),
      });
    }
    await all.uncheck();
    assert.equal(
      await page
        .getByRole('button', { name: 'Clear selection', exact: true })
        .count(),
      0,
    );
    assert.equal(await first.isChecked(), false);
    await first.check();
    await page
      .getByRole('button', { name: 'Clear selection', exact: true })
      .click();
    assert.equal(await first.isChecked(), false);
    for (const width of [820, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => {
        document.documentElement.dataset.appearance = 'dark';
      });
      assert.equal(
        await page.evaluate(() =>
          getComputedStyle(document.documentElement)
            .getPropertyValue('--surface')
            .trim(),
        ),
        '32 32 32',
      );
      assert.equal(await all.isVisible(), true);
      await all.check();
      await first.uncheck();
      assert.equal(
        await all.evaluate((el) => (el as HTMLInputElement).indeterminate),
        true,
      );
      const positions = await page
        .locator('thead input, tbody tr:first-child input')
        .evaluateAll((els) => els.map((el) => el.getBoundingClientRect().x));
      assert.ok(
        Math.abs(positions[0] - positions[1]) <= 2,
        'header and individual checkbox alignment',
      );
      assert.equal(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
        true,
      );
      if (artifacts)
        await page.screenshot({
          path: join(artifacts, 'selection-' + width + '-dark.png'),
        });
      await all.check();
      await all.uncheck();
    }
    await page
      .getByRole('searchbox', { name: 'Search packages' })
      .fill('No packages match');
    await page.getByText('No packages found.', { exact: false }).waitFor();
    assert.equal(await all.count(), 0);
  },
);
