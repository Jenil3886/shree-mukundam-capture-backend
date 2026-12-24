import type { Document as MongoDocument } from 'mongodb';
import { sampleProcessTree } from './localResourceSample.js';
import { sampleDefaults } from './estimateDefaultsFixture.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { fixture, draft, event } from './crewFixture.js';
import { rehearseBackup } from './backupRehearsal.js';
import {
  checksum,
  quotationExpiry,
  canonical,
} from '../server/quotationContent.js';
import {
  chromeQuotationRenderer,
  documentAssets,
  privateLocalStorage,
  type QuotationRuntime,
} from '../server/quotationArtifacts.js';
import type { Estimate } from '../server/structuredEstimate.js';
import { quotationBody } from '../server/quotationView.js';

const studio =
  process.env.STUDIO_TEST_ROOT && resolve(process.env.STUDIO_TEST_ROOT);
const executable = process.env.STUDIO_TEST_CHROME;
const output = process.env.QUOTATION_TEST_ARTIFACTS;
const mongo = process.env.IAM_TEST_MONGODB_URI;
const address = 'fixture@example.test';
const client = { name: 'Mira and Dev', couple: '', phone: '', address: '' };
const uid = randomUUID;
const config = {
  approved: true,
  studioName: 'Shree Capture',
  timezone: 'Asia/Kolkata',
  validityDays: null,
  requiredTopics: ['Booking and payment', 'Delivery commitments'],
  phone: '+910000000000',
  whatsapp: '910000000000',
  email: 'studio@example.test',
  website: 'https://example.test',
  managerIssue: false,
  offlineAcceptance: true,
};
const terms = () => [
  {
    id: uid(),
    topic: 'Booking and payment' as const,
    text: 'The studio confirms the booking after operational review.',
  },
  {
    id: uid(),
    topic: 'Delivery commitments' as const,
    text: 'Where approval is required, the delivery period starts when we receive it.',
  },
];
const makeEvent = (i: number, name: string) => ({
  ...event,
  coverage: ['Photography'] as Estimate['events'][number]['coverage'],
  id: uid(),
  name,
  date: '2027-01-' + (16 + i),
  crewRequirements: [
    {
      code: 'candidPhotographer' as const,
      label: 'Candid Photographer',
      quantity: i + 1,
    },
  ],
  requirements: [] as Estimate['events'][number]['requirements'],
});
function portrait(): Estimate {
  return {
    title: 'Portrait session',
    change: '',
    basePaise: 1250001,
    lines: [],
    events: [makeEvent(0, 'Studio portrait')],
    deliverables: [
      {
        id: uid(),
        name: 'Edited portraits',
        quantity: 24,
        unit: 'photos',
        specifications: { resolution: 'High resolution' },
        deliveryMethod: 'Private gallery',
        dependencies: '',
        notes: 'PRIVATE-STAFF-OUTPUT-MARKER',
        deadline: { anchor: 'event-end', days: 14 },
      },
    ],
    discount: { mode: 'fixed', value: 0 },
    tax: { treatment: 'inactive', note: '' },
    milestones: [
      {
        id: uid(),
        name: 'Session fee',
        mode: 'remaining',
        value: 0,
        due: { anchor: 'acceptance' },
      },
    ],
    clauses: terms(),
  };
}
function wedding(): Estimate {
  const estimate = portrait();
  estimate.title = 'Three-day wedding photography';
  estimate.events = ['Sagai', 'Sangeet', 'Wedding'].map((name, i) => ({
    ...makeEvent(i, name),
    venue: [
      'Lotus Courtyard, Surat',
      'Riverfront Lawns, Surat',
      'The Heritage Hall, Surat',
    ][i],
    start: i === 1 ? '18:00' : '09:00',
    end: i === 1 ? '01:00' : '15:00',
    ...(i === 1 ? { endDate: '2027-01-18' } : {}),
    coverage:
      i === 1 ? ['Photography', 'Video'] : ['Photography', 'Video', 'Drone'],
    crewRequirements: (
      [
        {
          code: 'candidPhotographer',
          label: 'Candid Photographer',
          quantity: 1,
        },
        {
          code: 'traditionalPhotographer',
          label: 'Traditional Photographer',
          quantity: 1,
        },
        {
          code: 'traditionalVideographer',
          label: 'Traditional Videographer',
          quantity: 1,
        },
        { code: 'cinematographer', label: 'Cinematographer', quantity: 1 },
        { code: 'droneOperator', label: 'Drone Operator', quantity: 1 },
      ] as Estimate['events'][number]['crewRequirements']
    ).slice(0, i === 1 ? 4 : 5),
    requirements: [
      {
        id: uid(),
        kind: 'equipment',
        name: i === 1 ? 'Outdoor LED' : 'Drone',
        quantity: 1,
        variant: i === 1 ? '10 × 20 ft' : '4K',
        specifications: i === 1 ? 'Live feed' : 'Aerial coverage',
        source: i === 1 ? 'rental' : 'studio',
      },
    ],
  }));
  const base = {
    ...estimate.deliverables[0],
    quantity: 1,
    deliveryMethod: 'Private download',
  };
  estimate.deliverables = [
    {
      ...base,
      id: uid(),
      name: 'Edited photographs',
      unit: 'photos',
      quantity: 600,
      specifications: { resolution: 'Full resolution JPEG' },
      deliveryMethod: 'Private gallery',
      deadline: { anchor: 'event-end', days: 30 },
    },
    {
      ...base,
      id: uid(),
      name: 'Traditional wedding video',
      unit: 'film',
      specifications: { resolution: 'Full HD', duration: '60–90 min' },
      deadline: { anchor: 'event-end', days: 60 },
    },
    {
      ...base,
      id: uid(),
      name: 'Cinematic highlight film',
      unit: 'film',
      specifications: { resolution: '4K', duration: '5–7 min' },
      deadline: { anchor: 'event-end', days: 45 },
    },
    {
      ...base,
      id: uid(),
      name: 'Sangeet reel',
      eventId: estimate.events[1].id,
      unit: 'reel',
      specifications: { duration: '45 seconds' },
      deadline: {
        anchor: 'event-end',
        sourceId: estimate.events[1].id,
        days: 7,
      },
    },
    {
      ...base,
      id: uid(),
      name: 'Wedding album',
      unit: 'album',
      specifications: { dimensions: '12 × 18 inches', pages: 50 },
      deliveryMethod: 'Studio collection',
      dependencies: 'Approve the album design',
      deadline: { anchor: 'approval', days: 21 },
    },
    {
      ...base,
      id: uid(),
      name: 'Parent albums',
      unit: 'albums',
      quantity: 2,
      specifications: { dimensions: '8 × 12 inches', pages: 30 },
      deliveryMethod: 'Studio collection',
      dependencies: 'Select 80 images',
      deadline: { anchor: 'selections', days: 30 },
    },
  ];
  estimate.basePaise = 20_000_001;
  estimate.discount = { mode: 'fixed', value: 150001 };
  estimate.lines = [
    {
      id: uid(),
      name: 'Event streaming',
      state: 'extra',
      quantity: 2,
      unit: 'day',
      unitPaise: 750000,
    },
    {
      id: uid(),
      name: '360 video booth',
      state: 'optional',
      quantity: 1,
      unit: 'event',
      unitPaise: 800000,
    },
  ];
  estimate.milestones = [
    {
      id: uid(),
      name: 'Booking advance',
      mode: 'percentage',
      value: 5000,
      due: { anchor: 'acceptance' },
    },
    {
      id: uid(),
      name: 'First event day',
      mode: 'percentage',
      value: 3000,
      due: { anchor: 'event-start' },
    },
    {
      id: uid(),
      name: 'Final delivery',
      mode: 'percentage',
      value: 2000,
      due: { anchor: 'delivery' },
    },
  ];
  return estimate;
}
const quotationInput = (quoteId: string, version = 1) => ({
  quoteId,
  version,
  requestId: uid(),
  issuedFor: client.name,
  verificationAddress: address,
  validityDays: 15,
  disclosure: '',
  exclusions: 'Personal guest travel is excluded.',
  policiesReviewed: true,
  supersede: version > 1,
});

