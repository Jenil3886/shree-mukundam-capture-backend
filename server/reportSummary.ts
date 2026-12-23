import type { economics } from './reporting.js';

type Report = ReturnType<typeof economics>;

function categoryTotals<T>(
  rows: T[],
  key: (row: T) => string,
  amount: (row: T) => number,
) {
  const groups = new Map<string, number>();
  for (const row of rows) {
    const name = key(row);
    groups.set(
      name,
      sum([groups.get(name) ?? 0, amount(row)], (value) => value),
    );
  }
  return Array.from(groups, ([name, total]) => ({ name, total }));
}

function sum<T>(rows: T[], pick: (row: T) => number) {
  return rows.reduce((v, r) => {
    const next = v + pick(r);
    if (!Number.isSafeInteger(next)) throw Error('Invalid financial total');
    return next;
  }, 0);
}
export function summarizeReport(
  data: Report,
  kind: string,
  start: string,
  end: string,
  yearly: boolean,
) {
  const within = (date: string) =>
    !!date && (!start || date >= start) && (!end || date <= end);
  const all = kind === 'Combined';
  const portfolio = data.projects.filter((p) => all || p.kind === kind);
  const ids = new Set(portfolio.map((p) => p.id));
  const included = (r: { project: string }) => all || ids.has(r.project);
  const closed = portfolio.filter((p) => within(p.date));
  const matched = new Set(closed.map((p) => p.id));
  const costs = data.costs.filter(included);
  const expenses = data.expenses.filter(included);
  const cash = data.cash.filter((c) => included(c) && within(c.date));
  const overhead = expenses.filter(
    (e) => e.project === 'overhead' && within(e.date),
  );
  const direct = expenses.filter((e) => matched.has(e.project));
  const earned = costs.filter((c) => matched.has(c.project));
  const rows = new Map<
    string,
    {
      period: string;
      revenue: number;
      vendor: number;
      team: number;
      overhead: number;
      collections: number;
      cash: number;
      profit: number;
      expenses: number;
    }
  >();
  function bucket(date: string) {
    const period = date.slice(0, yearly ? 4 : 7);
    const row = rows.get(period) ?? {
      period,
      revenue: 0,
      vendor: 0,
      team: 0,
      overhead: 0,
      collections: 0,
      cash: 0,
      profit: 0,
      expenses: 0,
    };
    rows.set(period, row);
    return row;
  }
  for (const p of closed) {
    const row = bucket(p.date);
    row.revenue += p.value ?? 0;
    row.vendor += p.vendor;
    row.team += p.incurred - p.vendor;
  }
  for (const e of overhead) bucket(e.date).overhead += e.total;
  for (const c of cash) {
    const row = bucket(c.date);
    row.cash += c.amount;
    if (c.type === 'Client') row.collections += c.amount;
  }
  const series = [...rows.values()].sort((a, b) =>
    a.period.localeCompare(b.period),
  );
  for (const r of series) {
    r.expenses = sum([r.vendor, r.team, r.overhead], (value) => value);
    r.profit = sum([r.revenue, -r.expenses], (value) => value);
  }
  const totals = {
    expenses: sum(series, (r) => r.expenses),
    revenue: sum(series, (r) => r.revenue),
    profit: sum(series, (r) => r.profit),
    collections: sum(series, (r) => r.collections),
    cash: sum(series, (r) => r.cash),
    team: sum(series, (r) => r.team),
    vendor: sum(series, (r) => r.vendor),
    overhead: sum(series, (r) => r.overhead),
  };
  const balances = {
    due: sum(portfolio, (p) => p.due),
    receivable: sum(portfolio, (p) => p.receivable),
    credit: sum(portfolio, (p) => p.credit),
    team: sum(costs, (c) => c.due),
    pending: sum(costs, (c) => c.pending),
    vendor: sum(expenses, (e) => e.due),
    clientAdvance: all
      ? sum(
          data.cash.filter(
            (c) => c.type === 'Client' && c.project === 'advance',
          ),
          (c) => c.amount,
        )
      : 0,
    teamAdvance: all
      ? 0 -
        sum(
          data.cash.filter((c) => c.type === 'Team' && c.project === 'advance'),
          (c) => c.amount,
        )
      : 0,
  };
  const unmatched = costs.filter((c) => c.project === 'unmatched');
  const review =
    portfolio.filter((p) => p.reasons.length).length +
    unmatched.length +
    expenses.filter(
      (e) =>
        e.project === 'unmatched' || (e.review && e.project === 'overhead'),
    ).length;
  return {
    series,
    revenue: (all ? ['Photography', 'Editing'] : [kind]).map((name) => {
      const projects = closed.filter((p) => p.kind === name);
      return {
        name,
        billed: sum(projects, (p) => p.billed),
        value: sum(projects, (p) => p.value ?? 0),
      };
    }),
    teamCategories: categoryTotals(
      earned,
      (c) => c.group,
      (c) => c.earned,
    ),
    vendorCategories: categoryTotals(
      direct,
      (e) => e.category,
      (e) => e.total,
    ),
    totals,
    balances,
    review,
    portfolio,
    closed,
    cash,
    earned,
    direct,
    overhead,
    unmatched,
    expenses,
  };
}
