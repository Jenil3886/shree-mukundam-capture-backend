import { z } from 'zod';
import type { report } from './billing.js';
import {
  splits,
  expensesPaid,
  toPaise,
  type StudioData,
} from './workspaceModel.js';
import { WorkspaceError } from './workspaceCommands.js';

const text = z.string().max(200).default('');
const query = z.strictObject({
  view: z.enum([
    'history',
    'options',
    'allocation',
    'job',
    'expenses',
    'legacy',
  ]),
  q: text,
  tab: text,
  who: text,
  key: text,
  mode: text,
  selected: text,
  from: z.union([z.iso.date(), z.literal('')]).default(''),
  to: z.union([z.iso.date(), z.literal('')]).default(''),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});
export function financialQuery(input: unknown) {
  const result = query.safeParse(input);
  if (!result.success)
    throw new WorkspaceError(400, 'Check the financial filters.');
  return result.data;
}
type Filters = z.infer<typeof query>;
type Ledger = ReturnType<typeof report>;
const windowed = <T>(rows: T[], page: number, size = 25) =>
  rows.slice((page - 1) * size, page * size);
function matches(f: Filters) {
  const term = f.q.trim().toLowerCase();
  return {
    inRange: (date: string) =>
      (!f.from || date >= f.from) && (!f.to || date <= f.to),
    search: (...values: unknown[]) =>
      values.join(' ').toLowerCase().includes(term),
  };
}
function projectSummary(p: Ledger['projects'][number]) {
  const {
    id,
    name,
    kind,
    client,
    reference,
    structured,
    cancelled,
    settled,
    agreed,
    billed,
    paid,
    invoice,
    number,
    receivable,
    unbilled,
    remaining,
    milestones,
  } = p;
  return {
    id,
    name,
    kind,
    client,
    reference,
    structured,
    cancelled,
    settled,
    agreed,
    billed,
    paid,
    invoice,
    number,
    receivable,
    unbilled,
    remaining,
    milestones,
  };
}
export function financialView(data: StudioData, l: Ledger, f: Filters) {
  const { tab, key, page } = f;
  const { inRange, search } = matches(f);
  const index = new Map(l.projects.map((p) => [p.id, p]));
  const names = new Map(data.clients.map((c) => [c.id, c.name]));
  const name = (id?: string) => (id && names.get(id)) || 'Unknown client';
  const chosen = f.who || index.get(key)?.client;
  const clients = (ids: Set<string | undefined>) =>
    Array.from(ids).flatMap((id) =>
      id && names.has(id) ? [{ id, name: name(id) }] : [],
    );
  const relevant = (id?: string) =>
    !!id &&
    index.has(id) &&
    (!chosen || index.get(id)?.client === chosen) &&
    (!key || key === id);
  if (f.view === 'job') {
    const p = index.get(key);
    if (!p || p.kind !== 'Editing')
      throw new WorkspaceError(404, 'Editing project not found.');
    return {
      clients: clients(new Set([p.client])),
      projects: l.projects
        .filter((x) => x.client === p.client)
        .map((x) => (x === p ? p : projectSummary(x))),
      documents: l.documents.filter((x) => x.project === key),
      payments: l.payments.filter((x) => x.client === p.client),
      events: l.events.filter(
        (x) =>
          x.client === p.client &&
          (x.project === key || x.splits?.some((s) => s.project === key)),
      ),
    };
  }
  if (f.view === 'allocation') {
    if (!f.who) throw new WorkspaceError(400, 'Select a client.');
    return {
      projects: l.projects
        .filter((p) => p.client === f.who)
        .map(projectSummary),
    };
  }
  const projects = l.projects.filter((p) => relevant(p.id));
  const full = l.payments.filter((r) => !chosen || r.client === chosen);
  const sum = (k: 'agreed' | 'paid' | 'billed' | 'receivable' | 'unbilled') =>
    projects.reduce((n, p) => n + (p[k] ?? 0), 0);
  const balances = tab === 'Project balances';
  const bills = tab === 'Outstanding invoices' || tab === 'Partial payments';
  const kind = tab === 'Photography' || tab === 'Editing' ? tab : '';
  const payments =
    balances || bills
      ? []
      : full
          .filter(
            (r) =>
              (!key || r.splits.some((s) => s.project === key)) &&
              (!f.mode || f.mode === r.mode) &&
              inRange(r.date) &&
              search(
                name(r.client),
                r.number,
                r.reference,
                r.note,
                ...r.splits.flatMap((s) => [
                  index.get(s.project)?.name,
                  index.get(s.project)?.reference,
                ]),
              ) &&
              (tab !== 'Unallocated advances' || r.available > 0) &&
              (!kind ||
                r.splits.some((s) => index.get(s.project)?.kind === kind)),
          )
          .reverse();
  const invoices = bills
    ? l.documents
        .filter(
          (b) =>
            relevant(b.project) &&
            inRange(b.date) &&
            search(
              name(b.client),
              b.number,
              index.get(b.project!)?.name,
              index.get(b.project!)?.reference,
            ) &&
            (b.status === 'Partially paid' ||
              (tab === 'Outstanding invoices' && b.status === 'Unpaid')),
        )
        .reverse()
    : [];
  const filtered = balances
    ? projects.filter((p) =>
        search(
          ...[p.name, name(p.client), p.reference, p.number].filter(Boolean),
        ),
      )
    : [];
  const visible = (r: Ledger['payments'][number]) =>
    key || kind
      ? r.splits.reduce(
          (v, s) =>
            v +
            ((!key || s.project === key) &&
            (!kind || index.get(s.project)?.kind === kind)
              ? s.paise
              : 0),
          0,
        )
      : tab === 'Unallocated advances'
        ? r.available
        : toPaise(r.amount);
  const items = windowed(payments, page, 15);
  const documents = windowed(invoices, page, 15);
  const references = new Set([
    ...items.flatMap((r) => r.splits.map((s) => s.project)),
    ...documents.map((d) => d.project),
    key,
  ]);
  const selected = balances ? windowed(filtered, page, 15) : projectsForPage();
  function projectsForPage() {
    return l.projects.filter((p) => references.has(p.id));
  }
  const reversals = full.filter(
    (r) => r.reverses && items.some((x) => x.id === r.reverses),
  );
  const rows = items.map((r) => {
    const left = new Map<string, (typeof r.splits)[number]>();
    for (const receipt of [r, ...reversals.filter((x) => x.reverses === r.id)])
      for (const split of receipt.splits) {
        const id = JSON.stringify([split.project, split.milestone ?? null]);
        left.set(id, {
          ...split,
          paise: (left.get(id)?.paise ?? 0) + split.paise,
        });
      }
    return {
      ...r,
      visiblePaise: visible(r),
      remainingSplits: [...left.values()].filter((s) => s.paise > 0),
    };
  });
  return {
    clients: clients(
      new Set([
        chosen,
        f.selected,
        ...items.map((r) => r.client),
        ...selected.map((p) => p.client),
        ...documents.map((d) => d.client),
      ]),
    ),
    projects: selected.map(projectSummary),
    payments: rows,
    documents,
    events: [],
    count: balances
      ? filtered.length
      : bills
        ? invoices.length
        : payments.length,
    totals: {
      agreed: sum('agreed'),
      paid: key ? sum('paid') : full.reduce((n, r) => n + toPaise(r.amount), 0),
      billed: sum('billed'),
      receivable: sum('receivable'),
      unbilled: sum('unbilled'),
      advances: full.reduce((n, r) => n + r.available, 0),
      visible: payments.reduce((n, r) => n + visible(r), 0),
    },
  };
}

