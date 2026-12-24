import { environmentMode } from '../server/environment.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient, type ClientSession } from 'mongodb';
import {
  addOns,
  categoryNames,
  makePackage,
  plans,
  preWeddingSchedule,
  stableId,
  standardSchedule,
} from './sample-package-library.js';
import {
  packageInput,
  sampleCollections,
} from '../server/samplePackageModel.js';
import {
  catalogSchema,
  sampleEstimateScope,
  validateScope,
  type Catalog,
  type SampleScope,
} from '../server/structuredEstimate.js';
import { estimationCollections } from '../server/structuredEstimateRoutes.js';

const apply = process.argv.includes('--apply');
const isolated = process.argv.includes('--isolated');
const supported = new Set(['--apply', '--isolated']);
assert.ok(
  process.argv.slice(2).every((flag) => supported.has(flag)),
  'Use --apply and/or --isolated. Omit --apply for a dry run.',
);
assert.notEqual(
  environmentMode(),
  'production',
  'This seed only runs in local development.',
);

const port = isolated ? 27153 : 27017;
const mongo = await MongoClient.connect(
  'mongodb://127.0.0.1:' +
    port +
    '/?directConnection=true&serverSelectionTimeoutMS=3000',
);
const database = isolated
  ? 'shree_packages_local_integration'
  : 'shree_mukundam';
const db = mongo.db(database);
const { packageCategories, packageHeads, packageVersions } =
  sampleCollections(db);
const { estimateCatalog } = estimationCollections(db);
const normalized = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const keyFor = ({ name, category }: { name: string; category: string }) =>
  JSON.stringify([normalized(category || 'Other services'), normalized(name)]);

const warnings = [
  'Money is integer paise. GST and internal costs are unconfigured. Draft tax status is pending owner review.',
  'The schema requires a positive integer quantity. Unspecified counts use one collection or handoff; photo count ranges are editable text.',
  'Premium Pre-Wedding uses two initial day rows and a 2–3 day duration. Add Day 03 only if agreed.',
  'Newborn uses six undated function rows. Multiple functions can later share a calendar date.',
  'The 30% installment uses the total price. Baby Shoot, Baby Shower and Kanku Pagla remain without a payment schedule.',
  'Delivery ranges are references. Where applicable, the upper bound is a relative editable deadline and 30 days retention is recorded.',
  'Owners must review AI gallery, drone/operator, storage, sharing permissions, the inferred Kanku Pagla crew role and cancellation terms.',
];

