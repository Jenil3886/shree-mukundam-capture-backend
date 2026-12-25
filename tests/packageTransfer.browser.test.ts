import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './crewFixture.js';
import {
  sampleCollections,
  type PackageInput,
} from '../server/samplePackageModel.js';

const {
  IAM_TEST_MONGODB_URI: uri,
  STUDIO_TEST_ROOT: root,
  STUDIO_TEST_CHROME: chrome,
  STUDIO_TEST_ARTIFACTS: artifacts,
} = process.env;
test(
  'Owner exports a selected package and imports it with preview, cancellation and repeat protection in desktop/mobile themes',
  { skip: !uri || !root || !chrome },
  async (t) => {
    const source = await fixture(t, join(root!, 'dist'));
    const target = await fixture(t, join(root!, 'dist'));
    const sourceCollections = sampleCollections(source.db),
      targetCollections = sampleCollections(target.db);
    const category = randomUUID(),
      id = randomUUID();
    const data: PackageInput = {
      name: 'Portable wedding',
      categoryId: category,
      description: 'Synthetic full package',
      duration: '8 hours',
      coverageDays: 1,
      exclusions: 'Travel separate',
      order: 1,
      visibility: 'public',
      showPrice: true,
      whatsapp: '',
      scope: {
        events: [
          {
            id: randomUUID(),
            name: 'Ceremony',
            coverage: ['Photography'],
            crewRequirements: [
              {
                code: 'candidPhotographer',
                label: 'Candid Photographer',
                quantity: 2,
              },
            ],
            requirements: [],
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
    await sourceCollections.packageCategories.insertOne({
      _id: category,
      name: 'Wedding',
      key: 'wedding',
      order: 0,
    });
    await sourceCollections.packageHeads.insertOne({
      _id: id,
      name: data.name,
      categoryId: category,
      order: 1,
      version: 1,
      revision: 1,
      archived: false,
      token: randomUUID(),
    });
    await sourceCollections.packageVersions.insertOne({
      _id: id + ':1',
      packageId: id,
      version: 1,
      token: randomUUID(),
      savedAt: new Date(),
      data,
    });
    const require = createRequire(join(root!, 'package.json'));
    const { chromium } =
      require('playwright-core') as typeof import('../../shree-mukundam-studio/node_modules/playwright-core/index.js');
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    if (artifacts) await mkdir(artifacts, { recursive: true });
    const sourceContext = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    const targetContext = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
    });
    t.after(() => sourceContext.close());
    t.after(() => targetContext.close());
    const left = await sourceContext.newPage(),
      right = await targetContext.newPage();
    async function login(page: typeof left, f: typeof source) {
      await page.goto(f.origin + '/estimates/packages');
      await page.locator('input[name=email]').fill('owner@example.test');
      await page.locator('input[name=password]').fill(f.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page
        .getByRole('heading', { name: 'Photography Packages', exact: true })
        .waitFor();
      await page
        .getByRole('button', { name: 'Export Packages', exact: true })
        .waitFor();
    }
    await login(left, source);
    await left
      .getByRole('checkbox', { name: 'Select Portable wedding', exact: true })
      .check();
    await left
      .getByRole('button', { name: 'Export Packages', exact: true })
      .click();
    const downloadPromise = left.waitForEvent('download');
    await left
      .getByRole('button', { name: 'Download JSON', exact: true })
      .click();
    const download = await downloadPromise;
    const contents = await readFile((await download.path())!);
    const exported = JSON.parse(contents.toString());
    assert.equal(exported.packages.length, 1);
    assert.equal(exported.packages[0].data.name, 'Portable wedding');
    await login(right, target);
    async function choose() {
      await right
        .getByRole('button', { name: 'Import Packages', exact: true })
        .click();
      await right
        .getByLabel('Package JSON file', { exact: true })
        .setInputFiles({
          name: 'packages.json',
          mimeType: 'application/json',
          buffer: contents,
        });
      await right
        .getByLabel('Import action for Portable wedding', { exact: true })
        .waitFor();
    }
    await choose();
    await right
      .getByRole('dialog', { name: 'Import Packages', exact: true })
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    assert.equal(await targetCollections.packageHeads.countDocuments(), 0);
    await choose();
    assert.equal(
      await right.getByLabel('Import action for Portable wedding').inputValue(),
      'import',
    );
    if (artifacts)
      await right.screenshot({
        path: join(artifacts, 'import-preview-desktop-light.png'),
      });
    await right
      .getByRole('button', { name: 'Confirm import (1)', exact: true })
      .click();
    await right
      .getByRole('heading', { name: 'Import complete', exact: true })
      .waitFor();
    assert.equal(await targetCollections.packageHeads.countDocuments(), 1);
    const imported = (await targetCollections.packageHeads.findOne({}))!;
    assert.notEqual(imported._id, id);
    assert.equal(imported.websiteVersion, null);
    await right.getByRole('button', { name: 'Done', exact: true }).click();
    await right
      .getByRole('link', { name: 'Portable wedding', exact: true })
      .waitFor();
    await choose();
    assert.equal(
      await right.getByLabel('Import action for Portable wedding').inputValue(),
      'skip',
    );
    assert.equal(
      await right
        .getByRole('button', { name: 'Confirm import (0)', exact: true })
        .isEnabled(),
      false,
    );
    await right
      .getByLabel('Import action for Portable wedding')
      .selectOption('update');
    assert.equal(
      await right
        .getByRole('button', { name: 'Confirm import (1)', exact: true })
        .isEnabled(),
      false,
    );
    await right.setViewportSize({ width: 390, height: 844 });
    await right.evaluate(() => {
      document.documentElement.dataset.appearance = 'dark';
    });
    assert.equal(
      await right.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    if (artifacts)
      await right.screenshot({
        path: join(artifacts, 'import-existing-mobile-dark.png'),
      });
    await right
      .getByRole('dialog', { name: 'Import Packages', exact: true })
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    assert.equal(await targetCollections.packageVersions.countDocuments(), 1);
    // Invalid files fail before confirmation and do not create business records.
    await right
      .getByRole('button', { name: 'Import Packages', exact: true })
      .click();
    await right.getByLabel('Package JSON file').setInputFiles({
      name: 'invalid.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{not-json'),
    });
    await right
      .getByRole('alert')
      .filter({ hasText: 'not valid JSON' })
      .waitFor();
    assert.equal(await targetCollections.packageHeads.countDocuments(), 1);
  },
);