async function local(
  t: TestContext,
  customize?: (
    value: QuotationRuntime,
  ) => QuotationRuntime | Promise<QuotationRuntime>,
) {
  process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
  const temp = await mkdtemp(join(tmpdir(), 'shree-quotation-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const mail = new Map<string, string>();
  const paths = documentAssets;
  const storage = privateLocalStorage(temp);
  let instant = new Date('2026-12-17T10:00:00.000Z');
  const f = await fixture(t, join(studio!, 'dist'), (origin) => {
    const value: QuotationRuntime = {
      origin,
      logoPath: paths.logo,
      fonts: paths,
      renderer: chromeQuotationRenderer(executable!, 'test-chrome-1', paths),
      storage,
      verifier: {
        method: 'isolated-email-fixture',
        secret: uid() + uid(),
        async send(address, code) {
          mail.set(address, code);
        },
      },
      now: () => instant,
    };
    return customize?.(value) ?? value;
  });
  // The fixture's clock is historical. MongoDB's TTL monitor uses wall time
  // and can delete its challenges before the service checks fixture time.
  // Keep expiry enforcement in the service and disable cleanup only here.
  await f.c.quoteVerification.dropIndex('expiresAt_1');
  await sampleDefaults(f.c);
  async function staff(
    path: string,
    body?: object,
    status = 200,
    role = 'owner',
  ) {
    const response = await f.call('quotations/' + path, body, role);
    assert.equal(response.status, status, await response.clone().text());
    return response.json();
  }
  async function publicResponse(
    action: string,
    token: string,
    data = {},
    origin = f.origin,
  ) {
    return fetch(f.origin + '/api/quotation/' + action, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(data),
    });
  }
  async function publicCall(
    action: string,
    token: string,
    data = {},
    status = 200,
  ) {
    const response = await publicResponse(action, token, data);
    assert.equal(response.status, status, await response.clone().text());
    assert.match(response.headers.get('cache-control')!, /no-store/);
    return response.json();
  }
  async function save(estimate: Estimate, id?: string, revision = 0) {
    const response = await f.call('structured-estimates/versions', {
      client,
      estimate,
      id,
      revision,
      requestId: uid(),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).id as string;
  }
  async function waitArtifact(key: string, state = 'ready', attempts = 1) {
    for (let i = 0; i < 180; i++) {
      const artifact = await f.c.quoteArtifacts.findOne({ _id: key });
      if (artifact?.state === state && artifact.attempts >= attempts)
        return artifact;
      if (
        state === 'ready' &&
        artifact?.state === 'failed' &&
        artifact.attempts >= attempts
      )
        assert.fail('PDF rendering failed for ' + key);
      await pause(100);
    }
    assert.fail('Expected artifact state ' + state + ' for ' + key);
  }
  async function share(id: string, version = 1, readOnly = false) {
    const result = await staff('share', { quoteId: id, version, readOnly });
    const link = new URL(result.url);
    assert.equal(link.origin, f.origin);
    assert.equal(link.pathname, '/quotation');
    return { token: link.hash.slice(1), url: link.href };
  }
  return {
    ...f,
    staff,
    publicCall,
    publicResponse,
    save,
    waitArtifact,
    share,
    mail,
    storage,
    temp,
    setTime: (value: Date) => {
      instant = value;
    },
  };
}

test('quotation expiry uses the studio calendar, including DST, and canonical checksums ignore property order', () => {
  assert.equal(
    quotationExpiry(
      new Date('2026-12-17T10:00:00Z'),
      15,
      'Asia/Kolkata',
    ).toISOString(),
    '2027-01-01T18:30:00.000Z',
  );
  assert.equal(
    quotationExpiry(
      new Date('2026-03-07T22:00:00Z'),
      1,
      'America/New_York',
    ).toISOString(),
    '2026-03-09T04:00:00.000Z',
  );
  assert.equal(
    checksum(canonical({ b: 2, a: 1 })),
    checksum(canonical({ a: 1, b: 2 })),
  );
});

test(
  'real portrait and wedding PDFs, negotiation, verified portal acceptance and archived byte equality',
  {
    skip: !mongo || !studio || !executable,
  },
  async (t) => {
    const f = await local(t);
    const portraitScope = portrait();
    portraitScope.clauses = [];
    portraitScope.deliverables[0].description =
      'A curated selection of individually edited portraits in natural colour.';
    const id = await f.save(portraitScope);
    await f.staff('issue', quotationInput(id), 422);
    await f.staff('settings', { revision: 0, value: config }, 403, 'manager');
    await f.staff('settings', { revision: 0, value: config });
    await f.staff('issue', quotationInput(id), 403, 'manager');
    const portraitInput = quotationInput(id);
    const preview = await f.staff('preview', portraitInput);
    assert.equal(preview.outputs[0].deadline, '');
    assert.doesNotMatch(
      preview.previewHtml,
      /14 days after the last event ends/,
    );
    const promisedId = await f.save({
      ...portrait(),
      showDeliveryTimelines: true,
      deliveryNotes: 'Please bring your drive.',
    });
    const promisedInput = quotationInput(promisedId);
    await f.staff('issue', promisedInput, 422);
    const promised = await f.staff('preview', {
      ...promisedInput,
      deliveryTimelinesConfirmed: true,
    });
    assert.match(promised.previewHtml, /14 days after the last event ends/);
    assert.match(promised.previewHtml, /Please bring your drive\./);
    assert.match(preview.previewHtml, /Additional Services &amp; Charges/);
    assert.doesNotMatch(
      preview.previewHtml,
      /Payment schedule|Sample only|>Discount</i,
    );
    assert.match(
      preview.previewHtml,
      /Terms &amp; Conditions[\s\S]*Payment milestones for this quotation[\s\S]*Session fee/,
    );
    const disclosure = 'Configured tax disclosure for this test.';
    const withTax = quotationBody({ ...preview, taxStatement: disclosure });
    assert.match(
      withTax,
      /Configured tax disclosure for this test\.[\s\S]*Total Payable/,
    );
    const previousTemplate = quotationBody({
      ...preview,
      templateVersion: 'shree-editorial-6',
    });
    assert.match(previousTemplate, /Payment schedule/);
    assert.match(previousTemplate, /Additional Services &amp; Enhancements/);
    assert.equal(preview.standard.rates.length, 3);
    assert.match(preview.studio.logo, /^data:image\/png;base64,/);
    assert.ok(preview.previewHtml.includes(preview.studio.logo));
    assert.equal(preview.pricing.lines.length, portraitScope.lines.length);
    assert.doesNotMatch(preview.previewHtml, /PRIVATE-RATE-NOTES/);
    assert.equal(preview.pricing.totalPaise, 1250001);
    assert.equal(preview.milestones[0].amountPaise, 1250001);
    assert.doesNotMatch(
      JSON.stringify(preview),
      /PRIVATE-STAFF-OUTPUT-MARKER|fixture@example/,
    );
    assert.match(quotationBody(preview), /₹12,500.01/);
    const issued = await f.staff('issue', portraitInput);
    assert.deepEqual(await f.staff('issue', portraitInput), issued);
    await f.staff('issue', quotationInput(id), 409);
    const portraitArtifact = await f.waitArtifact(id + ':1');
    const portraitPdf = await f.storage.read(
      portraitArtifact.key,
      portraitArtifact.objectVersion!,
    );
    assert.equal(checksum(portraitPdf), portraitArtifact.checksum);
    const access = await f.share(id);
    assert.ok(
      await f.c.quoteGrants.findOne({
        _id: checksum(access.token),
        issue: id + ':1',
      }),
    );
    assert.doesNotMatch(
      JSON.stringify(await f.c.quoteGrants.find().toArray()),
      new RegExp(access.token),
    );
    assert.equal(
      (
        await f.publicResponse(
          'view',
          access.token,
          {},
          'https://unexpected.example',
        )
      ).status,
      403,
    );
    const view = await f.publicCall('view', access.token);
    assert.equal(view.state, 'issued');
    assert.equal(preview.number, 'Draft');
    assert.equal(view.content.number, 'EST-000001');
    assert.equal(
      view.filename,
      'ShreeCapture_Quotation_EST-000001-V1_Mira-and-Dev_2026-12-17.pdf',
    );
    assert.doesNotMatch(
      JSON.stringify(view),
      /PRIVATE-STAFF-OUTPUT-MARKER|fixture@example/,
    );
    assert.equal((await f.publicResponse('view', id)).status, 404);
    const file = await f.publicResponse('pdf', access.token);
    assert.match(
      file.headers.get('content-disposition')!,
      /ShreeCapture_Quotation_EST-000001-V1_Mira-and-Dev_2026-12-17\.pdf/,
    );
    const clientBytes = Buffer.from(await file.arrayBuffer());
    const staffFile = await f.call('quotations/' + id + '/1/pdf');
    assert.equal(
      staffFile.headers.get('content-disposition'),
      file.headers.get('content-disposition'),
    );
    assert.deepEqual(Buffer.from(await staffFile.arrayBuffer()), portraitPdf);
    assert.deepEqual(clientBytes, portraitPdf);

    const { chromium } = await import(
      join(studio!, 'node_modules/playwright-core/index.mjs')
    );
    const browser = await chromium.launch({ executablePath: executable });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 1360, height: 940 },
    });
    await page.route(
      '**/api/quotation/view',
      (route: { abort: () => Promise<void> }) => route.abort(),
      { times: 1 },
    );
    await page.goto(access.url);
    assert.equal(new URL(page.url()).hash, '');
    await page.getByRole('button', { name: 'Retry loading quotation' }).click();
    await page
      .getByRole('heading', { name: 'Portrait session', exact: true })
      .waitFor();
    assert.equal(new URL(page.url()).hash, '');
    if (output)
      await page.screenshot({
        path: join(output, 'portrait-portal-desktop.png'),
        fullPage: true,
      });
    await page.setViewportSize({ width: 390, height: 844 });
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download archived PDF' }).click();
    const downloaded = await download;
    assert.equal(downloaded.suggestedFilename(), view.filename);
    if (output)
      await downloaded.saveAs(join(output, downloaded.suggestedFilename()));
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      390,
    );
    if (output)
      await page.screenshot({
        path: join(output, 'portrait-portal-mobile.png'),
      });
    await page
      .getByRole('button', { name: 'Accept quotation', exact: true })
      .click();
    await page.getByRole('checkbox').check();
    await page
      .getByRole('button', { name: 'Send verification code', exact: true })
      .click();
    await page
      .getByText('Verification code sent through the agreed channel.')
      .waitFor();
    await page.getByLabel('Verification code').fill(f.mail.get(address)!);
    let acceptPosts = 0;
    page.on('request', (request: { url: () => string }) => {
      if (request.url().endsWith('/api/quotation/accept')) acceptPosts++;
    });
    await page
      .getByRole('button', { name: 'Confirm acceptance' })
      .evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
    await page
      .getByText(
        'Quotation accepted. The studio will confirm the booking separately.',
      )
      .waitFor();
    assert.equal(acceptPosts, 1);
    const acceptance = await f.c.quoteEvidence.findOne({ _id: id });
    assert.equal(acceptance?.pdfChecksum, portraitArtifact.checksum);
    assert.equal(acceptance?.checksum, view.checksum);
    assert.equal((await f.current()).data.bookings.length, 0);
    await f.send(
      { type: 'quote.accept', clientAccepted: true, id, version: 1 },
      'owner',
      422,
    );
    await f.publicCall('challenge', access.token, {}, 409);
    const acceptedLink = await f.share(id, 1, true);
    assert.equal(
      (await f.publicCall('view', acceptedLink.token)).decide,
      false,
    );
    assert.deepEqual(
      Buffer.from(
        await (await f.publicResponse('pdf', acceptedLink.token)).arrayBuffer(),
      ),
      portraitPdf,
    );
    assert.equal((await f.publicCall('view', access.token)).state, 'revoked');
    const editAfter = await f.call('structured-estimates/versions', {
      client,
      estimate: { ...portrait(), change: 'Change after acceptance' },
      id,
      revision: 1,
      requestId: uid(),
    });
    assert.equal(editAfter.status, 409);

    const engagement = portrait();
    engagement.title = 'Engagement ceremony';
    engagement.events[0].name = 'Ring exchange';
    engagement.events[0].venue = 'Rose Garden, Surat';
    engagement.basePaise = 4500000;
    engagement.deliverables[0].name = 'Edited photographs';
    engagement.deliverables[0].quantity = 120;
    engagement.events[0].crewRequirements.push({
      code: 'traditionalPhotographer',
      label: 'Traditional Photographer',
      quantity: 1,
    });
    engagement.events[0].start = '';
    engagement.events[0].end = '';
    engagement.deliverables[0].description =
      'A collection of the ring exchange, candid moments and family portraits.';
    engagement.clauses = [];
    const engagementId = await f.save(engagement);
    await f.staff('issue', {
      ...quotationInput(engagementId),
      disclosure: 'The ceremony time is pending confirmation.',
      exceptionReason: 'Timing pending in this sample.',
    });
    await f.waitArtifact(engagementId + ':1');
    if (output)
      await writeFile(
        join(output, 'shree-engagement-quotation.pdf'),
        Buffer.from(
          await (
            await f.call('quotations/' + engagementId + '/1/pdf')
          ).arrayBuffer(),
        ),
      );
    const weddingScope = wedding();
    weddingScope.clauses = [];
    weddingScope.clauses.push({
      id: uid(),
      topic: 'Custom',
      text: [
        'Schedule and access. Please send the studio a single itinerary with the addresses, access arrangements and contact person for each function. If the ceremony moves, let the team know before the crew leaves for the venue. We will review the revised route and flag any overlaps in the schedule.',
        'Family photographs. A short list of names helps us bring the right people together. Please nominate someone who knows both families to help with the group photographs. Let us know about any quiet moments or ceremonies that should remain private.',
        'Venue permissions. Tell us about any restrictions on lighting, cameras, sound recording or movement near the ceremony. We will plan coverage around the permitted positions. If the venue requires a written permission, please share the confirmation with the studio before the event.',
        'Film and album review. When reviewing the film, include a time code for each comment. For album feedback, identify the spread and image number. Please confirm the spelling of names and the order of the functions before approving a design for print.',
        'Delivery contact. Please confirm the address for private gallery access and let us know who will collect the albums. If someone else is collecting on your behalf, send us their details before collection so the handover can be recorded.',
      ].join('\n\n'),
    });
    weddingScope.proposal = {
      contacts: true,
      optionalServices: true,
      portfolio: false,
      photos: [],
      sections: [
        {
          heading: 'Delivery guidelines',
          text: 'Your private gallery will bring together the photographs from the listed functions. Please send us one consolidated album selection so that we can prepare your layout.',
          enabled: true,
        },
        {
          heading: 'About Shree Capture',
          text: 'We’re three brothers who photograph and film families together. While one of us follows the ceremony, another looks for the quieter moments in the room. Back in the studio, we bring those views together so you can remember both the day and the people who shared it.',
          enabled: true,
        },
        {
          heading: 'Thank you',
          text: 'Thank you for considering our family to document yours. We’d love to hear which moments matter most to you.',
          enabled: true,
        },
        { heading: 'Hidden', text: 'OMITTED-MARKER', enabled: false },
      ],
    };
    Object.assign(weddingScope.deliverables[2], {
      description:
        'A short film weaving together the preparations and celebrations, with ambient sound and music.',
      coverageMode: 'selected',
      eventIds: weddingScope.events.slice(0, 2).map((e) => e.id),
      editingStyle: 'Documentary',
      aspectRatio: '16:9',
    });
    weddingScope.deliverables[1].coverageMode = 'all';
    weddingScope.deliverables[3].aspectRatio = '9:16';
    weddingScope.lines.push({
      ...weddingScope.lines[1],
      id: uid(),
      name: 'Photo booth · Print edition',
      details: 'Includes a staffed print station',
      duration: 'Two hours',
      unitPaise: 0,
      onRequest: true,
    });
    const cardPath = 'structured-estimates/defaults/rate-card';
    const importBody = { requestId: uid(), revision: 0, publish: true };
    assert.equal((await f.call(cardPath, importBody, 'manager')).status, 403);
    await f.c.estimateCatalog.updateMany(
      { 'value.kind': 'service' },
      { $set: { 'value.archived': true } },
    );
    const importRates = async (body: typeof importBody) => {
      const response = await f.call(cardPath, body);
      assert.equal(response.status, 200, await response.clone().text());
      return await response.json();
    };
    assert.equal((await importRates(importBody)).version, 19);
    assert.equal((await importRates(importBody)).version, 19);
    assert.equal(
      (await importRates({ ...importBody, requestId: uid() })).version,
      0,
    );
    const weddingId = await f.save(weddingScope);
    const weddingReviewInput = {
      ...quotationInput(weddingId),
      disclosure:
        'Layout review sample only. Contact details and policies are test fixtures.',
    };
    const approveDefaults = async () => {
      const entry = await f.c.estimateCatalog.findOne({
        head: true,
        'value.kind': 'proposal',
        'value.preset': 'Studio default',
      });
      assert.ok(entry && entry.value.kind === 'proposal');
      const response = await f.call('structured-estimates/defaults', {
        requestId: uid(),
        id: entry.id,
        revision: entry.revision,
        value: { ...entry.value, approvedStandard: true },
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    await f.staff('issue', weddingReviewInput, 422);
    await approveDefaults();
    await f.staff('issue', weddingReviewInput);
    await f.waitArtifact(weddingId + ':1');
    const original = Buffer.from(
      await (await f.call('quotations/' + weddingId + '/1/pdf')).arrayBuffer(),
    );
    const firstLink = await f.share(weddingId);
    const firstView = await f.publicCall('view', firstLink.token);
    assert.equal(firstView.content.pricing.totalPaise, 21350000);
    assert.match(firstView.html, /Price on request/);
    assert.match(firstView.html, /Documentary/i);
    assert.equal(
      (firstView.html.match(/Additional Services &amp; Enhancements/g) ?? [])
        .length,
      1,
    );
    assert.doesNotMatch(firstView.html, /Optional upgrades/);
    assert.deepEqual(
      firstView.content.standard.rates.map(
        (r: { price: number | null }) => r.price,
      ),
      [
        1500000,
        2100000,
        2300000,
        2500000,
        2650000,
        3100000,
        3350000,
        4350000,
        null,
        2500000,
        1500000,
        1500000,
        1000000,
        2500000,
        1200000,
        2000000,
        2000000,
        60000,
        1000000,
      ],
    );
    assert.equal(
      firstView.content.standard.rates.filter((r: { unit: string }) => r.unit)
        .length,
      1,
    );
    const weddingPreview = await f.staff('preview', weddingReviewInput);
    assert.equal(weddingPreview.standard.rates.length, 19);
    assert.match(
      weddingPreview.previewHtml,
      /Total Payable<\/div><strong>₹2,13,500<\/strong>/,
    );
    assert.match(
      weddingPreview.previewHtml,
      /Discount<\/div><strong>−₹1,500\.01<\/strong>/,
    );
    assert.doesNotMatch(
      weddingPreview.previewHtml,
      /<h2>Payment schedule<\/h2>/,
    );
    assert.match(
      weddingPreview.previewHtml,
      /Terms &amp; Conditions[\s\S]*Payment milestones for this quotation[\s\S]*₹1,06,750[\s\S]*₹64,050[\s\S]*₹42,700/,
    );
    assert.deepEqual(
      weddingPreview.milestones.map(
        (m: { amountPaise: number }) => m.amountPaise,
      ),
      [10675000, 6405000, 4270000],
    );
    assert.match(weddingPreview.previewHtml, /Covers all agreed functions/);
    assert.match(weddingPreview.previewHtml, /4K Cinematic/i);
    assert.match(weddingPreview.previewHtml, /Coverage:.*Sangeet/);
    assert.match(weddingPreview.previewHtml, /Best Regards/);
    assert.match(
      weddingPreview.previewHtml,
      /href="mailto:studio@example.test"/,
    );
    assert.deepEqual(
      Buffer.from(
        await (await f.publicResponse('pdf', firstLink.token)).arrayBuffer(),
      ),
      original,
    );
    if (output) {
      const mobile = await browser.newPage({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        deviceScaleFactor: 1,
        hasTouch: true,
      });
      const printPreview = await browser.newPage();
      await printPreview.setContent(weddingPreview.previewHtml);
      await printPreview.evaluate(() => document.fonts.ready);
      await printPreview.pdf({
        path: join(output, 'wedding-printed-preview.pdf'),
        preferCSSPageSize: true,
        printBackground: true,
      });
      await printPreview.close();
      await mobile.setContent(weddingPreview.previewHtml);
      assert.equal(
        await mobile.evaluate(() => document.documentElement.scrollWidth),
        390,
      );
      await mobile
        .getByRole('heading', { name: 'Additional Services & Charges' })
        .scrollIntoViewIfNeeded();
      await mobile.screenshot({
        path: join(output, 'wedding-preview-mobile.png'),
      });
      await mobile.goto(firstLink.url);
      await mobile
        .getByRole('heading', {
          name: 'Three-day wedding photography',
          exact: true,
        })
        .waitFor();
      await mobile
        .getByRole('heading', { name: 'Terms & Conditions', exact: true })
        .scrollIntoViewIfNeeded();
      assert.equal(
        await mobile.evaluate(() => document.documentElement.scrollWidth),
        390,
      );
      await mobile.screenshot({
        path: join(output, 'wedding-portal-mobile.png'),
      });
      await mobile.close();
    }
    assert.doesNotMatch(
      JSON.stringify(firstView),
      /OMITTED-MARKER|PRIVATE-STAFF-OUTPUT-MARKER/,
    );
    assert.ok(
      firstView.content.outputs[2].scope.includes(weddingScope.events[1].name),
    );
    assert.ok(
      !firstView.content.outputs[2].scope.includes(weddingScope.events[2].name),
    );
    assert.deepEqual(
      firstView.content.milestones.map(
        (item: { amountPaise: number }) => item.amountPaise,
      ),
      [10675000, 6405000, 4270000],
    );
    assert.equal(
      firstView.content.events[1].requirements[0].name,
      'Outdoor LED',
    );
    const revisionRequest = {
      requestId: uid(),
      message: 'Please include the optional booth. <script>fixture()</script>',
    };
    await f.publicCall('revision', firstLink.token, revisionRequest);
    await f.publicCall('revision', firstLink.token, revisionRequest);
    assert.equal(
      (await f.publicCall('view', firstLink.token)).state,
      'revision-requested',
    );
    assert.equal(
      await f.c.quoteActivity.countDocuments({
        quoteId: weddingId,
        type: 'revision-requested',
      }),
      1,
    );
    const staffDetail = await f.staff(weddingId);
    assert.equal(
      staffDetail.activity.find(
        (item: { type: string }) => item.type === 'revision-requested',
      ).message,
      revisionRequest.message,
    );
    const rate = await f.c.estimateCatalog.findOne({
      head: true,
      'value.name': '8 × 12 ft',
    });
    assert.ok(rate);
    const changed = await f.call(
      'structured-estimates/defaults/rate-card/prices',
      {
        requestId: uid(),
        revision: 0,
        changes: [
          {
            id: rate.id,
            revision: rate.revision,
            included: true,
            base: { unitPaise: 444400, onRequest: false },
            variants: [],
          },
        ],
      },
    );
    assert.equal(changed.status, 200, await changed.clone().text());
    assert.equal(
      (await f.publicCall('view', firstLink.token)).content.standard.rates[0]
        .price,
      1500000,
    );
    const jpeg = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 20;
      return canvas.toDataURL('image/jpeg');
    });
    await f.save(
      {
        ...weddingScope,
        proposal: {
          ...weddingScope.proposal!,
          portfolio: true,
          photos: [{ jpeg, alt: 'Synthetic asset test' }],
        },
        change: 'Add booth to revised scope',
        lines: weddingScope.lines.map((item) =>
          item.state === 'optional' && !item.onRequest
            ? { ...item, state: 'extra' }
            : item,
        ),
      },
      weddingId,
      1,
    );
    await f.staff('issue', quotationInput(weddingId, 2), 422);
    await approveDefaults();
    await f.staff(
      'issue',
      { ...quotationInput(weddingId, 2), supersede: false },
      409,
    );
    await f.staff('issue', quotationInput(weddingId, 2));
    await f.waitArtifact(weddingId + ':2');
    const revisedLink = await f.share(weddingId, 2);
    assert.equal(
      (await f.publicCall('view', revisedLink.token)).content.standard.rates[0]
        .price,
      444400,
    );
    await page.goto(revisedLink.url);
    await page
      .locator('canvas[width="32"][height="20"]')
      .waitFor({ timeout: 5000 });
    assert.equal(
      (await f.publicCall('view', revisedLink.token)).content.proposal.photos[0]
        .jpeg,
      jpeg,
    );
    assert.equal(firstView.content.proposal.photos.length, 0);
    assert.equal(
      (await f.publicCall('view', firstLink.token)).state,
      'superseded',
    );
    assert.deepEqual(
      Buffer.from(
        await (
          await f.call('quotations/' + weddingId + '/1/pdf')
        ).arrayBuffer(),
      ),
      original,
    );
    assert.equal(
      (await f.c.quoteIssues.findOne({ _id: weddingId + ':1' }))?.checksum,
      firstView.checksum,
    );
    const staffPage = await browser.newPage({
      viewport: { width: 1420, height: 1000 },
    });
    await staffPage.addInitScript(() =>
      localStorage.setItem('studio-appearance', 'dark'),
    );
    await staffPage.goto(
      f.origin + '/estimates/structured/' + weddingId + '?version=2',
    );
    await staffPage.locator('input[name=email]').fill('owner@example.test');
    await staffPage.getByLabel('Password', { exact: true }).fill(f.password);
    await staffPage
      .getByRole('button', { name: 'Sign in', exact: true })
      .click();
    await staffPage
      .getByRole('heading', { name: 'Quotation issuance and client activity' })
      .waitFor();
    const revised = await f.c.quoteIssues.findOne({ _id: weddingId + ':2' });
    assert.ok(revised?.content.number);
    await staffPage
      .getByText(revised.content.number + ' · V2 · Issued', { exact: true })
      .waitFor();
    await staffPage.getByRole('link', { name: 'Archived PDF V2' }).waitFor();
    if (output) {
      await staffPage
        .getByRole('heading', {
          name: 'Quotation issuance and client activity',
        })
        .scrollIntoViewIfNeeded();
      await staffPage.screenshot({
        path: join(output, 'studio-quotation-management.png'),
      });
      await writeFile(
        join(output, 'shree-portrait-quotation.pdf'),
        portraitPdf,
      );
      await writeFile(
        join(output, 'shree-wedding-quotation-pricing-review.pdf'),
        original,
      );
    }
  },
);

