import { sampleDefaults } from './estimateDefaultsFixture.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fixture, draft, event } from './crewFixture.js';
import {
  calculate,
  estimateSchema,
  scopeSchema,
  validateScope,
  type Estimate,
} from '../server/structuredEstimate.js';

const uid = randomUUID;
const client = {
  name: 'Phase 1 Fixture Client',
  phone: '',
  couple: '',
  address: '',
};
const meta = { category: 'Synthetic test', description: '', archived: false };
const defaultDue = { anchor: 'booking' as const };
function reusableScope(estimate: Estimate) {
  return scopeSchema.parse(
    Object.fromEntries(
      Object.entries(estimate).filter(
        ([key]) => key !== 'title' && key !== 'change',
      ),
    ),
  );
}
const basic = (): Estimate => ({
  title: 'Portrait session',
  change: '',
  events: [
    {
      ...event,
      name: 'Portrait session',
      id: uid(),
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
  deliverables: [],
  basePaise: 1250001,
  lines: [],
  discount: { mode: 'fixed', value: 0 },
  tax: { treatment: 'inactive', note: '' },
  milestones: [
    {
      id: uid(),
      name: 'Portrait balance',
      mode: 'remaining',
      value: 0,
      due: defaultDue,
    },
  ],
  clauses: [],
});
test('proposal rejects chargeable request-only upgrades and invalid selected functions', () => {
  const draft = basic();
  draft.lines.push({
    id: uid(),
    name: 'Booth',
    state: 'optional',
    quantity: 1,
    unit: 'item',
    unitPaise: 0,
    onRequest: true,
  });
  assert.equal(validateScope(draft).totalPaise, draft.basePaise);
  draft.lines[0].state = 'extra';
  assert.throws(() => validateScope(draft), /Request-only/);
  draft.lines[0].state = 'optional';
  draft.lines[0].unitPaise = 1;
  assert.throws(() => validateScope(draft), /Request-only/);
  draft.lines = [];
  draft.deliverables.push({
    id: uid(),
    name: 'Custom output',
    quantity: 1,
    unit: 'item',
    specifications: {},
    dependencies: '',
    notes: '',
    deliveryMethod: '',
    coverageMode: 'selected',
    eventIds: [uid()],
  });
  assert.throws(() => validateScope(draft));
  draft.deliverables[0].eventIds = [draft.events[0].id];
  validateScope(draft);
});
const payment = [
  { name: 'Booking advance', anchor: 'booking', value: 5000 },
  { name: 'First event day', anchor: 'event-start', value: 3000 },
  { name: 'Final delivery', anchor: 'delivery', value: 2000 },
].map(({ name, anchor, value }) => ({
  id: uid(),
  name,
  mode: 'percentage' as const,
  value,
  due: { anchor: anchor as 'booking' | 'event-start' | 'delivery' },
}));
const root = process.env.STUDIO_TEST_ROOT;
const chrome = process.env.STUDIO_TEST_CHROME;
const output = process.env.STUDIO_TEST_ARTIFACTS;

test('pricing uses exact paise, excludes included and optional lines and apportions payment fractions', () => {
  const scope = basic();
  scope.basePaise = 10001;
  scope.lines = [
    {
      id: uid(),
      name: 'Included',
      state: 'included',
      quantity: 1,
      unit: 'item',
      unitPaise: 20000,
    },
    {
      id: uid(),
      name: 'Optional',
      state: 'optional',
      quantity: 3,
      unit: 'item',
      unitPaise: 9000,
    },
    {
      id: uid(),
      name: 'Extra',
      state: 'extra',
      quantity: 2,
      unit: 'item',
      unitPaise: 1005,
    },
  ];
  scope.discount = { mode: 'percentage', value: 1000 };
  scope.milestones = payment;
  const totals = validateScope(scope);
  assert.equal(totals.subtotalPaise, 12011);
  assert.equal(totals.discountPaise, 1201);
  assert.equal(totals.totalPaise, 10810);
  assert.deepEqual(
    totals.amounts.map((row) => row.amountPaise),
    [5405, 3243, 2162],
  );
  assert.equal(totals.taxPaise, 0);
  scope.lines = [];
  scope.discount.value = 0;
  scope.basePaise = 10;
  scope.milestones = Array.from({ length: 20 }, () => ({
    id: uid(),
    name: 'Share',
    value: 500,
    mode: 'percentage',
    due: defaultDue,
  }));
  assert.deepEqual(
    calculate(scope).amounts.map((row) => row.amountPaise),
    [...Array(10).fill(1), ...Array(10).fill(0)],
  );
  scope.basePaise = 12000;
  scope.milestones = [
    { id: uid(), name: 'Advance', mode: 'fixed', value: 2000, due: defaultDue },
    {
      id: uid(),
      name: 'Second',
      mode: 'percentage',
      value: 1000,
      due: { anchor: 'event-end' },
    },
    {
      id: uid(),
      name: 'Balance',
      mode: 'remaining',
      value: 0,
      due: { anchor: 'delivery' },
    },
  ];
  assert.deepEqual(
    calculate(scope).amounts.map((row) => row.amountPaise),
    [2000, 1200, 8800],
  );
  scope.milestones.pop();
  assert.throws(() => calculate(scope), /reconcile/);
  scope.discount = { mode: 'fixed', value: 12001 };
  assert.throws(() => calculate(scope), /exceeds/);
  assert.equal(
    estimateSchema.safeParse({ ...scope, basePaise: -1 }).success,
    false,
  );
  assert.equal(
    estimateSchema.safeParse({ ...scope, basePaise: 10.1 }).success,
    false,
  );
  assert.equal(
    estimateSchema.safeParse({
      ...scope,
      tax: { treatment: 'active', note: '' },
    }).success,
    false,
  );
});

test('scope rejects duplicate charges, mismatched event references and zero or fractional units', () => {
  const scope = basic();
  const requirement = {
    id: uid(),
    name: 'LED',
    kind: 'equipment' as const,
    source: 'rental' as const,
    quantity: 2,
    specifications: 'Outdoor pitch',
    variant: 'Outdoor',
  };
  scope.events[0].requirements.push(requirement);
  scope.events.push({
    ...basic().events[0],
    requirements: [{ ...requirement, id: uid() }],
  });
  const line = {
    id: uid(),
    name: 'LED',
    state: 'extra' as const,
    quantity: 1,
    unit: 'day' as const,
    unitPaise: 1000,
    requirementId: requirement.id,
    eventId: scope.events[0].id,
  };
  scope.lines = [line, { ...line, id: uid() }];
  assert.throws(() => validateScope(scope), /Duplicate charges/);
  scope.lines = [{ ...line, eventId: scope.events[1].id }];
  assert.throws(() => validateScope(scope), /requirement in its event/);
  scope.lines = [{ ...line, quantity: 0 }];
  assert.equal(estimateSchema.safeParse(scope).success, false);
  scope.lines = [{ ...line, quantity: 1.5 }];
  assert.equal(estimateSchema.safeParse(scope).success, false);
});

test(
  'structured authoring retains stable, immutable snapshots with scoped access and gated conversion',
  {
    skip: !process.env.IAM_TEST_MONGODB_URI,
  },
  async (t) => {
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    const f = await fixture(t);
    async function post(
      path: string,
      body: object,
      role = 'owner',
      status = 200,
    ) {
      const response = await f.call('structured-estimates/' + path, body, role);
      const json = await response.json();
      assert.equal(response.status, status, JSON.stringify(json));
      return json;
    }
    async function record(path: string, role = 'owner', status = 200) {
      const response = await f.call(
        'structured-estimates/' + path,
        undefined,
        role,
      );
      const json = await response.json();
      assert.equal(response.status, status, JSON.stringify(json));
      return json;
    }
    function create(value: object, more = {}) {
      return post('catalog', {
        requestId: uid(),
        revision: 0,
        value: { ...meta, ...value },
        ...more,
      });
    }
    const variantId = uid();
    const serviceValue = {
      ...meta,
      name: 'LED production',
      kind: 'service',
      unit: 'day',
      unitPaise: 125000,
      variants: [
        {
          id: variantId,
          name: 'Outdoor',
          unit: 'day',
          unitPaise: 233333,
          specifications: '10 × 20',
        },
      ],
    };
    const service = await create(serviceValue, {
      costReference: 'PRIVATE-RATE-CODE',
    });
    const equipment = await create({
      name: 'Drone',
      kind: 'equipment',
      variants: [],
    });
    const outputDefaults = {
      quantity: 1,
      unit: 'film',
      specifications: { resolution: '4K' },
      deliveryMethod: 'Private gallery',
      dependencies: '',
      notes: '',
    };
    const definition = await create({
      name: 'Wedding film',
      kind: 'deliverable',
      fields: ['resolution', 'duration'],
      defaults: outputDefaults,
    });
    const clause = {
      id: uid(),
      topic: 'Custom',
      text: 'Synthetic policy version one',
    } as const;
    const terms = await create({
      name: 'Fixture terms',
      kind: 'terms',
      clauses: [clause],
    });
    const schedule = await create({
      name: 'Fixture schedule',
      kind: 'payment',
      milestones: payment,
    });
    assert.equal((await record('catalog', 'manager')).items.length, 5);
    assert.equal(
      JSON.stringify(await record('catalog', 'manager')).includes(
        'PRIVATE-RATE-CODE',
      ),
      false,
    );
    assert.equal(
      (await record('catalog/' + service.id + '/cost-reference')).reference,
      'PRIVATE-RATE-CODE',
    );
    await record('catalog/' + service.id + '/cost-reference', 'manager', 403);
    await post(
      'catalog',
      { requestId: uid(), revision: 0, value: serviceValue },
      'manager',
      403,
    );
    const ref = (entry: { id: string; version: number }) => ({
      id: entry.id,
      revision: entry.version,
    });
    const wedding = basic();
    wedding.title = 'Three-day wedding';
    wedding.events = Array.from({ length: 3 }, (_, index) => ({
      ...basic().events[0],
      name: ['Sagai', 'Reception', 'Wedding'][index],
      date: '2027-01-' + (16 + index),
      start: '09:00',
      end: '13:00',
      crewRequirements: [
        {
          code: 'traditionalPhotographer' as const,
          label: 'Traditional Photographer',
          quantity: index + 1,
        },
      ],
      requirements: [
        {
          id: uid(),
          name: index === 1 ? 'Outdoor LED' : 'Drone',
          kind: 'equipment' as const,
          quantity: index + 1,
          source: 'rental' as const,
          variant: '',
          specifications: index === 1 ? '10 × 20' : '4K',
          ...(index !== 1 && { master: ref(equipment) }),
        },
      ],
    }));
    wedding.basePaise = 13_200_001;
    wedding.lines = [
      {
        id: uid(),
        name: 'LED production',
        state: 'extra',
        quantity: 2,
        unit: 'day',
        unitPaise: 233333,
        eventId: wedding.events[1].id,
        requirementId: wedding.events[1].requirements[0].id,
        master: ref(service),
        variantId,
      },
      {
        id: uid(),
        name: 'Premium media booth',
        state: 'optional',
        quantity: 1,
        unit: 'event',
        unitPaise: 900000,
      },
    ];
    wedding.deliverables = [
      ...[1, 2].map((day) => ({
        ...outputDefaults,
        id: uid(),
        master: ref(definition),
        name: 'Wedding film ' + day,
        eventId: wedding.events[day].id,
        specifications: { resolution: '4K', duration: day + ' minutes' },
      })),
      {
        ...outputDefaults,
        id: uid(),
        name: 'Wedding album',
        unit: 'album',
        specifications: { pages: 40, copies: 2 },
      },
      {
        ...outputDefaults,
        id: uid(),
        name: 'Edited photographs',
        unit: 'photos',
        quantity: 300,
        specifications: {},
      },
    ];
    wedding.discount = { mode: 'percentage', value: 333 };
    wedding.milestones = payment;
    wedding.paymentTemplate = ref(schedule);
    wedding.termsTemplate = ref(terms);
    wedding.clauses = [clause];
    const scope = reusableScope(wedding);
    const pack = await create({
      name: 'Three-day template',
      kind: 'package',
      scope,
    });
    wedding.package = ref(pack);
    const payload = {
      requestId: uid(),
      revision: 0,
      client,
      estimate: wedding,
    };
    const saved = await post('versions', payload);
    assert.deepEqual(await post('versions', payload), saved);
    await post(
      'versions',
      { ...payload, estimate: { ...wedding, title: 'different' } },
      'owner',
      409,
    );
    const legacy = await f.send(draft);
    await f.send({ type: 'quote.issue', id: legacy, version: 1 }, 'owner', 422);
    await sampleDefaults(f.c);
    const legacyDoc = await f.send({
      type: 'quote.issue',
      id: legacy,
      version: 1,
    });
    assert.ok(legacyDoc);
    assert.ok(
      await f.send({
        type: 'quote.accept',
        clientAccepted: true,
        id: legacy,
        version: 1,
      }),
    );
    await f.send(
      { type: 'quote.issue', id: saved.id, version: 1 },
      'owner',
      422,
    );
    await f.send(
      { type: 'quote.accept', clientAccepted: true, id: saved.id, version: 1 },
      'owner',
      422,
    );
    const first = await record('versions/' + saved.id + '/1');
    assert.equal(first.estimate.events.length, 3);
    assert.deepEqual(
      first.estimate.events.map(
        (e: Estimate['events'][number]) => e.requirements[0].quantity,
      ),
      [1, 2, 3],
    );
    assert.deepEqual(
      first.estimate.deliverables.map(
        (o: Estimate['deliverables'][number]) => o.name,
      ),
      wedding.deliverables.map((o) => o.name),
    );
    assert.equal(first.totals.subtotalPaise, 13666667);
    assert.equal(first.totals.discountPaise, 455100);
    assert.equal(first.totals.totalPaise, 13211567);
    assert.deepEqual(
      first.totals.amounts.map(
        (row: { amountPaise: number }) => row.amountPaise,
      ),
      [6605784, 3963470, 2642313],
    );
    const compact = (await f.current()).data.quotes.find(
      (quote) => quote.id === saved.id,
    )!;
    assert.deepEqual(compact.versions, []);
    assert.equal(compact.number, undefined);
    assert.equal(first.number, '');
    const costPath = 'costs/' + saved.id + '/1';
    const cost = {
      requestId: uid(),
      revision: 0,
      rows: [
        {
          id: uid(),
          category: 'Editing',
          name: 'OWNER-ONLY-COST-MARKER',
          amountPaise: null,
        },
      ],
    };
    await post(costPath, cost);
    assert.equal((await record(costPath)).rows[0].amountPaise, null);
    await record(costPath, 'manager', 403);
    await record(costPath, 'editor', 403);
    await post(costPath, cost, 'manager', 403);
    assert.equal(
      JSON.stringify(
        await record('versions/' + saved.id + '/1', 'manager'),
      ).includes('OWNER-ONLY-COST-MARKER'),
      false,
    );
    assert.equal(
      JSON.stringify(
        await (await f.call('records', undefined, 'manager')).json(),
      ).includes('OWNER-ONLY-COST-MARKER'),
      false,
    );
    await post('catalog', {
      requestId: uid(),
      id: service.id,
      revision: 1,
      value: { ...serviceValue, archived: true, unitPaise: 900000 },
    });
    await post('catalog', {
      requestId: uid(),
      id: terms.id,
      revision: 1,
      value: {
        ...meta,
        kind: 'terms',
        name: 'Fixture terms',
        clauses: [{ ...clause, text: 'Changed policy' }],
      },
    });
    await post('catalog', {
      requestId: uid(),
      id: pack.id,
      revision: 1,
      value: {
        ...meta,
        kind: 'package',
        name: 'Three-day template',
        scope: { ...scope, basePaise: 17000000 },
      },
    });
    assert.equal(
      (await record('catalog', 'manager')).items.some(
        (item: { id: string }) => item.id === service.id,
      ),
      false,
    );
    assert.equal(
      (await record('catalog')).items.find(
        (item: { id: string }) => item.id === service.id,
      ).value.archived,
      true,
    );
    await post(
      'versions',
      {
        requestId: uid(),
        revision: 0,
        client,
        estimate: { ...wedding, package: undefined, termsTemplate: undefined },
      },
      'manager',
      409,
    );
    const update = {
      ...payload,
      id: saved.id,
      revision: 1,
      estimate: { ...wedding, change: 'Client revision' },
    };
    const attempts = await Promise.all([
      f.call(
        'structured-estimates/versions',
        { ...update, requestId: uid() },
        'owner',
      ),
      f.call(
        'structured-estimates/versions',
        { ...update, requestId: uid() },
        'manager',
      ),
    ]);
    assert.deepEqual(
      attempts.map((result) => result.status).sort(),
      [200, 409],
    );
    const revised = await record('versions/' + saved.id + '/2');
    assert.deepEqual(revised.estimate.events, first.estimate.events);
    assert.deepEqual(revised.estimate.lines, first.estimate.lines);
    assert.deepEqual(revised.estimate.clauses, first.estimate.clauses);
    assert.deepEqual(await record('versions/' + saved.id + '/1'), first);
    const override = {
      ...wedding,
      change: 'Override',
      lines: [
        { ...wedding.lines[0], unitPaise: 50, overrideReason: 'fixture' },
      ],
    };
    await post(
      'versions',
      { ...update, requestId: uid(), revision: 2, estimate: override },
      'manager',
      403,
    );
    await post('versions', {
      ...update,
      requestId: uid(),
      revision: 2,
      estimate: override,
    });
    const stored = await f.c.estimateVersions
      .find({ quoteId: saved.id })
      .toArray();
    assert.equal(stored.length, 3);
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'false';
    assert.equal((await record('status')).enabled, false);
    assert.deepEqual(await record('versions/' + saved.id + '/1'), first);
    await post('versions', { ...payload, requestId: uid() }, 'owner', 404);
  },
);

test(
  'Studio authoring on desktop and mobile persists portrait scope, package copies and wedding preview',
  {
    skip: !process.env.IAM_TEST_MONGODB_URI || !root || !chrome,
  },
  async (t) => {
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    const studio = resolve(root!);
    const { chromium } = await import(
      join(studio, 'node_modules/playwright-core/index.mjs')
    );
    const f = await fixture(t, join(studio, 'dist'));
    const matchingClient = uid();
    await f.c.workspaceData.updateOne(
      { _id: 'studio' },
      {
        $set: {
          'data.clients': Array.from({ length: 2000 }, (_, index) => ({
            ...client,
            id: index === 1999 ? matchingClient : uid(),
            name: 'Synthetic directory client ' + index,
          })),
        },
      },
    );
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1480, height: 1000 },
      colorScheme: 'dark',
    });
    await page.addInitScript(() =>
      localStorage.setItem('studio-appearance', 'dark'),
    );
    const errors: string[] = [];
    const broadReads: string[] = [];
    page.on('request', (request: { url: () => string }) => {
      if (new URL(request.url()).pathname === '/api/workspace/records') {
        const path = new URL(page.url()).pathname;
        if (/^\/(estimates|enquiries|clients|bookings|documents)(\/|$)/.test(path))
          broadReads.push(path);
      }
    });
    page.on('pageerror', (error: Error) => errors.push(error.message));
    await page.route(
      '**/*',
      (route: {
        request: () => { url: () => string };
        continue: () => void;
        abort: () => void;
      }) =>
        route
          .request()
          .url()
          .startsWith(f.origin + '/')
          ? route.continue()
          : route.abort(),
    );
    const reads: string[] = [];
    let writeCount = 0;
    page.on(
      'request',
      (request: { url: () => string; method: () => string }) => {
        const url = new URL(request.url());
        const prefix = '/api/workspace/structured-estimates/';
        if (!url.pathname.startsWith(prefix)) return;
        if (request.method() === 'GET')
          reads.push(url.pathname.slice(prefix.length) + url.search);
        if (request.method() === 'POST' && url.pathname.endsWith('/versions'))
          writeCount++;
      },
    );
    await page.goto(f.origin + '/estimates/structured/new');
    await page.locator('input[name=email]').fill('owner@example.test');
    await page.getByLabel('Password', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page
      .getByRole('heading', { name: 'Create Structured Estimate', exact: true })
      .waitFor();
    assert.equal(reads.length, 1);
    assert.match(reads[0], /^catalog\?authoring=1&draftOwner=/);
    const startedFilter = performance.now();
    const select = page.getByRole('button', {
      name: 'Existing client',
      exact: true,
    });
    await select.click();
    const lookup = page.getByRole('combobox', { name: 'Filter options' });
    const response = page.waitForResponse(
      (r: { url: () => string }) =>
        new URL(r.url()).pathname.endsWith('/clients/options') &&
        new URL(r.url()).searchParams.get('q') === 'client 1999',
    );
    await lookup.fill('client 1999');
    const matches = await (await response).json();
    assert.deepEqual(
      matches.items.map((item: { id: string }) => item.id),
      [matchingClient],
    );
    const option = page.getByRole('option', {
      name: /Synthetic directory client 1999/,
    });
    await option.waitFor();
    assert.equal(
      await page
        .getByRole('listbox', { name: 'Matching options' })
        .getByRole('option')
        .count(),
      2,
    );
    await option.click();
    assert.equal(
      await page.getByLabel('Client name', { exact: true }).inputValue(),
      'Synthetic directory client 1999',
    );
    console.log(
      'Phase 5 client search and selection ms',
      Math.round(performance.now() - startedFilter),
    );
    await select.click();
    await page.getByRole('option', { name: 'New client', exact: true }).click();
    assert.equal(
      await page.getByLabel('Client name', { exact: true }).inputValue(),
      '',
    );
    const title = page.getByLabel('Estimate title', { exact: true });
    await title.fill('Discard this draft');
    await page
      .getByRole('button', { name: 'Discard draft', exact: true })
      .click();
    await page.getByText('Draft autosave is ready.', { exact: true }).waitFor();
    assert.equal(await title.inputValue(), '');
    await page.getByLabel('Client name', { exact: true }).fill(client.name);
    await title.fill('Synthetic portrait');
    await page.getByRole('link', { name: 'Cancel', exact: true }).click();
    await page
      .getByRole('heading', { name: 'Estimates', exact: true })
      .waitFor();
    await page.route(
      (url: URL) =>
        url.pathname.endsWith('/catalog') &&
        url.searchParams.get('authoring') === '1',
      (route: { abort: () => Promise<void> }) => route.abort(),
      { times: 1 },
    );
    await page.goBack();
    await page.getByRole('button', { name: 'Retry loading' }).click();
    const recoveryStarted = performance.now();
    await page.getByText('Draft recovered.', { exact: false }).waitFor();
    console.log(
      'Phase 5 draft retry and recovery ms',
      Math.round(performance.now() - recoveryStarted),
    );
    assert.equal(await title.inputValue(), 'Synthetic portrait');
    await page
      .getByLabel('Event name', { exact: true })
      .fill('Portrait at the studio');
    await page.getByText('Crew requirements', { exact: true }).click();
    await page
      .getByRole('button', {
        name: 'Increase Event 1 Traditional Photographer',
      })
      .click();
    const baseInput = page.getByLabel('Base package (₹)', { exact: true });
    await baseInput.fill('12500.019');
    assert.equal(
      await baseInput.evaluate(
        (field: HTMLInputElement) => field.validity.stepMismatch,
      ),
      true,
    );
    await baseInput.fill('12500.01');
    await page.getByText('Payment schedule', { exact: true }).click();
    await page.getByRole('button', { name: 'Add payment milestone' }).click();
    await page
      .getByLabel('Milestone name', { exact: true })
      .fill('Portrait balance');
    await page
      .getByRole('button', { name: 'Calculate estimate', exact: true })
      .click();
    await page.getByText('Final payable', { exact: true }).waitFor();
    if (output)
      await page.screenshot({
        path: join(output, 'phase1-portrait-desktop.png'),
        animations: 'disabled',
      });
    reads.length = 0;
    await page
      .getByRole('button', { name: 'Save structured estimate', exact: true })
      .evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
    await page
      .getByRole('heading', { name: 'Staff quotation preview' })
      .waitFor();
    assert.equal(writeCount, 1);
    assert.equal(
      reads.filter((path) => path.startsWith('versions/')).length,
      1,
    );
    assert.equal(
      reads.some((path) => path.includes('include=version')),
      true,
    );
    assert.match(await page.locator('main').innerText(), /₹12,500\.01/);
    const saved = await f.c.estimateVersions.findOne({
      'estimate.title': 'Synthetic portrait',
    });
    assert.equal(saved?.totals.totalPaise, 1250001);
    assert.equal(saved?.estimate.events[0].crewRequirements[0].quantity, 1);
    assert.equal(saved?.totals.amounts[0].amountPaise, 1250001);
    await page.getByText('Internal costing', { exact: true }).click();
    await page.getByRole('button', { name: 'Add internal cost' }).click();
    await page
      .getByLabel('Cost name', { exact: true })
      .fill('Studio editing fixture');
    await page
      .getByLabel('Estimated cost (₹)', { exact: true })
      .fill('2700.50');
    await page.getByRole('button', { name: 'Save internal costs' }).click();
    await page
      .getByText('Internal cost plan saved.', { exact: true })
      .waitFor();
    assert.equal(
      (await f.c.estimateCostPlans.findOne({ _id: saved!._id }))?.rows?.[0]
        .amountPaise,
      270050,
    );

    await page.goto(f.origin + '/settings/packages');
    await page.getByText('Estimation Catalogue', { exact: true }).click();
    await page
      .getByLabel('Catalogue name', { exact: true })
      .fill('Fixture streaming');
    await page.getByRole('button', { name: 'Create catalogue record' }).click();
    await page
      .getByText('Catalogue revision saved.', { exact: true })
      .waitFor();
    assert.ok(
      await f.c.estimateCatalog.findOne({ 'value.name': 'Fixture streaming' }),
    );

    const packageDraft = basic();
    packageDraft.events = Array.from({ length: 3 }, (_, i) => ({
      ...basic().events[0],
      date: '2027-02-0' + (i + 1),
      name: ['Sagai', 'Sangeet', 'Wedding'][i],
      crewRequirements: [
        {
          code: 'candidPhotographer',
          label: 'Candid Photographer',
          quantity: i + 1,
        },
      ],
      requirements: [
        {
          id: uid(),
          name: i === 1 ? 'Outdoor LED' : 'Live drone',
          kind: 'equipment',
          source: 'rental',
          quantity: i + 1,
          variant: 'Outdoor',
          specifications: '4K live coverage',
        },
      ],
    }));
    packageDraft.basePaise = 20_000_001;
    packageDraft.discount = { mode: 'fixed', value: 150001 };
    packageDraft.milestones = payment;
    packageDraft.lines = [
      {
        id: uid(),
        name: 'Streaming service',
        state: 'extra',
        unit: 'day',
        quantity: 2,
        unitPaise: 750000,
      },
      {
        id: uid(),
        name: '360 booth',
        state: 'optional',
        unit: 'event',
        quantity: 1,
        unitPaise: 800000,
      },
    ];
    packageDraft.deliverables = [
      {
        id: uid(),
        name: 'Wedding album',
        quantity: 1,
        unit: 'album',
        specifications: { pages: 48, copies: 2 },
        deliveryMethod: 'Studio collection',
        dependencies: 'Select photographs',
        notes: '',
      },
      ...[1, 2].map((day) => ({
        id: uid(),
        name: day === 1 ? 'Photo gallery' : 'Cinematic film',
        quantity: 1,
        unit: 'item',
        specifications: { resolution: '4K' },
        deliveryMethod: 'Private gallery',
        dependencies: '',
        notes: '',
      })),
    ];
    packageDraft.clauses = [
      {
        id: uid(),
        topic: 'Custom',
        text: 'Synthetic event coordination clause.',
      },
    ];
    Object.assign(packageDraft.deliverables[2], {
      coverageMode: 'selected',
      eventIds: [packageDraft.events[1].id],
    });
    for (const value of [
      {
        kind: 'proposal',
        name: 'Example proposal',
        preset: 'Studio default',
        proposal: {
          sections: [
            { heading: 'About', text: 'Example introduction', enabled: true },
          ],
          optionalServices: true,
          contacts: true,
          portfolio: false,
          photos: [],
        },
      },
      {
        kind: 'service',
        name: 'Test booth',
        includeByDefault: true,
        clientDescription: 'Optional only',
        unit: 'event',
        unitPaise: 0,
        variants: [
          {
            id: uid(),
            name: 'Basic',
            unit: 'event',
            unitPaise: 750000,
            specifications: 'Print',
          },
          {
            id: uid(),
            name: 'Premium',
            unit: 'event',
            unitPaise: 0,
            onRequest: true,
            specifications: 'Video',
          },
        ],
      },
    ]) {
      const result = await f.call('structured-estimates/catalog', {
        requestId: uid(),
        revision: 0,
        value: { ...meta, ...value },
      });
      assert.equal(result.status, 200, await result.clone().text());
    }
    const packageScope = reusableScope(packageDraft);
    const templateResponse = await f.call('structured-estimates/catalog', {
      requestId: uid(),
      revision: 0,
      value: {
        ...meta,
        kind: 'package',
        name: 'Fixture three-day wedding',
        scope: packageScope,
      },
    });
    assert.equal(
      templateResponse.status,
      200,
      await templateResponse.clone().text(),
    );
    await templateResponse.json();
    await page.goto(f.origin + '/estimates/structured/new');
    await page.getByLabel('Client name', { exact: true }).fill(client.name);
    await page
      .getByLabel('Estimate title', { exact: true })
      .fill('Synthetic three-day wedding');
    await page.getByText('Package selection', { exact: true }).click();
    await page.getByLabel('Preview package defaults', { exact: true }).click();
    await page
      .getByRole('option', { name: /Fixture three-day wedding/ })
      .click();
    await page
      .getByText('Applying this package replaces', { exact: false })
      .waitFor();
    await page.getByRole('button', { name: 'Apply package defaults' }).click();
    await page
      .getByRole('button', { name: 'Save structured estimate' })
      .click();
    await page
      .getByRole('heading', { name: 'Staff quotation preview' })
      .waitFor();
    const wedding = await f.c.estimateVersions.findOne({
      'estimate.title': 'Synthetic three-day wedding',
    });
    assert.ok(wedding);
    assert.notEqual(wedding.estimate.events[0].id, packageDraft.events[0].id);
    assert.deepEqual(
      wedding.estimate.events.map((item) => item.requirements[0].quantity),
      [1, 2, 3],
    );
    assert.equal(wedding.estimate.proposal, undefined);
    assert.deepEqual(wedding.estimate.deliverables[2].eventIds, [
      wedding.estimate.events[1].id,
    ]);
    const options = wedding.estimate.lines.filter((l) =>
      l.name.startsWith('Test booth'),
    );
    assert.equal(options.length, 0);
    assert.equal(wedding.totals.totalPaise, 21350000);
    assert.deepEqual(
      wedding.totals.amounts.map((item) => item.amountPaise),
      [10675000, 6405000, 4270000],
    );
    if (output)
      await page.screenshot({
        path: join(output, 'phase1-wedding-desktop.png'),
        animations: 'disabled',
        fullPage: true,
      });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    await page.getByText('Synthetic event coordination clause.').waitFor();
    if (output)
      await page.screenshot({
        path: join(output, 'phase1-wedding-mobile.png'),
        animations: 'disabled',
        fullPage: true,
      });
    await page
      .getByRole('link', { name: 'Create structured revision' })
      .click();
    await page
      .getByLabel('What changed in this revision?')
      .fill('Confirmed fixture requirements');
    const [revisionResponse] = await Promise.all([
      page.waitForResponse(
        (response: {
          url: () => string;
          request: () => { method: () => string };
        }) =>
          response.url().endsWith('/structured-estimates/versions') &&
          response.request().method() === 'POST',
      ),
      page
        .getByRole('button', { name: 'Save structured revision', exact: true })
        .click(),
    ]);
    assert.equal(revisionResponse.status(), 200, await revisionResponse.text());
    await page.waitForURL(
      f.origin + '/estimates/structured/' + wedding.quoteId + '?version=2',
    );
    await page
      .getByRole('heading', { name: 'Staff quotation preview' })
      .waitFor();
    await page
      .getByText('Confirmed fixture requirements', { exact: true })
      .waitFor();
    assert.equal(
      await f.c.estimateVersions.countDocuments({ quoteId: wedding.quoteId }),
      2,
    );
    assert.deepEqual(broadReads, []);
    assert.deepEqual(errors, []);
  },
);

