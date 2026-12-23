import { Router } from 'express';
import type { ClientSession, MongoClient } from 'mongodb';
import { z } from 'zod';
import { hasPermission } from './permissions.js';
import {
  blankWorkspace,
  WorkspaceError,
  phoneKey,
} from './workspaceCommands.js';
import {
  outstanding,
  quoteTotal,
  splits,
  toPaise,
  type StudioData,
} from './workspaceModel.js';
import { report } from './billing.js';
import { describe, jobsFor } from './editing.js';
import type { StudioCollections } from './database.js';

const identifier = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-zA-Z0-9_-]+$/);
const search = z
  .string()
  .max(300)
  .refine((value) => !value.includes('\0'))
  .default('');
const directory = z.strictObject({
  q: search,
  after: identifier.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(25),
});
const page = z.coerce.number().int().min(1).max(100000).default(1);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .or(z.literal(''))
  .default('');
const profile = z.strictObject({
  credits: z.literal('1').optional(),
  jobs: page,
  projectPage: z.coerce.number().int().min(1).max(100000).optional(),
  bookings: page,
  estimates: page,
  payments: page,
  invoices: page,
  events: page,
  q: search,
  project: identifier.or(z.literal('')).default(''),
  mode: z.string().max(80).default(''),
  from: date,
  to: date,
  exportPage: z.coerce.number().int().min(1).max(100000).optional(),
});
const size = 25;
function section<T>(items: T[], n: number) {
  return items.slice((n - 1) * size, n * size);
}
const filter = (input: string, cond: object) => ({
  $filter: { input: { $ifNull: [input, []] }, as: 'row', cond },
});
const belongs = (id: string) => ({ $eq: ['$$row.clientId', id] });
const paymentFields = {
  'payments.bookingId': 1,
  'payments.amount': 1,
  'payments.splits.project': 1,
  'payments.splits.paise': 1,
};

export function summarizeClients(
  data: Pick<StudioData, 'clients' | 'bookings' | 'payments'>,
) {
  const paid = new Map<string, number>();
  for (const payment of data.payments)
    for (const split of splits(payment))
      paid.set(split.project, (paid.get(split.project) ?? 0) + split.paise);
  const rows = data.clients.map(({ id, name, phone, address }) => ({
    id,
    name,
    phone,
    address,
    bookingCount: 0,
    receivedPaise: 0,
    outstandingPaise: 0,
  }));
  const indexed = new Map(rows.map((row) => [row.id, row]));
  for (const b of data.bookings) {
    const row = indexed.get(b.clientId);
    if (!row) continue;
    const received = paid.get(b.id) ?? 0;
    row.bookingCount++;
    row.receivedPaise += received;
    if (b.status !== 'Cancelled')
      row.outstandingPaise += toPaise(b.total) - received;
  }
  return rows;
}