test(
  'a burst of issued PDFs uses one renderer per process and archives every artifact',
  { skip: !mongo || !studio || !executable },
  async (t) => {
    let active = 0;
    let peak = 0;
    const startedRendering = Promise.withResolvers<void>();
    const allowRender = Promise.withResolvers<void>();
    t.after(() => allowRender.resolve());
    const f = await local(t, (runtime) => ({
      ...runtime,
      renderer: {
        ...runtime.renderer,
        async render(content) {
          active++;
          peak = Math.max(peak, active);
          try {
            startedRendering.resolve();
            await allowRender.promise;
            return await runtime.renderer.render(content);
          } finally {
            active--;
          }
        },
      },
    }));
    await f.staff('settings', { revision: 0, value: config });
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await f.save(portrait()));
    const read = async () => {
      const start = performance.now();
      const response = await fetch(f.origin + '/api/photos', {
        signal: AbortSignal.timeout(3_000),
      });
      assert.equal(response.status, 200);
      await response.json();
      return Math.round(performance.now() - start);
    };
    const normal = await Promise.all(Array.from({ length: 12 }, read));
    const captureResources = process.env.SHREE_SAMPLE_RESOURCES === 'true';
    const normalResources = captureResources
      ? await sampleProcessTree()
      : undefined;
    const start = performance.now();
    const cpuBefore = process.cpuUsage();
    await Promise.all(ids.map((id) => f.staff('issue', quotationInput(id))));
    await startedRendering.promise;
    const whileHeld = [];
    try {
      whileHeld.push(...(await Promise.all(Array.from({ length: 12 }, read))));
      assert.equal(
        await f.c.quoteArtifacts.countDocuments({ state: 'ready' }),
        0,
      );
      assert.equal(
        await f.c.quoteArtifacts.countDocuments({ state: 'pending' }),
        2,
      );
    } finally {
      allowRender.resolve();
    }
    const results = Promise.all(ids.map((id) => f.waitArtifact(id + ':1')));
    const samples = [];
    const whileRendering = [];
    let archived = false;
    void results.then(
      () => {
        archived = true;
      },
      () => {
        archived = true;
      },
    );
    do {
      whileRendering.push(await read());
      if (captureResources) samples.push(await sampleProcessTree());
      await pause(100);
    } while (!archived);
    await results;
    const cpu = process.cpuUsage(cpuBefore);
    t.diagnostic(
      JSON.stringify({
        peakConcurrentRenders: peak,
        archiveBatchMs: Math.round(performance.now() - start),
        nodeCpuMsDuringBatch: Math.round((cpu.user + cpu.system) / 1000),
        archived: ids.length,
        normalApiMaxMs: Math.max(...normal),
        heldRenderApiMaxMs: Math.max(...whileHeld),
        renderingApiMaxMs: Math.max(...whileRendering),
        renderingApiReads: whileRendering.length,
        normalResources,
        renderResourcePeak: samples.length
          ? {
              rssMiB: Math.max(...samples.map((row) => row.rssMiB)),
              cpuPercent: Math.max(...samples.map((row) => row.cpuPercent)),
              processes: Math.max(...samples.map((row) => row.processes)),
              samples: samples.length,
            }
          : undefined,
      }),
    );
    assert.equal(peak, 1);
  },
);

