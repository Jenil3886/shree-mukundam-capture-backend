import type { DocumentRecord } from './workspaceModel.js';

export function documentDay(value = new Date()) {
  return value.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

export function safeFilenameNumber(number: string | undefined) {
  const value = number?.trim() ?? '';
  // Some hexadecimal IDs also satisfy the business number format.
  if (/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value))
    return undefined;
  return /^[A-Z](?:[A-Z ._-]|[0-9]{1,4}(?=[A-Z ._-])){0,23}[0-9]{1,9}$/i.test(value)
    ? value.replace(/[^a-zA-Z0-9_-]+/g, '-')
    : undefined;
}

export function documentFilename({
  type,
  number,
  name,
  date,
  revision,
}: {
  type: string;
  number?: string;
  name?: string;
  date?: string;
  revision?: number;
}) {
  const safeNumber = safeFilenameNumber(number) ?? 'Unnumbered';
  const recipient =
    Array.from(
      (name ?? '')
        .normalize('NFKC')
        .replace(/\b[\da-f]{32}\b/gi, ' ')
        .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, ' ')
        .replace(/[^\s<>()]+@[^\s<>()]+/gu, ' ')
        .replace(/[+\d][\d ().-]{5,}\d/gu, ' ')
        .replace(/\p{N}+/gu, ' ')
        .replace(/[^\p{L}\p{M}]+/gu, '-')
        .replace(/^-+|-+$/g, ''),
    )
      .slice(0, 40)
      .join('')
      .replace(/-+$/, '') || 'Recipient';
  const day = /^\d{4}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?$/.test(
    date ?? '',
  )
    ? date
    : 'Undated';
  return (
    [
      'ShreeCapture',
      type,
      safeNumber +
        (revision && Number.isSafeInteger(revision) && revision > 0
          ? '-V' + revision
          : ''),
      recipient,
      day,
    ].join('_') + '.pdf'
  );
}

export function workspaceDocumentFilename(
  doc: DocumentRecord,
  legacyIssuedOn?: string,
) {
  const type = {
    'Estimate / Quotation': 'Estimate',
    'Booking Order Form': 'Booking',
    'Final Bill': 'Invoice',
    'Client Statement': 'ClientStatement',
    'Payment Receipt': doc.receiptType ?? 'Receipt',
    'Expense Voucher': 'ExpenseVoucher',
  }[doc.kind];
  const revision =
    doc.kind === 'Estimate / Quotation'
      ? Number(/^Version (\d+)\b/.exec(doc.note)?.[1])
      : undefined;
  return documentFilename({
    type,
    number: doc.number,
    name: doc.client.name,
    date: doc.issuedOn ?? legacyIssuedOn ?? doc.date,
    revision,
  });
}

export function teamDocumentFilename(
  paper: {
    title: string;
    number: string;
    member: string;
    date: string;
    issuedOn?: string;
    period?: string;
  },
  recordedAt?: string,
) {
  const type =
    (
      {
        'Salary slip': 'SalarySlip',
        'Payment voucher': 'TeamPayment',
        'Payment acknowledgement': 'TeamPaymentAcknowledgement',
        'Member statement': 'MemberStatement',
        'Settlement summary': 'SettlementSummary',
        'Advance allocation': 'TeamAdvanceAllocation',
        'Release to advance': 'TeamAdvanceRelease',
        Refund: 'TeamRefund',
        Correction: 'TeamCorrection',
      } as Record<string, string>
    )[paper.title] ?? 'TeamDocument';
  return documentFilename({
    type,
    number: paper.number,
    name: paper.member,
    date:
      paper.period ??
      paper.issuedOn ??
      (recordedAt ? documentDay(new Date(recordedAt)) : paper.date),
  });
}

export function pdfAttachment(filename: string) {
  const ascii =
    filename.normalize('NFKD').replace(/[^ -~]|["\\]/g, '') ||
    'ShreeCapture.pdf';
  return (
    'attachment; filename="' +
    ascii +
    "\"; filename*=UTF-8''" +
    encodeURIComponent(filename)
  );
}
