import { safeFilenameNumber } from './documentNames.js';
import type { ClientSession } from 'mongodb';
import type { StudioCollections } from './database.js';
import { documentNumberKey, numberParts } from './documentNumbers.js';

export async function auditDocumentNumbers(
  c: StudioCollections,
  session?: ClientSession,
) {
  const workspace = await c.workspaceData.findOne(
    { _id: 'studio' },
    { session },
  );
  const items: { kind: string; id: string; owner: string; number?: string }[] =
    [];
  const documents = workspace?.data.documents ?? [];
  for (const doc of documents)
    items.push({
      kind: doc.kind,
      id: doc.id,
      owner:
        doc.kind === 'Estimate / Quotation' && doc.estimateId
          ? doc.estimateId
          : doc.id,
      number: doc.number,
    });
  for (const quote of workspace?.data.quotes ?? [])
    if (quote.number)
      items.push({
        kind: 'Estimate reference',
        id: quote.id,
        owner: quote.id,
        number: quote.number,
      });
  for await (const issue of c.quoteIssues.find(
    {},
    { session, projection: { 'content.number': 1, quoteId: 1 } },
  ))
    items.push({
      kind: 'Archived quotation',
      id: issue._id,
      owner: issue.quoteId,
      number: issue.content?.number,
    });
  for await (const entry of c.teamLedger.find(
    { paper: { $exists: true } },
    { session, projection: { paper: 1 } },
  ))
    if (entry.paper)
      items.push({
        kind: entry.paper.title,
        id: entry._id,
        owner: entry._id,
        number: entry.paper.number,
      });
  const byNumber = new Map<string, typeof items>();
  const identityNumbers = new Map<string, Set<string>>();
  const totals: Record<string, number> = Object.create(null);
  for (const row of items) {
    totals[row.kind] = (totals[row.kind] ?? 0) + 1;
    if (!row.number?.trim()) continue;
    const key = documentNumberKey(row.number);
    const group = byNumber.get(key) ?? [];
    group.push(row);
    byNumber.set(key, group);
    const numbers = identityNumbers.get(row.owner) ?? new Set();
    numbers.add(key);
    identityNumbers.set(row.owner, numbers);
  }
  const describe = ({ id, kind }: (typeof items)[number]) => ({ id, kind });
  return {
    totals,
    sequences: workspace?.data.documentSequences ?? null,
    missing: items.filter((row) => !row.number?.trim()).map(describe),
    malformed: items
      .filter(
        (row) =>
          row.number?.trim() &&
          (!numberParts(row.number) || !safeFilenameNumber(row.number)),
      )
      .map(describe),
    conflicts: [...byNumber.entries()]
      .filter(([, rows]) => new Set(rows.map((row) => row.owner)).size > 1)
      .map(([number, rows]) => ({
        number: safeFilenameNumber(number) ? number : undefined,
        records: rows.map(describe),
      })),
    inconsistentIdentities: [...identityNumbers.entries()]
      .filter(([, numbers]) => numbers.size > 1)
      .map(([id]) => id),
    voided: (workspace?.data.finance ?? [])
      .filter((event) => event.type === 'void')
      .map((event) => ({
        id: event.doc,
        number: documents.find((doc) => doc.id === event.doc)?.number,
        at: event.at,
      })),
    cancelledBookings: (workspace?.data.bookings ?? [])
      .filter((booking) => booking.status === 'Cancelled')
      .map((booking) => ({
        id: booking.id,
        number: documents.find((doc) => doc.id === booking.orderId)?.number,
      })),
  };
}