test(
  'artifact recovery, expiry, revocation races, offline evidence, and legacy conversion remain safe',
  {
    skip: !mongo || !studio || !executable,
  },
  async (t) => {
    let renderFailures = 1;
    let uploadFailures = 1;
    let commitFailures = 1;
    let renders = 0;
    let uploads = 0;
    let cache: Buffer | undefined;
    const f = await local(t, (runtime) => ({
      ...runtime,
      renderer: {
        ...runtime.renderer,
        async render(content) {
          renders++;
          if (renderFailures-- > 0) throw new Error('fixture renderer outage');
          return (cache ??= await runtime.renderer.render(content));
        },
      },
      storage: {
        ...runtime.storage,
        async putOnce(key, bytes) {
          uploads++;
          if (uploadFailures-- > 0) throw new Error('fixture storage outage');
          return runtime.storage.putOnce(key, bytes);
        },
      },
      async beforeArtifactCommit() {
        if (commitFailures-- > 0) throw new Error('fixture persistence outage');
      },
    }));
    await f.staff('settings', { revision: 0, value: config });
    const id = await f.save(portrait());
    const issue = quotationInput(id);
    await f.staff('issue', issue);
    await f.waitArtifact(id + ':1', 'failed');
    const first = await f.c.quoteArtifacts.findOne({ _id: id + ':1' });
    assert.equal(first?.attempts, 1);
    await f.staff('share', { quoteId: id, version: 1, readOnly: false }, 503);

    // Restart recovery can claim an expired lease even if the earlier process never released it.
    await f.c.quoteArtifacts.updateOne(
      { _id: id + ':1' },
      {
        $set: {
          state: 'processing',
          lease: uid(),
          leaseUntil: new Date('2026-12-16T00:00:00Z'),
        },
      },
    );
    await f.staff('action', { quoteId: id, version: 1, action: 'retry' });
    await f.waitArtifact(id + ':1', 'failed');
    assert.equal(uploads, 1);

    await f.staff('action', { quoteId: id, version: 1, action: 'retry' });
    await f.waitArtifact(id + ':1', 'failed', 3);
    const uploaded = await f.storage.find(first!.key);
    assert.ok(uploaded);
    assert.equal(uploads, 2);
    const finalHash = checksum(uploaded.bytes);
    const attemptsBeforeRecovery = renders;

    await f.staff('action', { quoteId: id, version: 1, action: 'retry' });
    const ready = await f.waitArtifact(id + ':1', 'ready', 4);
    assert.equal(ready.checksum, finalHash);
    assert.equal(renders, attemptsBeforeRecovery);
    assert.equal(
      await f.c.quoteArtifacts.countDocuments({ _id: id + ':1' }),
      1,
    );
    const object = join(f.temp, ready.key + '.pdf');
    const original = await readFile(object);
    const damaged = Buffer.from(original);
    damaged[100] ^= 0xff;
    await writeFile(object, damaged);
    const failedRead = await f.call('quotations/' + id + '/1/pdf');
    assert.equal(failedRead.status, 503);
    await f.waitArtifact(id + ':1', 'damaged');
    await f.staff('action', { quoteId: id, version: 1, action: 'repair' }, 503);
    await writeFile(object, original);
    await f.staff('action', { quoteId: id, version: 1, action: 'repair' });
    assert.deepEqual(
      Buffer.from(
        await (await f.call('quotations/' + id + '/1/pdf')).arrayBuffer(),
      ),
      original,
    );
    await rm(object);
    assert.equal((await f.call('quotations/' + id + '/1/pdf')).status, 503);
    assert.equal(await f.storage.find(ready.key), undefined);
    await writeFile(object, original);
    await f.staff('action', { quoteId: id, version: 1, action: 'repair' });

    const expired = await f.share(id);
    const view = await f.publicCall('view', expired.token);
    const challenge = await f.publicCall('challenge', expired.token);
    const input = {
      requestId: uid(),
      challenge: challenge.challenge,
      code: f.mail.get(address)!,
      checksum: view.checksum,
      acknowledge: true,
    };
    await f.publicCall(
      'accept',
      expired.token,
      { ...input, code: input.code === '000000' ? '111111' : '000000' },
      422,
    );
    const expiry = new Date(view.content.expiresAt);
    f.setTime(new Date(+expiry - 1));
    assert.equal((await f.publicCall('view', expired.token)).state, 'issued');
    f.setTime(expiry);
    assert.equal((await f.publicCall('view', expired.token)).state, 'expired');
    await f.publicCall('accept', expired.token, input, 403);
    assert.equal(await f.c.quoteEvidence.countDocuments({}), 0);
    f.setTime(new Date('2026-12-17T10:00:00Z'));

    const declineLink = await f.share(id);
    const decline = { requestId: uid(), message: 'Fixture declined' };
    await f.publicCall('decline', declineLink.token, decline);
    await f.publicCall('decline', declineLink.token, decline);
    assert.equal(
      (await f.publicCall('view', declineLink.token)).state,
      'declined',
    );
    assert.equal(
      await f.c.quoteActivity.countDocuments({ quoteId: id, type: 'declined' }),
      1,
    );

    const revokeId = await f.save(portrait());
    await f.staff('issue', quotationInput(revokeId));
    await f.waitArtifact(revokeId + ':1');
    const revoked = await f.share(revokeId);
    const revokedView = await f.publicCall('view', revoked.token);
    const revokedCode = await f.publicCall('challenge', revoked.token);
    const revokeAccept = {
      requestId: uid(),
      challenge: revokedCode.challenge,
      code: f.mail.get(address)!,
      checksum: revokedView.checksum,
      acknowledge: true,
    };
    await Promise.all([
      f.publicResponse('accept', revoked.token, revokeAccept),
      f.staff('action', { quoteId: revokeId, version: 1, action: 'revoke' }),
    ]).then(async ([response]) => {
      assert.ok(
        [200, 403, 409].includes(response.status),
        await response.text(),
      );
      assert.equal(
        await f.c.quoteEvidence.countDocuments({ _id: revokeId }),
        response.ok ? 1 : 0,
      );
    });
    assert.equal((await f.publicCall('view', revoked.token)).state, 'revoked');
    assert.equal((await f.publicResponse('pdf', revoked.token)).status, 403);

    const raceId = await f.save(portrait());
    await f.staff('issue', quotationInput(raceId));
    await f.waitArtifact(raceId + ':1');
    const raceLink = await f.share(raceId);
    const raceView = await f.publicCall('view', raceLink.token);
    const raceCode = await f.publicCall('challenge', raceLink.token);
    const raceBody = {
      requestId: uid(),
      challenge: raceCode.challenge,
      code: f.mail.get(address)!,
      checksum: raceView.checksum,
      acknowledge: true,
    };
    // The same verified action is idempotent. Distinct actions cannot create a second acceptance.
    const alternate = { ...raceBody, requestId: uid() };
    const actors = await Promise.all([
      f.publicResponse('accept', raceLink.token, raceBody),
      f.publicResponse('accept', raceLink.token, alternate),
    ]);
    assert.equal(actors.filter((response) => response.ok).length, 1);
    assert.ok(actors.some((response) => response.status === 409));
    await f.publicCall(
      'accept',
      raceLink.token,
      actors[0].ok ? raceBody : alternate,
    );
    assert.equal(await f.c.quoteEvidence.countDocuments({ _id: raceId }), 1);

    const reviseId = await f.save(portrait());
    await f.staff('issue', quotationInput(reviseId));
    await f.waitArtifact(reviseId + ':1');
    const reviseLink = await f.share(reviseId);
    const reviseView = await f.publicCall('view', reviseLink.token);
    const reviseCode = await f.publicCall('challenge', reviseLink.token);
    const reviseAccept = {
      requestId: uid(),
      challenge: reviseCode.challenge,
      code: f.mail.get(address)!,
      checksum: reviseView.checksum,
      acknowledge: true,
    };
    await f.publicCall(
      'accept',
      reviseLink.token,
      { ...reviseAccept, checksum: 'a'.repeat(64) },
      409,
    );
    const reviseRace = await Promise.all([
      f.publicResponse('accept', reviseLink.token, reviseAccept),
      f.publicResponse('revision', reviseLink.token, {
        requestId: uid(),
        message: 'Please amend the schedule.',
      }),
    ]);
    assert.deepEqual(
      reviseRace.map((response) => response.status).sort(),
      [200, 409],
    );
    assert.equal(
      await f.c.quoteEvidence.countDocuments({ _id: reviseId }),
      reviseRace[0].ok ? 1 : 0,
    );

    const newId = await f.save(portrait());
    await f.staff('issue', quotationInput(newId));
    await f.waitArtifact(newId + ':1');
    const old = await f.share(newId);
    const oldView = await f.publicCall('view', old.token);
    const answer = await f.publicCall('challenge', old.token);
    const code = f.mail.get(address)!;
    await f.save({ ...portrait(), change: 'New commercial version' }, newId, 1);
    const outcomes = await Promise.all([
      f.publicResponse('accept', old.token, {
        requestId: uid(),
        challenge: answer.challenge,
        code,
        checksum: oldView.checksum,
        acknowledge: true,
      }),
      f.call('quotations/issue', quotationInput(newId, 2)),
    ]);
    assert.deepEqual(
      outcomes.map((response) => response.status).sort(),
      [200, 409],
    );
    assert.equal(
      await f.c.quoteEvidence.countDocuments({ _id: newId }),
      outcomes[0].ok ? 1 : 0,
    );
    if (outcomes[1].ok) await f.waitArtifact(newId + ':2');

    const offlineId = await f.save(portrait());
    await f.staff('issue', quotationInput(offlineId));
    await f.waitArtifact(offlineId + ':1');
    const offline = await f.staff(offlineId);
    const evidence = {
      quoteId: offlineId,
      version: 1,
      requestId: uid(),
      identity: client.name,
      method: 'in-person',
      acceptedAt: '2026-12-17T10:00:00Z',
      reason: 'Verified client in studio',
      reference: 'PRIVATE FIXTURE CONSENT REFERENCE',
      checksum: offline.issues[0].checksum,
    };
    await f.staff('offline', evidence, 403, 'manager');
    await f.staff('offline', evidence);
    await f.staff('offline', evidence);
    assert.equal(
      (await f.c.quoteEvidence.findOne({ _id: offlineId }))?.reference,
      evidence.reference,
    );
    assert.doesNotMatch(
      JSON.stringify(await f.staff(offlineId, undefined, 200, 'manager')),
      /PRIVATE FIXTURE/,
    );
    assert.equal((await f.current()).data.bookings.length, 0);

    const legacy = await f.send(draft);
    await f.c.estimateCatalog.updateMany(
      { 'value.kind': 'service' },
      { $set: { 'value.archived': true } },
    );
    await f.send({ type: 'quote.issue', id: legacy, version: 1 }, 'owner', 422);
    await f.c.estimateCatalog.updateMany(
      { 'value.kind': 'service' },
      { $set: { 'value.archived': false } },
    );
    const legacyDoc = await f.send({
      type: 'quote.issue',
      id: legacy,
      version: 1,
    });
    assert.equal((await f.call('documents/' + legacyDoc)).status, 200);
    assert.ok(
      await f.send({
        type: 'quote.accept',
        clientAccepted: true,
        id: legacy,
        version: 1,
      }),
    );
  },
);

import { commercialReview, checkContacts } from '../server/commercialReview.js';
test('commercial checks separate blocking inconsistencies and reviewable fulfilment', () => {
  const d = wedding();
  assert.deepEqual(commercialReview(d), []);
  d.events[0].crewRequirements = [];
  d.events[1].requirements[0].variant = '10 × 20';
  d.deliverables[4].deliveryMethod = 'Online gallery';
  d.milestones[0].due.anchor = 'booking';
  assert.ok(
    !commercialReview(d).some((x) => x.message.includes('advance required')),
  );
  d.milestones[0].due.days = -1;
  d.events[0].start = '';
  d.deliverables[4].specifications.copies = 2;
  const issues = commercialReview(d);
  assert.equal(issues.filter((x) => x.severity === 'error').length, 3);
  assert.equal(issues.filter((x) => x.severity === 'warning').length, 4);
  assert.throws(() => checkContacts(config, true));
});

const opsTest = { skip: !mongo || !studio || !executable };
async function operationsFixture(
  t: TestContext,
  historicalManifest?: ReadonlyMap<string, string>,
) {
  let rollback = false;
  const f = await local(t, (r) => ({
    ...r,
    historicalManifest,
    beforeConversionCommit: async () => {
      if (rollback) throw Error('isolated rollback');
    },
  }));
  await f.staff('settings', { revision: 0, value: config });
  async function accept(d: Estimate) {
    const quoteId = await f.save(d);
    await f.staff('issue', quotationInput(quoteId));
    await f.waitArtifact(quoteId + ':1');
    const checksum = (await f.staff(quoteId)).issues[0].checksum;
    await f.staff('offline', {
      quoteId,
      version: 1,
      requestId: uid(),
      identity: client.name,
      method: 'in-person',
      acceptedAt: '2026-12-17T10:00:00Z',
      reason: 'Identity verified in studio',
      reference: 'signed-' + quoteId,
      checksum,
    });
    const body = (action: object, requestId = uid()) => ({
      quoteId,
      version: 1,
      action,
      requestId,
    });
    const act = (action: object, status = 200) =>
      f.staff('operations', body(action), status);
    const preview = () => act({ type: 'preview' });
    const confirm = async () =>
      body({
        type: 'confirm',
        reviewed: true,
        advanceException: '',
        resourceException: '',
        fingerprint: (await preview()).fingerprint,
      });
    return { quoteId, body, act, preview, confirm };
  }
  return { ...f, accept, inject: (flag: boolean) => (rollback = flag) };
}
test(
  'portrait advance reconciliation, proof integrity, transactional rollback, replay and owner economics',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t),
      p = await f.accept(portrait());
    const { act, preview, quoteId } = p;
    await f.staff('operations', p.body({ type: 'preview' }), 403, 'manager');
    await f.staff(
      'operations',
      { ...p.body({ type: 'preview' }), version: 2 },
      404,
    );
    const original = await f.c.quoteEvidence.findOne({ _id: quoteId });
    await f.c.quoteEvidence.updateOne(
      { _id: quoteId },
      { $set: { checksum: 'tampered' } },
    );
    await act({ type: 'preview' }, 409);
    await f.c.quoteEvidence.replaceOne({ _id: quoteId }, original!);
    await act({ type: 'approve', required: 500001, reason: 'Owner review' });
    assert.equal((await preview()).status, 'Awaiting advance');
    for (const [index, paise] of [200000, 300001].entries()) {
      const op = p.body({
        type: 'collect',
        paise,
        date: '2026-12-17',
        mode: 'UPI',
        reference: 'UPI-' + index,
        reason: 'Bank statement line ' + index,
      });
      await f.staff('operations', op);
      await f.staff('operations', op);
      await f.staff('operations', { ...op, requestId: uid() }, 409);
      const pending = await preview();
      assert.equal(pending.unverified, true);
      await act({
        type: 'verify',
        payment: pending.advances[index].payment,
        reason: 'Statement matched',
      });
      if (!index) await f.staff('operations', await p.confirm(), 409);
    }
    assert.equal((await preview()).paid, 500001);
    const conversion = await p.confirm();
    f.inject(true);
    const bad = await f.call('quotations/operations', conversion);
    assert.ok(bad.status >= 500);
    f.inject(false);
    assert.equal((await f.current()).data.bookings.length, 0);
    assert.equal(await f.c.workAssignments.countDocuments({}), 0);
    assert.equal(await f.c.editingJobs.countDocuments({}), 0);
    const results = await Promise.all(
      [conversion, { ...conversion, requestId: uid() }].map((x) =>
        f.call('quotations/operations', x),
      ),
    );
    assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
    const success = results.find((x) => x.ok)!;
    const { bookingId } = await success.json();
    const current = await f.current();
    assert.equal(current.data.payments.length, 2);
    assert.equal(
      current.data.documents.filter((x) => x.kind === 'Payment Receipt').length,
      2,
    );
    assert.equal(current.data.bookings[0].total, 12500.01);
    assert.equal(current.data.bookings[0].milestones[0].amountPaise, 1250001);
    assert.equal(await f.c.workAssignments.countDocuments({}), 1);
    assert.equal(
      (await f.c.editingJobs.findOne({ bookingId }))?.outputs[0].quantity,
      24,
    );
    assert.equal((await preview()).milestones[0].allocated, 500001);
    assert.deepEqual(
      await f.c.quoteEvidence.findOne({ _id: quoteId }),
      original,
    );
    const cost = await f.call('structured-estimates/costs/' + quoteId + '/1', {
      requestId: uid(),
      revision: 0,
      rows: [
        {
          id: uid(),
          category: 'Editing',
          name: 'Postproduction',
          amountPaise: 200000,
        },
      ],
    });
    assert.equal(cost.status, 200, await cost.text());
    for (const category of [
      'Photography crew',
      'Editing',
      'Rental',
      'Printing',
    ])
      await f.send({
        type: 'expense.create',
        bookingId,
        vendor: 'Supplier ' + category,
        category,
        reference: uid(),
        total: 500,
        date: '2026-12-17',
      });
    const view = await preview();
    assert.equal(view.estimated, 200000);
    assert.equal(view.actual.incurred, 200000);
    assert.equal(view.supplierDue, 200000);
    assert.equal(view.actual.paid, 500001);
  },
);
test(
  'wedding inventory race, external confirmation, cancellation release, reuse and dependent work',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const asset = {
      _id: uid(),
      name: 'Drone',
      variant: '4K',
      serial: 'SC-1',
      capacity: 1,
      condition: 'Ready',
      prep: 60,
      transport: 30,
      downtime: [],
    };
    await f.staff('operations/equipment', asset);
    const group = [];
    for (let i = 0; i < 2; i++) {
      const w = wedding(),
        p = await f.accept(w);
      await p.act({
        type: 'approve',
        required: 0,
        reason: 'Synthetic approval',
      });
      assert.equal(
        (await p.preview()).equipment.filter(
          (x: { state: string }) => x.state === 'Pending',
        ).length,
        1,
      );
      await f.staff('operations', await p.confirm(), 409);
      await p.act({
        type: 'supplier',
        item: w.events[1].requirements[0].id,
        reason: 'Supplier confirmation ' + i,
      });
      group.push(p);
    }
    const inputs = await Promise.all(group.map((p) => p.confirm()));
    const responses = await Promise.all(
      inputs.map((x) => f.call('quotations/operations', x)),
    );
    assert.deepEqual(responses.map((x) => x.status).sort(), [200, 409]);
    const winner = responses.findIndex((x) => x.ok),
      p = group[winner],
      other = group[1 - winner];
    const booked = await responses[winner].json();
    assert.deepEqual(await f.staff('operations', inputs[winner]), booked);
    assert.equal((await other.preview()).status, 'Awaiting operational review');
    const v = await p.preview();
    assert.equal(v.tasks.length, 14);
    assert.equal(v.outputs.length, 6);
    assert.deepEqual(
      v.milestones.map((m: { amountPaise: number }) => m.amountPaise),
      [10675000, 6405000, 4270000],
    );
    assert.equal(v.equipment.length, 3);
    await f.staff(
      'operations/equipment',
      { ...asset, condition: 'Maintenance' },
      409,
    );
    await p.act({ type: 'cancel', reason: 'Client request CR-19' });
    assert.ok(
      (await p.preview()).equipment.every(
        (r: { state: string }) => r.state === 'Released',
      ),
    );
    assert.equal(
      await f.c.workAssignments.countDocuments({ status: 'Cancelled' }),
      14,
    );
    assert.equal(
      (await f.c.editingJobs.findOne({ bookingId: booked.bookingId }))?.state,
      'Cancelled',
    );
    await f.staff('operations', await other.confirm());
    const b = await other.preview();
    assert.equal(b.outputs[5].due, '');
    await captureOperations(f, b.bookingId, t);
    f.setTime(new Date('2027-02-04T10:00:00Z'));
    for (const event of b.events)
      await other.act({
        type: 'completeEvent',
        item: event.id,
        date: event.endDate || event.date,
      });
    assert.equal((await other.preview()).outputs[0].due, '2027-02-17');
    for (const i of [4, 5])
      await other.act({
        type: 'trigger',
        item: b.outputs[i].id,
        date: '2027-01-20',
        reason: 'Client confirmation',
      });
    assert.equal((await other.preview()).outputs[5].due, '2027-02-19');
    await other.act({
      type: 'workflow',
      item: b.outputs[5].id,
      stages: ['Design', 'Print'],
    });
    await other.act({ type: 'stage', item: b.outputs[5].id, stage: 'Design' });
    for (const o of b.outputs)
      await other.act({
        type: 'handoff',
        item: o.id,
        date: '2027-02-01',
        approver: 'Dev',
        recipient: 'Mira',
        reason: 'Signed collection ' + o.name,
      });
    const done = await other.preview();
    assert.equal(done.milestones[2].date, '2027-02-01');
    assert.ok(
      done.outputs.every(
        (x: { work: { current: string } }) => x.work.current === 'Delivered',
      ),
    );
  },
);