export function expensePage(d: StudioData, f: Filters) {
  const { inRange, search } = matches(f);
  const list = d.expenses.filter((e) => inRange(e.date));
  const docs = new Map(d.documents.map((doc) => [doc.id, doc]));
  const rows = list.filter(
    (e) =>
      search(
        e.vendor,
        e.reference,
        e.category,
        ...e.transactions.flatMap((t) => {
          const v = t.voucherId && docs.get(t.voucherId);
          return v ? [v.number, v.projectReference] : [];
        }),
      ) &&
      (!f.tab ||
        f.tab === 'All Expenses' ||
        (f.tab === 'Vendor Payables' && expensesPaid(e) < e.total) ||
        (f.tab === 'Editing Expenses' && e.jobId) ||
        (f.tab === 'Booking Expenses' && e.bookingId) ||
        (f.tab === 'Studio Overhead' && !e.bookingId && !e.jobId)),
  );
  const expenses = windowed(rows, f.page);
  const bookingIds = new Set(expenses.map((e) => e.bookingId));
  const bookings = d.bookings
    .filter((b) => bookingIds.has(b.id))
    .map(({ id, clientId }) => ({ id, clientId }));
  const ids = new Set(bookings.map((b) => b.clientId));
  const clients = d.clients
    .filter((c) => ids.has(c.id))
    .map(({ id, name }) => ({ id, name }));
  const vouchers = new Set(
    expenses.flatMap((e) => e.transactions.map((t) => t.voucherId)),
  );
  const documents = d.documents
    .filter((v) => vouchers.has(v.id))
    .map(({ id, number }) => ({ id, number }));
  const totals = { direct: 0, overhead: 0, due: 0 };
  for (const e of list) {
    totals[e.bookingId || e.jobId ? 'direct' : 'overhead'] += toPaise(e.total);
    totals.due += toPaise(e.total) - toPaise(expensesPaid(e));
  }
  return {
    total: rows.length,
    data: { expenses, bookings, clients, documents, totals },
  };
}
export function legacyPage(d: StudioData, f: Filters) {
  const { inRange } = matches(f);
  const names = new Map(d.clients.map((c) => [c.id, c.name]));
  const paid = new Map<string, number>(),
    costs = new Map<string, number>();
  let cash = 0,
    overhead = 0,
    vendor = 0,
    completedValue = 0,
    direct = 0;
  for (const p of d.payments) {
    if (inRange(p.date)) cash += toPaise(p.amount);
    for (const s of splits(p))
      paid.set(s.project, (paid.get(s.project) ?? 0) + s.paise);
  }
  for (const e of d.expenses) {
    if (e.bookingId)
      costs.set(e.bookingId, (costs.get(e.bookingId) ?? 0) + toPaise(e.total));
    if (inRange(e.date)) {
      if (!e.bookingId && !e.jobId) overhead += toPaise(e.total);
      vendor += toPaise(e.total) - toPaise(expensesPaid(e));
    }
  }
  const items = d.bookings
    .filter(
      (b) => b.status !== 'Cancelled' && inRange(b.events[0]?.date || b.date),
    )
    .map((b) => {
      const cost = costs.get(b.id) ?? 0,
        received = paid.get(b.id) ?? 0,
        total = toPaise(b.total);
      if (b.status === 'Completed') {
        completedValue += total;
        direct += cost;
      }
      return {
        name: names.get(b.clientId) ?? '',
        id: b.id,
        status: b.status,
        total: b.total,
        received: received / 100,
        due: (total - received) / 100,
        cost: cost / 100,
        profit: (total - cost) / 100,
      };
    });
  return {
    items: windowed(items, f.page),
    total: items.length,
    cash: cash / 100,
    completedValue: completedValue / 100,
    direct: direct / 100,
    overhead: overhead / 100,
    vendor: vendor / 100,
  };
}