test(
  'draft recovery is account-scoped and rejects parallel updates and forged finalization',
  { skip: !process.env.IAM_TEST_MONGODB_URI },
  async (t) => {
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    const f = await fixture(t);
    const owner = (await (await f.call('session')).json()).draftOwner;
    const manager = (
      await (await f.call('session', undefined, 'manager')).json()
    ).draftOwner;
    assert.notEqual(owner, manager);
    const scope = 'new:_:_';
    const path = (handle: string) =>
      'structured-estimates/catalog?' +
      new URLSearchParams({
        authoring: '1',
        draftOwner: handle,
        draftScope: scope,
      });
    const snapshot = {
      client,
      clientId: '',
      estimate: basic(),
      expectedRevision: 0,
    };
    const draft = { owner, scope, previous: null, revision: uid(), snapshot };
    const write = (body: object, role = 'owner') =>
      f.call('structured-estimates/draft', body, role);
    assert.equal((await write(draft)).status, 200);
    assert.equal((await write(draft)).status, 200);
    assert.equal((await write({ ...draft, snapshot: null })).status, 409);
    assert.equal((await f.call(path(owner), undefined, 'manager')).status, 403);
    assert.equal((await f.call(path(owner), undefined, 'editor')).status, 403);
    assert.equal((await write(draft, 'manager')).status, 403);
    const isolated = await f.call(path(manager), undefined, 'manager');
    assert.equal(isolated.headers.get('cache-control'), 'no-store');
    assert.equal((await isolated.json()).recovery.snapshot, null);
    const next = { ...draft, previous: draft.revision };
    const racers = await Promise.all([
      write({
        ...next,
        revision: uid(),
        snapshot: { ...snapshot, client: { ...client, name: 'First' } },
      }),
      write({
        ...next,
        revision: uid(),
        snapshot: { ...snapshot, client: { ...client, name: 'Second' } },
      }),
    ]);
    assert.deepEqual(racers.map((r) => r.status).sort(), [200, 409]);
    const saved = (await (await f.call(path(owner))).json()).recovery;
    assert.match(saved.snapshot.client.name, /First|Second/);
    assert.equal(await f.c.estimateVersions.countDocuments(), 0);
    const writeId = uid();
    const final = {
      client,
      estimate: basic(),
      revision: 0,
      requestId: writeId,
      draft: { owner, scope, revision: saved.revision },
    };
    assert.equal(
      (await f.call('structured-estimates/versions', final)).status,
      409,
    );
    assert.equal(await f.c.estimateVersions.countDocuments(), 0);
    const checkpoint = {
      ...next,
      previous: saved.revision,
      revision: uid(),
      snapshot: { ...snapshot, submitId: writeId },
    };
    assert.equal((await write(checkpoint)).status, 200);
    final.draft.revision = checkpoint.revision;
    const result = await f.call('structured-estimates/versions', final);
    assert.equal(result.status, 200, await result.clone().text());
    const obtained = await result.json();
    assert.deepEqual(
      await (await f.call('structured-estimates/versions', final)).json(),
      obtained,
    );
    assert.equal(await f.c.estimateVersions.countDocuments(), 1);
    const complete = (await (await f.call(path(owner))).json()).recovery;
    assert.equal(complete.snapshot, null);
    assert.deepEqual(complete.completed, obtained);
    assert.equal((await write(checkpoint)).status, 409);
  },
);

