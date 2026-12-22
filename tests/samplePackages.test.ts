import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chromeQuotationRenderer,
  privateLocalStorage,
} from '../server/quotationArtifacts.js';
import { defaultConfiguration } from '../server/quotationContent.js';
import {
  importedTaxPlaceholder,
  packageInheritsTax,
  sampleCollections,
  type PackageInput,
} from '../server/samplePackageModel.js';
import {
  packageEstimateScope,
  publicPackage,
  quotationPackage,
  sampleDocument,
} from '../server/samplePackageView.js';
import {
  sampleEstimateScope,
  validateScope,
} from '../server/structuredEstimate.js';
import {
  deliveryRules,
  drivePolicy,
  delivery,
  deliveryWording,
} from '../server/packageDelivery.js';
import type { StudioCollections } from '../server/database.js';
import { fixture } from './crewFixture.js';
import { makePackage, plans } from '../scripts/sample-package-library.js';
import { sampleDefaults } from './estimateDefaultsFixture.js';

type BrowserRoute = {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(): Promise<void>;
};

function sample(categoryId: string, name = 'Signature'): PackageInput {
  const first = randomUUID();
  const second = randomUUID();
  return {
    categoryId,
    name,
    description: 'Local verification sample with illustrative prices.',
    duration: 'Up to 8 hours per day',
    coverageDays: 2,
    exclusions: 'Travel and accommodation are quoted separately.',
    order: 0,
    visibility: 'public',
    showPrice: true,
    whatsapp: 'Please review {name} at {link}.',
    scope: {
      events: [
        {
          id: first,
          name: 'Day 01 · Ceremony',
          coverage: ['Photography', 'Video'],
          crewRequirements: [
            {
              code: 'candidPhotographer',
              label: 'Candid Photographer',
              quantity: 1,
            },
            { code: 'cinematographer', label: 'Cinematographer', quantity: 1 },
          ],
          requirements: [
            {
              id: randomUUID(),
              name: 'Camera kit',
              kind: 'equipment',
              source: 'studio',
              quantity: 2,
              variant: '',
              specifications: '',
            },
          ],
        },
        {
          id: second,
          name: 'Day 02 · Reception',
          coverage: ['Photography'],
          crewRequirements: [
            {
              code: 'traditionalPhotographer',
              label: 'Traditional Photographer',
              quantity: 1,
            },
          ],
          requirements: [],
        },
      ],
      deliverables: [
        {
          id: randomUUID(),
          name: 'Edited photographs',
          quantity: 150,
          unit: 'photos',
          specifications: {},
          deliveryMethod: 'Private gallery',
          dependencies: '',
          notes: '',
          coverageMode: 'selected',
          eventIds: [first, second],
          deadline: { anchor: 'event-end', days: 30 },
        },
        {
          id: randomUUID(),
          name: 'Highlight film',
          quantity: 1,
          unit: 'film',
          specifications: { duration: '3–5 minutes' },
          eventId: first,
          deliveryMethod: 'Digital download',
          dependencies: '',
          notes: '',
          deadline: { anchor: 'event-end', days: 45 },
        },
      ],
      basePaise: 4000000,
      lines: [
        {
          id: randomUUID(),
          name: 'Event photography',
          unit: 'day',
          quantity: 2,
          unitPaise: 0,
          state: 'included',
        },
        {
          id: randomUUID(),
          name: 'Engagement portrait album',
          unit: 'copy',
          quantity: 1,
          unitPaise: 350000,
          state: 'optional',
        },
      ],
      discount: { mode: 'fixed', value: 0 },
      tax: {
        treatment: 'inactive',
        note: 'Tax, where applicable, is confirmed on the custom quotation.',
      },
      milestones: [
        {
          id: randomUUID(),
          name: 'Booking advance',
          mode: 'percentage',
          value: 2000,
          due: { anchor: 'booking' },
        },
        {
          id: randomUUID(),
          name: 'Final balance',
          mode: 'remaining',
          value: 0,
          due: { anchor: 'delivery' },
        },
      ],
      clauses: [
        {
          id: randomUUID(),
          topic: 'Booking and payment',
          text: 'Availability is confirmed when the studio issues booking confirmation.',
        },
      ],
    },
  };
}