async function loginOperations(
  f: Awaited<ReturnType<typeof operationsFixture>>,
  path: string,
  t: TestContext,
) {
  const { chromium } = await import(
    join(studio!, 'node_modules/playwright-core/index.mjs')
  );
  const browser = await chromium.launch({ executablePath: executable });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1024 },
  });
  page.setDefaultTimeout(10000);
  page.on('pageerror', (e: Error) => console.error(e.message));
  await page.addInitScript(() =>
    localStorage.setItem('studio-appearance', 'dark'),
  );
  await page.goto(f.origin + path);
  await page.locator('input[name=email]').fill('owner@example.test');
  await page.getByLabel('Password', { exact: true }).fill(f.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  return page;
}
async function captureOperations(
  f: Awaited<ReturnType<typeof operationsFixture>>,
  bookingId: string,
  t: TestContext,
) {
  const page = await loginOperations(f, '/bookings/' + bookingId, t);
  await page.locator('.op-head').waitFor();
  for (const width of [1440, 820, 390, 360]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1024 });
    await page.getByText(/Coverage · 14 crew/).click();
    await page
      .locator('.op-head')
      .evaluate((e: HTMLElement) => e.scrollIntoView({ block: 'center' }));
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    if (process.env.OPS_OUTPUT)
      await page.screenshot({
        path: join(process.env.OPS_OUTPUT, 'booking-' + width + '.png'),
        fullPage: true,
      });
  }
  await page.goto(f.origin + '/settings/packages');
  await page.getByText('Equipment', { exact: true }).first().click();
  await page.getByText('Equipment inventory', { exact: true }).waitFor();
  await page.getByText(/Drone · 4K · SC-1/).waitFor();
  if (process.env.OPS_OUTPUT)
    await page.screenshot({
      path: join(process.env.OPS_OUTPUT, 'equipment-mobile.png'),
      fullPage: true,
    });
}
test(
  'desktop approval and mobile payment, verification and booking in Studio',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t),
      p = await f.accept(portrait());
    const page = await loginOperations(
      f,
      '/estimates/structured/' + p.quoteId,
      t,
    );
    const root = page.locator('.op-panel');
    await root.locator('[name=required]').fill('2500');
    await root
      .locator('[name=reason]')
      .first()
      .fill('Signed portrait agreement');
    await root.getByText('Approve threshold').click();
    await root.getByText(/Awaiting advance/).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    const payment = root.locator('form').filter({ hasText: 'Record payment' });
    await payment.locator('[name=paise]').fill('2500');
    await payment.locator('[name=date]').fill('2026-12-17');
    await payment.locator('[name=reference]').fill('UPI-700');
    await payment.locator('[name=reason]').fill('Statement 700');
    await payment.getByText('Record payment').click();
    const verify = root.locator('form').filter({ hasText: 'Verify payment' });
    await verify.locator('[name=reason]').fill('Statement reconciled');
    await verify.getByText('Verify payment').click();
    await root.getByText(/Ready for confirmation/).waitFor();
    await root.locator('[name=reviewed]').check();
    await root.getByText('Confirm booking', { exact: true }).click();
    await root.getByText('Booking details', { exact: true }).waitFor();
    assert.equal((await p.preview()).received, 250000);
  },
);

test(
  'overnight freelance conflicts, buffered internal stock, maintenance, refund and reasoned exceptions',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const d = portrait();
    const e = d.events[0];
    e.start = '21:00';
    e.end = '02:00';
    e.endDate = '2027-01-17';
    d.events.push(
      { ...makeEvent(1, 'Early session'), start: '01:30', end: '04:00' },
      { ...makeEvent(1, 'Morning session'), start: '04:00', end: '06:00' },
    );
    const asset = {
      _id: uid(),
      name: 'Camera',
      variant: 'Mirrorless',
      serial: '',
      capacity: 2,
      condition: 'Ready',
      prep: 30,
      transport: 30,
      downtime: [{ start: '2027-01-17T05:00', end: '2027-01-17T05:30' }],
    };
    await f.staff('operations/equipment', asset);
    const p = await f.accept(d);
    await p.act({ type: 'approve', required: 100000, reason: 'Owner review' });
    await p.act({
      type: 'collect',
      paise: 100000,
      date: '2026-12-17',
      mode: 'Bank Transfer',
      reference: 'Settlement-8',
      reason: 'Receipt 8',
    });
    const payment = (await p.preview()).advances[0].payment;
    await p.act({ type: 'verify', payment, reason: 'Confirmed' });
    await p.act({
      type: 'refund',
      payment,
      reason: 'Return transfer 9',
      paise: 20000,
    });
    assert.equal((await p.preview()).paid, 80000);
    const confirmation = await p.confirm();
    await f.staff('operations', confirmation, 409);
    const { bookingId } = await f.staff('operations', {
      ...confirmation,
      requestId: uid(),
      action: {
        ...confirmation.action,
        advanceException: 'Signed exception approved individually',
      },
    });
    assert.equal((await p.preview()).received, 80000);
    const reserve = (i: number, quantity: number, status: number) =>
      p.act(
        { type: 'internal', item: d.events[i].id, asset: asset._id, quantity },
        status,
      );
    await reserve(0, 2, 200);
    const check = await f.staff(
      'operations/equipment?start=2027-01-17T02:30&end=2027-01-17T03:00',
    );
    assert.equal(check.assets[0].free, 0);
    assert.equal(
      (
        await f.staff(
          'operations/equipment?start=2027-01-18T09:00&end=2027-01-18T10:00',
        )
      ).assets[0].free,
      2,
    );
    await reserve(1, 1, 409);
    await reserve(2, 1, 409);
    const rows = await f.c.workAssignments
      .find({ 'scope.projectId': bookingId })
      .toArray();
    for (const [i, event] of d.events.entries()) {
      const slot = rows.find((x) => x.scope.eventId === event.id)!;
      const op = async (operation: object, status = 200) => {
        const r = await f.call('assignments', {
          requestId: uid(),
          operation: { id: slot._id, ...operation },
        });
        assert.equal(r.status, status, await r.text());
      };
      await op({ type: 'assign', revision: 1, memberId: f.members[0].id });
      await op(
        { type: 'advance', revision: 2, status: 'Confirmed' },
        i === 1 ? 422 : 200,
      );
    }
    const gear = (await p.preview()).equipment[0];
    await p.act({ type: 'equipment', item: gear.id, state: 'Prepared' });
    await p.act({ type: 'cancel', reason: 'Client request' });
    await p.act({ type: 'equipment', item: gear.id, state: 'Returned' });
    assert.equal((await p.preview()).equipment[0].state, 'Returned');
    assert.equal((await f.current()).data.payments.length, 2);
  },
);
test(
  'tentative timing requires owner evidence, source corruption blocks conversion, missing resources never become reservations',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const d = portrait(),
      event = d.events[0];
    event.start = event.end = '';
    event.requirements = [
      {
        id: uid(),
        name: 'Lighting',
        variant: 'LED',
        kind: 'equipment',
        source: 'studio',
        quantity: 2,
        specifications: '',
      },
    ];
    const quoteId = await f.save(d);
    const input = {
      ...quotationInput(quoteId),
      disclosure: 'Timing to be confirmed',
    };
    await f.staff('issue', input, 422);
    await f.staff('issue', {
      ...input,
      exceptionReason: 'Client has requested a tentative time',
    });
    await f.waitArtifact(quoteId + ':1');
    const checksum = (await f.staff(quoteId)).issues[0].checksum;
    await f.staff('offline', {
      quoteId,
      version: 1,
      requestId: uid(),
      identity: client.name,
      method: 'in-person',
      acceptedAt: '2026-12-17T10:00:00Z',
      reason: 'Verified',
      reference: 'consent',
      checksum,
    });
    const act = (action: object, status = 200) =>
      f.staff(
        'operations',
        { quoteId, version: 1, requestId: uid(), action },
        status,
      );
    await act({ type: 'approve', required: 0, reason: 'Approved' });
    assert.equal((await act({ type: 'preview' })).schedule, false);
    await act({
      type: 'timing',
      item: event.id,
      start: '10:00',
      end: '14:00',
      venue: event.venue,
      reason: 'Timing confirmed',
    });
    const v = await act({ type: 'preview' });
    assert.equal(v.status, 'Awaiting operational review');
    const action = {
      type: 'confirm',
      advanceException: '',
      resourceException: 'Rental sourcing pending',
      fingerprint: v.fingerprint,
      reviewed: true,
    };
    const source = await f.c.estimateVersions.findOne({ _id: quoteId + ':1' });
    await f.c.estimateVersions.updateOne(
      { _id: quoteId + ':1' },
      { $set: { 'estimate.title': 'changed' } },
    );
    await act(action, 409);
    await f.c.estimateVersions.replaceOne({ _id: quoteId + ':1' }, source!);
    await act(action);
    assert.equal(
      (await act({ type: 'preview' })).equipment[0].state,
      'Pending',
    );
    assert.equal((await f.current()).data.payments.length, 0);
    assert.equal(
      (await f.c.quoteIssues.findOne({ _id: quoteId + ':1' }))?.content
        .events[0].time,
      'Time to be confirmed',
    );
  },
);

test(
  'earned crew cost and partial team transfer are counted once on the linked booking',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t),
      scope = portrait();
    scope.events[0].date = '2026-12-17';
    const p = await f.accept(scope);
    await p.act({
      type: 'approve',
      required: 0,
      reason: 'Individual approval',
    });
    const { bookingId } = await f.staff('operations', await p.confirm());
    const slot = await f.c.workAssignments.findOne({
      'scope.projectId': bookingId,
    });
    const assignment = slot!._id,
      member = f.members[0].id;
    const team = async (operation: object) => {
      const { version } = await (await f.call('team-payments')).json();
      const r = await f.call('team-payments', {
        requestId: uid(),
        member,
        version,
        operation,
      });
      assert.equal(r.status, 200, await r.text());
    };
    let revision = 1;
    for (const status of [
      'Planned',
      'Confirmed',
      'In progress',
      'Submitted',
      'Completed',
    ]) {
      const operation =
        status === 'Planned'
          ? { type: 'assign', memberId: member }
          : { type: 'advance', status };
      const r = await f.call('assignments', {
        requestId: uid(),
        operation: { ...operation, id: assignment, revision: revision++ },
      });
      assert.equal(r.status, 200, await r.text());
      if (status === 'Confirmed')
        await team({
          type: 'terms',
          assignment,
          unit: 'Assignment',
          quantity: 1,
          rate: 80000,
          reason: 'Synthetic signed terms',
        });
    }
    await team({ type: 'approve', assignment });
    await team({
      type: 'pay',
      date: '2026-12-17',
      mode: 'UPI',
      reference: 'TEAM-1',
      amount: 35000,
      lines: [{ assignment, amount: 35000 }],
    });
    const v = await p.preview();
    assert.equal(v.actual.incurred, 80000);
    assert.equal(v.actual.teamDue, 45000);
    assert.equal(v.actual.cash, -35000);
    assert.equal(v.estimated, null);
    await p.act({ type: 'cancel', reason: 'Cancellation after coverage' });
    assert.equal(
      (await f.c.workAssignments.findOne({ _id: assignment }))?.status,
      'Completed',
    );
    assert.equal((await p.preview()).actual.incurred, 80000);
  },
);

