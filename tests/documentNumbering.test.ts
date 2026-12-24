import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import {
  documentDay,
  documentFilename,
  safeFilenameNumber,
  pdfAttachment,
  teamDocumentFilename,
} from '../server/documentNames.js';
import { issue } from '../server/workspaceActions.js';
import { draft, fixture } from './crewFixture.js';
import { sampleDefaults } from './estimateDefaultsFixture.js';

const {
  IAM_TEST_MONGODB_URI: mongo,
  STUDIO_TEST_ROOT: root,
  STUDIO_TEST_CHROME: chrome,
  DOCUMENT_TEST_ARTIFACTS: artifacts,
} = process.env;

test('document filenames sanitize personal identifiers and use the IST issue date', () => {
  const internal = 'c057ca07-670f-4070-8d3f-527e105e67c5';
  assert.equal(safeFilenameNumber(internal), undefined);
  assert.equal(safeFilenameNumber(internal.replaceAll('-', '')), undefined);
  assert.equal(documentDay(new Date('2026-12-20T20:00:00Z')), '2026-12-21');
  assert.equal(
    documentFilename({
      type: 'Estimate',
      number: 'EST-000001',
      revision: 2,
      date: '2026-12-21',
      name: 'Rahul & Priya / +91 99999 99999 rahul@example.test 57e91968-7183-4de7-99b2-61e749fe430a',
    }),
    'ShreeCapture_Estimate_EST-000001-V2_Rahul-Priya_2026-12-21.pdf',
  );
  assert.equal(
    documentFilename({
      type: 'Receipt',
      number: randomUUID(),
      name: 'client@example.test',
      date: '',
    }),
    'ShreeCapture_Receipt_Unnumbered_Recipient_Undated.pdf',
  );
  assert.match(
    pdfAttachment('ShreeCapture_SalarySlip_SAL-000001_અમિત_2026-12.pdf'),
    /filename\*=UTF-8''.*%E0/,
  );
  for (const [title, type] of [
    ['Correction', 'TeamCorrection'],
    ['Refund', 'TeamRefund'],
    ['Advance allocation', 'TeamAdvanceAllocation'],
    ['Release to advance', 'TeamAdvanceRelease'],
  ]) {
    assert.equal(
      teamDocumentFilename(
        {
          title,
          number: 'TM-000017',
          member: 'Mira',
          date: '2025-12-01',
        },
        '2026-12-20T20:00:00Z',
      ),
      'ShreeCapture_' + type + '_TM-000017_Mira_2026-12-21.pdf',
    );
  }
});

