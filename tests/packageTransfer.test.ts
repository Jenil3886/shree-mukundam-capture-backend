import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Collection } from 'mongodb';
import test from 'node:test';
import { fixture } from './crewFixture.js';
import {
  sampleCollections,
  type PackageInput,
} from '../server/samplePackageModel.js';
import { estimationCollections } from '../server/structuredEstimateRoutes.js';
import {
  sampleEstimateScope,
  validateScope,
  type Catalog,
} from '../server/structuredEstimate.js';
import { packageEstimateScope } from '../server/samplePackageView.js';
import { packageBundleSchema } from '../server/packageTransfer.js';

const enabled = Boolean(process.env.IAM_TEST_MONGODB_URI);
const root = 'packages/transfer/';
test(
  'Owner package transfer across isolated databases is complete, idempotent, atomic and preserves issued history',
  { skip: !enabled },
  async (t) => {
    const source = await fixture(t);
    const target = await fixture(t);
    assert.notEqual(source.db.databaseName, target.db.databaseName);
    const sc = sampleCollections(source.db),
      tc = sampleCollections(target.db);
    const catalogue = estimationCollections(source.db).estimateCatalog;
    const ids = {
      category: randomUUID(),
      pack: randomUUID(),
      event: randomUUID(),
      requirement: randomUUID(),
      output: randomUUID(),
      line: randomUUID(),
      milestone: randomUUID(),
      clause: randomUUID(),
      service: randomUUID(),
      variant: randomUUID(),
      deliverable: randomUUID(),
      payment: randomUUID(),
    };
    const service: Catalog = {
      kind: 'service',
      name: 'Fine art album',
      category: 'Albums',
      description: 'Service notes',
      archived: false,
      availability: 'available',
      unit: 'copy',
      unitPaise: 150000,
      variants: [
        {
          id: ids.variant,
          name: 'Linen',
          unit: 'copy',
          unitPaise: 150000,
          specifications: '20 pages, linen cover',
        },
      ],
    };
    const deliverable: Catalog = {
      kind: 'deliverable',
      name: 'Printed album',
      category: 'Albums',
      description: 'Output notes',
      archived: false,
      fields: ['pages', 'copies'],
      defaults: {
        unit: 'copy',
        quantity: 1,
        specifications: { pages: 20, copies: 1 },
        deliveryMethod: 'Studio handover',
        dependencies: 'Client selections',
        notes: 'Handle with care',
      },
    };
    const payment: Catalog = {
      kind: 'payment',
      name: 'On handover',
      category: 'Schedules',
      description: 'Payment template configuration',
      archived: false,
      milestones: [
        {
          id: randomUUID(),
          name: 'Balance',
          mode: 'remaining',
          value: 0,
          due: { anchor: 'delivery' },
        },
      ],
    };
    for (const [id, value] of [
      [ids.service, service],
      [ids.deliverable, deliverable],
      [ids.payment, payment],
    ] as const)
      await catalogue.insertOne({
        _id: id + ':1',
        id,
        revision: 1,
        head: true,
        value,
      });
    await sc.packageCategories.insertOne({
      _id: ids.category,
      name: 'Wedding',
      key: 'wedding',
      order: 2,
    });
    const data: PackageInput = {
      name: 'Complete Wedding',
      categoryId: ids.category,
      description: 'Full package configuration',
      clientNotes: ids.event,
      duration: 'Eight hours',
      coverageDays: 2,
      exclusions: 'Travel quoted separately',
      order: 7,
      visibility: 'public',
      showPrice: true,
      whatsapp: 'Review {name} {link}',
      inheritTax: false,
      customPayment: true,
      confirmedDeliveryIds: [ids.output],
      scope: {
        events: [
          {
            id: ids.event,
            name: 'Ceremony',
            coverage: ['Photography'],
            crewRequirements: [
              {
                code: 'candidPhotographer',
                label: 'Candid Photographer',
                quantity: 2,
              },
              { code: 'custom', label: 'Lighting technician', quantity: 1 },
            ],
            requirements: [
              {
                id: ids.requirement,
                name: service.name,
                kind: 'service',
                source: 'studio',
                quantity: 1,
                variant: 'Linen',
                specifications: 'Complete setup',
                master: { id: ids.service, revision: 1 },
              },
            ],
          },
        ],
        deliverables: [
          {
            id: ids.output,
            name: deliverable.name,
            ...deliverable.defaults,
            master: { id: ids.deliverable, revision: 1 },
            deadline: { anchor: 'event-end', sourceId: ids.event, days: 30 },
          },
        ],
        basePaise: 1000000,
        lines: [
          {
            id: ids.line,
            name: service.name,
            state: 'extra',
            quantity: 1,
            unit: 'copy',
            unitPaise: 150000,
            eventId: ids.event,
            requirementId: ids.requirement,
            master: { id: ids.service, revision: 1 },
            variantId: ids.variant,
            details: 'Optional upgrades discussed',
          },
        ],
        discount: { mode: 'fixed', value: 25000 },
        tax: { treatment: 'inactive', note: 'Tax per agreed scope' },
        milestones: [
          {
            id: ids.milestone,
            name: 'Handover',
            mode: 'remaining',
            value: 0,
            due: { anchor: 'delivery', sourceId: ids.output },
          },
        ],
        clauses: [
          { id: ids.clause, topic: 'Custom', text: 'Full terms retained' },
        ],
        paymentTemplate: { id: ids.payment, revision: 1 },
      },
    };
    const head = {
      _id: ids.pack,
      name: data.name,
      categoryId: ids.category,
      order: 7,
      version: 1,
      revision: 1,
      archived: false,
      token: randomUUID(),
      current: 1,
      websiteVersion: 1,
      currentVisibility: 'public' as const,
    };
    await sc.packageHeads.insertOne(head);
    await sc.packageVersions.insertOne({
      _id: ids.pack + ':1',
      packageId: ids.pack,
      version: 1,
      token: randomUUID(),
      savedAt: new Date(),
      publishedAt: new Date(),
      data,
      pdfKey: 'protected-source-document',
    });
    await sc.packageCosts.insertOne({ _id: ids.pack + ':1', paise: 400000 });
    // Equivalent destination definitions have different database and row IDs.
    const destOutput = randomUUID(),
      destPayment = randomUUID(),
      destService = randomUUID();
    await target.c.estimateCatalog.insertOne({
      _id: destOutput + ':1',
      id: destOutput,
      revision: 1,
      head: true,
      value: deliverable,
    });
    await target.c.estimateCatalog.insertOne({
      _id: destPayment + ':1',
      id: destPayment,
      revision: 1,
      head: true,
      value: {
        ...payment,
        milestones: payment.milestones.map((x) => ({ ...x, id: randomUUID() })),
      },
    });
    await target.c.estimateCatalog.insertOne({
      _id: destService + ':1',
      id: destService,
      revision: 1,
      head: true,
      value: {
        ...service,
        unitPaise: 900000,
        variants: service.variants.map((x) => ({
          ...x,
          id: randomUUID(),
          unitPaise: 900000,
        })),
      },
    });
    await target.db.collection('estimateVersions').insertOne({
      _id: 'issued-sentinel',
      content: 'immutable issued estimate',
    });
    const exported = await source.call(root + 'export', {});
    assert.equal(exported.status, 200);
    const bundle = packageBundleSchema.parse(await exported.json());
    assert.equal(bundle.packages.length, 1);
    assert.equal(bundle.catalogue.length, 3);
    assert.deepEqual(bundle.packages[0].data, data);
    assert.equal(bundle.packages[0].costPaise, 400000);
    const json = JSON.stringify(bundle);
    for (const privateValue of [
      head.token,
      'protected-source-document',
      source.password,
      'owner@example.test',
    ])
      assert.ok(!json.includes(privateValue));
    assert.match(exported.headers.get('cache-control')!, /no-store/);
    for (const role of ['manager', 'editor', 'portfolio-editor'])
      for (const path of ['export', 'preview', 'import'])
        assert.equal(
          (
            await target.call(
              root + path,
              path === 'export' ? {} : { bundle },
              role,
            )
          ).status,
          403,
        );
    assert.equal(
      (
        await fetch(target.origin + '/api/workspace/' + root + 'export', {
          method: 'POST',
          headers: {
            Origin: target.origin,
            'Content-Type': 'application/json',
          },
          body: '{}',
        })
      ).status,
      401,
    );
    for (const invalid of [
      { ...bundle, version: 2 },
      { ...bundle, users: [] },
      { ...bundle, clients: [] },
      { ...bundle, catalogue: [] },
      {
        ...bundle,
        packages: [
          { ...bundle.packages[0], data: { ...data, password: 'forbidden' } },
        ],
      },
    ])
      assert.equal(
        (await target.call(root + 'preview', { bundle: invalid })).status,
        422,
      );
    async function preview(file: unknown) {
      const r = await target.call(root + 'preview', { bundle: file });
      assert.equal(r.status, 200, await r.clone().text());
      return r.json();
    }
    function body(
      file: unknown,
      p: { previewHash: string; packages: { key: string; status: string }[] },
      confirmUpdates = false,
    ) {
      return {
        bundle: file,
        previewHash: p.previewHash,
        requestId: randomUUID(),
        confirmUpdates,
        choices: p.packages.map((x) => ({
          key: x.key,
          action: x.status === 'new' ? 'import' : 'skip',
        })),
      };
    }
    const first = await preview(bundle);
    assert.equal(first.packages[0].status, 'new');
    assert.equal(
      first.catalogue.filter((x: { action: string }) => x.action === 'separate')
        .length,
      1,
    );
    assert.equal(await tc.packageHeads.countDocuments(), 0);
    const request = body(bundle, first);
    const imported = await target.call(root + 'import', request);
    assert.equal(imported.status, 200, await imported.clone().text());
    assert.equal((await imported.json()).created, 1);
    assert.equal((await target.call(root + 'import', request)).status, 200);
    assert.equal(await tc.packageHeads.countDocuments(), 1);
    const importedHead = (await tc.packageHeads.findOne({}))!;
    assert.notEqual(importedHead._id, ids.pack);
    assert.equal(importedHead.current, undefined);
    assert.equal(importedHead.websiteVersion, null);
    const publicListing = await fetch(target.origin + '/api/packages');
    assert.ok(!(await publicListing.text()).includes('Complete Wedding'));
    const row = (await tc.packageVersions.findOne({
      _id: importedHead._id + ':1',
    }))!;
    assert.equal(row.data.visibility, 'public');
    assert.equal(
      row.data.clientNotes,
      data.clientNotes,
      'UUID-looking prose is never treated as a relationship',
    );
    assert.equal(row.publishedAt, undefined);
    assert.equal(row.pdfKey, undefined);
    assert.equal(row.serviceReviews, undefined);
    assert.equal(row.data.confirmedDeliveryIds, undefined);
    assert.notEqual(row.token, head.token);
    assert.notEqual(row.data.scope.events[0].id, ids.event);
    assert.equal(row.data.scope.deliverables[0].master!.id, destOutput);
    assert.equal(row.data.scope.paymentTemplate!.id, destPayment);
    assert.equal(
      row.data.scope.deliverables[0].deadline!.sourceId,
      row.data.scope.events[0].id,
    );
    assert.equal(
      row.data.scope.milestones[0].due.sourceId,
      row.data.scope.deliverables[0].id,
    );
    assert.equal(
      row.data.scope.lines[0].requirementId,
      row.data.scope.events[0].requirements[0].id,
    );
    const resolvedService = (await target.c.estimateCatalog.findOne({
      _id: row.data.scope.lines[0].master!.id + ':1',
    }))!;
    assert.equal(resolvedService.value.kind, 'service');
    if (resolvedService.value.kind === 'service')
      assert.equal(
        row.data.scope.lines[0].variantId,
        resolvedService.value.variants[0].id,
      );
    assert.deepEqual(
      row.data.scope.events[0].crewRequirements,
      data.scope.events[0].crewRequirements,
    );
    assert.deepEqual(
      row.data.scope.deliverables[0].specifications,
      data.scope.deliverables[0].specifications,
    );
    assert.equal(
      validateScope(sampleEstimateScope(row.data.scope)).totalPaise,
      validateScope(sampleEstimateScope(data.scope)).totalPaise,
    );
    // Exercise the actual estimate source conversion and catalogue links.
    const estimateScope = packageEstimateScope(row);
    assert.ok(estimateScope.events.length);
    validateScope(estimateScope);
    const again = await preview(bundle);
    assert.equal(again.packages[0].status, 'existing');
    assert.equal(
      (
        await target.call(root + 'import', {
          ...body(bundle, again),
          choices: [{ key: ids.pack, action: 'import' }],
        })
      ).status,
      422,
    );
    // Create a real structured estimate from the imported package in the target DB.
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    const sourceResponse = await target.call(
      'packages/' + importedHead._id + '/1/source',
    );
    assert.equal(sourceResponse.status, 200);
    const sourceEstimate = (await sourceResponse.json()).estimate;
    const savedEstimate = await target.call('structured-estimates/versions', {
      requestId: randomUUID(),
      revision: 0,
      sourcePackage: { id: importedHead._id, version: 1 },
      client: {
        name: 'Synthetic transfer client',
        phone: '',
        address: '',
        couple: '',
      },
      estimate: {
        ...sourceEstimate,
        events: sourceEstimate.events.map((event: object) => ({
          ...event,
          date: '2027-02-01',
          venue: 'Synthetic venue',
        })),
      },
    });
    assert.equal(savedEstimate.status, 200, await savedEstimate.clone().text());
    const savedId = (await savedEstimate.json()).id;
    const estimateVersion = await target.call(
      'structured-estimates/versions/' + savedId + '/1',
    );
    assert.equal(estimateVersion.status, 200);
    const estimateBody = await estimateVersion.json();
    assert.equal(estimateBody.sourcePackage.id, importedHead._id);
    assert.equal(
      estimateBody.totals.totalPaise,
      validateScope(sampleEstimateScope(data.scope)).totalPaise,
    );
    // Updating produces only a new draft, preserving every issued snapshot/pointer.
    await tc.packageHeads.updateOne(
      { _id: importedHead._id },
      { $set: { current: 1, websiteVersion: 1, currentVisibility: 'public' } },
    );
    await tc.packageVersions.updateOne(
      { _id: row._id },
      {
        $set: {
          publishedAt: new Date('2026-01-01'),
          pdfKey: 'immutable-historical-pdf',
        },
      },
    );
    const protectedVersion = await tc.packageVersions.findOne({ _id: row._id });
    const changed = structuredClone(bundle);
    changed.packages[0].data.scope.basePaise += 50000;
    const conflict = await preview(changed);
    assert.equal(conflict.packages[0].status, 'conflict');
    const update = {
      ...body(changed, conflict),
      choices: [{ key: ids.pack, action: 'update' }],
    };
    assert.equal((await target.call(root + 'import', update)).status, 422);
    const updated = await target.call(root + 'import', {
      ...update,
      requestId: randomUUID(),
      confirmUpdates: true,
    });
    assert.equal(updated.status, 200, await updated.clone().text());
    assert.deepEqual(
      await tc.packageVersions.findOne({ _id: row._id }),
      protectedVersion,
    );
    const updatedHead = (await tc.packageHeads.findOne({
      _id: importedHead._id,
    }))!;
    assert.equal(updatedHead.version, 2);
    assert.equal(updatedHead.current, 1);
    assert.equal(updatedHead.websiteVersion, 1);
    assert.equal(
      (await target.db
        .collection('estimateVersions')
        .findOne({ _id: 'issued-sentinel' }))!.content,
      'immutable issued estimate',
    );
    assert.equal(
      (
        await target.call(root + 'import', {
          ...update,
          requestId: randomUUID(),
          confirmUpdates: true,
        })
      ).status,
      409,
    );
    // A file can contain a repeated natural identity, but only the first may be imported.
    const multiple = structuredClone(bundle);
    multiple.packages.push({
      ...structuredClone(bundle.packages[0]),
      key: randomUUID(),
      data: { ...structuredClone(data), name: 'Second package' },
    });
    multiple.packages.push({
      ...structuredClone(multiple.packages[1]),
      key: randomUUID(),
    });
    const duplicated = await preview(multiple);
    assert.deepEqual(
      duplicated.packages.map((x: { status: string }) => x.status),
      ['conflict', 'new', 'duplicate'],
    );
    const multi = body(multiple, duplicated);
    assert.equal((await target.call(root + 'import', multi)).status, 200);
    assert.equal(await tc.packageHeads.countDocuments(), 2);
    // Concurrent requests cannot turn the same preview into two imported packages.
    const concurrent = structuredClone(bundle);
    concurrent.packages[0].key = randomUUID();
    concurrent.packages[0].data.name = 'Concurrent package';
    const concurrentPreview = await preview(concurrent);
    const concurrentResponses = await Promise.all([
      target.call(root + 'import', body(concurrent, concurrentPreview)),
      target.call(root + 'import', body(concurrent, concurrentPreview)),
    ]);
    assert.deepEqual(
      concurrentResponses.map((x) => x.status).sort(),
      [200, 409],
    );
    assert.equal(await tc.packageHeads.countDocuments(), 3);
    // Force an insert failure after the transaction has already staged its head/categories.
    const failing = structuredClone(bundle);
    failing.packages[0].key = randomUUID();
    failing.packages[0].data.name = 'Failing import';
    failing.categories[0].name = 'Rollback category';
    const failurePreview = await preview(failing);
    const counts = await Promise.all([
      tc.packageHeads.countDocuments(),
      tc.packageVersions.countDocuments(),
      tc.packageCategories.countDocuments(),
      target.c.estimateCatalog.countDocuments(),
    ]);
    const original = Collection.prototype.insertOne;
    const mock = t.mock.method(
      Collection.prototype,
      'insertOne',
      function (
        this: Collection,
        ...args: Parameters<Collection['insertOne']>
      ) {
        if (
          this.namespace ===
          target.db.databaseName + '.samplePackageVersions'
        )
          throw new Error('Synthetic insert failure');
        return original.apply(this, args);
      },
    );
    const failed = await target.call(
      root + 'import',
      body(failing, failurePreview),
    );
    mock.mock.restore();
    assert.equal(failed.status, 500);
    assert.deepEqual(
      await Promise.all([
        tc.packageHeads.countDocuments(),
        tc.packageVersions.countDocuments(),
        tc.packageCategories.countDocuments(),
        target.c.estimateCatalog.countDocuments(),
      ]),
      counts,
    );
    const activity = await target.call('audit?page=1');
    assert.equal(activity.status, 200);
    assert.ok(
      JSON.stringify(await activity.json()).includes('Packages imported'),
    );
    const archivedId = randomUUID();
    await sc.packageHeads.insertOne({
      ...head,
      _id: archivedId,
      name: 'Archived package',
      archived: true,
      token: randomUUID(),
    });
    await sc.packageVersions.insertOne({
      _id: archivedId + ':1',
      packageId: archivedId,
      version: 1,
      token: randomUUID(),
      savedAt: new Date(),
      data: { ...data, name: 'Archived package' },
    });
    const allExport = await source.call(root + 'export', {});
    assert.equal(allExport.status, 200);
    const allBundle = await allExport.json();
    assert.equal(allBundle.packages.length, 2);
    assert.ok(
      allBundle.packages.some((row: { archived: boolean }) => row.archived),
    );
    const selectedExport = await source.call(root + 'export', {
      ids: [ids.pack],
    });
    assert.equal(selectedExport.status, 200);
    assert.equal((await selectedExport.json()).packages.length, 1);
    assert.equal(
      await source.c.workspaceAudit.countDocuments({
        action: 'packages.export',
        result: 'success',
      }),
      3,
    );
    assert.equal(
      await target.c.workspaceAudit.countDocuments({
        action: 'packages.import',
        result: 'success',
      }),
      4,
    );
  },
);
