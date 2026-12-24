import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeReport } from '../server/reportSummary.js';
test('Payment timing, close dates, overhead and unapplied advances stay independent', () => {
  const p = {
    id: 'b',
    name: 'Example project',
    client: 'Example client',
    original: 100000,
    cancelled: false,
    billed: 20000,
    invoice: 'Example',
    invoiceDate: '2026-02-01',
    paid: 40000,
    extra: 0,
    discount: 0,
    committed: 27000,
    projected: 73000,
    profit: 73000,
    teamDue: 0,
    cash: 28000,
    kind: 'Photography',
    date: '2026-02-01',
    value: 100000,
    vendor: 7000,
    incurred: 27000,
    due: 60000,
    credit: 0,
    receivable: 20000,
    reasons: [],
  };
  const data = {
    projects: [
      p,
      { ...p, id: 'j', kind: 'Editing', date: '2026-03-01', value: 20000 },
      { ...p, id: 'open', date: '' },
    ],
    expenses: [
      {
        project: 'overhead',
        date: '2026-02-13',
        total: 5000,
        due: 0,
        category: 'Rent',
        vendor: 'Example',
        review: false,
      },
    ],
    costs: [],
    cash: [
      ['2026-01-05', 'b', 'Client', 40000],
      ['2026-02-10', 'b', 'Team', -12000],
      ['2026-02-13', 'overhead', 'Vendor', -5000],
      ['2026-02-14', 'advance', 'Client', 7000],
      ['2026-03-01', 'advance', 'Client', -2000],
    ] as [string, string, string, number][],
  };
  const report = {
    ...data,
    cash: data.cash.map(([date, project, type, amount]) => ({
      date,
      project,
      type,
      amount,
      label: type,
    })),
  };
  const month = summarizeReport(
    report,
    'Combined',
    '2026-02-01',
    '2026-02-28',
    false,
  );
  assert.deepEqual(month.totals, {
    revenue: 100000,
    profit: 68000,
    collections: 7000,
    cash: -10000,
    team: 20000,
    vendor: 7000,
    overhead: 5000,
    expenses: 32000,
  });
  const year = summarizeReport(report, 'Combined', '', '', true);
  assert.equal(year.series.length, 1);
  assert.equal(year.totals.profit, 61000);
  assert.equal(year.totals.cash, 28000);
  assert.equal(year.balances.clientAdvance, 5000);
  assert.equal(
    summarizeReport(report, 'Photography', '', '', false).totals.profit,
    73000,
  );
  assert.equal(
    summarizeReport(report, 'Editing', '', '', false).totals.profit,
    -7000,
  );
});
