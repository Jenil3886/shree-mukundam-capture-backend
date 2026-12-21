import type { ClientSession } from 'mongodb';
import type { StudioCollections } from './database.js';
import type { DocumentRecord, Settings, StudioData } from './workspaceModel.js';

export const documentSeries = {
  estimate: 'EST-',
  booking: 'ORD-',
  receipt: 'RCP-',
  invoice: 'INV-',
  salary: 'SAL-',
  team: 'TPM-',
  expense: 'EXP-',
  statement: 'STMT-',
  acknowledgement: 'ACK-',
  memberStatement: 'MST-',
  settlement: 'SET-',
  teamAllocation: 'TPA-',
} as const;

export type DocumentSeries = keyof typeof documentSeries;
export type DocumentSequences = {
  legacyScanned?: true;
  series: Partial<Record<DocumentSeries, number>>;
  prefixes: Record<string, number>;
};

const seriesFor = {
  'Estimate / Quotation': 'estimate',
  'Booking Order Form': 'booking',
  'Payment Receipt': 'receipt',
  'Final Bill': 'invoice',
  'Expense Voucher': 'expense',
  'Client Statement': 'statement',
} as const satisfies Record<DocumentRecord['kind'], DocumentSeries>;

export function teamDocumentSeries(title: string): DocumentSeries {
  switch (title) {
    case 'Salary slip':
      return 'salary';
    case 'Payment acknowledgement':
      return 'acknowledgement';
    case 'Member statement':
      return 'memberStatement';
    case 'Settlement summary':
      return 'settlement';
    case 'Advance allocation':
    case 'Release to advance':
      return 'teamAllocation';
    default:
      return 'team';
  }
}

const settingsFields = {
  estimate: 'estimatePrefix',
  booking: 'orderPrefix',
  receipt: 'receiptPrefix',
  invoice: 'billPrefix',
} as const;

export function documentPrefix(series: DocumentSeries, settings: Settings) {
  const field = settingsFields[series as keyof typeof settingsFields];
  return (field && settings[field]?.trim()) || documentSeries[series];
}

export function numberParts(number: string | undefined) {
  const match = number?.trim().match(/^([a-z][a-z0-9 _.-]*?)([0-9]{1,12})$/i);
  if (!match) return;
  return { prefix: match[1].toUpperCase(), sequence: Number(match[2]) };
}

export const documentNumberKey = (number: string) =>
  number.trim().toUpperCase();

export function seedDocumentNumber(
  data: StudioData,
  series: DocumentSeries,
  number?: string,
) {
  const parts = numberParts(number);
  if (!parts) return;
  const state = (data.documentSequences ??= { series: {}, prefixes: {} });
  state.series[series] = Math.max(state.series[series] ?? 0, parts.sequence);
  state.prefixes[parts.prefix] = Math.max(
    state.prefixes[parts.prefix] ?? 0,
    parts.sequence,
  );
}

export function initializeDocumentSequences(data: StudioData) {
  if (data.documentSequences) return data.documentSequences;
  data.documentSequences = { series: {}, prefixes: {} };
  for (const doc of data.documents)
    seedDocumentNumber(data, seriesFor[doc.kind], doc.number);
  for (const quote of data.quotes)
    seedDocumentNumber(data, 'estimate', quote.number);
  return data.documentSequences;
}

export async function prepareDocumentSequences(
  c: StudioCollections,
  data: StudioData,
  session?: ClientSession,
) {
  const state = initializeDocumentSequences(data);
  if (state.legacyScanned) return;
  const options = { session };
  for await (const { number } of c.estimateVersions.find(
    { number: { $ne: '' } },
    { ...options, projection: { number: 1 } },
  ))
    seedDocumentNumber(data, 'estimate', number);
  for await (const issue of c.quoteIssues.find(
    {},
    { ...options, projection: { 'content.number': 1 } },
  ))
    seedDocumentNumber(data, 'estimate', issue.content?.number);
  for await (const { paper } of c.teamLedger.find(
    { paper: { $exists: true } },
    { ...options, projection: { 'paper.title': 1, 'paper.number': 1 } },
  ))
    if (paper)
      seedDocumentNumber(data, teamDocumentSeries(paper.title), paper.number);
  state.legacyScanned = true;
}
export function nextSeriesNumber(data: StudioData, series: DocumentSeries) {
  // The workspace revision is the write lock. Save the cursor with the
  // document and the replay receipt in the same atomic write/transaction.
  const prefix = documentPrefix(series, data.settings);
  const state = initializeDocumentSequences(data);
  const next =
    1 +
    Math.max(
      state.series[series] ?? 0,
      state.prefixes[prefix.toUpperCase()] ?? 0,
    );
  if (!Number.isSafeInteger(next))
    throw new Error('Document sequence exhausted.');
  state.series[series] = next;
  state.prefixes[prefix.toUpperCase()] = next;
  return prefix + String(next).padStart(6, '0');
}

export function nextDocumentNumber(
  data: StudioData,
  kind: DocumentRecord['kind'],
) {
  return nextSeriesNumber(data, seriesFor[kind]);
}

export type IssuedNumber = {
  _id: string;
  number: string;
  series: DocumentSeries;
  owner: string;
  issuedOn: string;
};

export async function claimNumber(
  c: StudioCollections,
  session: ClientSession,
  series: DocumentSeries,
  number: string,
  owner: string,
  issuedOn: string,
) {
  const _id = documentNumberKey(number);
  await c.documentNumbers.updateOne(
    { _id, owner },
    { $setOnInsert: { number, series, issuedOn } },
    { upsert: true, session },
  );
}

export async function claimNewDocuments(
  c: StudioCollections,
  session: ClientSession,
  before: StudioData,
  after: StudioData,
) {
  for (const doc of after.documents.slice(before.documents.length)) {
    // A reserved historical estimate number remains its existing identity.
    if (
      doc.kind === 'Estimate / Quotation' &&
      before.quotes.some(
        (quote) => quote.id === doc.estimateId && quote.number === doc.number,
      )
    )
      continue;
    await claimNumber(
      c,
      session,
      seriesFor[doc.kind],
      doc.number,
      doc.kind === 'Estimate / Quotation'
        ? 'estimate:' + doc.estimateId
        : 'document:' + doc.id,
      doc.issuedOn ?? doc.date,
    );
  }
}