// Picker rows don't need ledger history, line items or computed balances.
export function projectOptions(
  data: StudioData,
  jobs: Pick<
    import('./editing.js').EditingJob,
    '_id' | 'clientId' | 'name' | 'ref' | 'bookingId'
  >[],
  f: Filters,
) {
  const numbers = new Map(data.documents.map((doc) => [doc.id, doc.number]));
  const names = new Map(data.clients.map((c) => [c.id, c.name]));
  const options = [
    ...data.bookings
      .filter((b) => !f.who || b.clientId === f.who)
      .map((b) => {
        const ref = numbers.get(b.orderId) || 'Booking';
        return {
          id: b.id,
          name: ref + ' · ' + (b.events[0]?.name || b.date),
          kind: 'Photography',
          description:
            (names.get(b.clientId) || 'Unknown client') + ' · ' + ref,
        };
      }),
    ...jobs
      .filter((j) => !j.bookingId && (!f.who || j.clientId === f.who))
      .map((j) => ({
        id: j._id,
        name: j.ref + ' · ' + j.name,
        kind: 'Editing',
        description: j.ref + ' · ' + j.name,
      })),
  ];
  const { search } = matches(f);
  const rows = options.filter((p) => search(p.name, p.description));
  return {
    items: windowed(rows, f.page),
    more: rows.length > f.page * 25,
    selected: options.find((p) => p.id === f.selected),
  };
}