export function clientRoutes(c: StudioCollections, client: MongoClient) {
  const router = Router();
  router.use((_req, res, next) => {
    const role = res.locals.workspaceActor.role;
    if (
      !hasPermission(role, 'clients.read') ||
      (_req.path !== '/options' &&
        !['bookings.read', 'finance.read'].every((p) => hasPermission(role, p)))
    )
      throw new WorkspaceError(403, 'Client access required.');
    res.set('Cache-Control', 'no-store');
    next();
  });
  // Preserve the estimate builder's duplicate check without downloading contacts
  // or placing a new client's phone number in the query string.
  router.post('/options', async (req, res) => {
    const input = z
      .strictObject({
        phone: z.string().max(300),
        draftId: identifier.optional(),
      })
      .safeParse(req.body);
    if (!input.success)
      throw new WorkspaceError(400, 'Check the client details.');
    const phone = phoneKey(input.data.phone);
    const native = c.pilotReaders;
    const clients = native
      ? await native.transaction(async (session) => {
          await native.requireCaughtUp(session);
          return native.clientPhones(session);
        })
      : ((
          await c.workspaceData.findOne(
            { _id: 'studio' },
            { projection: { 'data.clients.id': 1, 'data.clients.phone': 1 } },
          )
        )?.data.clients ?? []);
    const selected = clients.find((x) => x.id === input.data.draftId);
    res.json({
      selected: selected?.id,
      duplicate:
        !selected &&
        !!phone &&
        clients.some((x) => phoneKey(x.phone) === phone),
    });
  });
  router.get(['/', '/options'], async (req, res) => {
    const picker = req.path === '/options';
    const input = directory
      .extend({ selected: identifier.optional() })
      .safeParse(req.query);
    if (!input.success)
      throw new WorkspaceError(400, 'Check the directory filters.');
    const { q, after, limit, selected } = input.data;
    const matches = q
      ? filter('$data.clients', {
          $regexMatch: {
            input: {
              $concat: [
                '$$row.name',
                ...(picker ? [' ', { $ifNull: ['$$row.couple', ''] }] : []),
                ' ',
                { $ifNull: ['$$row.phone', ''] },
                ' ',
                { $ifNull: ['$$row.address', ''] },
              ],
            },
            regex: { $literal: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') },
            options: 'i',
          },
        })
      : '$data.clients';
    const native = c.pilotReaders;
    const load = async (session?: ClientSession) => {
      if (native && session) await native.requireCaughtUp(session);
      const page =
        native && session
          ? await native.selectClients({ q, after, limit, picker }, session)
          : undefined;
      const chosen =
        native && session && picker && selected
          ? await native.client(selected, session)
          : undefined;
      const row = await c.workspaceData
        .aggregate<
          Pick<StudioData, 'clients' | 'bookings' | 'payments'> & {
            revision: number;
            more: boolean;
            offset: number;
            chosen?: StudioData['clients'];
          }
        >(
          [
            { $match: { _id: 'studio' } },
            {
              $project: {
                revision: 1,
                ...(picker
                  ? {
                      chosen: page
                        ? { $literal: chosen ? [chosen] : [] }
                        : selected
                          ? filter('$data.clients', {
                              $eq: ['$$row.id', selected],
                            })
                          : { $literal: [] },
                    }
                  : {
                      'data.bookings.id': 1,
                      'data.bookings.clientId': 1,
                      'data.bookings.total': 1,
                      'data.bookings.status': 1,
                      'data.payments.bookingId': 1,
                      'data.payments.amount': 1,
                      'data.payments.splits.project': 1,
                      'data.payments.splits.paise': 1,
                    }),
                clients: page
                  ? { $literal: page.clients }
                  : {
                      $sortArray: {
                        input: matches,
                        sortBy: { name: 1, id: 1 },
                      },
                    },
              },
            },
            {
              $set: {
                offset: page
                  ? { $literal: 0 }
                  : after
                    ? { $add: [{ $indexOfArray: ['$clients.id', after] }, 1] }
                    : { $literal: 0 },
              },
            },
            {
              $set: {
                more: page
                  ? { $literal: page.more }
                  : {
                      $gt: [
                        { $size: '$clients' },
                        { $add: ['$offset', limit] },
                      ],
                    },
                clients: { $slice: ['$clients', '$offset', limit] },
              },
            },
            ...(picker
              ? [
                  {
                    $project: {
                      _id: 0,
                      offset: 1,
                      more: 1,
                      'clients.id': 1,
                      'clients.name': 1,
                      'clients.phone': 1,
                      'clients.couple': 1,
                      'clients.address': 1,
                      'chosen.id': 1,
                      'chosen.name': 1,
                      'chosen.phone': 1,
                      'chosen.couple': 1,
                      'chosen.address': 1,
                    },
                  },
                ]
              : [
                  {
                    $set: {
                      bookings: filter('$data.bookings', {
                        $in: ['$$row.clientId', '$clients.id'],
                      }),
                    },
                  },
                  {
                    $project: {
                      _id: 0,
                      revision: 1,
                      more: 1,
                      offset: 1,
                      'clients.id': 1,
                      'clients.name': 1,
                      'clients.phone': 1,
                      'clients.address': 1,
                      bookings: 1,
                      payments: filter('$data.payments', {
                        $or: [
                          { $in: ['$$row.bookingId', '$bookings.id'] },
                          {
                            $gt: [
                              {
                                $size: {
                                  $setIntersection: [
                                    { $ifNull: ['$$row.splits.project', []] },
                                    '$bookings.id',
                                  ],
                                },
                              },
                              0,
                            ],
                          },
                        ],
                      }),
                    },
                  },
                ]),
          ],
          { session },
        )
        .next();
      return native && session && page && row
        ? {
            ...row,
            offset: after ? 1 : 0,
            revision: await native.authoritativeRevision(session, row.revision),
          }
        : row;
    };
    const row = native ? await native.transaction(load) : await load();
    if (after && !row?.offset)
      throw new WorkspaceError(
        409,
        'Directory changed. Return to the first page.',
      );
    if (picker) {
      const items = row?.clients ?? [];
      res.json({
        items,
        selected: row?.chosen?.[0],
        next: row?.more ? items.at(-1)?.id : null,
      });
      return;
    }
    const items = row ? summarizeClients(row) : [];
    res.json({
      revision: row?.revision ?? 0,
      items,
      next: row?.more ? items.at(-1)?.id : null,
    });
  });

  router.get('/:id', async (req, res) => {
    const role = res.locals.workspaceActor.role;
    if (
      !['estimates.read', 'delivery.read', 'documents.read'].every((p) =>
        hasPermission(role, p),
      )
    )
      throw new WorkspaceError(403, 'Client profile access required.');
    const input = profile.safeParse(req.query);
    const id = req.params.id;
    if (!input.success || !identifier.safeParse(id).success)
      throw new WorkspaceError(400, 'Check the client and history filters.');
    const query = input.data;
    const result = await client.withSession((session) =>
      session.withTransaction(
        async () => {
          const native = c.pilotReaders;
          if (native) await native.requireCaughtUp(session);
          const entry = native ? await native.client(id, session) : undefined;
          if (native && !entry)
            throw new WorkspaceError(404, 'Client not found.');
          const row = await c.workspaceData
            .aggregate<StudioData & { revision: number }>(
              [
                {
                  $match: {
                    _id: 'studio',
                    ...(!native && { 'data.clients.id': id }),
                  },
                },
                {
                  $project: {
                    revision: 1,
                    clients: native
                      ? { $literal: [entry] }
                      : filter('$data.clients', { $eq: ['$$row.id', id] }),
                    bookings: filter('$data.bookings', belongs(id)),
                    quotes: filter('$data.quotes', belongs(id)),
                    finance: filter('$data.finance', {
                      $eq: ['$$row.client', id],
                    }),
                    payments: '$data.payments',
                    documents: '$data.documents',
                  },
                },
                {
                  $set: {
                    // The estimate row uses the latest price. Editing may still
                    // reference the accepted version when it is older.
                    quotes: {
                      $map: {
                        input: '$quotes',
                        as: 'quote',
                        in: {
                          id: '$$quote.id',
                          accepted: '$$quote.accepted',
                          versions: {
                            $filter: {
                              input: '$$quote.versions',
                              as: 'version',
                              cond: {
                                $in: [
                                  '$$version.number',
                                  [
                                    '$$quote.accepted',
                                    {
                                      $arrayElemAt: [
                                        '$$quote.versions.number',
                                        -1,
                                      ],
                                    },
                                  ],
                                ],
                              },
                            },
                          },
                        },
                      },
                    },
                    payments: filter('$payments', {
                      $eq: [
                        {
                          $ifNull: [
                            '$$row.clientId',
                            {
                              $cond: [
                                { $in: ['$$row.bookingId', '$bookings.id'] },
                                id,
                                null,
                              ],
                            },
                          ],
                        },
                        id,
                      ],
                    }),
                  },
                },
                {
                  $set: {
                    documents: filter('$documents', {
                      $or: [
                        { $in: ['$$row.id', '$bookings.orderId'] },
                        { $in: ['$$row.id', '$payments.receiptId'] },
                        {
                          $and: [
                            { $eq: ['$$row.kind', 'Final Bill'] },
                            { $eq: ['$$row.client.id', id] },
                          ],
                        },
                      ],
                    }),
                  },
                },
                {
                  $project: {
                    _id: 0,
                    revision: 1,
                    'clients.id': 1,
                    'clients.name': 1,
                    'clients.phone': 1,
                    'clients.address': 1,
                    'clients.couple': 1,
                    'bookings.id': 1,
                    'bookings.clientId': 1,
                    'bookings.date': 1,
                    'bookings.status': 1,
                    'bookings.orderId': 1,
                    'bookings.estimateId': 1,
                    'bookings.total': 1,
                    'bookings.version': 1,
                    'bookings.acceptedOn': 1,
                    'bookings.events.name': 1,
                    'bookings.events.date': 1,
                    'bookings.deliverables.id': 1,
                    'bookings.deliverables.name': 1,
                    'bookings.deliverables.stage': 1,
                    'bookings.deliverables.due': 1,
                    'bookings.milestones.id': 1,
                    'bookings.milestones.label': 1,
                    'bookings.milestones.amount': 1,
                    'bookings.milestones.due': 1,
                    'bookings.milestones.rule': 1,
                    'quotes.id': 1,
                    'quotes.accepted': 1,
                    'quotes.versions.number': 1,
                    'quotes.versions.price': 1,
                    'quotes.versions.extras': 1,
                    'quotes.versions.discount': 1,
                    'quotes.versions.deliverableSelections.id': 1,
                    'quotes.versions.deliverableSelections.kind': 1,
                    'quotes.versions.deliverableSelections.quantity': 1,
                    'quotes.versions.deliverableSelections.photoCount': 1,
                    ...paymentFields,
                    'payments.id': 1,
                    'payments.clientId': 1,
                    'payments.reference': 1,
                    'payments.receiptId': 1,
                    'payments.kind': 1,
                    'payments.reverses': 1,
                    'payments.milestoneId': 1,
                    'payments.splits.milestone': 1,
                    'payments.reservedFor': 1,
                    'payments.mode': 1,
                    'payments.note': 1,
                    'payments.date': 1,
                    'finance.type': 1,
                    'finance.actor': 1,
                    'finance.at': 1,
                    'finance.reason': 1,
                    'finance.client': 1,
                    'finance.doc': 1,
                    'finance.project': 1,
                    'finance.lines.rate': 1,
                    'finance.lines.units': 1,
                    'finance.splits.project': 1,
                    'finance.paise': 1,
                    'documents.id': 1,
                    'documents.kind': 1,
                    'documents.number': 1,
                    'documents.client.id': 1,
                    'documents.bookingId': 1,
                    'documents.jobId': 1,
                    'documents.date': 1,
                    'documents.total': 1,
                  },
                },
              ],
              { session },
            )
            .next();
          if (!row?.clients.length)
            throw new WorkspaceError(404, 'Client not found.');
          if (native)
            row.revision = await native.authoritativeRevision(
              session,
              row.revision,
            );
          const data = { ...blankWorkspace(), ...row };
          const stored = await c.editingJobs
            .find(
              { clientId: id },
              {
                session,
                projection: {
                  ref: 1,
                  clientId: 1,
                  bookingId: 1,
                  name: 1,
                  amount: 1,
                  state: 1,
                  created: 1,
                  'outputs.name': 1,
                  'outputs.id': 1,
                  'outputs.quantity': 1,
                  'outputs.unit': 1,
                  'outputs.files.kind': 1,
                  'outputs.batches.stage': 1,
                  'outputs.batches.quantity': 1,
                  'outputs.legacy.stage': 1,
                },
              },
            )
            .toArray();
          const ledger = report(
            data,
            stored.map((j) => ({ ...j, history: [] })),
          );
          if (query.credits)
            return {
              payments: ledger.payments
                .filter((p) => p.client === id && p.available > 0)
                .map(({ id, client, number, available }) => ({
                  id,
                  client,
                  number,
                  available,
                })),
            };
          const account = clientAccount(ledger, query, id, row.clients[0].name);
          if (query.exportPage)
            return {
              revision: row.revision,
              items: account.payments.map(
                ({ date, kind, number, mode, visiblePaise }) => ({
                  date,
                  kind,
                  number,
                  mode,
                  visiblePaise,
                }),
              ),
              total: account.counts.payments,
            };
          if (query.projectPage)
            return {
              revision: row.revision,
              items: account.projects,
              total: account.counts.projects,
            };
          const jobs = jobsFor(data, stored).sort(
            (a, b) =>
              b.created.localeCompare(a.created) || a._id.localeCompare(b._id),
          );
          const recent = section(jobs, query.jobs);
          const tasks = recent.length
            ? await c.workAssignments
                .find(
                  {
                    'scope.kind': 'editing',
                    'scope.projectId': { $in: recent.map((j) => j._id) },
                  },
                  {
                    session,
                    projection: {
                      'scope.kind': 1,
                      'scope.projectId': 1,
                      'scope.eventId': 1,
                      status: 1,
                      'editing.quantity': 1,
                      'editing.accepted': 1,
                      'editing.batch': 1,
                    },
                  },
                )
                .toArray()
            : [];
          const { name, phone, couple, address } = row.clients[0];
          return {
            client: { id, name, phone, couple, address },
            account,
            revision: row.revision,
            jobs: {
              total: jobs.length,
              items: recent.map((j) => ({
                id: j._id,
                ref: j.ref,
                name: j.name,
                scope: j.outputs.map((o) => o.name),
                stage: describe(j, data, tasks).stage,
              })),
            },
            counts: {
              bookings: row.bookings.length,
              estimates: row.quotes.length,
            },
            bookings: section(row.bookings, query.bookings).map((b) => ({
              id: b.id,
              status: b.status,
              name: b.events[0]?.name,
              dates: b.events.map((e) => e.date),
              balancePaise: toPaise(outstanding(data, b)),
            })),
            estimates: section(row.quotes, query.estimates).map((q) => ({
              id: q.id,
              accepted: !!q.accepted,
              totalPaise: toPaise(quoteTotal(q.versions.at(-1)!)),
            })),
          };
        },
        { readConcern: { level: 'snapshot' } },
      ),
    );
    res.json(result);
  });
  return router;
}

// Keep the same report and settlement rules as Payments. Page only after
// calculating whole-account totals and accounting for off-page reversals.
function clientAccount(
  l: ReturnType<typeof report>,
  q: z.infer<typeof profile>,
  id: string,
  name: string,
) {
  const byId = new Map(l.projects.map((p) => [p.id, p]));
  const valid = (key?: string) =>
    key && byId.has(key) && (!q.project || key === q.project);
  const match = (date: string) =>
    (!q.from || date >= q.from) && (!q.to || date <= q.to);
  const contains = (parts: unknown[]) =>
    parts.join(' ').toLowerCase().includes(q.q.toLowerCase().trim());
  const receipts = l.payments.filter((r) => r.client === id);
  const payments = receipts
    .filter(
      (r) =>
        (!q.project || r.splits.some((s) => valid(s.project))) &&
        (!q.mode || q.mode === r.mode) &&
        match(r.date) &&
        contains([
          name,
          r.number,
          r.reference,
          r.note,
          ...r.splits.flatMap((s) => [
            byId.get(s.project)?.name,
            byId.get(s.project)?.reference,
          ]),
        ]),
    )
    .reverse();
  const documents = l.documents
    .filter(
      (b) =>
        valid(b.project) &&
        match(b.date) &&
        contains([
          name,
          b.number,
          byId.get(b.project!)?.name,
          byId.get(b.project!)?.reference,
        ]),
    )
    .reverse();
  const events = l.events
    .filter(
      (e) =>
        !q.project ||
        valid(e.project) ||
        e.splits?.some((s) => valid(s.project)),
    )
    .reverse();
  const selected = l.projects.filter((p) => valid(p.id));
  const total = (
    key: 'agreed' | 'billed' | 'paid' | 'receivable' | 'unbilled',
  ) => selected.reduce((n, p) => n + (p[key] ?? 0), 0);
  const visible = (r: (typeof receipts)[number]) =>
    q.project
      ? r.splits.reduce((n, s) => n + (valid(s.project) ? s.paise : 0), 0)
      : toPaise(r.amount);
  return {
    totals: {
      agreed: total('agreed'),
      billed: total('billed'),
      paid: q.project
        ? total('paid')
        : receipts.reduce((n, r) => n + toPaise(r.amount), 0),
      receivable: total('receivable'),
      unbilled: total('unbilled'),
      advances: receipts.reduce((n, r) => n + r.available, 0),
      visible: payments.reduce((n, r) => n + visible(r), 0),
    },
    counts: {
      projects: l.projects.length,
      payments: payments.length,
      invoices: documents.length,
      events: events.length,
    },
    projects: section(l.projects, q.projectPage ?? 1).map((p) => ({
      id: p.id,
      client: id,
      name: p.name,
      kind: p.kind,
      reference: p.reference,
      number: p.number,
      invoice: p.invoice,
      agreed: p.agreed,
      billed: p.billed,
      paid: p.paid,
      unbilled: p.unbilled,
      receivable: p.receivable,
      remaining: p.remaining,
      cancelled: p.cancelled,
      settled: p.settled,
      milestones: p.milestones?.map(({ id, label, due, remaining }) => ({
        id,
        label,
        due,
        remaining,
      })),
    })),
    payments: section(payments, q.exportPage ?? q.payments).map((r) => {
      const balances = new Map<
        string,
        { project: string; milestone?: string; paise: number }
      >();
      for (const item of [r, ...receipts.filter((t) => t.reverses === r.id)])
        for (const { project, milestone, paise } of item.splits) {
          if (!byId.has(project)) continue;
          const key = JSON.stringify([project, milestone]);
          balances.set(key, {
            project,
            milestone,
            paise: (balances.get(key)?.paise ?? 0) + paise,
          });
        }
      return {
        id: r.id,
        client: id,
        number: r.number,
        receiptId: r.receiptId,
        date: r.date,
        mode: r.mode,
        note: r.note,
        reference: r.reference,
        amount: r.amount,
        kind: r.kind,
        left: r.left,
        available: r.available,
        visiblePaise: visible(r),
        remainingSplits: [...balances.values()].filter((s) => s.paise > 0),
        splits: r.splits
          .filter((s) => byId.has(s.project))
          .map(({ project, paise }) => ({ project, paise })),
      };
    }),
    documents: section(documents, q.invoices).map(
      ({ id, number, date, total, project, status }) => ({
        id,
        number,
        date,
        total,
        project,
        status,
        client: byId.get(project!)!.client,
      }),
    ),
    events: section(events, q.events).map((e) => ({
      client: id,
      type: e.type,
      actor: e.actor,
      at: e.at,
      reason: e.reason,
      paise: e.paise,
      doc: e.type === 'statement' ? e.doc : undefined,
    })),
  };
}