test(
  'Chrome recovers acknowledged drafts after refresh and tab closure and safely retries interrupted writes',
  { skip: !process.env.IAM_TEST_MONGODB_URI || !root || !chrome },
  async (t) => {
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    const studio = resolve(root!);
    const { chromium } = await import(
      join(studio, 'node_modules/playwright-core/index.mjs')
    );
    const f = await fixture(t, join(studio, 'dist'));
    const browser = await chromium.launch({ executablePath: chrome });
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport: { width: 360, height: 820 },
      reducedMotion: 'reduce',
    });
    const path = f.origin + '/estimates/structured/new';
    let page = await context.newPage();
    const login = async (target: typeof page, role: string) => {
      await target.locator('input[name=email]').fill(role + '@example.test');
      await target.getByLabel('Password', { exact: true }).fill(f.password);
      await target
        .getByRole('button', { name: 'Sign in', exact: true })
        .click();
      await target
        .getByRole('heading', { name: 'Create Structured Estimate' })
        .waitFor();
    };
    await page.goto(path);
    await login(page, 'owner');
    const title = (target = page) =>
      target.getByLabel('Estimate title', { exact: true });
    const saved = (target = page) =>
      target.getByText('Draft saved to Studio', { exact: false }).waitFor();
    const quietBegan = performance.now();
    await title().fill('Persistent wedding');
    await saved();
    console.log(
      'Phase 5.1 first draft checkpoint ms',
      Math.round(performance.now() - quietBegan),
    );
    let began = performance.now();
    await page.reload();
    await saved();
    console.log(
      'Phase 5.1 full refresh recovery ms',
      Math.round(performance.now() - began),
    );
    assert.equal(await title().inputValue(), 'Persistent wedding');
    await page.close();
    page = await context.newPage();
    await page.goto(path);
    await saved();
    assert.equal(await title().inputValue(), 'Persistent wedding');
    if (output)
      await page.screenshot({ path: join(output, 'draft-recovered-360.png') });

    await page.route(
      '**/structured-estimates/draft',
      async (route: {
        fetch: () => Promise<{ ok: () => boolean }>;
        abort: () => Promise<void>;
      }) => {
        assert.equal((await route.fetch()).ok(), true);
        await route.abort();
      },
      { times: 1 },
    );
    await title().fill('Response interrupted');
    await page.getByText('Draft save failed.', { exact: false }).waitFor();
    began = performance.now();
    await page.getByRole('button', { name: 'Retry draft save' }).click();
    await saved();
    console.log(
      'Phase 5.1 interrupted response replay ms',
      Math.round(performance.now() - began),
    );
    await page.reload();
    await saved();
    assert.equal(await title().inputValue(), 'Response interrupted');

    const other = await context.newPage();
    await other.goto(path);
    await saved(other);
    await title().fill('First tab was saved');
    await saved();
    await title(other).fill('Keep second tab input visible');
    await other
      .getByText('The saved draft changed in another tab.', { exact: false })
      .waitFor();
    assert.equal(
      await title(other).inputValue(),
      'Keep second tab input visible',
    );
    if (output)
      await other.screenshot({ path: join(output, 'draft-conflict-360.png') });
    await other.getByRole('button', { name: 'Load saved draft' }).click();
    await other
      .getByRole('dialog', { name: 'Load the saved draft?' })
      .getByRole('button', { name: 'Load saved draft', exact: true })
      .click();
    await saved(other);
    assert.equal(await title(other).inputValue(), 'First tab was saved');

    await title().fill('Resumed after offline');
    await context.setOffline(true);
    // Session offline UI may hide the form, but this workspace stays mounted.
    await page.waitForTimeout(650);
    await context.setOffline(false);
    await saved();
    await page.reload();
    await saved();
    assert.equal(await title().inputValue(), 'Resumed after offline');
    assert.equal(
      await page.evaluate(
        () =>
          JSON.stringify(localStorage).includes('Resumed after offline') ||
          JSON.stringify(sessionStorage).includes('Resumed after offline'),
      ),
      false,
    );
    await page
      .getByLabel('Client name', { exact: true })
      .fill('Synthetic recovered client');
    await page
      .getByLabel('Event name', { exact: true })
      .fill('Recovered portrait sitting');
    await page.getByLabel('Base package (₹)', { exact: true }).fill('12500.01');
    await page.getByText('Payment schedule', { exact: true }).click();
    await page.getByRole('button', { name: 'Add payment milestone' }).click();
    await page
      .getByLabel('Milestone name', { exact: true })
      .fill('Balance due');
    await page.route(
      '**/structured-estimates/versions',
      async (route: {
        fetch: () => Promise<{
          ok: () => boolean;
          text: () => Promise<string>;
        }>;
        abort: () => Promise<void>;
      }) => {
        const committed = await route.fetch();
        assert.equal(committed.ok(), true, await committed.text());
        await route.abort();
      },
      { times: 1 },
    );
    const saveEstimate = () =>
      page.getByRole('button', {
        name: 'Save structured estimate',
        exact: true,
      });
    await saveEstimate().click();
    await page.getByText('Connection lost.', { exact: false }).waitFor();
    await saveEstimate().click();
    await page
      .getByRole('heading', { name: 'Staff quotation preview' })
      .waitFor();
    assert.equal(await f.c.estimateVersions.countDocuments(), 1);
    await page.goto(path);
    await page
      .getByRole('link', { name: 'View saved estimate', exact: true })
      .waitFor();
    await title().fill('Owner-only recovery fixture');
    await saved();
    const response = await page.request.post(
      f.origin + '/api/workspace/logout',
      {
        headers: { Origin: f.origin },
        data: {},
      },
    );
    assert.equal(response.status(), 204);
    await page.goto(path);
    await login(page, 'manager');
    assert.equal(await title().inputValue(), '');
    await page.goto(path);
    assert.equal(await title().inputValue(), '');
  },
);

test('a new detailed estimate starts with the approved payment schedule', {
  skip: !process.env.IAM_TEST_MONGODB_URI || !root || !chrome,
}, async (t) => {
  process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
  const studio = resolve(root!);
  const { chromium } = await import(join(studio, 'node_modules/playwright-core/index.mjs'));
  const f = await fixture(t, join(studio, 'dist'));
  await sampleDefaults(f.c);
  const browser = await chromium.launch({ executablePath: chrome });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  await page.goto(f.origin + '/estimates/structured/new');
  await page.locator('input[name=email]').fill('owner@example.test');
  await page.getByLabel('Password', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('Payment schedule', { exact: true }).click();
  const names = page.getByLabel('Milestone name', { exact: true });
  const values = page.getByLabel('Milestone (%)', { exact: true });
  assert.deepEqual(await names.evaluateAll((inputs: HTMLInputElement[]) => inputs.map((input) => input.value)), [
    'Reserve the date', 'First event', 'Final handover',
  ]);
  assert.deepEqual(await values.evaluateAll((inputs: HTMLInputElement[]) => inputs.map((input) => input.value)), [
    '33.33', '33.33', '33.34',
  ]);
});