import {
  preparePrivateStore,
  stagingEmail,
  type PrivateStoreClient,
} from '../server/stagingAdapters.js';
import { addReviewIndex, readiness } from '../server/readiness.js';
import { binding } from '../server/reconciliation.js';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { studioCollections } from '../server/database.js';
const runTool = promisify(execFile);
test('managed adapter contract rejects public storage, corruption, overwrite and uncertain upload retries', async () => {
  const bytes = Buffer.from('%PDF-' + 'a'.repeat(1200)),
    key = checksum('fixture');
  let entry: Awaited<ReturnType<PrivateStoreClient['fetch']>>;
  const sdk: PrivateStoreClient = {
    endpoint: 'https://private.example.test',
    async inspect() {
      return {
        publicAccessBlocked: true,
        versioned: true,
        encrypted: true,
        immutable: true,
      };
    },
    async fetch() {
      return entry;
    },
    async create({ bytes, sha256, ifNoneMatch }) {
      assert.equal(ifNoneMatch, '*');
      if (entry) return null;
      entry = { version: 'one', bytes, sha256 };
      throw Error('interrupted after upload');
    },
  };
  await assert.rejects(
    preparePrivateStore({
      ...sdk,
      inspect: async () => ({
        ...(await sdk.inspect()),
        publicAccessBlocked: false,
      }),
    }),
  );
  const store = await preparePrivateStore(sdk);
  await assert.rejects(store.read(key, 'one'));
  await assert.rejects(store.putOnce(key, bytes), /interrupted/);
  assert.deepEqual((await store.putOnce(key, bytes)).bytes, bytes);
  await assert.rejects(store.putOnce(key, Buffer.concat([bytes, bytes])));
  await assert.rejects(store.read(key, 'wrong'));
  bytes[9] ^= 1;
  await assert.rejects(store.read(key, 'one'));
});
test(
  'provider outage, cooldown, resend invalidation and challenge scope',
  opsTest,
  async (t) => {
    const codes: string[] = [];
    let outage = true;
    const verifier = stagingEmail(uid(), async (_, code) => {
      if (outage) throw Error('provider unavailable');
      codes.push(code);
    });
    await assert.rejects(verifier.send('not@allowed.invalid', '000000'));
    const f = await local(t, (r) => ({ ...r, verifier }));
    await f.staff('settings', { revision: 0, value: config });
    const id = await f.save(portrait());
    await f.staff('issue', quotationInput(id));
    await f.waitArtifact(id + ':1');
    const { token } = await f.share(id);
    await f.publicCall('challenge', token, {}, 503);
    await f.publicCall('challenge', token, {}, 429);
    outage = false;
    f.setTime(new Date('2026-12-17T10:01:01Z'));
    const first = await f.publicCall('challenge', token);
    f.setTime(new Date('2026-12-17T10:02:02Z'));
    const second = await f.publicCall('challenge', token);
    const view = await f.publicCall('view', token);
    const decision = {
      requestId: uid(),
      challenge: first.challenge,
      code: codes[0],
      checksum: view.checksum,
      acknowledge: true,
    };
    await f.publicCall('accept', token, decision, 409);
    await f.publicCall('accept', token, {
      ...decision,
      requestId: uid(),
      challenge: second.challenge,
      code: codes[1],
    });
    assert.equal(await f.c.quoteEvidence.countDocuments({}), 1);
  },
);
test(
  'historical dry run, independent binding, owner review and migration replay preserve originals',
  opsTest,
  async (t) => {
    const manifest = new Map<string, string>(),
      f = await operationsFixture(t, manifest),
      p = await f.accept(portrait()),
      key = p.quoteId + ':1';
    const doc = await f.c.quoteIssues.findOne({ _id: key }),
      proof = await f.c.quoteEvidence.findOne({ _id: p.quoteId });
    const expected = binding(
      key,
      doc!.sourceHash!,
      doc!.checksum,
      proof!.pdfChecksum,
      proof,
    );
    await f.c.quoteIssues.updateOne(
      { _id: key },
      { $unset: { sourceHash: '' } },
    );
    const original = await f.c.quoteIssues.findOne({ _id: key });
    const path = 'historical/review';
    const count = await f.c.workspaceAudit.countDocuments({});
    const scan = await f.staff(path);
    assert.ok(scan.items[0].reasons.length);
    assert.equal(await f.c.workspaceAudit.countDocuments({}), count);
    await p.act({ type: 'preview' }, 409);
    const input = {
      key,
      decision: 'approve',
      fingerprint: expected,
      reference: 'Independent recovery inventory C4',
    };
    for (const role of ['manager', 'editor', 'portfolio-editor']) {
      assert.equal(
        (await f.call('quotations/' + path, input, role)).status,
        403,
      );
      assert.equal(
        (await f.call('quotations/' + path, undefined, role)).status,
        403,
      );
    }
    await f.staff(path, input, 409);
    await f.staff(path, { ...input, decision: 'defer' });
    manifest.set(key, expected);
    await f.staff(path, input);
    assert.equal((await p.preview()).status, 'Accepted quotation');
    assert.equal(
      await f.db.collection('historicalReviews').countDocuments({ key }),
      2,
    );
    assert.deepEqual(original, await f.c.quoteIssues.findOne({ _id: key }));
    assert.deepEqual(
      proof,
      await f.c.quoteEvidence.findOne({ _id: p.quoteId }),
    );
    const start = await readiness(f.db);
    await addReviewIndex(f.db);
    await addReviewIndex(f.db);
    assert.deepEqual(start, await readiness(f.db));
    assert.deepEqual(start.missing, []);
    await f.c.estimateVersions.deleteOne({ _id: key });
    assert.ok((await f.staff(path)).items[0].reasons.length);
    await p.act({ type: 'preview' }, 409);
  },
);
test(
  'encrypted coordinated database and PDF recovery into an empty namespace',
  opsTest,
  async (t) => {
    assert.match(mongo!, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
    const f = await operationsFixture(t),
      d = wedding();
    await f.staff('operations/equipment', {
      _id: uid(),
      name: 'Drone',
      variant: '4K',
      serial: 'REC-1',
      capacity: 1,
      condition: 'Ready',
      prep: 15,
      transport: 10,
      downtime: [],
    });
    const p = await f.accept(d);
    await p.act({
      type: 'approve',
      required: 100000,
      reason: 'Individual fixture approval',
    });
    await p.act({
      type: 'collect',
      reference: 'REC-01',
      mode: 'Cash',
      date: '2026-12-17',
      paise: 100000,
      reason: 'Receipt register',
    });
    await p.act({
      type: 'verify',
      payment: (await p.preview()).advances[0].payment,
      reason: 'Cash matched',
    });
    await p.act({
      type: 'supplier',
      item: d.events[1].requirements[0].id,
      reason: 'Supplier booking',
    });
    const { bookingId } = await f.staff('operations', await p.confirm());
    const { draftOwner } = await (await f.call('session')).json();
    const draftWrite = await f.call('structured-estimates/draft', {
      owner: draftOwner,
      scope: 'new:_:_',
      previous: null,
      revision: uid(),
      snapshot: {
        client,
        clientId: '',
        estimate: portrait(),
        expectedRevision: 0,
      },
    });
    assert.equal(draftWrite.status, 200, await draftWrite.clone().text());
    await f.c.estimateDrafts.insertOne({
      _id: 'synthetic-completed-checkpoint',
      revision: uid(),
      snapshot: null,
      completed: { id: p.quoteId, version: 1 },
      updatedAt: new Date(),
    });
    const original = f.db.databaseName,
      target = 'staging_test_' + uid().replaceAll('-', '');
    assert.match(original, /^crew_test_[a-f0-9]+$/);
    const db = f.db.client.db(target);
    const start = performance.now();
    const archive = join(f.temp, 'dump.gz');
    const files: Record<string, string> = {};
    for (const a of await f.c.quoteArtifacts.find().toArray())
      files[a.key] = (await f.storage.read(a.key, a.objectVersion!)).toString(
        'base64',
      );
    await runTool('mongodump', [
      '--uri=' + mongo,
      '--db=' + original,
      '--archive=' + archive,
      '--gzip',
    ]);
    const key = randomBytes(32),
      iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([
      cipher.update(
        JSON.stringify({
          files,
          dump: (await readFile(archive)).toString('base64'),
        }),
      ),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const decrypt = (bytes: Buffer) => {
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return JSON.parse(
        Buffer.concat([decipher.update(bytes), decipher.final()]).toString(),
      );
    };
    assert.throws(() => decrypt(encrypted.subarray(1)));
    const restore = decrypt(encrypted);
    const recovered = privateLocalStorage(join(f.temp, 'restored'));
    for (const [object, data] of Object.entries(restore.files))
      await recovered.putOnce(object, Buffer.from(String(data), 'base64'));
    const dump = join(f.temp, 'recovered.gz');
    await writeFile(dump, Buffer.from(restore.dump, 'base64'), { mode: 0o600 });
    try {
      await runTool('mongorestore', [
        '--uri=' + mongo,
        '--archive=' + dump,
        '--gzip',
        '--nsFrom=' + original + '.*',
        '--nsTo=' + target + '.*',
        '--stopOnError',
      ]);
      const c = studioCollections(db);
      const proof = await c.quoteEvidence.findOne({ _id: p.quoteId });
      const pdf = await c.quoteArtifacts.findOne({ _id: proof!.issue });
      assert.equal(
        checksum(await recovered.read(pdf!.key, pdf!.objectVersion!)),
        proof!.pdfChecksum,
      );
      for (const artifact of await c.quoteArtifacts.find().toArray()) {
        const restoredBytes = await recovered.read(
          artifact.key,
          artifact.objectVersion!,
        );
        const sourceBytes = await f.storage.read(
          artifact.key,
          artifact.objectVersion!,
        );
        assert.deepEqual(restoredBytes, sourceBytes);
      }
      const ws = await c.workspaceData.findOne({ _id: 'studio' });
      assert.equal(ws?.data.payments.length, 1);
      assert.equal(ws?.data.payments[0].splits?.[0].paise, 100000);
      assert.equal(ws?.data.quotes[0].bookingId, bookingId);
      assert.equal(
        await c.workAssignments.countDocuments({
          'scope.projectId': bookingId,
        }),
        14,
      );
      assert.equal(
        (await c.editingJobs.findOne({ bookingId }))?.outputs.length,
        6,
      );
      assert.equal(
        (await db.collection('bookingOperations').findOne({ bookingId }))
          ?.equipment.length,
        3,
      );
      for (const name of [
        'workspaceData',
        'quoteControls',
        'quoteConfiguration',
        'quotePolicyVersions',
        'estimateDrafts',
        'estimateVersions',
        'documentNumbers',
        'estimateWriteReceipts',
        'users',
        'quoteIssues',
        'quoteEvidence',
        'quoteArtifacts',
        'workspaceAudit',
        'bookingOperations',
        'workAssignments',
        'editingJobs',
        'equipmentInventory',
        'operationReceipts',
      ]) {
        assert.deepEqual(
          await db.collection(name).find().sort({ _id: 1 }).toArray(),
          await f.db.collection(name).find().sort({ _id: 1 }).toArray(),
          name,
        );
      }
      const restoredStatus = await readiness(db);
      assert.deepEqual(restoredStatus.missing, []);
      assert.deepEqual(
        restoredStatus.draftStats,
        (await readiness(f.db)).draftStats,
      );
      assert.deepEqual(
        restoredStatus.draftStats.map(({ _id, count }) => [_id, count]),
        [
          ['active', 1],
          ['completed', 1],
        ],
      );
      console.log(
        'Recovered checkpoint statistics',
        JSON.stringify(restoredStatus.draftStats),
      );
      console.log(
        'Synthetic recovery milliseconds',
        Math.round(performance.now() - start),
      );
    } finally {
      await db.dropDatabase();
    }
  },
);

test(
  'portfolio enquiry through verified revised portrait, assignment, delivery and exact cash',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const sendEnquiry = (category: string, requestId: string) =>
      fetch(f.origin + '/api/enquiries', {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:5175',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId,
          name: client.name,
          phone: '0000000000',
          city: 'Surat',
          category,
          date: '2027-01-16',
          requirements: 'Studio portraits',
        }),
      });
    const enquiryId = uid();
    const inquiry = await sendEnquiry(
      '  Ring Ceremony / family portraits  ',
      enquiryId,
    );
    assert.equal(inquiry.status, 201);
    assert.equal(
      (await sendEnquiry('Ring Ceremony / family portraits', enquiryId)).status,
      200,
    );
    const stored = (await f.current()).data.leads;
    assert.equal(stored.length, 1);
    const lead = stored[0];
    assert.equal(lead.shoot?.category, 'Ring Ceremony / family portraits');
    assert.match(lead.request, /^Ring Ceremony \/ family portraits/);
    assert.equal((await sendEnquiry('Portrait', uid())).status, 201);
    assert.equal((await sendEnquiry('', uid())).status, 201);
    assert.equal((await sendEnquiry('x'.repeat(151), uid())).status, 422);
    assert.deepEqual(
      (await f.current()).data.leads.map((entry) => entry.shoot?.category),
      ['Ring Ceremony / family portraits', 'Portrait', ''],
    );
    const d = portrait();
    d.milestones = [
      {
        id: uid(),
        name: 'Booking Advance',
        mode: 'percentage',
        value: 1000,
        due: { anchor: 'booking' },
      },
      {
        id: uid(),
        name: 'Event Completion Payment',
        mode: 'percentage',
        value: 5000,
        due: { anchor: 'event-end' },
      },
      {
        id: uid(),
        name: 'Final Delivery Payment',
        mode: 'percentage',
        value: 4000,
        due: { anchor: 'delivery' },
      },
    ];
    const created = await f.call('structured-estimates/versions', {
      leadId: lead.id,
      client: { ...client, phone: '0000000000' },
      estimate: d,
      revision: 0,
      requestId: uid(),
    });
    assert.equal(created.status, 200);
    const { id } = await created.json();
    const saved = (await f.current()).data;
    const clientRecord = saved.clients.find(
      (record) => record.id === saved.leads[0].clientId,
    );
    assert.equal(clientRecord?.name, client.name);
    assert.equal(
      saved.quotes.find((record) => record.id === id)?.number,
      undefined,
    );
    const draftPreview = await f.staff('preview', quotationInput(id));
    assert.match(draftPreview.previewHtml, /Edited portraits/);
    assert.equal(await f.c.quoteIssues.countDocuments({ quoteId: id }), 0);
    await f.staff('issue', quotationInput(id));
    const original = await f.waitArtifact(id + ':1');
    const link = await f.share(id);
    await f.publicCall('revision', link.token, {
      requestId: uid(),
      message: 'Please include 26 portraits',
    });
    d.change = 'Two more portraits';
    d.deliverables[0].quantity = 26;
    await f.save(d, id, 1);
    await f.staff('issue', quotationInput(id, 2));
    await f.waitArtifact(id + ':2');
    const download = await f.call('quotations/' + id + '/2/pdf');
    assert.equal(download.status, 200);
    assert.match(
      download.headers.get('content-disposition') ?? '',
      /ShreeCapture_Quotation_EST-\d{6}-V2_Mira-and-Dev_2026-12-17\.pdf/,
    );
    assert.equal(
      Buffer.from(await download.arrayBuffer())
        .subarray(0, 5)
        .toString(),
      '%PDF-',
    );
    assert.equal((await f.publicCall('view', link.token)).state, 'superseded');
    const { token } = await f.share(id, 2),
      view = await f.publicCall('view', token);
    assert.equal(view.bookingStatus, undefined);
    const { challenge } = await f.publicCall('challenge', token);
    await f.publicCall('accept', token, {
      challenge,
      requestId: uid(),
      code: f.mail.get(address),
      checksum: view.checksum,
      acknowledge: true,
    });
    assert.equal((await f.publicCall('view', token)).bookingStatus, 'pending');
    const act = (action: object) =>
      f.staff('operations', {
        quoteId: id,
        version: 2,
        requestId: uid(),
        action,
      });
    const preview = () => act({ type: 'preview' });
    assert.deepEqual(
      (await preview()).milestones.map(
        (term: { amountPaise: number }) => term.amountPaise,
      ),
      [125000, 625001, 500000],
    );
    await act({
      type: 'approve',
      required: 125000,
      reason: 'Agreed booking advance',
    });
    await act({
      type: 'collect',
      paise: 50000,
      date: '2026-12-17',
      mode: 'UPI',
      reference: 'POR-004',
      reason: 'Synthetic receipt evidence',
    });
    await act({
      type: 'verify',
      payment: (await preview()).advances[0].payment,
      reason: 'Matched',
    });
    const confirm = {
      quoteId: id,
      version: 2,
      requestId: uid(),
      action: {
        type: 'confirm',
        fingerprint: (await preview()).fingerprint,
        reviewed: true,
        advanceException: 'Owner approved partial advance',
        resourceException: '',
      },
    };
    f.disconnectNextWorkspaceResponse('quotations/operations');
    await assert.rejects(f.call('quotations/operations', confirm), {
      name: 'TypeError',
    });
    assert.equal((await f.current()).data.bookings.length, 1);
    const { bookingId } = await f.staff('operations', confirm);
    assert.equal((await f.current()).data.bookings[0].id, bookingId);
    const bookingProjection = await f.publicCall('view', token);
    assert.equal(bookingProjection.bookingStatus, 'confirmed');
    assert.equal(bookingProjection.bookingId, undefined);
    assert.equal(
      (await f.publicCall('view', link.token)).bookingStatus,
      undefined,
    );

    const slot = await f.c.workAssignments.findOne({
      'scope.projectId': bookingId,
    });
    let revision = 1;
    for (const status of [
      'Planned',
      'Confirmed',
      'In progress',
      'Submitted',
      'Completed',
    ]) {
      const operation =
        status === 'Planned'
          ? { type: 'assign', memberId: f.members[0].id }
          : { type: 'advance', status };
      const r = await f.call('assignments', {
        requestId: uid(),
        operation: { ...operation, id: slot!._id, revision: revision++ },
      });
      assert.equal(r.status, 200, await r.text());
    }
    f.setTime(new Date('2027-01-24T11:00:00Z'));
    await act({
      type: 'completeEvent',
      item: d.events[0].id,
      date: d.events[0].date,
    });
    const item = d.deliverables[0].id;
    await act({ type: 'stage', item, stage: 'Editing' });
    await act({
      type: 'handoff',
      item,
      date: '2027-01-24',
      recipient: client.name,
      approver: client.name,
      reason: 'Signed gallery handoff',
    });
    const booking = (await f.current()).data.bookings.find(
      (record) => record.id === bookingId,
    )!;
    assert.deepEqual(
      booking.events.map(({ date }) => date),
      ['2027-01-16'],
    );
    assert.equal(
      slot?.intervals[0].report.slice(0, 10),
      booking.events[0].date,
    );
    for (const [paise, reference] of [
      [275001, 'POR-005'],
      [925000, 'POR-006'],
    ] as const) {
      const payment = {
        requestId: uid(),
        client: booking.clientId,
        revision: (await f.current()).revision,
        operation: {
          type: 'collect',
          autoProject: bookingId,
          paise,
          reference,
          date: '2026-12-17',
          mode: 'UPI',
          note: '',
          splits: [],
        },
      };
      f.disconnectNextWorkspaceResponse('billing');
      await assert.rejects(f.call('billing', payment), { name: 'TypeError' });
      assert.equal(
        (await f.current()).data.payments.filter(
          (row) => row.reference === reference,
        ).length,
        1,
      );
      // The server committed before the response socket closed.

      const replay = await f.call('billing', payment);
      assert.equal(replay.status, 200);
      assert.equal(
        (await f.current()).data.payments.filter(
          (row) => row.reference === reference,
        ).length,
        1,
      );
    }
    const end = await preview();
    assert.equal(end.actual.cash, 1250001);
    assert.equal(end.actual.due, 0);
    assert.equal(end.outputs[0].quantity, 26);
    assert.equal(booking.clientId, lead.clientId);
    const expense = await f.send({
      type: 'expense.create',
      bookingId,
      vendor: 'Local studio hire',
      category: 'Studio hire',
      date: '2026-12-17',
      total: 900,
    });
    await f.send({
      type: 'expense.pay',
      id: expense,
      date: '2026-12-17',
      amount: 900,
    });
    const billId = await f.send({ type: 'bill.issue', id: bookingId });
    const archive = (await f.current()).data.documents;
    const bill = archive.find((doc) => doc.id === billId);
    assert.match(bill?.number ?? '', /^INV-\d{6}$/);
    const receipts = archive.filter((doc) => doc.kind === 'Payment Receipt');
    assert.equal(receipts.length, 3);
    assert.deepEqual(
      receipts.map(({ number }) => number),
      ['RCP-000001', 'RCP-000002', 'RCP-000003'],
    );
    const report = await (await f.call('reports')).json();
    const project = report.projects.find(
      (row: { id: string }) => row.id === bookingId,
    );
    assert.equal(project.paid, 1250001);
    assert.equal(project.due, 0);
    assert.equal(project.value, 1250001);
    assert.equal(project.vendor, 90000);
    assert.equal(project.incurred, 90000);
    assert.equal(project.projected, project.value - project.committed);
    assert.equal(project.date, '2027-01-24');
    assert.equal(project.profit, 1160001);
    assert.equal(
      checksum(await f.storage.read(original.key, original.objectVersion!)),
      original.checksum,
    );
    await f.send(
      {
        type: 'payment.record',
        bookingId,
        milestoneId: 'advance',
        amount: -1,
        date: '2026-12-17',
        mode: 'UPI',
        kind: 'Refund',
        note: 'Unauthorized',
      },
      'manager',
      403,
    );
    const restoreUri = process.env.SHREE_RESTORE_TEST_MONGODB_URI;
    if (restoreUri) {
      await t.test(
        'Encrypted backup and isolated restore of the completed lifecycle',
        (rehearsal) =>
          rehearseBackup(
            rehearsal,
            f,
            { id: original._id.split(':')[0], hash: original.checksum! },
            restoreUri,
          ),
      );
    }
  },
);
test(
  'engagement split advance, cross-record denial, two crew, milestones and handoff',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t),
      d = portrait();
    d.title = 'Engagement ceremony';
    d.basePaise = 4500000;
    d.events[0].name = 'Ring exchange';
    d.events[0].crewRequirements.push({
      code: 'traditionalPhotographer',
      label: 'Traditional Photographer',
      quantity: 1,
    });
    d.milestones = [
      {
        id: uid(),
        name: 'Advance',
        mode: 'fixed',
        value: 1500000,
        due: { anchor: 'acceptance' },
      },
      {
        id: uid(),
        name: 'Balance',
        mode: 'remaining',
        value: 0,
        due: { anchor: 'delivery' },
      },
    ];
    const p = await f.accept(d),
      other = await f.accept(portrait());
    await p.act({
      type: 'approve',
      required: 1500000,
      reason: 'Agreed advance',
    });
    for (const paise of [500000, 1000000]) {
      await p.act({
        type: 'collect',
        date: '2026-12-17',
        mode: 'Cash',
        reference: 'ENG-' + paise,
        paise,
        reason: 'Register entry',
      });
      const payment = (await p.preview()).advances.at(-1).payment;
      await other.act(
        { type: 'verify', payment, reason: 'Wrong agreement' },
        409,
      );
      await p.act({ type: 'verify', payment, reason: 'Reconciled' });
    }
    await f.staff('operations', await p.confirm());
    f.setTime(new Date('2027-01-28T12:00:00Z'));
    await p.act({
      type: 'completeEvent',
      item: d.events[0].id,
      date: d.events[0].date,
    });
    await p.act({
      type: 'handoff',
      item: d.deliverables[0].id,
      date: '2027-01-28',
      approver: 'Dev',
      recipient: 'Mira',
      reason: 'Gallery handover',
    });
    const v = await p.preview();
    assert.equal(v.tasks.length, 2);
    assert.equal(v.milestones[0].allocated, 1500000);
    assert.equal(v.actual.due, 3000000);
    assert.equal(v.milestones[1].date, '2027-01-28');
  },
);
test(
  'bounded synthetic workload and database readiness failure',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const p = await f.accept(portrait());
    await p.act({ type: 'approve', required: 0, reason: 'Fixture' });
    await f.staff('operations', await p.confirm());
    const data = (await f.current()).data;
    data.clients.push(
      ...Array.from({ length: 2000 }, (_, n) => ({
        ...client,
        id: uid(),
        name: 'Synthetic client ' + n,
      })),
    );
    await f.c.workspaceData.updateOne({ _id: 'studio' }, { $set: { data } });
    await f.c.estimateCatalog.insertMany(
      Array.from({ length: 1000 }, (_, n) => {
        const id = uid();
        return {
          _id: id + ':1',
          id,
          revision: 1,
          head: true,
          value: {
            kind: 'equipment' as const,
            name: 'Equipment ' + n,
            category: 'Studio',
            description: '',
            archived: false,
            variants: [],
          },
        };
      }),
    );
    const job = (await f.c.editingJobs.findOne({}))!;
    await f.c.editingJobs.insertMany(
      Array.from({ length: 100 }, (_, n) => {
        const j = { ...job, _id: uid(), ref: 'TEMP-' + n };
        delete j.bookingId;
        return j;
      }),
    );
    const inventory = Array.from({ length: 300 }, (_, n) => ({
      _id: uid(),
      name: 'Lens ' + n,
      variant: '',
      serial: 'AS-' + n,
      condition: 'Ready',
      capacity: 1,
      prep: 0,
      transport: 0,
      downtime: [],
    }));
    await f.db
      .collection<(typeof inventory)[number]>('equipmentInventory')
      .insertMany(inventory);
    const times: Record<string, number> = {};
    for (const path of [
      'records',
      'structured-estimates/catalog',
      'assignments/schedule?month=2027-01',
      'assignments',
      'quotations/operations/equipment',
      'editing',
      'reports',
      'quotations/' + p.quoteId + '/1/pdf',
    ]) {
      const start = performance.now(),
        r = await f.call(path);
      assert.equal(r.status, 200, path);
      await r.arrayBuffer();
      times[path.split('/')[0] + Object.keys(times).length] = Math.round(
        performance.now() - start,
      );
    }
    console.log(
      'Synthetic timings',
      JSON.stringify(times),
      'BSON',
      (await readiness(f.db)).bytes,
    );
    const plan = await f.c.estimateVersions
      .find({
        quoteId: p.quoteId,
        version: 1,
      })
      .explain('executionStats');
    assert.match(
      JSON.stringify(plan.queryPlanner.winningPlan),
      /IXSCAN|ixseek/i,
    );
    assert.equal(plan.executionStats.totalDocsExamined, 1);
    console.log(
      'Indexed estimate query',
      JSON.stringify({
        keys: plan.executionStats.totalKeysExamined,
        documents: plan.executionStats.totalDocsExamined,
        ms: plan.executionStats.executionTimeMillis,
      }),
    );
    assert.equal((await fetch(f.origin + '/healthz')).status, 200);
    const mock = t.mock.method(f.db, 'command', async () => {
      throw Error('Simulated outage');
    });
    try {
      assert.equal((await fetch(f.origin + '/healthz')).status, 503);
      assert.equal((await fetch(f.origin + '/livez')).status, 200);
    } finally {
      mock.mock.restore();
    }
    assert.equal((await fetch(f.origin + '/healthz')).status, 200);
  },
);

