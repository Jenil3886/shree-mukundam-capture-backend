import { structuredEnabled } from './structuredEstimateRoutes.js';
import { activeStates } from './quotationService.js';
import { outstanding, splits, quoteTotal, toPaise } from './workspaceModel.js';
import { Router } from 'express';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { hasPermission } from './permissions.js';
import type { StudioData } from './workspaceModel.js';
import { WorkspaceError } from './workspaceCommands.js';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const page = z.coerce.number().int().min(1).max(100000).default(1);
const list = z.strictObject({
  page,
  q: z.string().trim().max(300).default(''),
  filter: z.string().max(50).default(''),
});
const size = 25;
function slice<T>(items: T[], n: number) {
  return items.slice((n - 1) * size, n * size);
}
function includes(q: string, ...values: unknown[]) {
  return values.join(' ').toLowerCase().includes(q.toLowerCase());
}
function fields(prefix: string, names: string) {
  return Object.fromEntries(names.split(' ').map((k) => [prefix + '.' + k, 1]));
}
function requireRead(
  role: Parameters<typeof hasPermission>[0],
  ...modules: string[]
) {
  if (!modules.every((m) => hasPermission(role, m + '.read')))
    throw new WorkspaceError(403, 'Access denied.');
}
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new WorkspaceError(400, 'Invalid filters or record identifier.');
  return result.data;
}
function matching(path: string, key: string, value?: string) {
  return value
    ? {
        $filter: {
          input: { $ifNull: ['$data.' + path, []] },
          as: 'item',
          cond: { $eq: ['$$item.' + key, value] },
        },
      }
    : { $literal: [] };
}
export function salesRoutes(c: StudioCollections) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.get('/enquiries', async (req, res) => {
    requireRead(
      res.locals.workspaceActor.role,
      'clients',
      'enquiries',
      'estimates',
    );
    const { q, filter, lead, page, status, followup } = parse(
      list.extend({
        lead: id.optional(),
        status: z
          .enum(['New', 'Follow-up Due', 'Quoted', 'Converted'])
          .optional(),
        followup: z.iso.date().optional(),
      }),
      req.query,
    );
    const native = c.pilotReaders;
    const nativePage = native && !q && !status ? page : undefined;
    const w = native
      ? await native.transaction(async (session) => {
          await native.requireCaughtUp(session);
          const inputs = await native.enquiryInputs(
            { lead, source: filter, followup, page: nativePage },
            session,
          );
          const accounts = await c.workspaceData.findOne(
            { _id: 'studio' },
            {
              session,
              projection: {
                revision: 1,
                'data.quotes.id': 1,
                'data.quotes.bookingId': 1,
              },
            },
          );
          const linked = new Set(inputs.leads.map((l) => l.estimateId));
          return {
            ...inputs,
            revision: await native.authoritativeRevision(
              session,
              accounts?.revision ?? 0,
            ),
            quotes: accounts?.data.quotes.filter((q) => linked.has(q.id)) ?? [],
          };
        })
      : await c.workspaceData
          .aggregate<{
            revision: number;
            clients: StudioData['clients'];
            quotes: StudioData['quotes'];
            leads: StudioData['leads'];
          }>([
            { $match: { _id: 'studio' } },
            {
              $project: {
                revision: 1,
                leads:
                  lead || filter
                    ? {
                        $filter: {
                          input: '$data.leads',
                          as: 'l',
                          cond: lead
                            ? { $eq: ['$$l.id', lead] }
                            : { $eq: ['$$l.source', { $literal: filter }] },
                        },
                      }
                    : '$data.leads',
                ...fields('data.clients', 'id name phone'),
                ...fields('data.quotes', 'id bookingId'),
              },
            },
            {
              $project: {
                revision: 1,
                ...fields(
                  'leads',
                  'id clientId source request followup followupNote estimateId',
                ),
                clients: {
                  $filter: {
                    input: '$data.clients',
                    as: 'c',
                    cond: { $in: ['$$c.id', '$leads.clientId'] },
                  },
                },
                quotes: {
                  $filter: {
                    input: '$data.quotes',
                    as: 'q',
                    cond: { $in: ['$$q.id', '$leads.estimateId'] },
                  },
                },
              },
            },
          ])
          .next();
    const clients = new Map(w?.clients.map((c) => [c.id, c]));
    const linked = new Map(w?.quotes.map((x) => [x.id, x]));
    const today = new Date().toLocaleDateString('en-CA', {
      timeZone: 'Asia/Kolkata',
    });
    const rows = (w?.leads ?? []).reverse().filter((l) => {
      const client = clients.get(l.clientId);
      const quote = linked.get(l.estimateId ?? '');
      const state = quote?.bookingId
        ? 'Converted'
        : quote
          ? 'Quoted'
          : l.followup && l.followup <= today
            ? 'Follow-up Due'
            : 'New';
      return (
        lead ||
        ((!status || status === state) &&
          (!followup || l.followup === followup) &&
          includes(q, client?.name, client?.phone, l.source, l.request))
      );
    });
    const leads = nativePage ? rows : slice(rows, page),
      ids = new Set(leads.map((l) => l.clientId)),
      quotes = new Set(leads.map((l) => l.estimateId));
    res.json({
      revision: w?.revision ?? 0,
      total: w && 'total' in w ? (w.total ?? rows.length) : rows.length,
      data: {
        leads,
        clients: w?.clients.filter((c) => ids.has(c.id)) ?? [],
        quotes: w?.quotes.filter((q) => quotes.has(q.id)) ?? [],
      },
    });
  });
  router.get('/estimates', async (req, res) => {
    requireRead(
      res.locals.workspaceActor.role,
      'clients',
      'estimates',
      'bookings',
      'finance',
      'documents',
    );
    const { q, filter, page } = parse(
      list.extend({ filter: z.enum(['Drafts', 'Accepted']).optional() }),
      req.query,
    );
    const [w] = await c.workspaceData
      .aggregate<{ revision: number; data: StudioData }>([
        { $match: { _id: 'studio' } },
        {
          $project: {
            revision: 1,
            ...fields('data.clients', 'id name'),
            ...fields('data.documents', 'estimateId kind number'),
            ...fields(
              'data.quotes',
              'id format number clientId accepted bookingId',
            ),
            ...fields(
              'data.quotes.structuredSummary',
              'title clientName date totalPaise',
            ),
            ...fields(
              'data.quotes.versions',
              'number date price extras discount events.name',
            ),
          },
        },
      ])
      .toArray();
    const quotes = w?.data.quotes ?? [];
    const states = await activeStates(
      c,
      () => new Date(),
      quotes.filter((x) => x.format === 'structured').map((x) => x.id),
    );
    const clients = new Map(w?.data.clients.map((x) => [x.id, x.name]));
    const numbers = new Map(
      w?.data.documents
        .filter((d) => d.kind === 'Estimate / Quotation')
        .reverse()
        .map((d) => [d.estimateId, d.number]),
    );
    const rows = quotes.reverse().flatMap((x) => {
      const summary =
        x.format === 'structured' ? x.structuredSummary : undefined;
      const v =
        x.versions.find((v) => v.number === x.accepted) ?? x.versions.at(-1);
      if (!v && !summary) return [];
      const state = states.get(x.id);
      if (
        (filter === 'Accepted' &&
          !(summary ? state === 'accepted' : x.accepted)) ||
        (filter === 'Drafts' && (summary ? state : x.accepted))
      )
        return [];
      const name =
        summary?.clientName ?? clients.get(x.clientId) ?? 'Client unavailable';
      const number = x.number ?? numbers.get(x.id) ?? 'DRAFT ESTIMATE';
      const status = summary
        ? (state ?? 'Draft')
        : x.bookingId
          ? 'Booked'
          : x.accepted
            ? 'Accepted'
            : 'Draft';
      if (
        !includes(
          q,
          number,
          name,
          ...(summary
            ? [summary.title]
            : [status, ...v!.events.map((e) => e.name)]),
        )
      )
        return [];
      return [
        {
          id: x.id,
          structured: !!summary,
          number,
          name,
          status,
          bookingId: summary ? x.bookingId : undefined,
          date: summary?.date ?? v!.date,
          totalPaise: summary?.totalPaise ?? toPaise(quoteTotal(v!)),
        },
      ];
    });
    res.json({
      revision: w?.revision ?? 0,
      total: rows.length,
      data: {
        estimateRows: slice(rows, page),
        structuredEnabled: structuredEnabled(),
      },
    });
  });
  router.get('/estimate', async (req, res) => {
    requireRead(
      res.locals.workspaceActor.role,
      'clients',
      'enquiries',
      'estimates',
      'documents',
      'finance',
      'bookings',
    );
    const input = parse(
      z.strictObject({
        id: id.optional(),
        client: id.optional(),
        lead: id.optional(),
        package: id.optional(),
        version: z.coerce.number().int().positive().optional(),
        edit: z.literal('1').optional(),
        structured: z.literal('1').optional(),
      }),
      req.query,
    );
    const [row] = await c.workspaceData
      .aggregate<StudioData & { revision: number }>([
        { $match: { _id: 'studio' } },
        {
          $project: {
            revision: 1,
            quotes: matching('quotes', 'id', input.id),
            leads: input.id
              ? matching('leads', 'estimateId', input.id)
              : matching('leads', 'id', input.lead),
            documents: matching('documents', 'estimateId', input.id),
            ...fields('data.clients', 'id name phone couple address'),
            settings: input.structured
              ? { $literal: {} }
              : {
                  name: '$data.settings.name',
                  email: '$data.settings.email',
                  contacts: '$data.settings.contacts',
                  address: '$data.settings.address',
                  terms: '$data.settings.terms',
                  quotationValidityDays: '$data.settings.quotationValidityDays',
                  packages: matching('settings.packages', 'id', input.package),
                },
          },
        },
        {
          $project: {
            revision: 1,
            clients: {
              $filter: {
                input: '$data.clients',
                as: 'c',
                cond: {
                  $in: [
                    '$$c.id',
                    {
                      $concatArrays: [
                        '$quotes.clientId',
                        '$leads.clientId',
                        [input.client ?? ''],
                      ],
                    },
                  ],
                },
              },
            },
            ...fields(
              'leads',
              'id clientId estimateId request city shoot.category shoot.city shoot.date',
            ),
            ...fields(
              'quotes',
              'id number format clientId accepted bookingId structuredVersion',
            ),
            ...fields(
              'quotes.versions',
              'number events deliverables deliverableSelections price extras chargeableExtras discount paymentTerms terms change date',
            ),
            ...fields(
              'documents',
              'id number kind estimateId note total client.id client.name client.phone client.couple client.address events paymentSchedule',
            ),
            ...fields(
              'settings',
              'name email contacts address terms quotationValidityDays packages.id packages.name packages.price packages.deliverableSelections',
            ),
          },
        },
      ])
      .toArray();
    const quote = row?.quotes.at(0);
    if (input.id && !quote)
      throw new WorkspaceError(404, 'Estimate not found.');
    const structured = input.structured || quote?.format === 'structured';
    const version =
      input.version ??
      (!input.edit ? quote?.accepted : undefined) ??
      quote?.versions.at(-1)?.number;
    const docs =
      row?.documents.filter((d) => d.kind === 'Estimate / Quotation') ?? [];
    if (quote) {
      quote.number ??= docs[0]?.number;
      if (
        !structured &&
        input.version &&
        !quote.versions.some((v) => v.number === version)
      )
        throw new WorkspaceError(404, 'Revision not found.');
    }
    const issued = structured
      ? undefined
      : docs.find((d) => d.note.startsWith('Version ' + version + ' ·'));
    const versions = structured
      ? []
      : (quote?.versions.map((v) =>
          v.number === version
            ? v
            : {
                number: v.number,
                price: v.price,
                extras: v.extras,
                discount: v.discount,
                events: v.events.map((e) => ({
                  crewRequirements: e.crewRequirements?.map(({ quantity }) => ({
                    quantity,
                  })),
                })),
              },
        ) ?? []);
    res.json({
      revision: row?.revision ?? 0,
      data: {
        structuredEnabled:
          input.id || input.structured ? undefined : structuredEnabled(),
        clients: structured && quote ? [] : (row?.clients ?? []),
        leads:
          row?.leads.map((l) =>
            input.id ? { id: l.id, estimateId: l.estimateId } : l,
          ) ?? [],
        quotes: quote ? [{ ...quote, versions }] : [],
        documents: issued
          ? [
              input.edit
                ? {
                    id: issued.id,
                    kind: issued.kind,
                    estimateId: issued.estimateId,
                    note: issued.note,
                    client: issued.client,
                  }
                : { ...issued, client: undefined },
            ]
          : [],
        settings: {
          ...row?.settings,
          packages: row?.settings?.packages ?? [],
          team: [],
        },
      },
    });
  });
  router.get('/bookings', async (req, res) => {
    requireRead(
      res.locals.workspaceActor.role,
      'clients',
      'bookings',
      'documents',
      'finance',
    );
    const { page, q } = parse(list.pick({ page: true, q: true }), req.query);
    const w = await c.workspaceData.findOne(
      { _id: 'studio' },
      {
        projection: {
          revision: 1,
          ...fields('data.clients', 'id name'),
          ...fields('data.documents', 'id number'),
          ...fields(
            'data.bookings',
            'id clientId orderId total status events.name events.date',
          ),
          ...fields(
            'data.payments',
            'bookingId amount splits.project splits.paise',
          ),
        },
      },
    );
    const clients = new Map(w?.data.clients.map((c) => [c.id, c.name]));
    const docs = new Map(w?.data.documents.map((d) => [d.id, d.number]));
    const rows = (w?.data.bookings ?? []).filter((b) =>
      includes(
        q,
        clients.get(b.clientId),
        docs.get(b.orderId),
        ...b.events.map((e) => e.name),
      ),
    );
    const bookingRows = slice(rows, page).map((b) => ({
      id: b.id,
      name: clients.get(b.clientId),
      number: docs.get(b.orderId),
      date: b.events[0]?.date,
      status: b.status,
      duePaise: toPaise(outstanding(w!.data, b)),
    }));
    res.json({
      revision: w?.revision ?? 0,
      total: rows.length,
      data: { bookingRows },
    });
  });
  router.get('/bookings/:id', async (req, res) => {
    const role = res.locals.workspaceActor.role;
    requireRead(
      role,
      'clients',
      'enquiries',
      'estimates',
      'bookings',
      'documents',
      'finance',
      'delivery',
    );
    const key = parse(id, req.params.id);
    const { tab } = parse(
      z.strictObject({
        tab: z
          .enum([
            'overview',
            'crew',
            'activity',
            'delivery',
            'payments',
            'costs',
          ])
          .default('overview'),
      }),
      req.query,
    );
    if (tab === 'costs' && role !== 'owner')
      throw new WorkspaceError(403, 'Owner access required.');
    const pay = tab === 'payments';
    const [row] = await c.workspaceData
      .aggregate<{ revision: number; data: StudioData }>([
        { $match: { _id: 'studio', 'data.bookings.id': key } },
        {
          $project: {
            revision: 1,
            'data.bookings': matching('bookings', 'id', key),
            'data.expenses':
              tab === 'overview'
                ? matching('expenses', 'bookingId', key)
                : { $literal: [] },
            'data.payments': {
              $filter: {
                input: '$data.payments',
                as: 'p',
                cond: {
                  $or: [
                    { $eq: ['$$p.bookingId', key] },
                    { $in: [key, { $ifNull: ['$$p.splits.project', []] }] },
                  ],
                },
              },
            },
            ...fields('data.clients', 'id name phone couple'),
            ...fields('data.leads', 'id estimateId'),
            ...fields('data.documents', 'id number bookingId kind'),
            ...fields(
              'data.finance',
              pay ? 'type project doc source due actor at reason' : 'type doc',
            ),
          },
        },
        {
          $project: {
            revision: 1,
            'data.clients': 1,
            'data.leads': 1,
            'data.finance': 1,
            'data.documents': 1,
            ...fields(
              'data.expenses',
              'bookingId vendor total transactions.amount',
            ),
            ...fields(
              'data.payments',
              'bookingId amount milestoneId splits.project splits.milestone splits.paise' +
                (pay ? ' date kind receiptId' : ''),
            ),
            ...fields(
              'data.bookings',
              'id clientId estimateId version total orderId date status acceptedOn events.id events.name events.date events.endDate events.start events.end events.venue events.coverage events.crew events.crewRequirements events.resources events.sourceId events.completed' +
                (pay ? ' milestones' : '') +
                (tab === 'activity' ? ' activity' : '') +
                (tab === 'delivery' ? ' deliverables.stage' : ''),
            ),
          },
        },
      ])
      .toArray();
    if (!row) throw new WorkspaceError(404, 'Booking not found.');
    const data = row.data,
      b = data.bookings[0];
    const documents = data.documents.filter(
      (d) =>
        d.id === b.orderId ||
        (d.bookingId === key &&
          (tab === 'activity' || d.kind === 'Final Bill')),
    );
    const finance = (data.finance ?? []).filter(
      (e) =>
        (e.type === 'void' && documents.some((d) => d.id === e.doc)) ||
        (pay && e.type === 'timing' && e.project === key),
    );
    const payments = data.payments.flatMap((p) => {
      const parts = splits(p).filter((s) => s.project === key);
      return !parts.length
        ? []
        : [
            {
              splits: parts,
              ...(pay
                ? {
                    date: p.date,
                    kind: p.kind,
                    amount: p.amount,
                    receiptId: p.receiptId,
                  }
                : {}),
            },
          ];
    });
    res.json({
      revision: row.revision,
      data: {
        bookings: [b],
        clients: data.clients.filter((x) => x.id === b.clientId),
        leads: data.leads.filter((l) => l.estimateId === b.estimateId),
        documents,
        finance,
        payments,
        expenses: data.expenses,
      },
    });
  });
  return router;
}