test(
  'durable sequences and named PDFs across local document workflows',
  { skip: !mongo },
  async (t) => {
    assert.match(mongo!, /^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$)/);
    const f = await fixture(t, root && join(root, 'dist'));
    assert.match(f.db.databaseName, /^crew_test_[0-9a-f]{32}$/);
    await sampleDefaults(f.c);
    const legacy = (await f.current()).data;
    const historical = issue(
      legacy,
      {
        kind: 'Estimate / Quotation',
        client: { ...draft.client, id: randomUUID() },
        date: '2025-12-31',
        issuedOn: '2025-12-31',
        events: [],
        deliverables: [],
        rows: [],
        total: 0,
        received: 0,
        note: 'Version 1 · Archived estimate',
      },
      'EST-000041',
    );
    await f.c.workspaceData.updateOne(
      { _id: 'studio' },
      { $push: { 'data.documents': historical } },
    );
    const first = await f.send(draft);
    const second = await f.send({
      ...draft,
      client: { ...draft.client, name: 'Second client' },
    });
    const initial = await f.current();
    assert.ok(initial.data.quotes.every((quote) => !quote.number));
    const req = [first, second].map((id) => ({
      requestId: randomUUID(),
      revision: initial.revision,
      command: { type: 'quote.issue', id, version: 1 },
    }));
    const raced = await Promise.all(
      req.map((body) => f.call('commands', body)),
    );
    assert.deepEqual(
      raced.map((response) => response.status).sort(),
      [200, 409],
    );
    const winner = raced.findIndex((response) => response.ok);
    const loser = 1 - winner;
    const firstDoc = (await raced[winner].json()).result.id;
    const retry = await f.call('commands', {
      ...req[loser],
      revision: (await f.current()).revision,
    });
    assert.equal(retry.status, 200, await retry.clone().text());
    const secondDoc = (await retry.json()).result.id;
    const replay = await f.call('commands', req[winner]);
    assert.equal((await replay.json()).result.id, firstDoc);
    const docs = (await f.current()).data.documents;
    assert.deepEqual(
      docs.slice(1).map((doc) => doc.number),
      ['EST-000042', 'EST-000043'],
    );
    assert.deepEqual(docs[0], historical);

    await f.restart();
    const estimateId = req[winner].command.id;
    const selected = (await f.current()).data.quotes.find(
      (quote) => quote.id === estimateId,
    )!;
    const selectedClient = (await f.current()).data.clients.find(
      (client) => client.id === selected.clientId,
    )!;
    await f.send({
      ...draft,
      id: estimateId,
      client: selectedClient,
      version: { ...draft.version, change: 'Confirmed event logistics' },
    });
    const revisedDoc = await f.send({
      type: 'quote.issue',
      id: estimateId,
      version: 2,
    });
    assert.equal(
      (await f.current()).data.documents.find((doc) => doc.id === revisedDoc)
        ?.number,
      'EST-000042',
    );
    const cancelled = await f.send({
      type: 'quote.accept',
      id: req[loser].command.id,
      version: 1,
      clientAccepted: true,
    });
    await f.send({
      type: 'booking.change',
      id: cancelled,
      reason: 'Fixture cancellation',
      change: { kind: 'cancel' },
    });
    const accept = {
      requestId: randomUUID(),
      revision: (await f.current()).revision,
      command: {
        type: 'quote.accept',
        id: estimateId,
        version: 1,
        clientAccepted: true,
      },
    };
    const accepted = await Promise.all([
      f.call('commands', accept),
      f.call('commands', accept),
    ]);
    assert.deepEqual(
      accepted.map((r) => r.status),
      [200, 200],
    );
    const [bookingId, repeatedBookingId] = await Promise.all(
      accepted.map(async (r) => (await r.json()).result.id),
    );
    assert.equal(repeatedBookingId, bookingId);
    assert.equal(
      await f.send(accept.command),
      bookingId,
      'A distinct request for the same issued estimate keeps its booking',
    );
    const booking = (await f.current()).data.bookings.find(
      (item) => item.id === bookingId,
    )!;
    const bookingOrder = (await f.current()).data.documents.find(
      (doc) => doc.id === booking.orderId,
    )!;
    assert.equal(bookingOrder.number, 'ORD-000002');

    async function collect(
      type: string,
      operation: { type: string; [key: string]: unknown },
    ) {
      const request = {
        requestId: randomUUID(),
        client: booking.clientId,
        revision: (await f.current()).revision,
        operation,
      };
      const payments = await Promise.all([
        f.call(type, request),
        f.call(type, request),
      ]);
      for (const response of payments)
        assert.equal(response.status, 200, await response.clone().text());
      const [first, replay] = await Promise.all(payments.map((r) => r.json()));
      assert.equal(replay.id, first.id);
      if (operation.type === 'collect') {
        const duplicate = await f.call(type, {
          ...request,
          requestId: randomUUID(),
          revision: (await f.current()).revision,
        });
        assert.equal(duplicate.status, 409);
      }
      return first.id;
    }

    for (const [paise, reference, autoProject] of [
      [500000, 'Unallocated advance', undefined],
      [1000000, 'Partial booking payment', bookingId],
      [2500000, 'Final booking payment', bookingId],
    ] as const)
      await collect('billing', {
        type: 'collect',
        autoProject,
        paise,
        reference,
        date: '2025-12-01',
        mode: 'UPI',
        note: '',
        splits: [],
      });
    const receipts = (await f.current()).data.documents.filter(
      (doc) => doc.kind === 'Payment Receipt',
    );
    assert.deepEqual(
      receipts.map((doc) => [doc.number, doc.receiptType]),
      [
        ['RCP-000001', 'AdvanceReceipt'],
        ['RCP-000002', 'PartialReceipt'],
        ['RCP-000003', 'FinalReceipt'],
      ],
    );
    const firstBill = await f.send({ type: 'bill.issue', id: bookingId });
    await collect('billing', {
      type: 'void',
      project: bookingId,
      doc: firstBill,
      reason: 'Correct recipient copy',
    });
    const bill = await f.send({ type: 'bill.issue', id: bookingId });
    assert.equal(
      (await f.current()).data.documents.find((doc) => doc.id === bill)?.number,
      'INV-000002',
    );
    const statement = await collect('billing', { type: 'statement' });

    const expense = await f.send({
      type: 'expense.create',
      bookingId,
      vendor: 'Surat Studio Hire',
      category: 'Studio hire',
      date: '2025-12-01',
      total: 3000,
    });
    await f.send(
      { type: 'expense.pay', id: expense, date: '2025-12-01', amount: 3001 },
      'owner',
      422,
    );
    await f.send({
      type: 'expense.pay',
      id: expense,
      date: '2025-12-01',
      amount: 1000,
    });
    const voucher = (await f.current()).data.expenses.find(
      (item) => item.id === expense,
    )!.transactions[0].voucherId!;

    const member = f.members[0].id;
    async function team(operation: object) {
      const { version } = await (await f.call('team-payments')).json();
      const response = await f.call('team-payments', {
        operation,
        member,
        version,
        requestId: randomUUID(),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return (await response.json()).id;
    }
    await team({
      type: 'basis',
      basis: 'Fixed salary',
      reason: 'Fixture salary arrangement',
    });
    const transfer = await team({
      type: 'pay',
      date: '2025-12-27',
      amount: 1500000,
      mode: 'Bank Transfer',
      reference: 'Fixture transfer',
      lines: [],
      advance: true,
    });
    const salary = await team({
      type: 'issue',
      kind: 'Salary slip',
      month: '2025-12',
    });
    const acknowledgement = await team({
      type: 'issue',
      kind: 'Payment acknowledgement',
      source: transfer,
    });
    const memberStatement = await team({
      type: 'issue',
      kind: 'Member statement',
    });
    const summary = await team({ type: 'issue', kind: 'Settlement summary' });

    const files = new Map<string, string>();
    for (const [route, type, number, revision] of [
      ['documents/' + firstDoc, 'Estimate', 'EST-000042', '-V1'],
      ['documents/' + revisedDoc, 'Estimate', 'EST-000042', '-V2'],
      ['documents/' + secondDoc, 'Estimate', 'EST-000043', '-V1'],
      ['documents/' + historical.id, 'Estimate', 'EST-000041', '-V1'],
      ['documents/' + booking.orderId, 'Booking', 'ORD-000002', ''],
      ...receipts.map((r) => [
        'documents/' + r.id,
        r.receiptType!,
        r.number,
        '',
      ]),
      ['documents/' + bill, 'Invoice', 'INV-000002', ''],
      ['documents/' + statement, 'ClientStatement', 'STMT-000001', ''],
      ['documents/' + voucher, 'ExpenseVoucher', 'EXP-000001', ''],
      ['team-payments/' + transfer, 'TeamPayment', 'TPM-000001', ''],
      ['team-payments/' + salary, 'SalarySlip', 'SAL-000001', ''],
      [
        'team-payments/' + acknowledgement,
        'TeamPaymentAcknowledgement',
        'ACK-000001',
        '',
      ],
      ['team-payments/' + memberStatement, 'MemberStatement', 'MST-000001', ''],
      ['team-payments/' + summary, 'SettlementSummary', 'SET-000001', ''],
    ]) {
      const response = await f.call(route);
      assert.equal(response.status, 200, await response.clone().text());
      const current = await response.json();
      assert.equal(current.number, number);
      assert.ok(
        current.pdfFilename.startsWith(
          'ShreeCapture_' + type + '_' + number + revision + '_',
        ),
        current.pdfFilename,
      );
      assert.equal(
        (await (await f.call(route)).json()).pdfFilename,
        current.pdfFilename,
      );
      files.set(route, current.pdfFilename);
    }
    assert.match(files.get('team-payments/' + salary)!, /_2025-12\.pdf$/);
    assert.match(
      files.get('documents/' + receipts[0].id)!,
      new RegExp('_' + documentDay() + '\\.pdf$'),
    );
    const audit = await (await f.call('document-number-audit')).json();
    assert.deepEqual(audit.conflicts, []);
    assert.ok(audit.voided.some((row: { id: string }) => row.id === firstBill));
    assert.ok(
      audit.cancelledBookings.some(
        (row: { id: string }) => row.id === cancelled,
      ),
    );
    const listed = await (
      await f.call('document-register?q=ORD-000002')
    ).json();
    assert.ok(listed.items.some((row: { id: string }) => row.id === bill));
    const manager = await (
      await f.call('document-register?q=SAL-000001', undefined, 'manager')
    ).json();
    assert.equal(manager.total, 0);
    const issued = await f.c.documentNumbers.find().toArray();
    assert.equal(
      issued.filter((entry) => entry.number === 'EST-000042').length,
      1,
    );

    if (root && chrome) {
      const { chromium } = await import(
        join(root, 'node_modules/playwright-core/index.mjs')
      );
      const browser = await chromium.launch({ executablePath: chrome });
      t.after(() => browser.close());
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
      });
      page.setDefaultTimeout(8000);
      await page.route('**/*', (route) =>
        route
          .request()
          .url()
          .startsWith(f.origin + '/')
          ? route.continue()
          : route.abort(),
      );
      await page.addInitScript(() => {
        window.print = () => {
          document.documentElement.dataset.printTitle = document.title;
          window.dispatchEvent(new Event('afterprint'));
        };
      });
      await page.goto(f.origin + '/documents');
      await page.locator('input[name=email]').fill('owner@example.test');
      await page.locator('input[name=password]').fill(f.password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page
        .getByRole('heading', { name: 'Document register', exact: true })
        .waitFor();
      await page.getByLabel('Search documents').fill('SAL-000001');
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await page
        .getByRole('link', { name: 'SAL-000001', exact: true })
        .waitFor();
      for (const [route, filename] of files) {
        await page.goto(f.origin + '/' + route);
        await page
          .getByRole('button', { name: 'Print / Save PDF', exact: true })
          .click();
        await page.waitForFunction(
          (name: string) =>
            document.documentElement.dataset.printTitle === name,
          filename.slice(0, -4),
        );
        if (artifacts)
          await page.pdf({
            path: join(artifacts, filename),
            printBackground: true,
            preferCSSPageSize: true,
          });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const url = 'documents/' + receipts.at(-1)!.id;
      await page.goto(f.origin + '/' + url);
      await page
        .getByRole('button', { name: 'Print / Save PDF', exact: true })
        .click();
      await page.waitForFunction(
        (name: string) => document.documentElement.dataset.printTitle === name,
        files.get(url)!.slice(0, -4),
      );
    }
    const conflict = { ...historical, id: randomUUID() };
    const missing = { ...historical, id: randomUUID(), number: '' };
    const malformed = {
      ...historical,
      id: randomUUID(),
      number: 'old reference only',
    };
    await f.c.workspaceData.updateOne(
      { _id: 'studio' },
      {
        $push: { 'data.documents': { $each: [conflict, missing, malformed] } },
      },
    );
    const reviewed = await (await f.call('document-number-audit')).json();
    assert.ok(
      reviewed.conflicts.some(
        (row: { number: string }) => row.number === historical.number,
      ),
    );
    assert.deepEqual(
      reviewed.missing.map((row: { id: string }) => row.id),
      [missing.id],
    );
    assert.deepEqual(
      reviewed.malformed.map((row: { id: string }) => row.id),
      [malformed.id],
    );
    assert.deepEqual(reviewed.sequences, audit.sequences);
  },
);