test(
  'production gates reject placeholder contacts, unapproved terms, test verification and local issuance',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const id = await f.save(portrait());
    const original = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.throws(() => stagingEmail(uid(), async () => {}));
      await f.staff('settings', { revision: 1, value: config }, 422);
      await f.staff('preview', quotationInput(id), 422);
      await f.staff('issue', quotationInput(id), 503);
      assert.equal(await f.c.quoteIssues.countDocuments({}), 0);
    } finally {
      if (original === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = original;
    }
  },
);

import {
  prepareIsolatedQuotationRuntime,
  prepareS3QuotationArchive,
  type S3QuotationCommands,
} from '../server/managedQuotation.js';

test(
  'isolated provider contracts pin rendering, recover an uncertain S3 write and deliver only synthetic verification',
  opsTest,
  async (t) => {
    let puts = 0;
    let renders = 0;
    let blockPublicPolicy = false;
    let failSend = false;
    let corruptRead = false;
    const account = '123456789012';
    const kmsKeyArn = 'arn:aws:kms:ap-south-1:' + account + ':key/fixture';
    const mail = new Map<string, string>();
    const objects = new Map<
      string,
      { bytes: Buffer; hash: string; version: string }
    >();
    const commands: S3QuotationCommands = {
      async publicAccess() {
        return {
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: blockPublicPolicy,
            RestrictPublicBuckets: true,
          },
        };
      },
      async versioning() {
        return { Status: 'Enabled' };
      },
      async encryption() {
        return {
          ServerSideEncryptionConfiguration: {
            Rules: [
              {
                ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' },
              },
            ],
          },
        };
      },
      async lock() {
        return {
          ObjectLockConfiguration: {
            ObjectLockEnabled: 'Enabled',
            Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: 30 } },
          },
        };
      },
      async get(input) {
        assert.equal(input.ExpectedBucketOwner, account);
        assert.equal(input.ChecksumMode, 'ENABLED');
        const found = objects.get(input.Key);
        if (!found || (input.VersionId && found.version !== input.VersionId))
          throw Object.assign(Error(), {
            name: input.VersionId ? 'NoSuchVersion' : 'NoSuchKey',
          });
        const bytes = Buffer.from(found.bytes);
        if (corruptRead) bytes[bytes.length - 1] ^= 1;
        return {
          VersionId: found.version,
          ChecksumSHA256: found.hash,
          ContentLength: bytes.length,
          ContentType: 'application/pdf',
          ObjectLockMode: 'COMPLIANCE',
          ObjectLockRetainUntilDate: new Date(Date.now() + 20 * 86400000),
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: kmsKeyArn,
          Body: (async function* () {
            yield bytes;
          })(),
        };
      },
      async put(input) {
        puts++;
        assert.equal(input.IfNoneMatch, '*');
        assert.equal(input.ExpectedBucketOwner, account);
        assert.equal(input.ChecksumAlgorithm, 'SHA256');
        assert.equal(input.SSEKMSKeyId, kmsKeyArn);
        const hash = Buffer.from(checksum(input.Body), 'hex').toString(
          'base64',
        );
        assert.equal(input.ChecksumSHA256, hash);
        if (objects.has(input.Key))
          throw Object.assign(Error(), { name: 'PreconditionFailed' });
        const version = uid();
        objects.set(input.Key, {
          version,
          bytes: Buffer.from(input.Body),
          hash,
        });
        throw Error('Synthetic connection closed after committing bytes');
      },
    };
    const archive = {
      endpoint: 'https://s3.ap-south-1.amazonaws.com',
      bucket: 'shree-test-fixture',
      account,
      kmsKeyArn,
      minimumRetentionDays: 30,
      commands,
    };
    await assert.rejects(
      prepareS3QuotationArchive(archive),
      /requirements unmet/,
    );
    blockPublicPolicy = true;
    const f = await local(t, async (original) => ({
      ...original,
      ...(await prepareIsolatedQuotationRuntime({
        origin: original.origin,
        archive,
        rendererVersion: original.renderer.version,
        async worker(job) {
          renders++;
          const bytes = await original.renderer.render(job.content);
          return {
            bytes,
            sha256: checksum(bytes),
            rendererVersion: job.rendererVersion,
            contentHash: job.contentHash,
          };
        },
        verification: {
          from: 'sender@example.test',
          secret: uid() + uid(),
          async send(input) {
            assert.equal(input.FromEmailAddress, 'sender@example.test');
            const [recipient] = input.Destination.ToAddresses;
            assert.equal(recipient, address);
            if (failSend) return {};
            assert.equal(input.Content.Simple.Body.Text.Charset, 'UTF-8');
            mail.set(
              recipient,
              input.Content.Simple.Body.Text.Data.match(/\b\d{6}\b/)![0],
            );
            return { MessageId: 'isolated-delivery' };
          },
        },
      })),
    }));
    const draftSettings = await f.staff('settings');
    const inactive = await f.staff('settings', {
      revision: 0,
      value: draftSettings.value,
    });
    assert.ok(inactive.pending.includes('Official studio website'));
    await f.staff(
      'settings',
      {
        revision: 1,
        value: { ...draftSettings.value, website: 'invalid URL' },
      },
      422,
    );
    const policy = {
      ...config,
      legalName: 'Synthetic studio identity',
      policyApproval: 'Private policy evidence 1',
      taxApproval: 'Private accountant evidence 1',
      taxStatement: 'Tax treatment for this synthetic quotation.',
    };
    await f.staff('settings', { revision: 1, value: policy });
    const id = await f.save(portrait());
    await f.staff('issue', quotationInput(id));
    const failed = await f.waitArtifact(id + ':1', 'failed');
    assert.equal(
      failed.expectedChecksum,
      checksum([...objects.values()][0].bytes),
    );
    await f.staff('action', { quoteId: id, version: 1, action: 'retry' });
    const recovered = await f.waitArtifact(id + ':1', 'ready', 2);
    assert.equal(puts, 1);
    assert.equal(renders, 1);

    await f.staff('settings', {
      revision: 2,
      value: { ...policy, legalName: 'Second synthetic identity' },
    });
    await f.staff('settings', { revision: 2, value: policy }, 409);
    const history = await f.c.quotePolicyVersions
      .find()
      .sort({ revision: 1 })
      .toArray();
    assert.deepEqual(
      history.map((entry) => entry.value.legalName),
      [undefined, policy.legalName, 'Second synthetic identity'],
    );
    const issue = await f.c.quoteIssues.findOne({ _id: id + ':1' });
    assert.equal(issue?.configurationRevision, 2);
    const link = await f.share(id);
    const viewed = await f.publicCall('view', link.token);
    assert.equal(viewed.content.studio.legalName, policy.legalName);
    assert.doesNotMatch(
      JSON.stringify(viewed),
      /Private policy evidence|Private accountant evidence|configurationRevision/,
    );
    assert.ok(
      (await f.publicResponse('pdf', link.token)).headers
        .get('cache-control')
        ?.includes('no-store'),
    );

    failSend = true;
    await f.publicCall('challenge', link.token, {}, 503);
    await f.publicCall('challenge', link.token, {}, 429);
    failSend = false;
    f.setTime(new Date('2026-12-17T10:01:01Z'));
    const code = await f.publicCall('challenge', link.token);
    await f.publicCall('accept', link.token, {
      requestId: uid(),
      challenge: code.challenge,
      code: mail.get(address),
      checksum: viewed.checksum,
      acknowledge: true,
    });
    assert.equal(
      (await f.publicCall('view', link.token)).bookingStatus,
      'pending',
    );
    assert.equal((await f.current()).data.bookings.length, 0);
    const store = await prepareS3QuotationArchive(archive);
    assert.equal(
      checksum(await store.read(recovered.key, recovered.objectVersion!)),
      recovered.checksum,
    );
    await assert.rejects(
      store.read(recovered.key, 'other-version'),
      /Missing archived version/,
    );
    // Restore records and the original versioned object together to a fresh
    // synthetic namespace and independent in-memory provider bucket.
    const names = [
      'workspaceData',
      'estimateVersions',
      'estimateWriteReceipts',
      'documentNumbers',
      'quoteIssues',
      'quoteArtifacts',
      'quoteEvidence',
      'quoteActivity',
      'workspaceAudit',
    ];
    const checkpoint = new Map<string, MongoDocument[]>();
    for (const name of names)
      checkpoint.set(
        name,
        await f.db.collection(name).find().sort({ _id: 1 }).toArray(),
      );
    const archivedBytes = await store.read(
      recovered.key,
      recovered.objectVersion!,
    );
    const copiedObjects = new Map(
      [...objects].map(([path, object]) => [
        path,
        { ...object, bytes: Buffer.from(object.bytes) },
      ]),
    );
    const restoredDb = f.db.client.db(
      'staging_test_' + uid().replaceAll('-', ''),
    );
    try {
      for (const [name, rows] of checkpoint) {
        if (rows.length) await restoredDb.collection(name).insertMany(rows);
        assert.deepEqual(
          await restoredDb.collection(name).find().sort({ _id: 1 }).toArray(),
          rows,
          name,
        );
      }
      const restoredStore = await prepareS3QuotationArchive({
        ...archive,
        commands: {
          ...commands,
          async get(input) {
            const found = copiedObjects.get(input.Key);
            assert.equal(input.VersionId, found?.version);
            assert.ok(found);
            return {
              VersionId: found.version,
              ChecksumSHA256: found.hash,
              ContentLength: found.bytes.length,
              ContentType: 'application/pdf',
              ObjectLockMode: 'COMPLIANCE',
              ObjectLockRetainUntilDate: new Date(Date.now() + 20 * 86400000),
              ServerSideEncryption: 'aws:kms',
              SSEKMSKeyId: kmsKeyArn,
              Body: (async function* () {
                yield Buffer.from(found.bytes);
              })(),
            };
          },
        },
      });
      const artifact = await studioCollections(
        restoredDb,
      ).quoteArtifacts.findOne({ _id: id + ':1' });
      assert.ok(artifact?.objectVersion);
      const restoredPdf = await restoredStore.read(
        artifact.key,
        artifact.objectVersion,
      );
      assert.deepEqual(restoredPdf, archivedBytes);
      assert.equal(checksum(restoredPdf), recovered.checksum);
      assert.equal(renders, 1);
    } finally {
      await restoredDb.dropDatabase();
    }
    corruptRead = true;
    await assert.rejects(
      store.read(recovered.key, recovered.objectVersion!),
      /integrity check failed/,
    );
  },
);