async function populate(session: ClientSession) {
  const categoryRows = await packageCategories.find({}, { session }).toArray();
  const heads = await packageHeads.find({}, { session }).toArray();
  const catalogue = await estimateCatalog
    .find({ head: true }, { session })
    .toArray();

  const categoryResult = [];
  const categoryMap = new Map<string, string>();
  for (const [order, name] of categoryNames.entries()) {
    const key = normalized(name);
    const existing = categoryRows.find(
      (row) => row.key === key || normalized(row.name) === key,
    );
    const id = existing?._id ?? stableId('category/' + key);
    categoryMap.set(name, id);
    const status = !existing
      ? 'create'
      : existing.order !== order
        ? 'update order'
        : 'reuse';
    categoryResult.push({ name, order, status });
    if (!apply) continue;
    if (!existing)
      await packageCategories.insertOne(
        { _id: id, name, key, order },
        { session },
      );
    else if (existing.order !== order)
      await packageCategories.updateOne(
        { _id: id },
        { $set: { order } },
        { session },
      );
  }

  type Ref = NonNullable<SampleScope['paymentTemplate']>;
  const addOnResult = [];
  let ringAddon: SampleScope['lines'][number] | undefined;

  for (const [name, rupees, unit, category, alias] of addOns) {
    const alternatives = [name, alias ?? name].map(normalized);
    const existing = catalogue.find(
      (row) =>
        row.value.kind === 'service' &&
        normalized(row.value.category) === normalized(category) &&
        alternatives.includes(normalized(row.value.name)),
    );
    const id =
      existing?.id ?? stableId('service/' + keyFor({ name, category }));
    const revision = existing?.revision ?? 1;
    const proposed = catalogSchema.parse({
      kind: 'service',
      name,
      category,
      unit,
      unitPaise: rupees * 100,
      onRequest: rupees === 0,
      includeByDefault: false,
      archived: false,
      variants: [],
      description:
        name === 'Same-day Kanku Pagla'
          ? 'Optional same-day coverage when booked with Ring Ceremony. Use the separate ceremony package on a different day.'
          : 'Internal reference price. Owner to confirm availability and scope before offering.',
    }) as Extract<Catalog, { kind: 'service' }>;
    const value =
      existing?.value.kind === 'service' ? existing.value : proposed;
    const differences = [
      value.unit !== unit && 'existing unit ' + value.unit,
      value.unitPaise !== rupees * 100 &&
        'existing price ' + value.unitPaise + ' paise',
      value.archived && 'existing record archived',
      value.name !== name && 'existing name ' + value.name,
    ].filter(Boolean);
    addOnResult.push({
      name,
      status: existing ? 'reuse' : 'create',
      paise: value.unitPaise,
      differences,
    });
    if (!existing && apply)
      await estimateCatalog.insertOne(
        {
          _id: id + ':1',
          id,
          revision: 1,
          head: true,
          serviceKey: keyFor(proposed),
          value: proposed,
        },
        { session },
      );
    if (name === 'Same-day Kanku Pagla') {
      assert.ok(
        !value.archived &&
          !value.onRequest &&
          value.unitPaise === 500000 &&
          value.unit === 'event',
        'Review the existing Kanku Pagla catalogue entry before linking it.',
      );
      ringAddon = {
        id: stableId('same-day-kanku-placeholder'),
        name: value.name,
        quantity: 1,
        state: 'optional',
        unit: value.unit,
        unitPaise: value.unitPaise,
        master: { id, revision },
        description:
          'Optional same-day coverage only. For a different day, select the separate ceremony package.',
      };
    }
  }
  assert.ok(ringAddon);

  const paymentResult = [];
  const payments = new Map<
    NonNullable<(typeof plans)[number]['schedule']>,
    Ref
  >();
  for (const [key, label, build] of [
    ['standard', 'Sample · 50/30/20', standardSchedule],
    ['pre-wedding', 'Sample · Pre-Wedding 50/50', preWeddingSchedule],
  ] as const) {
    const id = stableId('payment/' + key);
    const existing = catalogue.find(
      (row) =>
        row.value.kind === 'payment' &&
        (row.id === id || normalized(row.value.name) === normalized(label)),
    );
    if (existing?.value.archived)
      throw new Error('The sample payment template is archived: ' + label);
    const value = catalogSchema.parse({
      kind: 'payment',
      name: label,
      category: 'Sample Packages',
      archived: false,
      description:
        key === 'standard'
          ? 'Internal reference. Owner to approve the first-event installment as 30% of the total price.'
          : 'Internal reference. Half at booking and half at final delivery.',
      milestones: build('payment/' + key),
    });
    payments.set(key, {
      id: existing?.id ?? id,
      revision: existing?.revision ?? 1,
    });
    paymentResult.push({ name: label, status: existing ? 'reuse' : 'create' });
    if (!existing && apply)
      await estimateCatalog.insertOne(
        {
          _id: id + ':1',
          id,
          revision: 1,
          head: true,
          value,
        },
        { session },
      );
  }

  const packageResult = [];
  assert.equal(plans.length, 17);
  const orders = new Map<string, number>();
  for (const plan of plans) {
    const id = stableId('package/' + plan.code);
    const categoryId = categoryMap.get(plan.category)!;
    const order = orders.get(categoryId) ?? 0;
    orders.set(categoryId, order + 1);
    const existing = heads.find(
      (row) =>
        row._id === id ||
        (row.categoryId === categoryId &&
          normalized(row.name) === normalized(plan.name)),
    );
    const data = packageInput.parse(
      makePackage(
        plan,
        categoryId,
        order,
        plan.schedule && payments.get(plan.schedule),
        ringAddon,
      ),
    );
    const total = validateScope(sampleEstimateScope(data.scope));
    assert.equal(
      total.totalPaise,
      plan.rupees * 100,
      plan.code + ' totals do not reconcile.',
    );
    assert.ok(
      total.priced.every((row) => row.payablePaise === 0),
      plan.code + ' has an automatically charged add-on.',
    );
    const currentVersion =
      existing &&
      (await packageVersions.findOne(
        { _id: existing._id + ':' + existing.version },
        { session },
      ));
    if (existing)
      assert.ok(currentVersion, 'Missing current version for ' + plan.code);
    packageResult.push({
      code: plan.code,
      id: existing?._id ?? id,
      name: plan.name,
      status: existing ? 'reuse' : 'create',
      paise: currentVersion?.data.scope.basePaise ?? total.totalPaise,
      events: data.scope.events.length,
      deliverables: data.scope.deliverables.length,
      payments: total.amounts,
      ...(existing?.current !== undefined && {
        review: 'Existing publication preserved',
      }),
    });
    if (!existing && apply) {
      await packageHeads.insertOne(
        {
          _id: id,
          token: randomUUID(),
          version: 1,
          revision: 1,
          archived: false,
          categoryId,
          name: data.name,
          order,
        },
        { session },
      );
      await packageVersions.insertOne(
        {
          _id: id + ':1',
          packageId: id,
          version: 1,
          token: randomUUID(),
          savedAt: new Date(),
          data,
        },
        { session },
      );
    }
  }

  return {
    database,
    mode: apply ? 'applied' : 'dry run',
    warnings,
    approvedStudioPolicyAvailable: catalogue.some(
      ({ value }) =>
        value.kind === 'proposal' && value.approvedStandard === true,
    ),
    categories: categoryResult,
    payments: paymentResult,
    addOns: addOnResult,
    packages: packageResult,
  };
}

try {
  const hello = await mongo.db('admin').command({ hello: 1 });
  assert.ok(
    hello.setName,
    'A local replica set is required for transactional seeding.',
  );
  if (isolated)
    assert.equal(
      hello.setName,
      'shreePackagesIntegration',
      'Unexpected isolated replica set.',
    );
  const result = await mongo.withSession((session) =>
    session.withTransaction(() => populate(session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    }),
  );
  console.log(JSON.stringify(result, null, 2));
} finally {
  await mongo.close();
}
