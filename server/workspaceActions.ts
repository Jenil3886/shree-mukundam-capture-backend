import {
  dateLabel,
  netReceived,
  onMilestone,
  today,
  toPaise,
  uid,
  type Booking,
  type DocumentRecord,
  type IssuedPaymentMilestone,
  type QuoteVersion,
  type Payment,
  type Quote,
  type StudioData,
} from './workspaceModel.js';

import { nextDocumentNumber } from './documentNumbers.js';
import { documentDay } from './documentNames.js';

export function issue(
  data: StudioData,
  doc: Omit<DocumentRecord, 'id' | 'number' | 'studio'>,
  number = nextDocumentNumber(data, doc.kind),
) {
  const booking = doc.bookingId && data.bookings.find((item) => item.id === doc.bookingId);
  const quote = doc.estimateId && data.quotes.find((item) => item.id === doc.estimateId);
  const projectReference = (booking && data.documents.find((item) => item.id === booking.orderId)?.number) ||
    (quote && quote.number) || undefined;
  return structuredClone({
    ...(projectReference && projectReference !== number && { projectReference }),
    issuedOn: documentDay(),
    ...doc,
    id: uid(),
    number,
    templateVersion: 2,
    studio: data.settings,
  });
}

export function acceptQuote(
  data: StudioData,
  quote: Quote,
  versionNumber: number,
  issuedEstimate: DocumentRecord,
  milestones: IssuedPaymentMilestone[],
  selections: QuoteVersion['deliverableSelections'],
) {
  const { client, total, events, deliverables, standard, terms } = issuedEstimate;
  const id = uid();
  const order = issue(data, {
    kind: 'Booking Order Form',
    client,
    date: today(),
    events,
    deliverables,
    total,
    received: 0,
    rows: milestones.map((m) => ({
      label: m.label,
      value: 0,
      agreed: m.amount,
    })),
    note: `Accepted estimate version V${versionNumber}`,
    terms: standard
      ? [
          terms,
          ...standard.sections
            .slice(0, -2)
            .map((s) => s.heading + '\n' + s.text),
        ]
          .filter(Boolean)
          .join('\n')
      : terms,
    bookingId: id,
    estimateId: quote.id,
  });
  const booking: Booking = {
    id,
    clientId: quote.clientId,
    estimateId: quote.id,
    version: versionNumber,
    total,
    events: structuredClone(events),
    deliverables: deliverables.map((name, index) => ({
      id: selections?.[index]?.id ?? uid(),
      name,
      owner: '',
      due: '',
      selected: 0,
      stage: 'In editing',
    })),
    milestones: structuredClone(milestones),
    status: 'Confirmed',
    activity: [`Accepted version V${versionNumber} on ${dateLabel(today())}`],
    orderId: order.id,
    date: today(),
  };
  return {
    booking,
    next: {
      ...data,
      bookings: [...data.bookings, booking],
      documents: [...data.documents, order],
      quotes: data.quotes.map((q) =>
        q.id === quote.id ? { ...q, accepted: versionNumber, bookingId: id } : q,
      ),
    },
  };
}

export function recordPayment(
  data: StudioData,
  booking: Booking,
  input: Omit<Payment, 'id' | 'bookingId' | 'receiptId'>,
) {
  const m = booking.milestones.find((item) => item.id === input.milestoneId);
  const client = data.clients.find((c) => c.id === booking.clientId);
  if (!m || !client || !Number.isFinite(input.amount) || input.amount === 0)
    return null;
  const after =
    toPaise(onMilestone(data, booking.id, m.id)) + toPaise(input.amount);
  if (
    after < 0 ||
    after > toPaise(m.amount) ||
    (booking.status === 'Cancelled' && input.amount > 0)
  )
    return null;
  const receipt = issue(data, {
    kind: 'Payment Receipt',
    ...(input.kind === 'Payment' && {
      receiptType: toPaise(netReceived(data, booking.id)) + toPaise(input.amount) >= toPaise(booking.total)
        ? 'FinalReceipt' as const
        : m.paymentTrigger === 'booking' || m.paymentTrigger === 'acceptance'
          ? 'AdvanceReceipt' as const : 'PartialReceipt' as const,
    }),
    client,
    date: input.date,
    events: booking.events,
    deliverables: [],
    total: booking.total,
    received:
      (toPaise(netReceived(data, booking.id)) + toPaise(input.amount)) / 100,
    rows: booking.milestones.map((item) => ({
      label: item.label,
      agreed: item.amount,
      value:
        m.id === item.id ? after / 100 : onMilestone(data, booking.id, item.id),
    })),
    transaction: {
      amount: input.amount,
      kind: input.kind,
      mode: input.mode,
      note: input.note,
    },
    note: m.label,
    bookingId: booking.id,
    estimateId: booking.estimateId,
  });
  const payment: Payment = {
    ...input,
    id: uid(),
    bookingId: booking.id,
    receiptId: receipt.id,
  };
  return {
    receipt,
    next: {
      ...data,
      payments: [...data.payments, payment],
      documents: [...data.documents, receipt],
      bookings: data.bookings.map((b) =>
        b.id === booking.id
          ? {
              ...b,
              activity: [...b.activity, `${input.kind} · ${receipt.number}`],
            }
          : b,
      ),
    },
  };
}
