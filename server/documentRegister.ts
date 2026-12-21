import type { ClientSession } from 'mongodb';
import type { StudioCollections } from './database.js';
import { documentDay } from './documentNames.js';

type RegisterRow = {
  id: string;
  kind: string;
  number?: string;
  revision?: number;
  name: string;
  date?: string;
  reference?: string;
  source: 'workspace' | 'quotation' | 'team';
  status?: string;
};

export async function documentRegister(
  c: StudioCollections,
  session: ClientSession,
  includeTeam: boolean,
  query: string,
  page: number,
) {
  const data = (await c.workspaceData.findOne({ _id: 'studio' }, { session }))
    ?.data;
  const records: RegisterRow[] = [];
  const books = new Map(data?.bookings.map((booking) => [booking.id, booking]));
  const docs = new Map(data?.documents.map((doc) => [doc.id, doc]));
  const estimates = new Map(data?.quotes.map((quote) => [quote.id, quote]));
  const payments = new Map(
    data?.payments.map((payment) => [payment.receiptId, payment]),
  );
  const voids = new Set(
    data?.finance
      ?.filter((event) => event.type === 'void')
      .map((event) => event.doc),
  );
  const order = (id: string | undefined) =>
    id && docs.get(books.get(id)?.orderId ?? '')?.number;
  for (const doc of data?.documents ?? []) {
    const booking = doc.bookingId ? books.get(doc.bookingId) : undefined;
    const quote = doc.estimateId ? estimates.get(doc.estimateId) : undefined;
    const references = new Set(
      [
        doc.projectReference,
        doc.kind !== 'Booking Order Form' &&
          order(doc.bookingId || quote?.bookingId),
        quote?.number !== doc.number ? quote?.number : undefined,
        ...(payments.get(doc.id)?.splits?.map((line) => order(line.project)) ??
          []),
      ].filter(Boolean),
    );
    records.push({
      id: doc.id,
      source: 'workspace',
      kind: doc.kind,
      number: doc.number,
      name: doc.client.name,
      date: doc.issuedOn ?? doc.date,
      reference: [...references].join(' · '),
      ...(doc.kind === 'Estimate / Quotation' && {
        revision: Number(/^Version (\d+)\b/.exec(doc.note)?.[1]) || undefined,
      }),
      status: voids.has(doc.id)
        ? 'Void'
        : doc.kind === 'Booking Order Form' && booking?.status === 'Cancelled'
          ? 'Cancelled'
          : undefined,
    });
  }
  for await (const issue of c.quoteIssues.find(
    {},
    {
      session,
      projection: {
        quoteId: 1,
        version: 1,
        state: 1,
        'content.number': 1,
        'content.client.name': 1,
        'content.issuedAt': 1,
      },
    },
  )) {
    records.push({
      id: issue.quoteId,
      source: 'quotation',
      kind: 'Quotation',
      revision: issue.version,
      number: issue.content.number,
      name: issue.content.client.name,
      date: documentDay(new Date(issue.content.issuedAt)),
      reference: order(estimates.get(issue.quoteId)?.bookingId) || undefined,
      status: issue.state,
    });
  }
  if (includeTeam)
    for await (const entry of c.teamLedger.find(
      { paper: { $exists: true } },
      {
        session,
        projection: {
          at: 1,
          'paper.number': 1,
          'paper.title': 1,
          'paper.member': 1,
          'paper.issuedOn': 1,
          'paper.date': 1,
          'paper.references': 1,
        },
      },
    )) {
      if (!entry.paper) continue;
      records.push({
        id: entry._id,
        source: 'team',
        kind: entry.paper.title,
        number: entry.paper.number,
        name: entry.paper.member,
        date:
          entry.paper.issuedOn ??
          (entry.at ? documentDay(new Date(entry.at)) : entry.paper.date),
        reference: entry.paper.references?.join(' · '),
      });
    }
  const tokens = query.toLocaleLowerCase('en-IN').trim().split(/\s+/);
  const matches = records.filter((row) => {
    const text = [
      row.number,
      row.name,
      row.reference,
      row.kind,
      row.revision && 'V' + row.revision,
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase('en-IN');
    return tokens.every((token) => text.includes(token));
  });
  matches.sort(
    (a, b) =>
      (b.date ?? '').localeCompare(a.date ?? '') ||
      (a.number ?? '').localeCompare(b.number ?? '') ||
      (b.revision ?? 0) - (a.revision ?? 0) ||
      a.id.localeCompare(b.id),
  );
  const size = 25;
  return {
    items: matches.slice((page - 1) * size, page * size),
    total: matches.length,
    size,
  };
}
