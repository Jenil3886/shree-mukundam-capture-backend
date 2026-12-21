import {
  dateLabel,
  netReceived,
  onMilestone,
  quoteTotal,
  today,
  toPaise,
  uid,
  type Booking,
  type DocumentRecord,
  type Payment,
  type Quote,
  type StudioData,
} from './workspaceModel.js';

export function nextDocumentNumber(
  data: StudioData,
  kind: DocumentRecord['kind'],
) {
  const field = {
    'Estimate / Quotation': 'estimatePrefix',
    'Booking Order Form': 'orderPrefix',
    'Final Bill': 'billPrefix',
    'Client Statement': 'billPrefix',
    'Payment Receipt': 'receiptPrefix',
  } as const;
  const prefix =
    kind === 'Client Statement' ? 'STMT-' : data.settings[field[kind]];
  const used = new Set([
    ...data.documents.map((doc) => doc.number),
    ...data.quotes.map((quote) => quote.number),
  ]);
  let sequence = data.documents.filter((doc) => doc.kind === kind).length + 1;
  let number = prefix + String(sequence).padStart(3, '0');
  while (used.has(number)) {
    sequence += 1;
    number = prefix + String(sequence).padStart(3, '0');
  }
  return number;
}

export function issue(
  data: StudioData,
  doc: Omit<DocumentRecord, 'id' | 'number' | 'studio'>,
  number = nextDocumentNumber(data, doc.kind),
) {
  return structuredClone({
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
  labels?: string[],
) {
  if (quote.bookingId) return null;
  const v = quote.versions.find((item) => item.number === versionNumber);
  const client = data.clients.find((c) => c.id === quote.clientId);
  if (!v || !client) return null;
  const total = quoteTotal(v);
  const id = uid();
  const advance = Math.min(10000, total);
  const event = Math.min(40000, total - advance);
  const albumIncluded = v.deliverables.some((item) => /album/i.test(item));
  const milestones = [
    { id: 'advance', label: labels?.[0] ?? 'Booking Advance', amount: advance },
    { id: 'event', label: labels?.[1] ?? 'Event Instalment', amount: event },
    {
      id: 'delivery',
      label:
        labels?.[2] ??
        (albumIncluded ? 'Album Delivery Instalment' : 'Final Instalment'),
      amount: (toPaise(total) - toPaise(advance) - toPaise(event)) / 100,
    },
  ].filter((m) => m.amount > 0);
  const order = issue(data, {
    kind: 'Booking Order Form',
    client,
    date: today(),
    events: v.events,
    deliverables: v.deliverables,
    total,
    received: 0,
    rows: milestones.map((m) => ({
      label: m.label,
      value: 0,
      agreed: m.amount,
    })),
    note: `Accepted estimate version V${v.number}`,
    terms: v.terms,
    bookingId: id,
    estimateId: quote.id,
  });
  const booking: Booking = {
    id,
    clientId: quote.clientId,
    estimateId: quote.id,
    version: v.number,
    total,
    events: structuredClone(v.events),
    deliverables: v.deliverables.map((name, index) => ({
      id: v.deliverableSelections?.[index]?.id ?? uid(),
      name,
      owner: '',
      due: '',
      selected: 0,
      stage: 'In editing',
    })),
    milestones,
    status: 'Confirmed',
    activity: [`Accepted version V${v.number} on ${dateLabel(today())}`],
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
        q.id === quote.id ? { ...q, accepted: v.number, bookingId: id } : q,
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