test(
  'Pre-wedding and custom estimates use approved pages without changing scope and reject missing defaults',
  { skip: !mongo || !studio || !executable },
  async (t) => {
    const f = await local(t);
    await f.staff('settings', { revision: 0, value: config });
    for (const title of ['Pre-wedding', 'Custom']) {
      const scope = portrait();
      scope.title = title;
      scope.events[0].name = title;
      scope.clauses = [];
      const id = await f.save(scope);
      const result = await f.staff('preview', quotationInput(id));
      assert.equal(result.standard.sections.length, 9);
      assert.equal(result.standard.rates.length, 3);
      assert.equal(result.pricing.totalPaise, 1250001);
      assert.equal(result.events[0].requirements.length, 0);
      assert.deepEqual(
        result.events[0].crew,
        scope.events[0].crewRequirements.map(({ label, quantity }) => ({
          label,
          quantity,
        })),
      );
      assert.equal(result.outputs.length, scope.deliverables.length);
      assert.doesNotMatch(JSON.stringify(result.outputs), /4K/);
    }
    const id = await f.save(portrait());
    await f.c.estimateCatalog.updateOne(
      { 'value.kind': 'proposal' },
      { $unset: { 'value.proposal.instagram': '' } },
    );
    const preview = await f.staff('preview', quotationInput(id));
    assert.doesNotMatch(
      preview.previewHtml,
      /href="[^"]*"[^>]*>Instagram|>YouTube<\//,
    );
    await f.staff('issue', quotationInput(id));
    assert.equal(await f.c.quoteIssues.countDocuments({}), 1);
  },
);

test(
  'flexible collections preserve approved timing, partial advances and credit through reversals',
  opsTest,
  async (t) => {
    const f = await operationsFixture(t);
    const d = portrait();
    d.discount = { mode: 'fixed', value: 100000 };
    d.milestones = [
      {
        id: uid(),
        name: 'Booking Advance',
        mode: 'percentage',
        value: 1000,
        due: { anchor: 'booking' },
      },
      {
        id: uid(),
        name: 'Event Completion Payment',
        mode: 'percentage',
        value: 5000,
        due: { anchor: 'event-end' },
      },
      {
        id: uid(),
        name: 'Final Delivery Payment',
        mode: 'percentage',
        value: 4000,
        due: { anchor: 'delivery' },
      },
    ];
    const p = await f.accept(d);
    const before = await p.preview();
    assert.equal(before.expectedAdvance, 115000);
    assert.deepEqual(
      before.milestones.map((m: { amountPaise: number }) => m.amountPaise),
      [115000, 575001, 460000],
    );
    await p.act({ type: 'approve', required: 115000, reason: 'As agreed' });
    await p.act({
      type: 'collect',
      paise: 50000,
      date: '2026-12-17',
      mode: 'UPI',
      reference: 'partial',
      reason: 'Bank record',
    });
    await p.act({
      type: 'verify',
      payment: (await p.preview()).advances[0].payment,
      reason: 'Bank confirmed',
    });
    const confirm = await p.confirm();
    await f.staff('operations', confirm, 409);
    const { bookingId: project } = await f.staff('operations', {
      ...confirm,
      requestId: uid(),
      action: {
        ...confirm.action,
        advanceException: 'Owner allows balance after booking',
      },
    });
    const booking = (await f.current()).data.bookings[0];
    const write = async (operation: object, status = 200, role = 'owner') => {
      const res = await f.call(
        'billing',
        {
          client: booking.clientId,
          revision: (await f.current()).revision,
          operation,
          requestId: uid(),
        },
        role,
      );
      assert.equal(res.status, status, await res.text());
    };
    const collect = (paise: number) =>
      write({
        type: 'collect',
        autoProject: project,
        paise,
        date: '2026-12-17',
        mode: 'Cash',
        reference: uid(),
        note: '',
        splits: [],
      });
    const ledger = async () => (await f.call('billing')).json();
    const timing = {
      type: 'timing',
      project,
      milestone: d.milestones[0].id,
      due: '2027-01-15',
      reason: 'Client requested more time',
    };
    await write(timing, 403, 'manager');
    await write(timing);
    assert.equal((await p.preview()).milestones[0].date, timing.due);
    await collect(100000);
    assert.deepEqual(
      (await ledger()).payments
        .at(-1)
        .splits.map((s: { paise: number }) => s.paise),
      [65000, 35000],
    );
    await write({
      type: 'collect',
      paise: 50000,
      date: '2026-12-17',
      mode: 'Cash',
      reference: uid(),
      note: '',
      splits: [{ project, milestone: d.milestones[2].id, paise: 50000 }],
    });
    await collect(1000001);
    const paid = await ledger();
    assert.equal(paid.projects[0].remaining, 0);
    const payment = paid.payments.at(-1);
    assert.equal(payment.available, 50000);
    const reverse = {
      type: 'reverse',
      payment: payment.id,
      kind: 'Refund',
      paise: 50000,
      reason: 'Refund excess',
    };
    await write(reverse);
    await write(reverse, 422);
    await write({
      ...reverse,
      kind: 'Correction',
      project,
      milestone: d.milestones[2].id,
      paise: 2000,
    });
    assert.equal((await ledger()).projects[0].remaining, 2000);
    await collect(2000);
    assert.equal((await ledger()).projects[0].paid, 1150001);
    assert.deepEqual(
      (await f.current()).data.bookings[0].milestones,
      booking.milestones,
    );
    assert.equal(
      await f.c.workspaceAudit.countDocuments({ action: 'billing.timing' }),
      1,
    );
  },
);