test('sample projection and PDF share pricing, omit unset dates and hide zero discounts and withheld amounts', () => {
  const data = sample(randomUUID(), '<Signature>');
  data.description =
    'SC-TEST-01 · Internal sample awaiting owner approval. Outdoor portraits available.';
  data.scope.deliverables.push({
    ...data.scope.deliverables[0],
    id: randomUUID(),
    name: 'AI Face Recognition Photo Gallery',
    notes: 'Owner review required before offering face recognition.',
  });
  data.scope.deliverables[0].notes = 'PRIVATE-NOTE-FOR-EDITOR';
  data.scope.deliverables[1].notes =
    'Reference window: 60 days. Owner to confirm.';
  data.scope.deliverables[1].deadline = { anchor: 'event-end', days: 60 };
  const record = {
    _id: randomUUID(),
    packageId: randomUUID(),
    token: randomUUID(),
    savedAt: new Date(),
    data,
    version: 1,
  };
  const item = publicPackage(record, 'Wedding Photography');
  const projected = quotationPackage(record, 'Wedding Photography');
  const converted = packageEstimateScope(record);
  assert.equal(projected.deliverables[1].deadline, '');
  assert.deepEqual(
    converted.deliverables[1].deadline,
    data.scope.deliverables[1].deadline,
  );
  assert.equal(converted.showDeliveryTimelines, false);
  assert.equal(projected.deliverables[0].deadline, '');
  assert.match(
    quotationPackage({ ...record, publishedAt: new Date() }, 'Wedding')
      .deliverables[0].deadline,
    /30 days/,
  );
  assert.ok(converted.deliverables.every(({ notes }) => notes === ''));
  const confirmed = {
    ...record,
    data: {
      ...data,
      scope: { ...data.scope, showDeliveryTimelines: true },
      confirmedDeliveryIds: [data.scope.deliverables[1].id],
    },
  };
  assert.match(
    quotationPackage(confirmed, 'Wedding Photography').deliverables[1].deadline,
    /60 days/,
  );
  assert.deepEqual(packageEstimateScope(confirmed).deliverables[1].deadline, {
    anchor: 'event-end',
    days: 60,
  });
  assert.equal(validateScope(converted).totalPaise, 4000000);
  assert.ok(
    converted.deliverables.every(
      ({ name }) => name !== 'AI Face Recognition Photo Gallery',
    ),
  );
  const legacy = {
    ...data,
    scope: {
      ...data.scope,
      tax: { treatment: 'pending' as const, note: importedTaxPlaceholder },
    },
  };
  assert.equal(packageInheritsTax(legacy), true);
  assert.equal(packageInheritsTax({ ...legacy, inheritTax: false }), false);
  assert.equal(item.price?.totalPaise, 4000000);
  assert.equal(item.payments[0].amountPaise, 800000);
  assert.equal(item.payments[1].amountPaise, 3200000);
  assert.equal(item.services[1].amountPaise, 350000);
  const studio = {
    ...defaultConfiguration,
    name: 'Shree Capture',
    taxStatement: '',
    website: 'http://localhost:5175',
  };
  const html = sampleDocument(
    data.name,
    [{ item: projected, contact: studio }],
    'data:image/png;base64,AAAA',
    '',
  );
  assert.match(html, /&lt;Signature&gt;/);
  assert.match(html, /Day 01/);
  assert.match(html, /Photography Quotation/);
  assert.match(html, /SC-TEST-01/);
  assert.match(html, /Outdoor portraits available/);
  assert.match(html, /Total Package Price/);
  assert.doesNotMatch(
    html,
    /localhost|owner approval|AI Face Recognition|Sample Quotation|Indicative total|PRIVATE-NOTE-FOR-EDITOR/i,
  );
  assert.match(html, /Page " counter\(page\)/);
  assert.doesNotMatch(html, /00-00-0000|>Discount</);
  data.showPrice = false;
  const hidden = quotationPackage(record, 'Wedding Photography');
  const hiddenHtml = sampleDocument(
    data.name,
    [{ item: hidden, contact: studio }],
    '',
    '',
  );
  assert.doesNotMatch(
    JSON.stringify(hidden),
    /(?:total|amount|unit)Paise|350000|4000000/,
  );
  assert.doesNotMatch(hiddenHtml, /₹|40,000|3,500/);
  data.scope.discount = { mode: 'percentage', value: 1000 };
  assert.equal(
    validateScope(sampleEstimateScope(data.scope)).totalPaise,
    3600000,
  );
  assert.throws(
    () =>
      validateScope(
        sampleEstimateScope({
          ...data.scope,
          discount: { mode: 'fixed', value: 5000000 },
        }),
      ),
    /Discount/,
  );
});

const {
  IAM_TEST_MONGODB_URI: mongo,
  STUDIO_TEST_ROOT: studio,
  STUDIO_TEST_CHROME: chrome,
  SAMPLE_PACKAGE_ARTIFACTS: artifacts,
} = process.env;
test(
  'sample packages publish immutable PDFs, enforce visibility and convert via the existing estimate workflow',
  {
    skip: !mongo || !studio || !chrome,
    timeout: 120_000,
  },
  async (t) => {
    assert.match(mongo!, /^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+\//);
    // Keep the loopback API in development when Vite preview initializes in this process.
    process.env.NODE_ENV = 'development';
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'false';
    delete process.env.STUDIO_PUBLIC_PACKAGES;
    const temp = await mkdtemp(join(tmpdir(), 'shree-package-pdf-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    if (artifacts) await mkdir(artifacts, { recursive: true });
    const paths = {
      logo: join(studio!, 'public/brand/shree-capture-dark.png'),
      serif: join(
        studio!,
        'node_modules/@fontsource/cormorant-garamond/files/cormorant-garamond-latin-600-normal.woff2',
      ),
      sans: join(
        studio!,
        'node_modules/@fontsource/dm-sans/files/dm-sans-latin-400-normal.woff2',
      ),
    };
    let renders = 0;
    const renderer = chromeQuotationRenderer(
      chrome!,
      'sample-test-chrome',
      paths,
    );
    const original = renderer.renderDocument!;
    renderer.renderDocument = (html) => {
      renders++;
      return original(html);
    };
    const f = await fixture(t, join(studio!, 'dist'), (origin) => ({
      origin,
      renderer,
      storage: privateLocalStorage(temp),
      logoPath: paths.logo,
    }));
    await f.c.quoteConfiguration.insertOne({
      _id: 'studio',
      revision: 1,
      value: {
        ...defaultConfiguration,
        approved: true,
        whatsapp: '919904113173',
        phone: '+919904113173',
        website: 'https://shree-capture.onrender.com',
        taxStatement: 'Tax is confirmed on the custom quotation.',
        taxApproval: 'Synthetic test tax approval',
      },
    });
    await sampleDefaults(f.c, [
      {
        id: randomUUID(),
        name: 'Booking advance',
        value: 1000,
        paymentTrigger: 'booking',
      },
      {
        id: randomUUID(),
        name: 'Event completion',
        value: 5000,
        paymentTrigger: 'event-end',
      },
      {
        id: randomUUID(),
        name: 'Final delivery',
        value: 4000,
        paymentTrigger: 'delivery',
      },
    ]);
    const initial = await f.current();
    const counters = await f.c.documentNumbers.countDocuments();
    const api = (path: string) => fetch(f.origin + '/api/packages' + path);
    const noAccess = await fetch(f.origin + '/api/workspace/packages');
    assert.equal(noAccess.status, 401);
    assert.equal((await f.call('packages', undefined, 'editor')).status, 403);
    const categoryId = randomUUID();
    const group = {
      requestId: categoryId,
      name: 'Wedding Photography',
      order: 0,
    };
    assert.equal(
      (await f.call('packages/categories', group, 'manager')).status,
      403,
    );
    assert.equal((await f.call('packages/categories', group)).status, 200);
    const c = sampleCollections(f.db);
    async function ok(path: string, body?: object, role = 'owner') {
      const response = await f.call(path, body, role);
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    }
    const setup = await ok('structured-estimates/defaults');
    const initialCatalogue = await ok('structured-estimates/catalog');
    const rate = initialCatalogue.items.find(
      (item: { value: { name: string } }) =>
        item.value.name === 'Additional album',
    );
    assert.ok(rate);
    await ok('structured-estimates/defaults/rate-card/prices', {
      requestId: randomUUID(),
      revision: 0,
      changes: [
        {
          id: rate.id,
          revision: rate.revision,
          included: true,
          base: { unitPaise: rate.value.unitPaise, onRequest: false },
          variants: rate.value.variants.map(
            ({ id, unitPaise }: { id: string; unitPaise: number }) => ({
              id,
              unitPaise,
              onRequest: false,
            }),
          ),
        },
      ],
    });
    const afterRateSave = await ok('structured-estimates/defaults');
    assert.deepEqual(
      afterRateSave.approvedPaymentTerms,
      setup.approvedPaymentTerms,
    );
    async function create(data: PackageInput) {
      const requestId = randomUUID();
      const body = { requestId, data, costPaise: 2234567 };
      const [a, b] = await Promise.all([
        ok('packages', body),
        ok('packages', body),
      ]);
      assert.equal(a.id, requestId);
      assert.deepEqual(a, b);
      return requestId;
    }
    async function perform(key: string, action: string, version?: number) {
      const row = await ok('packages/' + key);
      return ok('packages/' + key + '/actions', {
        requestId: randomUUID(),
        revision: row.revision,
        action,
        version,
      });
    }
    const shared = (token: string) => '/shared/' + token;
    const details = (key: string) => ok('packages/' + key);
    const token = async (key: string, version: number) =>
      (await c.packageVersions.findOne({ _id: key + ':' + version }))!.token;
    const data = sample(categoryId);
    const key = await create(data);
    for (const categoryName of [
      'Ring Ceremony',
      'Pre-Wedding',
      'Baby Shower',
      'Baby Shoot',
      'Newborn All Functions',
    ]) {
      const category = await ok('packages/categories', {
        requestId: randomUUID(),
        name: categoryName,
        order: 1,
      });
      const draft = await create(
        sample(category.id, categoryName + ' synthetic draft'),
      );
      const versions = await ok(
        'packages?category=' + category.id + '&status=draft',
      );
      assert.equal(versions.packages[0].id, draft);
      assert.equal(
        (await api('/shared/' + (await token(draft, 1)))).status,
        404,
      );
    }
    assert.equal((await ok('packages')).conversionEnabled, false);
    const empty = await api('?page=1');
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { categories: [], more: false });
    const emptyCategory = await api('?category=' + categoryId);
    assert.equal(emptyCategory.status, 200);
    assert.deepEqual(await emptyCategory.json(), {
      categories: [],
      more: false,
    });
    assert.equal((await api('?category=' + randomUUID())).status, 404);
    assert.equal((await api('?page=invalid')).status, 422);
    assert.equal((await details(key)).estimatedProfitPaise, 1765433);
    const manager = await ok('packages/' + key, undefined, 'manager');
    assert.equal(Object.hasOwn(manager, 'costPaise'), false);
    assert.equal(
      (
        await f.call(
          'packages',
          { requestId: randomUUID(), data, costPaise: 1 },
          'manager',
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.call(
          'packages/' + key + '/actions',
          { requestId: randomUUID(), revision: 1, action: 'publish' },
          'manager',
        )
      ).status,
      403,
    );
    assert.deepEqual((await (await api('')).json()).categories, []);
    assert.equal((await api(shared(await token(key, 1)))).status, 404);
    const draftPdf = await f.call('packages/' + key + '/1/pdf');
    assert.equal(draftPdf.status, 200, await draftPdf.clone().text());
    assert.match(draftPdf.headers.get('content-type')!, /application\/pdf/);
    await perform(key, 'publish');
    const v1 = await token(key, 1);
    const headToken = (await c.packageHeads.findOne({ _id: key }))!.token;
    const quotationUrl = (token: string) =>
      new URL('/packages/shared/#' + token, 'http://localhost:5175').href;
    const firstPage = (await (await api(shared(v1))).json()).package;
    assert.equal(firstPage.quotationUrl, quotationUrl(v1));
    const environment = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const response = await api(shared(v1));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).package.quotationUrl, undefined);
    } finally {
      process.env.NODE_ENV = environment;
    }
    const firstPdf = await api(shared(v1) + '/pdf');
    assert.equal(firstPdf.status, 200);
    assert.match(
      firstPdf.headers.get('content-disposition')!,
      /Shree-Capture-Wedding-Photography-Signature/,
    );
    const firstBytes = Buffer.from(await firstPdf.arrayBuffer());
    const duplicate = (await perform(key, 'duplicate')).id;
    assert.equal((await details(duplicate)).data.visibility, 'private');
    assert.equal((await details(duplicate)).current, undefined);
    const copied = await details(duplicate);
    await ok('packages', {
      requestId: randomUUID(),
      id: duplicate,
      revision: copied.revision,
      data: {
        ...copied.data,
        scope: {
          ...copied.data.scope,
          tax: { treatment: 'pending', note: '' },
        },
      },
    });
    const pendingTax = await details(duplicate);
    assert.equal(
      (
        await f.call('packages/' + duplicate + '/actions', {
          requestId: randomUUID(),
          revision: pendingTax.revision,
          action: 'publish',
        })
      ).status,
      422,
    );
    assert.equal((await api(shared(await token(duplicate, 2)))).status, 404);
    const filtered = await ok(
      'packages?category=' + categoryId + '&q=Signature',
    );
    assert.equal(filtered.packages.length, 2);
    assert.equal(
      (await ok('packages?q=' + encodeURIComponent('.*'))).packages.length,
      0,
    );
    const newer = { ...data, scope: { ...data.scope, basePaise: 5000000 } };
    await ok('packages', {
      requestId: randomUUID(),
      id: key,
      revision: (await details(key)).revision,
      data: newer,
    });
    assert.equal((await (await api(shared(v1))).json()).package.price, 4000000);
    await perform(key, 'publish');
    const v2 = await token(key, 2);
    const legacyPage = (await (await api(shared(headToken))).json()).package;
    assert.equal(legacyPage.price, 5000000);
    assert.equal(legacyPage.quotationUrl, quotationUrl(v2));
    assert.equal(legacyPage.token, v2);
    assert.equal(
      (await (await api(shared(v1))).json()).package.quotationUrl,
      firstPage.quotationUrl,
    );
    // Older rows rely on their original publication state until the first website change.
    await c.packageHeads.updateOne(
      { _id: key },
      { $unset: { websiteVersion: '' } },
    );
    const listing = await (await api('')).json();
    assert.equal(listing.categories[0].packages[0].price, 5000000);
    assert.doesNotMatch(
      JSON.stringify(listing),
      /2234567|1765433|costPaise|requirements|unitPaise/,
    );
    assert.deepEqual(
      Buffer.from(await (await api(shared(v1) + '/pdf')).arrayBuffer()),
      firstBytes,
    );
    const linkOnly = await create({
      ...sample(categoryId, 'Studio Preview (copy)'),
      visibility: 'link',
      showPrice: false,
    });
    const privateKey = await create({
      ...sample(categoryId, 'Private Draft'),
      visibility: 'private',
    });
    const extra = await create({
      ...sample(categoryId, 'Essential'),
      order: 2,
    });
    for (const other of [linkOnly, privateKey, extra])
      await perform(other, 'publish');
    const linkToken = await token(linkOnly, 1);
    const link = await api(shared(linkToken));
    assert.equal(link.status, 200);
    assert.equal(link.headers.get('x-robots-tag'), 'noindex, nofollow');
    const sharedPackage = (await link.json()).package;
    assert.equal(sharedPackage.price, undefined);
    assert.equal(sharedPackage.name, 'Studio Preview');
    assert.equal(sharedPackage.description, '');
    assert.equal(Object.hasOwn(sharedPackage, 'version'), false);
    assert.equal(Object.hasOwn(sharedPackage, 'reference'), false);
    assert.ok(sharedPackage.coverage[0].team.length > 0);
    assert.ok(
      sharedPackage.deliverables.every(
        (item: { deadline?: string }) => !item.deadline,
      ),
    );
    assert.deepEqual(
      sharedPackage.payments.map(({ percent }: { percent: number }) => percent),
      [10, 50, 40],
    );
    assert.doesNotMatch(
      JSON.stringify(sharedPackage),
      /costPaise|private notes|approval reference|taxApproval/i,
    );
    const hiddenPdf = await api(shared(linkToken) + '/pdf');
    assert.equal(hiddenPdf.status, 200);
    const privateToken = await token(privateKey, 1);
    for (const suffix of ['', '/pdf', '/cover'])
      assert.equal((await api(shared(privateToken) + suffix)).status, 404);
    const finalListing = await (await api('')).json();
    assert.deepEqual(
      finalListing.categories[0].packages.map((p: { name: string }) => p.name),
      ['Signature', 'Essential'],
    );
    const beforeCategory = renders;
    const categoryPdfs = await Promise.all([
      api('/category/' + categoryId + '/pdf'),
      api('/category/' + categoryId + '/pdf?download=1'),
    ]);
    for (const response of categoryPdfs)
      assert.equal(response.status, 200, await response.clone().text());
    const [categoryA, categoryB] = await Promise.all(
      categoryPdfs.map(async (response) =>
        Buffer.from(await response.arrayBuffer()),
      ),
    );
    assert.deepEqual(categoryA, categoryB);
    assert.equal(renders, beforeCategory + 1);
    const defaultQuery = { head: true, 'value.preset': 'Studio default' };
    const savedDefaults = await f.c.estimateCatalog.findOne(defaultQuery);
    assert.ok(savedDefaults && savedDefaults.value.kind === 'proposal');
    try {
      await f.c.estimateCatalog.updateOne(defaultQuery, {
        $set: {
          'value.proposal.sections.0.text':
            'Updated booking language for future quotations.',
        },
      });
      const publishedAgain = await api(shared(v1) + '/pdf');
      assert.equal(publishedAgain.status, 200);
      assert.deepEqual(
        Buffer.from(await publishedAgain.arrayBuffer()),
        firstBytes,
      );
      const categoryAgain = await api('/category/' + categoryId + '/pdf');
      assert.equal(categoryAgain.status, 200);
      assert.deepEqual(
        Buffer.from(await categoryAgain.arrayBuffer()),
        categoryA,
      );
    } finally {
      await f.c.estimateCatalog.updateOne(defaultQuery, {
        $set: { value: savedDefaults.value },
      });
    }
    if (artifacts) {
      await writeFile(
        join(artifacts, 'Shree-Capture-Wedding-Photography-Signature.pdf'),
        firstBytes,
      );
      await writeFile(
        join(artifacts, 'Shree-Capture-Wedding-Photography-Packages.pdf'),
        categoryA,
      );
      await writeFile(
        join(artifacts, 'Shree-Capture-Wedding-Photography-Studio-Preview.pdf'),
        Buffer.from(await hiddenPdf.arrayBuffer()),
      );
    }

    assert.deepEqual(
      await f.current(),
      initial,
      'Sample actions must leave all workspace records and financials unchanged',
    );
    assert.equal(await f.c.documentNumbers.countDocuments(), counters);
    assert.equal(await f.c.estimateVersions.countDocuments(), 0);

    const { estimate } = await ok('packages/' + key + '/1/source');
    assert.equal(estimate.events[0].date, '');
    assert.equal(estimate.events[0].start, '');
    assert.equal(estimate.clauses.at(-1).topic, 'Travel and accommodation');
    const client = {
      name: 'Local test client',
      phone: '',
      address: '',
      couple: '',
    };
    const sourcePackage = { id: key, version: 1 };
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    await f.restart();
    const recovery = await ok(
      'structured-estimates/catalog?authoring=1&draftOwner=owner%40example.test&draftScope=' +
        encodeURIComponent('new:_:_:' + key + '.1'),
    );
    assert.ok(recovery.recovery);
    const save = await ok('structured-estimates/versions', {
      requestId: randomUUID(),
      revision: 0,
      sourcePackage,
      client,
      estimate: {
        ...estimate,
        events: estimate.events.map((event: object, i: number) => ({
          ...event,
          date: '2027-02-0' + (i + 1),
          venue: 'Local test venue',
        })),
      },
    });
    const saved = await ok('structured-estimates/versions/' + save.id + '/1');
    assert.deepEqual(saved.sourcePackage, sourcePackage);
    assert.equal(saved.totals.totalPaise, 4000000);
    assert.equal((await f.current()).data.bookings.length, 0);
    assert.equal(await f.c.documentNumbers.countDocuments(), counters);

    if (artifacts) {
      const { chromium } = await import(
        join(studio!, 'node_modules/playwright-core/index.mjs')
      );
      const browser = await chromium.launch({ executablePath: chrome });
      t.after(() => browser.close());
      const page = await browser.newPage({
        viewport: { width: 1440, height: 950 },
      });
      await page.addInitScript(() =>
        localStorage.setItem('studio-appearance', 'dark'),
      );
      page.setDefaultTimeout(10000);
      await page.route('**/*', (route: BrowserRoute) =>
        route
          .request()
          .url()
          .startsWith(f.origin + '/')
          ? route.continue()
          : route.abort(),
      );
      const browserErrors: string[] = [];
      const packageRequests: string[] = [];
      page.on('pageerror', (error: Error) => browserErrors.push(error.message));
      page.on('response', (response: { url(): string; status(): number }) => {
        if (response.url().includes('/api/workspace/packages'))
          packageRequests.push(
            response.status() + ' ' + new URL(response.url()).pathname,
          );
      });
      await page.goto(f.origin + '/estimates');
      await page.locator('input[name=email]').fill('owner@example.test');
      await page.locator('input[name=password]').fill(f.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page
        .getByRole('navigation', { name: 'Estimate views' })
        .getByRole('link', { name: 'Packages' })
        .click();
      await page
        .getByRole('table', { name: 'Photography packages', exact: true })
        .waitFor();
      const packageTable = page.getByRole('table', {
        name: 'Photography packages',
        exact: true,
      });
      const signature = packageTable.getByRole('row').filter({
        has: page.getByRole('link', { name: 'Signature', exact: true }),
      });
      const signatureMenu = signature.getByRole('button', {
        name: 'More actions for Signature',
        exact: true,
      });
      const signaturePopup = page.getByRole('dialog', {
        name: 'More actions for Signature',
        exact: true,
      });
      await signature.waitFor();
      for (const width of [320, 375, 390, 768, 1024, 1440, 1920]) {
        await page.setViewportSize({ width, height: width < 768 ? 780 : 950 });
        await page.evaluate(() => window.scrollTo(0, 0));
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          width + 'px page width',
        );
        const row = await signature.boundingBox();
        assert.ok(row);
        if (width >= 768) {
          const heights = await packageTable
            .locator('tbody tr')
            .evaluateAll((rows: HTMLElement[]) =>
              rows.map((entry) => entry.getBoundingClientRect().height),
            );
          assert.ok(
            heights.every((height: number) => height >= 64 && height <= 72),
            width + 'px row heights: ' + heights.join(', '),
          );
          assert.equal(await packageTable.getByRole('columnheader').count(), 5);
        }
        const trigger = await signatureMenu.boundingBox();
        assert.ok(
          trigger &&
            trigger.width >= 32 &&
            trigger.width <= 36 &&
            trigger.height >= 32 &&
            trigger.height <= 36,
          width + 'px overflow trigger: ' + JSON.stringify(trigger),
        );
        await page
          .getByRole('heading', { name: 'Photography Packages' })
          .evaluate((heading: HTMLElement) => {
            if (document.activeElement instanceof HTMLElement)
              document.activeElement.blur();
            heading.scrollIntoView({ block: 'nearest' });
            window.scrollTo(0, 0);
          });
        await page.screenshot({
          path: join(artifacts, 'package-library-' + width + '.png'),
        });
        await signatureMenu.scrollIntoViewIfNeeded();
        const before = await signature.boundingBox();
        await signatureMenu.press('ArrowDown');
        await signaturePopup.waitFor();
        assert.equal(
          await signaturePopup
            .getByRole('link', { name: 'Download PDF' })
            .evaluate((node: HTMLElement) => node === document.activeElement),
          true,
        );
        const popup = await signaturePopup.boundingBox();
        assert.ok(
          popup &&
            popup.x >= 0 &&
            popup.x + popup.width <= width &&
            popup.y >= 0 &&
            popup.y + popup.height <= (width < 768 ? 780 : 950),
          width + 'px dropdown bounds',
        );
        assert.deepEqual(
          await signature.boundingBox(),
          before,
          width + 'px dropdown caused layout shift',
        );
        await page.keyboard.press('End');
        assert.equal(
          await signaturePopup
            .getByRole('button', { name: 'Archive', exact: true })
            .evaluate((node: HTMLElement) => node === document.activeElement),
          true,
        );
        if (width === 320 || width === 1440)
          await page.screenshot({
            path: join(artifacts, 'package-menu-' + width + '.png'),
          });
        await page.keyboard.press('Escape');
        await signaturePopup.waitFor({ state: 'hidden' });
        assert.equal(
          await signatureMenu.evaluate(
            (node: HTMLElement) => node === document.activeElement,
          ),
          true,
        );
      }
      await page.setViewportSize({ width: 1440, height: 950 });
      await page
        .getByLabel('Category', { exact: true })
        .selectOption({ label: 'Baby Shower' });
      await packageTable
        .getByRole('link', { name: 'Baby Shower synthetic draft', exact: true })
        .waitFor();
      await signature.waitFor({ state: 'hidden' });
      await page.getByLabel('Category', { exact: true }).selectOption('');
      await signature.waitFor();
      await page
        .getByLabel('Package status', { exact: true })
        .selectOption('published');
      await packageTable
        .getByRole('link', { name: 'Baby Shower synthetic draft', exact: true })
        .waitFor({ state: 'hidden' });
      await signature.waitFor();
      await page
        .getByLabel('Package status', { exact: true })
        .selectOption('all');
      await packageTable
        .getByRole('link', { name: 'Baby Shower synthetic draft', exact: true })
        .waitFor();

      await signature.getByRole('link', { name: 'Edit', exact: true }).click();
      await page.getByLabel('Package name', { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel('Package name', { exact: true }).inputValue(),
        'Signature',
      );
      await page
        .getByRole('link', { name: 'Back to Packages', exact: true })
        .click();
      await signature.waitFor();
      await signature
        .getByRole('link', { name: 'Edit', exact: true })
        .press('Tab');
      const quickPreview = signature.getByRole('button', {
        name: 'Preview Quotation',
      });
      assert.equal(
        await quickPreview.evaluate(
          (node: HTMLElement) => node === document.activeElement,
        ),
        true,
      );
      const previewTooltip = signature.getByRole('tooltip', {
        name: 'Preview Quotation',
      });
      await previewTooltip.waitFor();
      await page.keyboard.press('Escape');
      await previewTooltip.waitFor({ state: 'hidden' });
      await quickPreview.press('Enter');
      const quickPreviewDialog = page.getByRole('dialog', {
        name: 'Preview Quotation',
      });
      await quickPreviewDialog.locator('iframe').waitFor();
      await quickPreviewDialog
        .getByRole('button', { name: 'Close', exact: true })
        .click();
      const quickDownload = page.waitForEvent('download');
      await signatureMenu.click();
      await signaturePopup.getByRole('link', { name: 'Download PDF' }).click();
      assert.match(
        (await quickDownload).suggestedFilename(),
        /Signature\.pdf$/,
      );

      const shareDialog = page.getByRole('dialog', {
        name: 'Share Package',
        exact: true,
      });
      const rowShare = signature.getByRole('link', { name: 'Share Package' });
      await rowShare.focus();
      const scrollBefore = await page.evaluate(() => scrollY);
      await rowShare.press('Enter');
      await shareDialog.getByRole('button', { name: 'Copy Link' }).waitFor();
      assert.equal(
        await shareDialog.getByText('Complete', { exact: true }).count(),
        0,
      );
      assert.equal(
        await shareDialog
          .getByRole('button', { name: 'Create Share Link' })
          .count(),
        0,
      );
      await page.screenshot({ path: join(artifacts, 'share-desktop.png') });
      await shareDialog
        .getByRole('button', { name: 'Preview Quotation' })
        .click();
      await quickPreviewDialog.locator('iframe').waitFor();
      await page.keyboard.press('Escape');
      await quickPreviewDialog.waitFor({ state: 'hidden' });
      const linkDownload = page.waitForEvent('download');
      await shareDialog.getByRole('link', { name: 'Download PDF' }).click();
      assert.match((await linkDownload).suggestedFilename(), /Signature\.pdf$/);
      await shareDialog.getByText('Link options').click();
      await shareDialog.getByRole('button', { name: 'Withdraw link' }).click();
      const withdrawDialog = page.getByRole('dialog', {
        name: 'Withdraw this share link?',
      });
      await withdrawDialog
        .getByRole('button', { name: 'Cancel', exact: true })
        .click();
      await withdrawDialog.waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await shareDialog.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => scrollY), scrollBefore);
      assert.ok(
        await rowShare.evaluate(
          (node: HTMLElement) => node === document.activeElement,
        ),
      );
      await signatureMenu.click();
      await signaturePopup
        .getByRole('link', { name: 'Website Visibility' })
        .click();
      await page
        .getByText('This package is on the website.', { exact: true })
        .waitFor();
      await page
        .getByRole('link', { name: 'Back to Packages', exact: true })
        .click();
      await signatureMenu.click();
      await signaturePopup
        .getByRole('link', { name: 'Version History' })
        .click();
      await page
        .getByRole('link', { name: 'Version 1', exact: true })
        .waitFor();
      await page
        .getByRole('link', { name: 'Back to Packages', exact: true })
        .click();
      await page
        .getByRole('link', { name: 'New Package', exact: true })
        .click();
      await page
        .getByLabel('Package name', { exact: true })
        .fill('Browser synthetic package');
      await page
        .getByRole('button', { name: 'Pricing & Terms', exact: true })
        .click();
      await page.getByLabel('Package price (₹)', { exact: true }).fill('42000');
      const advanced = page
        .locator('details')
        .filter({ has: page.getByText('Advanced Settings', { exact: true }) });
      assert.equal(
        await advanced.evaluate((element: HTMLDetailsElement) => element.open),
        false,
      );
      await page.screenshot({
        path: join(artifacts, 'studio-package-creation.png'),
        fullPage: true,
      });
      await page
        .getByRole('button', { name: 'Manage quotation setup' })
        .click();
      const setupDialog = page.getByRole('dialog', {
        name: 'Studio quotation setup',
      });
      await setupDialog.getByRole('button', { name: 'Business & tax' }).click();
      await setupDialog.getByLabel('Studio name', { exact: true }).waitFor();
      await page.keyboard.press('Escape');
      await setupDialog.waitFor({ state: 'hidden' });
      assert.equal(
        await page
          .getByLabel('Package price (₹)', { exact: true })
          .inputValue(),
        '42000',
      );
      const [unsavedPdf] = await Promise.all([
        page.waitForResponse((response) =>
          response.url().endsWith('/workspace/packages/preview'),
        ),
        page
          .getByRole('button', { name: 'Preview Quotation', exact: true })
          .click(),
      ]);
      assert.equal(unsavedPdf.status(), 200);
      assert.equal(
        (await unsavedPdf.body()).subarray(0, 5).toString(),
        '%PDF-',
      );
      const unsavedPreview = page.getByRole('dialog', {
        name: 'Preview Quotation',
      });
      await unsavedPreview.locator('iframe').waitFor();
      await page.keyboard.press('Escape');
      await unsavedPreview.waitFor({ state: 'hidden' });
      assert.equal(
        (await ok('packages?q=Browser synthetic package')).packages.length,
        0,
      );
      await page.getByRole('button', { name: 'Save Package' }).dblclick();
      await page
        .getByRole('heading', {
          name: 'Browser synthetic package',
          exact: true,
        })
        .waitFor();
      const browserDrafts = await ok(
        'packages?q=Browser synthetic package&status=draft',
      );
      assert.equal(browserDrafts.packages.length, 1);
      const browserKey = browserDrafts.packages[0].id;
      assert.equal(browserDrafts.packages[0].totalPaise, 4200000);
      assert.equal((await api(shared(await token(browserKey, 1)))).status, 404);
      assert.equal((await details(browserKey)).data.inheritTax, true);
      await page.getByRole('link', { name: 'Edit', exact: true }).click();
      await page
        .getByRole('button', { name: 'Pricing & Terms', exact: true })
        .click();
      await page.getByLabel('Package price (₹)', { exact: true }).fill('45000');
      await page.getByRole('link', { name: 'Cancel', exact: true }).click();
      const discard = page.getByRole('dialog', {
        name: 'Discard unsaved changes?',
      });
      await discard.getByRole('button', { name: 'Keep editing' }).click();
      assert.equal(
        await page
          .getByLabel('Package price (₹)', { exact: true })
          .inputValue(),
        '45000',
      );
      const clientNotes = page.getByLabel('Client-facing notes (optional)', {
        exact: true,
      });
      await clientNotes.click();
      await page.keyboard.insertText('Coverage can be extended on request.');
      assert.equal(
        await clientNotes.inputValue(),
        'Coverage can be extended on request.',
      );
      await page.getByRole('button', { name: 'Save Package' }).click();
      await page
        .getByRole('heading', {
          name: 'Browser synthetic package',
          exact: true,
        })
        .waitFor();
      const changed = await details(browserKey);
      assert.equal(changed.totalPaise, 4500000);
      assert.equal(
        changed.data.clientNotes,
        'Coverage can be extended on request.',
      );
      assert.equal(changed.version, 2);
      for (const action of [
        { action: 'publish', channel: 'share' },
        { action: 'publish', channel: 'website' },
        { action: 'hide-website' },
      ]) {
        assert.equal(
          (
            await f.call(
              'packages/' + browserKey + '/actions',
              {
                ...action,
                requestId: randomUUID(),
                revision: changed.revision,
              },
              'manager',
            )
          ).status,
          403,
        );
      }
      assert.equal(
        (await ok('packages/' + browserKey + '?version=1')).totalPaise,
        4200000,
      );
      await page
        .getByRole('button', { name: 'Preview Quotation', exact: true })
        .click();
      const previewDialog = page.getByRole('dialog', {
        name: 'Preview Quotation',
      });
      await previewDialog.locator('iframe').waitFor();
      const browserPdf = await f.call('packages/' + browserKey + '/2/pdf');
      assert.equal(browserPdf.status, 200);
      const downloaded = await f.call(
        'packages/' + browserKey + '/2/pdf?download=1',
      );
      assert.match(
        downloaded.headers.get('content-disposition')!,
        /^attachment;/,
      );
      assert.deepEqual(
        Buffer.from(await downloaded.arrayBuffer()),
        Buffer.from(await browserPdf.arrayBuffer()),
      );
      const downloadEvent = page.waitForEvent('download');
      await previewDialog.getByRole('link', { name: 'Download PDF' }).click();
      assert.match(
        (await downloadEvent).suggestedFilename(),
        /Browser-synthetic-package\.pdf$/,
      );
      await previewDialog.getByRole('link', { name: 'Share Package' }).click();
      await previewDialog.waitFor({ state: 'hidden' });
      const submit = page.getByRole('button', { name: 'Create Share Link' });
      await submit.dblclick();
      const share = page.getByRole('link', { name: 'Open share link' });
      await shareDialog.getByText('Link options').click();
      await share.waitFor();
      const shareToken = new URL(
        (await share.getAttribute('href'))!,
      ).hash.slice(1);
      assert.equal((await api(shared(shareToken))).status, 200);
      const visibleNames = async () =>
        (await (await api('')).json()).categories.flatMap(
          (group: { packages: { name: string }[] }) =>
            group.packages.map(({ name }) => name),
        );
      assert.equal(
        (await visibleNames()).includes('Browser synthetic package'),
        false,
      );
      assert.equal((await details(browserKey)).history.length, 2);
      const issuedPdf = Buffer.from(
        await (await api(shared(shareToken) + '/pdf')).arrayBuffer(),
      );
      await page.keyboard.press('Escape');
      await page
        .getByRole('button', {
          name: 'More actions for Browser synthetic package',
          exact: true,
        })
        .click();
      await page
        .getByRole('link', { name: 'Website Visibility', exact: true })
        .click();
      await page.getByRole('button', { name: 'Show on Website' }).click();
      await page
        .getByText('This package is on the website.', { exact: true })
        .waitFor();
      assert.equal(
        (await visibleNames()).includes('Browser synthetic package'),
        true,
      );
      await page.getByRole('button', { name: 'Hide from Website' }).click();
      await page.getByRole('button', { name: 'Show on Website' }).waitFor();
      assert.equal(
        (await visibleNames()).includes('Browser synthetic package'),
        false,
      );
      assert.equal((await api(shared(shareToken))).status, 200);
      await page.getByRole('button', { name: 'Show on Website' }).click();
      await page
        .getByText('This package is on the website.', { exact: true })
        .waitFor();
      assert.equal((await details(browserKey)).history.length, 2);
      assert.deepEqual(
        Buffer.from(
          await (await api(shared(shareToken) + '/pdf')).arrayBuffer(),
        ),
        issuedPdf,
      );

      await page.getByRole('link', { name: 'Create Client Estimate' }).click();
      await page.getByLabel('Estimate title', { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel('Estimate title', { exact: true }).inputValue(),
        'Browser synthetic package',
      );
      assert.equal(
        await page.getByLabel('Client name', { exact: true }).inputValue(),
        '',
      );
      const inherited = (await ok('packages/' + browserKey + '/2/source'))
        .estimate;
      assert.deepEqual(
        inherited.milestones.map(({ value }: { value: number }) => value),
        [1000, 5000, 4000],
      );
      assert.ok(
        inherited.proposal.sections.some(
          ({ text }: { text: string }) =>
            text === 'Coverage can be extended on request.',
        ),
      );

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(
        f.origin + '/estimates/packages?id=' + duplicate + '&view=share',
      );
      await page.getByText('Complete package setup', { exact: true }).waitFor();
      assert.equal(
        await page
          .getByRole('button', { name: 'Create Share Link' })
          .isDisabled(),
        true,
      );
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await page.screenshot({
        path: join(artifacts, 'studio-sharing-blocked-mobile.png'),
      });
      await page
        .getByRole('button', { name: 'Review Tax policy', exact: true })
        .click();
      await page
        .getByRole('link', { name: 'Edit package tax wording', exact: true })
        .click();
      await page
        .getByRole('region', { name: 'Package pricing and terms' })
        .waitFor();
      await page.setViewportSize({ width: 1440, height: 950 });

      const configuration = await f.c.quoteConfiguration.findOne({
        _id: 'studio',
      });
      assert.ok(configuration);
      await f.c.quoteConfiguration.deleteOne({ _id: 'studio' });
      try {
        const babyGroup = await c.packageCategories.findOne({
          key: 'baby shower',
        });
        assert.ok(babyGroup);
        const babyCategory = babyGroup._id;
        const imported = makePackage(
          plans.find(({ code }) => code === 'SC-BS-01')!,
          babyCategory,
          0,
          undefined,
          sample(babyCategory).scope.lines[0],
        );
        const reviewKey = await create(imported);
        const reviewUrl =
          f.origin + '/estimates/packages?id=' + reviewKey + '&view=share';
        const initial = await details(reviewKey);
        const gallery = imported.scope.deliverables.find(({ name }) =>
          /Face Recognition/.test(name),
        )!;
        assert.equal(
          initial.excludedServices.find(
            (row: { id: string }) => row.id === gallery.id,
          )?.status,
          'coming-soon',
        );
        assert.ok(
          !initial.publication.blockers.some(
            (row: { outputId?: string }) => row.outputId === gallery.id,
          ),
        );
        const reserve = {
          id: reviewKey,
          revision: initial.revision,
          data: initial.data,
          confirmService: {
            outputId: gallery.id,
            operational: true,
            permissions: true,
            reference: '',
          },
        };
        assert.equal(
          (
            await f.call(
              'packages',
              { ...reserve, requestId: randomUUID() },
              'manager',
            )
          ).status,
          403,
        );
        assert.equal(
          (await f.call('packages', { ...reserve, requestId: randomUUID() }))
            .status,
          422,
        );
        assert.equal(
          (
            await f.call(
              'quotations/settings',
              {
                revision: 0,
                value: { ...defaultConfiguration, approved: true },
              },
              'manager',
            )
          ).status,
          403,
        );

        await page.goto(f.origin + '/estimates/packages?id=' + reviewKey);
        await page
          .getByRole('link', { name: 'Share Package', exact: true })
          .click();
        await page
          .getByText('Complete package setup', { exact: true })
          .waitFor();
        await page.screenshot({
          path: join(artifacts, 'readiness-desktop.png'),
        });
        for (const width of [320, 390, 768, 1024, 1440, 1920]) {
          await page.setViewportSize({ width, height: 844 });
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
          );
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({
          path: join(artifacts, 'readiness-mobile.png'),
          fullPage: true,
        });
        await page
          .getByRole('button', { name: 'Configure Business & contact details' })
          .click();
        const contact = page.getByRole('dialog', {
          name: 'Set up business & contact details',
        });
        assert.equal(
          await contact
            .getByRole('button', { name: 'Save & Approve' })
            .isDisabled(),
          true,
        );
        await contact.getByLabel('Studio email').fill('bookings@example.test');
        await contact
          .getByLabel('I verified these business and contact details', {
            exact: false,
          })
          .check();
        await page.screenshot({
          path: join(artifacts, 'business-approval-mobile.png'),
        });
        await page.route(
          '**/workspace/quotations/settings',
          async (route: { fulfill: (response: object) => Promise<void> }) =>
            route.fulfill({
              status: 503,
              json: { error: 'Retry this local save.' },
            }),
          { times: 1 },
        );
        await contact.getByRole('button', { name: 'Save & Approve' }).click();
        await contact.getByRole('alert').waitFor();
        assert.equal(
          await contact.getByLabel('Studio email').inputValue(),
          'bookings@example.test',
        );
        await contact.getByRole('button', { name: 'Save & Approve' }).click();
        await contact.waitFor({ state: 'hidden' });
        assert.equal(page.url(), reviewUrl);
        await page.getByRole('button', { name: 'Review Tax policy' }).click();
        const tax = page.getByRole('dialog', {
          name: 'Review Studio tax policy',
        });
        assert.equal(
          await tax.getByLabel('Studio email').inputValue(),
          'bookings@example.test',
        );
        await tax
          .getByLabel('Tax wording for clients')
          .fill('Local test tax wording.');
        await tax
          .getByLabel('Accountant approval reference (private)')
          .fill('Synthetic accountant approval evidence');
        await tax
          .getByLabel('I verified these business and contact details', {
            exact: false,
          })
          .check();
        await tax.getByRole('button', { name: 'Save & Approve' }).click();
        await tax.waitFor({ state: 'hidden' });
        assert.equal(page.url(), reviewUrl);
        await page.evaluate(() => history.back());
        await page
          .getByRole('link', { name: 'Share Package', exact: true })
          .waitFor();
        assert.equal(new URL(page.url()).searchParams.has('view'), false);
        await page
          .getByRole('link', { name: 'Share Package', exact: true })
          .click();

        await f.c.estimateCatalog.updateOne(
          {
            head: true,
            'value.kind': 'proposal',
            'value.preset': 'Studio default',
          },
          { $set: { 'value.approvedStandard': false } },
        );
        await page.reload();
        await page
          .getByRole('button', {
            name: 'Configure Studio terms, payments & rates',
          })
          .click();
        const defaults = page.getByRole('dialog', {
          name: 'Studio terms, payments & rates',
        });
        await defaults
          .getByRole('button', {
            name: 'Approve Estimate Defaults',
            exact: true,
          })
          .click();
        await defaults.waitFor({ state: 'hidden' });
        assert.equal(page.url(), reviewUrl);

        const activation = {
          requestId: randomUUID(),
          revision: 0,
          value: {
            kind: 'deliverable',
            name: gallery.name,
            category: 'gallery',
            description: '',
            archived: false,
            availability: 'available',
            fields: [],
            defaults: {
              unit: 'gallery',
              quantity: 1,
              specifications: {},
              notes: '',
              dependencies: '',
              deliveryMethod: 'Photo gallery',
            },
          },
        };
        assert.equal(
          (await f.call('structured-estimates/catalog', activation)).status,
          422,
        );
        await ok('structured-estimates/catalog', {
          ...activation,
          requestId: randomUUID(),
          confirmOperation: true,
          privacyReference: 'Synthetic isolated fixture only',
        });
        await page.reload();
        const reviewGallery = page.getByRole('button', {
          name: 'Review ' + gallery.name,
        });
        await reviewGallery.click();
        const service = page.getByRole('dialog', { name: 'Review service' });
        await service.getByText(gallery.name, { exact: true }).waitFor();
        await service
          .getByLabel('This service is operational', { exact: false })
          .check();
        await service
          .getByLabel('I checked the applicable consent', { exact: false })
          .check();
        assert.equal(
          await service
            .getByRole('button', { name: 'Confirm service' })
            .isDisabled(),
          true,
        );
        await page.screenshot({
          path: join(artifacts, 'privacy-review-mobile.png'),
        });
        await service
          .getByLabel('Privacy review reference (private)')
          .fill('Synthetic operational and privacy review');
        await service.getByRole('button', { name: 'Confirm service' }).click();
        await service.waitFor({ state: 'hidden' });
        await page
          .getByRole('button', { name: 'Review Instagram Story and Post' })
          .click();
        await service
          .getByRole('button', { name: 'Edit service details' })
          .click();
        await service.getByLabel('Quantity', { exact: true }).fill('2');
        await page.keyboard.press('Escape');
        const saveWarning = page.getByRole('dialog', {
          name: 'Discard changes?',
        });
        await saveWarning.waitFor();
        await saveWarning.getByRole('button', { name: 'Keep editing' }).click();
        assert.equal(
          await service.getByLabel('Quantity', { exact: true }).inputValue(),
          '2',
        );
        await service
          .getByRole('button', { name: 'Save service details' })
          .click();
        await service.waitFor({ state: 'hidden' });
        await page
          .getByRole('button', { name: 'Review Instagram Story and Post' })
          .click();
        await service
          .getByLabel('This service is operational', { exact: false })
          .check();
        await service
          .getByLabel('I checked the applicable consent', { exact: false })
          .check();
        await service.getByRole('button', { name: 'Confirm service' }).click();
        await page.getByText('Ready to share', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'Create Share Link' }).click();
        const ready = page.getByRole('link', { name: 'Open share link' });
        await shareDialog.getByText('Link options').click();
        await ready.waitFor();
        const issuedUrl = await ready.getAttribute('href');
        await page.keyboard.press('Escape');
        await page.getByLabel('Search packages').fill(initial.data.name);
        await packageTable
          .getByRole('row')
          .filter({
            has: page.getByRole('link', {
              name: initial.data.name,
              exact: true,
            }),
          })
          .getByRole('link', { name: 'Share Package' })
          .first()
          .click();
        await shareDialog
          .getByRole('button', { name: 'Copy Link', exact: true })
          .waitFor();
        await shareDialog.getByText('Link options').click();
        assert.equal(await ready.getAttribute('href'), issuedUrl);
        await shareDialog.getByText('Link options').click();

        await page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (text) => {
                document.documentElement.dataset.testClipboard = text;
              },
            },
          })`);
        await page.getByRole('button', { name: 'Copy Link' }).click();
        await page.getByText('Link copied.', { exact: true }).waitFor();
        assert.equal(
          await page.locator('html').getAttribute('data-test-clipboard'),
          issuedUrl,
        );
        await page
          .context()
          .route(
            'https://wa.me/**',
            (route: { fulfill: (response: object) => Promise<void> }) =>
              route.fulfill({
                status: 200,
                body: 'Local WhatsApp compose stand-in',
              }),
          );
        const popup = page.waitForEvent('popup');
        await page.getByRole('link', { name: 'Share on WhatsApp' }).click();
        const compose = await popup;
        await compose.getByText('Local WhatsApp compose stand-in').waitFor();
        const composeUrl = new URL(compose.url());
        assert.equal(composeUrl.pathname, '/');
        assert.match(composeUrl.searchParams.get('text')!, /Baby Shower/);
        assert.ok(composeUrl.searchParams.get('text')!.includes(issuedUrl!));
        await compose.close();
        for (const width of [320, 375, 390, 768, 1024, 1440, 1920]) {
          await page.setViewportSize({ width, height: 844 });
          assert.ok(
            await shareDialog.evaluate(
              (dialog: HTMLElement) =>
                dialog.scrollWidth <= dialog.clientWidth &&
                dialog.getBoundingClientRect().right <= innerWidth,
            ),
          );
        }
        await page.setViewportSize({ width: 390, height: 844 });
        await page.screenshot({
          path: join(artifacts, 'share-link-mobile.png'),
        });
        const issuedToken = new URL(issuedUrl!).hash.slice(1);
        const issued = await api(shared(issuedToken));
        assert.equal(issued.status, 200);
        assert.doesNotMatch(
          await issued.text(),
          /Synthetic (?:operational|accountant)|owner review/i,
        );
        const originalPdf = Buffer.from(
          await (await api(shared(issuedToken) + '/pdf')).arrayBuffer(),
        );
        assert.equal((await details(reviewKey)).websiteVersion, undefined);
        const latest = await details(reviewKey);
        latest.data.scope.deliverables.find(
          ({ id }: { id: string }) => id === gallery.id,
        ).galleryAccessDays = 31;
        await ok('packages', {
          id: reviewKey,
          revision: latest.revision,
          requestId: randomUUID(),
          data: latest.data,
        });
        await page.reload();
        await reviewGallery.click();
        await service
          .getByRole('button', { name: 'Remove from package' })
          .click();
        await page
          .getByRole('dialog', { name: 'Remove this service?' })
          .getByRole('button', { name: 'Remove from package', exact: true })
          .click();
        await page.getByText('Ready to share', { exact: true }).waitFor();
        assert.deepEqual(
          Buffer.from(
            await (await api(shared(issuedToken) + '/pdf')).arrayBuffer(),
          ),
          originalPdf,
        );

        await page.keyboard.press('Escape');
        await shareDialog.waitFor({ state: 'hidden' });
        assert.equal(
          await page.getByLabel('Search packages').inputValue(),
          initial.data.name,
        );
        await page.getByLabel('Search packages').fill('');
        await signature.waitFor();
        const kanku = makePackage(
          plans.find(({ code }) => code === 'SC-KP-01')!,
          babyCategory,
          0,
          undefined,
          sample(babyCategory).scope.lines[0],
        );
        const crewKey = await create(kanku);
        await page.goto(
          f.origin + '/estimates/packages?id=' + crewKey + '&view=share',
        );
        await page
          .getByRole('link', {
            name: 'Review Traditional videographer for Kanku Pagla',
          })
          .click();
        await page
          .getByRole('button', { name: 'Confirm photography team' })
          .click();
        await page
          .getByRole('dialog', { name: 'Confirm the photography team?' })
          .getByRole('button', { name: 'Confirm team', exact: true })
          .click();
        await page
          .getByRole('button', { name: 'Save Package', exact: true })
          .click();
        await page
          .getByRole('heading', { name: 'Share Package', exact: true })
          .waitFor();
        assert.equal(
          (await details(crewKey)).publication.blockers.some(
            ({ kind }: { kind: string }) => kind === 'crew',
          ),
          false,
        );
        assert.equal(new URL(page.url()).searchParams.get('view'), 'share');
      } finally {
        await f.c.quoteConfiguration.replaceOne(
          { _id: 'studio' },
          configuration,
        );
      }
      await page.setViewportSize({ width: 1440, height: 950 });
      await page.goto(f.origin + '/estimates/packages');
      await page
        .getByRole('button', {
          name: 'More actions for Browser synthetic package',
        })
        .click();
      await page.getByRole('button', { name: 'Archive', exact: true }).click();
      const archive = page.getByRole('dialog', { name: 'Archive package?' });
      await archive
        .getByRole('button', { name: 'Cancel', exact: true })
        .click();
      await archive.waitFor({ state: 'hidden' });
      assert.equal((await details(browserKey)).archived, false);
      await page
        .getByRole('button', {
          name: 'More actions for Browser synthetic package',
        })
        .click();
      await page
        .getByRole('button', { name: 'Duplicate', exact: true })
        .click();
      await page
        .getByRole('heading', {
          name: 'Browser synthetic package (copy)',
          exact: true,
        })
        .waitFor();
      const copy = (
        await ok(
          'packages?q=' +
            encodeURIComponent('Browser synthetic package (copy)'),
        )
      ).packages[0];
      assert.equal(copy.totalPaise, 4500000);
      await page
        .getByRole('link', { name: 'Back to Packages', exact: true })
        .click();
      await page
        .getByRole('button', {
          name: 'More actions for Browser synthetic package (copy)',
          exact: true,
        })
        .click();
      await page.getByRole('button', { name: 'Archive', exact: true }).click();
      await archive
        .getByRole('button', { name: 'Archive package', exact: true })
        .click();
      await page
        .getByRole('link', {
          name: 'Browser synthetic package (copy)',
          exact: true,
        })
        .waitFor({ state: 'hidden' });
      await page
        .getByLabel('Package status', { exact: true })
        .selectOption('archived');
      await page
        .getByRole('link', {
          name: 'Browser synthetic package (copy)',
          exact: true,
        })
        .waitFor();
      await page
        .getByLabel('Package status', { exact: true })
        .selectOption('all');
      await page
        .getByLabel('Search packages', { exact: true })
        .fill('Essential');
      await page
        .getByRole('link', { name: 'Signature', exact: true })
        .waitFor({ state: 'hidden' });
      await page
        .getByRole('link', { name: 'Essential', exact: true })
        .waitFor();
      await page.setViewportSize({ width: 820, height: 1180 });
      assert.ok(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await page.setViewportSize({ width: 1440, height: 950 });
      await page.getByLabel('Search packages', { exact: true }).fill('');
      await signatureMenu.click();
      await signaturePopup
        .getByRole('link', { name: 'Create Client Estimate', exact: true })
        .click();
      await page.getByLabel('Estimate title', { exact: true }).waitFor();
      assert.equal(
        await page.getByLabel('Estimate title', { exact: true }).inputValue(),
        'Signature',
      );
      assert.equal(
        await page.getByLabel('Client name', { exact: true }).inputValue(),
        '',
      );
      await page.screenshot({
        path: join(artifacts, 'studio-use-package.png'),
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(f.origin + '/estimates/packages');
      await page
        .getByRole('table', { name: 'Photography packages', exact: true })
        .waitFor();
      assert.equal(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        true,
      );
      await page.screenshot({
        path: join(artifacts, 'studio-package-mobile.png'),
        fullPage: true,
      });
      await page.goto(
        f.origin + '/estimates/packages?id=' + key + '&view=share',
      );
      const whatsapp = new URL(
        await page
          .getByRole('link', { name: 'Share on WhatsApp' })
          .getAttribute('href'),
      );
      assert.equal(whatsapp.pathname, '/');
      assert.match(
        whatsapp.searchParams.get('text')!,
        /Signature.*\/packages\/shared\/#/,
      );
      const site = resolve(studio!, '../shree-mukundam-capture');
      const { preview } = await import(
        join(site, 'node_modules/vite/dist/node/index.js')
      );
      const frontend = await preview({
        root: site,
        preview: { port: 0, host: '127.0.0.1', proxy: { '/api': f.origin } },
      });
      t.after(() => frontend.close());
      const publicOrigin =
        'http://127.0.0.1:' + frontend.httpServer.address().port;
      const publicPage = await browser.newPage({
        viewport: { width: 1440, height: 950 },
      });
      await publicPage.route('**/*', (route: BrowserRoute) =>
        route
          .request()
          .url()
          .startsWith(publicOrigin + '/')
          ? route.continue()
          : route.abort(),
      );
      publicPage.on('pageerror', (error: Error) =>
        browserErrors.push(error.message),
      );
      publicPage.on(
        'response',
        (response: { url(): string; status(): number }) => {
          if (response.url().includes('/api/packages'))
            packageRequests.push(
              response.status() + ' ' + new URL(response.url()).pathname,
            );
        },
      );
      await publicPage.goto(publicOrigin + '/');
      await publicPage
        .getByRole('banner')
        .getByRole('link', { name: 'Packages', exact: true })
        .first()
        .click();
      await publicPage
        .getByRole('heading', { name: 'Browser synthetic package' })
        .waitFor();
      await publicPage.reload();
      await publicPage
        .getByRole('heading', { name: 'Signature', exact: true })
        .waitFor();
      for (const width of [320, 390, 768, 1024, 1440, 1920]) {
        await publicPage.setViewportSize({ width, height: 950 });
        assert.ok(
          await publicPage.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
      }
      await publicPage.setViewportSize({ width: 1440, height: 950 });
      await publicPage.screenshot({
        path: join(artifacts, 'public-packages-desktop.png'),
      });
      await publicPage
        .getByRole('link', { name: 'View package: Signature', exact: true })
        .click();
      await publicPage
        .getByRole('heading', { name: 'Signature', exact: true, level: 1 })
        .waitFor();
      assert.equal(
        await publicPage.locator('.package-price').textContent(),
        '₹50,000',
      );
      assert.equal(await publicPage.locator('iframe').count(), 0);
      assert.equal(await publicPage.getByRole('dialog').count(), 0);
      await publicPage.setViewportSize({ width: 320, height: 800 });
      assert.ok(
        await publicPage.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await publicPage.screenshot({
        path: join(artifacts, 'public-package-detail-small.png'),
      });
      await publicPage.setViewportSize({ width: 768, height: 1024 });
      assert.ok(
        await publicPage.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await publicPage.screenshot({
        path: join(artifacts, 'public-package-detail-tablet.png'),
      });

      await publicPage.goto(publicOrigin + '/packages/shared/#' + linkToken);
      const viewQuotation = publicPage.getByRole('button', {
        name: 'View Quote',
      });
      await viewQuotation.waitFor();
      await publicPage
        .getByRole('heading', { name: 'Studio Preview', exact: true, level: 1 })
        .waitFor();
      assert.equal(
        await publicPage.locator('meta[name=robots]').getAttribute('content'),
        'noindex, nofollow',
      );
      assert.equal(await publicPage.locator('.package-price').count(), 0);
      const viewerRequests: string[] = [];
      publicPage.on('request', (request: { url: () => string }) => {
        if (/QuotationPreview|pdf\.worker|\/pdf(?:\?|$)/.test(request.url()))
          viewerRequests.push(request.url());
      });
      await publicPage.reload();
      await viewQuotation.waitFor();
      assert.deepEqual(viewerRequests, []);
      await publicPage.setViewportSize({ width: 1440, height: 950 });
      await publicPage.screenshot({
        path: join(artifacts, 'public-package-detail.png'),
      });
      await viewQuotation.click();
      const publicPreviewDialog = publicPage.getByRole('dialog', {
        name: 'Studio Preview',
      });
      const visibleCanvas = publicPreviewDialog.locator(
        '.quotation-page-surface canvas',
      );
      await visibleCanvas.waitFor();
      assert.ok(viewerRequests.some((url) => url.includes('pdf.worker')));
      await publicPage.screenshot({
        path: join(artifacts, 'public-preview-desktop.png'),
      });
      await publicPreviewDialog
        .getByRole('button', { name: 'Next page' })
        .click();
      await publicPreviewDialog.getByText(/^Page 2 of/).waitFor();
      await visibleCanvas.waitFor();
      await publicPreviewDialog
        .getByRole('button', { name: 'Previous page' })
        .click();
      await publicPreviewDialog.getByText(/^Page 1 of/).waitFor();
      await visibleCanvas.waitFor();
      const priorZoom = await publicPreviewDialog
        .locator('.quotation-zoom')
        .textContent();
      await publicPreviewDialog
        .getByRole('button', { name: 'Zoom in' })
        .click();
      assert.notEqual(
        await publicPreviewDialog.locator('.quotation-zoom').textContent(),
        priorZoom,
      );
      await publicPreviewDialog
        .getByRole('button', { name: 'Fit to width' })
        .click();
      assert.equal(
        await publicPreviewDialog.locator('.quotation-zoom').textContent(),
        priorZoom,
      );

      const download = publicPage.waitForEvent('download');
      await publicPreviewDialog
        .getByRole('link', { name: 'Download PDF' })
        .click();
      assert.match(
        (await download).suggestedFilename(),
        /Studio-Preview\.pdf$/,
      );
      assert.deepEqual(
        await readFile((await (await download).path())!),
        Buffer.from(
          await (await api(shared(linkToken) + '/pdf')).arrayBuffer(),
        ),
      );

      await publicPage.setViewportSize({ width: 390, height: 844 });
      await visibleCanvas.waitFor();
      assert.ok(
        await publicPage.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      await publicPage.screenshot({
        path: join(artifacts, 'public-preview-mobile.png'),
      });
      await publicPage.keyboard.press('Escape');
      await publicPreviewDialog.waitFor({ state: 'hidden' });
      assert.equal(
        await viewQuotation.evaluate(
          (node: HTMLElement) => node === document.activeElement,
        ),
        true,
      );
      const whatsappLink = publicPage.getByRole('link', {
        name: 'Discuss on WhatsApp',
      });
      async function checkPackageEnquiry(
        name: string,
        versionToken: string,
        price?: string,
      ) {
        await publicPage.waitForFunction((expected: string) => {
          const href = document.querySelector<HTMLAnchorElement>(
            '.package-actions a[href^="https://wa.me/"]',
          )?.href;
          return Boolean(
            href && new URL(href).searchParams.get('text')?.includes(expected),
          );
        }, quotationUrl(versionToken));
        const url = new URL((await whatsappLink.getAttribute('href'))!);
        assert.equal(url.hostname, 'wa.me');
        assert.equal(url.pathname, '/919904113173');
        assert.equal(
          url.searchParams.get('text'),
          [
            'Hello Shree Capture,',
            "I'd like to discuss and customize the following photography package.",
            [
              `*Package:* ${name}`,
              ...(price ? [`*Package Price:* ${price}`] : []),
            ].join('\n'),
            '*Quotation Link:*\n' + quotationUrl(versionToken),
            'Please let me know the available customization options.',
          ].join('\n\n'),
        );
        return url.href;
      }
      const hiddenPriceEnquiry = await checkPackageEnquiry(
        'Studio Preview',
        linkToken,
      );
      // Intercept the compose handoff so the browser test sends no external request.
      await publicPage
        .context()
        .route(
          'https://wa.me/**',
          (route: { fulfill: (response: object) => Promise<void> }) =>
            route.fulfill({
              status: 200,
              body: 'Local WhatsApp compose fixture',
            }),
        );
      const popup = publicPage.waitForEvent('popup');
      await whatsappLink.click();
      const compose = await popup;
      await compose.getByText('Local WhatsApp compose fixture').waitFor();
      assert.equal(compose.url(), hiddenPriceEnquiry);
      await compose.close();

      await publicPage.goto(publicOrigin + '/packages/shared/#' + v1);
      await checkPackageEnquiry('Signature', v1, '₹40,000');
      await publicPage.goto(publicOrigin + '/packages/shared/#' + headToken);
      await checkPackageEnquiry('Signature', v2, '₹50,000');
      await publicPage.goto(publicOrigin + '/packages');
      await publicPage
        .getByRole('link', { name: 'View package: Signature' })
        .waitFor();
      await publicPage.screenshot({
        path: join(artifacts, 'public-packages-mobile.png'),
      });
      await publicPage
        .getByRole('link', {
          name: 'View package: Browser synthetic package',
          exact: true,
        })
        .click();
      await checkPackageEnquiry(
        'Browser synthetic package',
        await token(browserKey, 2),
        '₹45,000',
      );
      assert.deepEqual(browserErrors, []);
      assert.ok(packageRequests.length > 0);
      assert.ok(
        packageRequests.every((line) => line.startsWith('200 ')),
        packageRequests.join('\n'),
      );
      await f.restart(async () => {
        await publicPage.goto(publicOrigin + '/packages/');
        await publicPage
          .getByRole('alert')
          .filter({ hasText: 'temporarily unavailable' })
          .waitFor();
      });
      await publicPage.getByRole('button', { name: 'Try again' }).click();
      await publicPage
        .getByRole('heading', { name: 'Signature', exact: true })
        .waitFor();
      assert.deepEqual(browserErrors, []);
      await publicPage.goto(publicOrigin + '/packages/shared/#' + linkToken);
      await viewQuotation.waitFor();
      await publicPage.route(
        '**/pdf',
        (route: { fulfill: (response: object) => Promise<void> }) =>
          route.fulfill({ status: 503 }),
        { times: 1 },
      );
      await viewQuotation.click();
      await publicPreviewDialog
        .getByRole('alert')
        .filter({ hasText: 'Preview is unavailable.' })
        .waitFor();
      await publicPreviewDialog
        .getByRole('link', { name: 'Download PDF' })
        .waitFor();
      await publicPreviewDialog
        .getByRole('button', { name: 'Close quotation' })
        .click();
      await publicPage.goto(publicOrigin + '/packages/shared/#' + privateToken);
      await publicPage
        .getByText('This link is unavailable.', { exact: false })
        .waitFor();
      await perform(linkOnly, 'unpublish');
      await publicPage.goto(publicOrigin + '/packages/shared/#' + linkToken);
      await publicPage
        .getByText('This link is unavailable.', { exact: false })
        .waitFor();
      assert.equal(await viewQuotation.count(), 0);
      await writeFile(
        join(artifacts, 'browser-network.txt'),
        packageRequests.join('\n') + '\n',
      );
    }
    await perform(key, 'withdraw', 1);
    assert.equal((await api(shared(v1) + '/pdf')).status, 404);
    assert.equal((await f.call('packages/' + key + '/1/pdf')).status, 200);
    if (!artifacts) await perform(linkOnly, 'unpublish');
    assert.equal((await api(shared(linkToken))).status, 404);
    await perform(extra, 'archive');
    assert.equal((await api(shared(await token(extra, 1)))).status, 404);
    assert.equal((await details(extra)).archived, true);
    assert.equal(renders, beforeCategory + (artifacts ? 5 : 1));
    const beforeRestart = renders;
    await f.restart();
    assert.equal((await api(shared(await token(key, 2)) + '/pdf')).status, 200);
    assert.equal(
      renders,
      beforeRestart,
      'Archived PDF should survive restart without a new render',
    );
    process.env.STUDIO_PUBLIC_PACKAGES = 'false';
    await f.restart();
    assert.deepEqual(await (await api('?page=1')).json(), {
      categories: [],
      more: false,
    });
    assert.equal((await api(shared(await token(key, 2)))).status, 404);
    assert.equal((await api('/category/' + categoryId + '/pdf')).status, 404);
    delete process.env.STUDIO_PUBLIC_PACKAGES;

    await ok('quotations/issue', {
      quoteId: save.id,
      version: 1,
      requestId: randomUUID(),
      issuedFor: client.name,
      verificationAddress: 'package-client@example.test',
      validityDays: 15,
      disclosure: 'Timing will be confirmed separately.',
      exclusions: 'Local sample, travel excluded.',
      exceptionReason: 'Client timing remains open in this isolated test.',
      policiesReviewed: true,
      supersede: false,
    });
    const issueKey = save.id + ':1';
    const issued = await f.c.quoteIssues.findOne({ _id: issueKey });
    assert.equal(issued?.content.pricing.totalPaise, 4000000);
    const pdfPath = 'quotations/' + save.id + '/1/pdf';
    const deadline = Date.now() + 15_000;
    while (
      Date.now() < deadline &&
      (await f.c.quoteArtifacts.findOne({ _id: issueKey }))?.state !== 'ready'
    )
      await delay(100);
    const issuedPdf = await f.call(pdfPath);
    assert.equal(issuedPdf.status, 200);
    const issuedBytes = Buffer.from(await issuedPdf.arrayBuffer());
    const currentPackage = await details(key);
    await ok('packages', {
      requestId: randomUUID(),
      id: key,
      revision: currentPackage.revision,
      data: { ...newer, scope: { ...newer.scope, basePaise: 5350000 } },
    });
    const unchanged = await f.c.quoteIssues.findOne({ _id: issueKey });
    assert.deepEqual(unchanged?.content, issued?.content);
    assert.equal(unchanged?.checksum, issued?.checksum);
    const wedding = makePackage(
      plans.find((plan) => plan.code === 'SC-WED-02')!,
      categoryId,
      0,
      undefined,
      sample(categoryId).scope.lines[0],
    );
    const weddingId = await create(wedding);
    const firstDraft = await details(weddingId);
    const drive = firstDraft.data.scope.deliverables.find(
      (item: { name: string }) => item.name === 'Edited Photos and Videos',
    );
    assert.equal(drive.deliveryMethod, 'Client-provided hard drive');
    assert.equal(drive.galleryAccessDays, undefined);
    assert.equal(firstDraft.totalPaise, 19000000);
    const output = wedding.scope.deliverables.find((item) =>
      item.notes.includes('Reference window:'),
    )!;
    const timelineTemplate = {
      kind: 'deliverable',
      name: output.name,
      category: 'video',
      description: '',
      archived: false,
      fields: [],
      defaults: {
        unit: output.unit,
        quantity: 1,
        specifications: {},
        deliveryMethod: '',
        dependencies: '',
        notes: '',
        deadline: { anchor: 'event-end', days: 42 },
      },
    };
    const pendingTimeline = await ok('structured-estimates/catalog', {
      requestId: randomUUID(),
      revision: 0,
      value: timelineTemplate,
    });
    assert.ok(
      !(await details(weddingId)).pendingDeliveryIds.includes(output.id),
    );
    await ok('structured-estimates/catalog', {
      requestId: randomUUID(),
      revision: pendingTimeline.version,
      id: pendingTimeline.id,
      value: timelineTemplate,
      approveTimeline: true,
    });
    const approvedDraft = await details(weddingId);
    assert.ok(!approvedDraft.pendingDeliveryIds.includes(output.id));
    const sourceWedding = (await ok('packages/' + weddingId + '/1/source'))
      .estimate;
    assert.equal(
      sourceWedding.deliverables.find(
        (row: { id: string }) => row.id === output.id,
      ).deadline.days,
      42,
    );
    assert.doesNotMatch(JSON.stringify(sourceWedding), /Google Drive/);
    assert.equal(deliveryWording(sourceWedding.deliverables), drivePolicy);
    assert.equal(sourceWedding.showDeliveryTimelines, false);
    const galleryDefinition = (
      await ok('structured-estimates/catalog')
    ).items.find(
      (entry: { value: { name: string } }) =>
        entry.value.name === 'AI Face Recognition Photo Gallery',
    );
    if (galleryDefinition)
      await ok('structured-estimates/catalog', {
        requestId: randomUUID(),
        id: galleryDefinition.id,
        revision: galleryDefinition.revision,
        value: { ...galleryDefinition.value, availability: 'coming-soon' },
      });
    const draftWithExclusion = await details(weddingId);
    assert.ok(
      draftWithExclusion.excludedServices.some(
        (row: { status: string }) => row.status === 'coming-soon',
      ),
    );
    assert.doesNotMatch(
      JSON.stringify(
        (await ok('packages/' + weddingId + '/1/source')).estimate,
      ),
      /Face Recognition/,
    );
    const promised = sample(categoryId, 'Visible deadlines');
    promised.visibility = 'link';
    promised.scope.showDeliveryTimelines = true;
    promised.scope.deliveryNotes = 'Bring a compatible drive.';
    const promisedId = await create(promised);
    const awaiting = await details(promisedId);
    const ids = promised.scope.deliverables.map((row) => row.id);
    assert.deepEqual(awaiting.pendingDeliveryIds, ids);
    assert.equal(
      (
        await f.call('packages/' + promisedId + '/actions', {
          requestId: randomUUID(),
          revision: awaiting.revision,
          action: 'publish',
        })
      ).status,
      422,
    );
    const confirm = {
      id: promisedId,
      revision: awaiting.revision,
      confirmDeliveryIds: ids,
      data: { ...promised, confirmedDeliveryIds: ids },
    };
    assert.equal(
      (
        await f.call(
          'packages',
          { ...confirm, requestId: randomUUID() },
          'manager',
        )
      ).status,
      403,
    );
    await ok('packages', { ...confirm, requestId: randomUUID() });
    await perform(promisedId, 'publish');
    const visible = (
      await (await api(shared(await token(promisedId, 2)))).json()
    ).package;
    assert.match(visible.deliverables[0].deadline, /30 days/);
    assert.equal(visible.deliveryNote, 'Bring a compatible drive.');
    const simple = sample(categoryId, 'Delivery policy');
    simple.scope.deliverables = wedding.scope.deliverables.filter((row) =>
      /Face Recognition|Google Drive/.test(row.name),
    );
    simple.scope.milestones = [];
    simple.visibility = 'link';
    const simpleId = await create(simple);
    const simpleDraft = await details(simpleId);
    assert.deepEqual(simpleDraft.publication.blockers, []);
    await perform(simpleId, 'publish');
    const issuedLink = shared(await token(simpleId, 1));
    const sharedBody = await (await api(issuedLink)).text();
    assert.match(sharedBody, /compatible hard drive/);
    assert.doesNotMatch(
      sharedBody,
      /Face Recognition|Coming Soon|Google Drive/i,
    );
    const bytes = Buffer.from(
      await (await api(issuedLink + '/pdf')).arrayBuffer(),
    );
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    await ok('structured-estimates/catalog', {
      requestId: randomUUID(),
      revision: 0,
      value: {
        ...timelineTemplate,
        name: 'Edited Photos and Videos via Google Drive',
        availability: 'disabled',
      },
    });
    const disabled = await details(simpleId);
    assert.ok(
      disabled.excludedServices.some(
        (row: { status: string }) => row.status === 'disabled',
      ),
    );
    assert.deepEqual(disabled.publication.blockers, []);
    assert.equal(disabled.totalPaise, simpleDraft.totalPaise);
    assert.equal(await (await api(issuedLink)).text(), sharedBody);
    assert.deepEqual(
      Buffer.from(await (await api(issuedLink + '/pdf')).arrayBuffer()),
      bytes,
    );
    const template = {
      kind: 'deliverable',
      name: 'Edited photo collection',
      category: 'photos',
      description: '',
      archived: false,
      fields: [],
      defaults: {
        quantity: 1,
        unit: 'collection',
        specifications: {},
        deliveryMethod: '',
        dependencies: '',
        notes: '',
      },
    };
    const catalogueWrite = {
      requestId: randomUUID(),
      revision: 0,
      value: template,
      approveCapability: true,
    };
    assert.equal(
      (await f.call('structured-estimates/catalog', catalogueWrite, 'manager'))
        .status,
      403,
    );
    assert.equal(
      (
        await f.call('structured-estimates/catalog', {
          ...catalogueWrite,
          requestId: randomUUID(),
          value: { ...template, name: 'Face Recognition' },
        })
      ).status,
      422,
    );
    const definition = await ok('structured-estimates/catalog', catalogueWrite);
    const regularOutput = {
      ...template.defaults,
      name: template.name,
      category: template.category,
      id: randomUUID(),
      master: { id: definition.id, revision: definition.version },
    };
    const reusedPackages: string[] = [];
    for (const [index, deliverable] of [
      regularOutput,
      { ...regularOutput, id: randomUUID() },
      { ...regularOutput, id: randomUUID(), quantity: 2 },
    ].entries()) {
      const item = sample(
        categoryId,
        'Approved catalogue fixture ' + (index + 1),
      );
      item.scope.deliverables = [deliverable];
      const draftId = await create(item);
      const draft = await details(draftId);
      assert.equal(
        draft.confirmedServiceIds.includes(deliverable.id),
        index < 2,
      );
      assert.equal(
        draft.heldDeliverableIds.includes(deliverable.id),
        index === 2,
      );
      if (index < 2) reusedPackages.push(draftId);
    }
    const renamed = await ok('structured-estimates/catalog', {
      requestId: randomUUID(),
      id: definition.id,
      revision: definition.version,
      value: { ...template, name: 'Different photo collection' },
    });
    for (const draftId of reusedPackages) {
      const draft = await details(draftId);
      assert.ok(
        draft.publication.blockers.some(
          ({ kind }: { kind: string }) => kind === 'service',
        ),
      );
    }
    await ok('structured-estimates/catalog', {
      requestId: randomUUID(),
      id: definition.id,
      revision: renamed.version,
      value: template,
      approveCapability: true,
    });
    for (const draftId of reusedPackages) {
      const draft = await details(draftId);
      assert.ok(
        !draft.publication.blockers.some(
          ({ kind }: { kind: string }) => kind === 'service',
        ),
      );
    }
    const archived = await f.call(pdfPath);
    assert.equal(archived.status, 200);
    assert.deepEqual(Buffer.from(await archived.arrayBuffer()), issuedBytes);
  },
);

test('delivery defaults respect explicit cloud handoff, package timeline overrides and stored draft values', async () => {
  const categoryId = randomUUID();
  const data = makePackage(
    plans.find((plan) => plan.code === 'SC-WED-02')!,
    categoryId,
    0,
    undefined,
    sample(categoryId).scope.lines[0],
  );
  const record = {
    _id: 'test',
    version: 1,
    token: randomUUID(),
    packageId: randomUUID(),
    savedAt: new Date(),
    data,
  };
  const output = data.scope.deliverables.find((item) =>
    item.notes.includes('Reference window:'),
  )!;
  const row = {
    value: {
      name: output.name,
      kind: 'deliverable',
      defaults: { deadline: { anchor: 'event-end', days: 42 } },
    },
    timelineApproval: { by: 'fixture', at: new Date() },
  };
  const rules = await deliveryRules({
    estimateCatalog: { find: () => ({ toArray: async () => [row] }) },
  } as unknown as StudioCollections);
  const before = structuredClone(record);
  const { effective } = rules.project(record);
  assert.deepEqual(record, before);
  assert.equal(effective.deliveryNote, drivePolicy);
  assert.equal(
    effective.data.scope.deliverables.find((item) => item.id === output.id)
      ?.deadline?.days,
    42,
  );
  output.timelineOverride = true;
  assert.deepEqual(
    rules.project(record).editable.find((item) => item.id === output.id)
      ?.deadline,
    output.deadline,
  );
  const custom = {
    ...output,
    deliveryOverride: true,
    deliveryMethod: 'Google Drive',
  };
  assert.equal(delivery(custom).deliveryMethod, 'Google Drive');
  assert.equal(
    deliveryWording([...effective.data.scope.deliverables, custom]),
    undefined,
  );
});
