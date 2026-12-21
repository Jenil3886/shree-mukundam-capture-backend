export const studioBrand = {
  name: 'Shree Capture',
  email: 'shreemukundamcapture@gmail.com',
  contacts: [
    {
      name: 'Jenil Gajera',
      phone: '+91 63511 95084',
      whatsapp: '916351195084',
    },
    {
      name: 'Darshan Gajera',
      phone: '+91 99041 13173',
      whatsapp: '919904113173',
    },
    {
      name: 'Prince Gajera',
      phone: '+91 83479 97413',
      whatsapp: '918347997413',
    },
  ],
};
export const studioContactText = studioBrand.contacts
  .map((person) => `${person.name}: ${person.phone}`)
  .join(' · ');

export type DeliverableSelection = {
  id: string;
  kind:
    | 'Highlight Film'
    | 'Full Video'
    | 'Short Video'
    | 'Wedding Cinematic Film'
    | 'Raw Data'
    | 'Reels'
    | 'Edited Photos'
    | 'Photo Album'
    | 'Custom';
  quantity?: string;
  duration?: string;
  resolution?: 'Full HD' | '4K';
  functionCoverage?: string;
  specificationsConfirmed?: true;
  photoCount?: string;
  size?: string;
  pages?: string;
  name?: string;
};
export type Client = {
  id: string;
  name: string;
  phone: string;
  couple: string;
  address: string;
};
export type Shoot = {
  resources?: string[];
  completed?: string;
  sourceId?: string;
  id: string;
  name: string;
  date: string;
  start: string;
  end: string;
  endDate?: string;
  venue: string;
  coverage: string[];
  crew: string[];
  crewRequirements?: import('./crew.js').CrewRequirement[];
  clientId: string;
};
export type Lead = {
  id: string;
  clientId: string;
  source: string;
  request: string;
  city?: string;
  followup: string;
  followupNote?: string;
  estimateId?: string;
  shoot?: {
    category: string;
    city: string;
    date: string;
    story?: string;
    requirements: string;
  };
};
export type Quote = {
  format?: 'structured';
  structuredVersion?: number;
  structuredSummary?: {
    title: string;
    clientName: string;
    totalPaise: number;
    date: string;
  };
  id: string;
  clientId: string;
  versions: QuoteVersion[];
  number?: string;
  accepted?: number;
  bookingId?: string;
};
export const estimatePaymentTriggers = {
  acceptance: 'On client acceptance',
  booking: 'On booking confirmation',
  'event-start': 'When the first event starts',
  'event-end': 'After completion of all functions',
  delivery: 'On final delivery',
} as const;
export type EstimatePaymentTrigger = keyof typeof estimatePaymentTriggers;
export type DefaultPaymentTerm = {
  id: string;
  name: string;
  value: number;
  paymentTrigger: EstimatePaymentTrigger;
};

export type EstimatePaymentTerm = {
  paymentTrigger?: EstimatePaymentTrigger;
  id: string;
  name: string;
  mode: 'fixed' | 'percentage' | 'remaining';
  // Paise for fixed terms, basis points for percentages.
  value: number;
};
export type IssuedPaymentMilestone = {
  paymentTrigger?: EstimatePaymentTrigger;
  id: string;
  label: string;
  amount: number;
  percentage?: number;
};
export type QuoteVersion = {
  paymentTerms?: EstimatePaymentTerm[];
  number: number;
  events: Shoot[];
  deliverables: string[];
  deliverableSelections?: DeliverableSelection[];
  price: number;
  extras: number;
  chargeableExtras?: { label: string; value: number }[];
  discount: number;
  terms: string;
  change: string;
  date: string;
};
export type Milestone = {
  paymentTrigger?: EstimatePaymentTrigger;
  rule?: import('./commitments.js').Rule;
  trigger?: string;
  due?: string;
  amountPaise?: number;
  basis?: string;
  id: string;
  label: string;
  amount: number;
};
export type Delivery = {
  delivered?: string;
  id: string;
  name: string;
  owner: string;
  due: string;
  selected: number;
  stage:
    | 'In editing'
    | 'Selections ready'
    | 'Design sent'
    | 'Approved'
    | 'Printing'
    | 'Delivered';
};
export type Booking = {
  acceptedOn?: string;
  completedOn?: string;
  id: string;
  clientId: string;
  estimateId: string;
  version: number;
  total: number;
  events: Shoot[];
  deliverables: Delivery[];
  milestones: Milestone[];
  status: 'Confirmed' | 'Cancelled' | 'Completed';
  activity: string[];
  orderId: string;
  date: string;
};
export type Split = {
  project: string;
  milestone?: string;
  invoice?: string;
  paise: number;
};
export type PriceLine = {
  label: string;
  units: number;
  rate: number;
  unit: string;
  output?: string;
};
export type FinancialEvent = {
  type: string;
  actor: string;
  at: string;
  reason: string;
  client: string;
  project?: string;
  payment?: string;
  doc?: string;
  lines?: PriceLine[];
  paise?: number;
  splits?: Split[];
  due?: string;
  source?: string;
  pricing?: 'Package' | 'Items';
};
export function splits(p: Payment): Split[] {
  return (
    p.splits ??
    (p.bookingId
      ? [
          {
            project: p.bookingId,
            milestone: p.milestoneId,
            paise: toPaise(p.amount),
          },
        ]
      : [])
  );
}
export function paymentRows(data: StudioData, id: string) {
  return data.payments.flatMap((p) =>
    splits(p)
      .filter((s) => s.project === id)
      .map((s) => ({
        ...p,
        bookingId: id,
        milestoneId: s.milestone || '',
        amount: s.paise / 100,
      })),
  );
}

export type Payment = {
  reservedFor?: string;
  acceptedIssue?: string;
  clientId?: string;
  reference?: string;
  splits?: Split[];
  reverses?: string;
  actor?: string;
  at?: string;
  id: string;
  bookingId: string;
  milestoneId: string;
  amount: number;
  date: string;
  mode: string;
  note: string;
  kind: 'Payment' | 'Correction' | 'Refund';
  receiptId: string;
};
export type Expense = {
  jobId?: string;
  reference?: string;
  id: string;
  bookingId: string;
  vendor: string;
  category: string;
  total: number;
  transactions: { date: string; amount: number; voucherId?: string }[];
  date: string;
};
export type Settings = {
  name: string;
  contacts: string;
  email: string;
  address: string;
  terms: string;
  quotationValidityDays?: number;
  estimatePrefix: string;
  orderPrefix: string;
  receiptPrefix: string;
  billPrefix: string;
  packages: {
    id: string;
    name: string;
    price: number;
    deliverableSelections?: DeliverableSelection[];
  }[];
  team: {
    id: string;
    name: string;
    role: string;
    inactive?: boolean;
    manualOnly?: boolean;
  }[];
};
export type DocumentRecord = {
  issuedOn?: string;
  receiptType?: 'AdvanceReceipt' | 'PartialReceipt' | 'FinalReceipt';
  projectReference?: string;
  separateBookingConfirmation?: true;
  paymentSchedule?: IssuedPaymentMilestone[];
  id: string;
  number: string;
  templateVersion?: number;
  crewLayout?: 1;
  kind:
    | 'Estimate / Quotation'
    | 'Booking Order Form'
    | 'Final Bill'
    | 'Client Statement'
    | 'Payment Receipt'
    | 'Expense Voucher';
  financial?: boolean;
  jobId?: string;
  due?: string;
  balance?: number;
  advance?: number;
  subtotal?: number;
  client: Client;
  studio: Settings;
  date: string;
  events: Shoot[];
  deliverables: string[];
  total: number;
  received: number;
  transaction?: Pick<Payment, 'amount' | 'mode' | 'kind' | 'note'>;
  rows: {
    unit?: string;
    units?: number;
    rate?: number;
    label: string;
    value: number;
    agreed?: number;
    receiptNumber?: string;
    date?: string;
    method?: string;
  }[];
  note: string;
  standard?: import('./estimateDefaults.js').Standard & {
    startOnNewPage?: boolean;
    formattedTerms?: boolean;
    quotationLayout?: 1;
    links: { label: string; href: string }[];
  };
  terms?: string;
  validUntil?: string;
  estimateId?: string;
  bookingId?: string;
};
export type StudioData = {
  documentSequences?: import('./documentNumbers.js').DocumentSequences;
  finance?: FinancialEvent[];
  clients: Client[];
  leads: Lead[];
  quotes: Quote[];
  bookings: Booking[];
  shoots: Shoot[];
  payments: Payment[];
  expenses: Expense[];
  documents: DocumentRecord[];
  settings: Settings;
};
export const money = (amount: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: amount % 1 ? 2 : 0,
  }).format(amount);
export const uid = () => crypto.randomUUID();
export const today = () => new Date().toLocaleDateString('en-CA');
export const toPaise = (amount: number) => Math.round(amount * 100);
const sumMoney = (values: number[]) =>
  values.reduce((total, value) => total + toPaise(value), 0) / 100;
export const quoteTotal = (v: QuoteVersion) =>
  sumMoney([v.price, v.extras, -v.discount]);
export const netReceived = (data: StudioData, id: string) =>
  sumMoney(paymentRows(data, id).map((p) => p.amount));
export const expensesPaid = (expense: Expense) =>
  sumMoney(expense.transactions.map((p) => p.amount));
export const expensesFor = (data: StudioData, id: string) =>
  sumMoney(data.expenses.filter((e) => e.bookingId === id).map((e) => e.total));
export const outstanding = (data: StudioData, booking: Booking) =>
  booking.status === 'Cancelled'
    ? 0
    : sumMoney([booking.total, -netReceived(data, booking.id)]);
export const onMilestone = (data: StudioData, bookingId: string, id: string) =>
  sumMoney(
    paymentRows(data, bookingId)
      .filter((p) => p.milestoneId === id)
      .map((p) => p.amount),
  );
export const dateLabel = (date: string) =>
  date
    ? new Intl.DateTimeFormat('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(date + 'T00:00:00Z'))
    : 'TBC';
export const allShoots = (data: StudioData) => [
  ...data.shoots,
  ...data.bookings
    .filter((b) => b.status !== 'Cancelled')
    .flatMap((b) => b.events),
];
export function hasEventTimes(event: Pick<Shoot, 'start' | 'end'>) {
  return Boolean(event.start && event.end);
}

// Date-only work reserves the date for conflict detection. These bounds
// are internal and never displayed as confirmed work or reporting times.
export function eventBounds(
  event: Pick<Shoot, 'date' | 'start' | 'end' | 'endDate'>,
) {
  const allDay = !hasEventTimes(event);
  return {
    allDay,
    start: event.date + 'T' + (allDay ? '00:00' : event.start),
    end: (event.endDate || event.date) + 'T' + (allDay ? '24:00' : event.end),
  };
}

export function overlap(a: Shoot, b: Shoot) {
  if (
    a.id === b.id ||
    !a.date ||
    !b.date ||
    !a.crew.some((name) => b.crew.includes(name))
  )
    return false;
  const first = eventBounds(a);
  const second = eventBounds(b);
  return first.start < second.end && second.start < first.end;
}
export const emptySettings: Settings = {
  name: studioBrand.name,
  contacts: studioContactText,
  email: studioBrand.email,
  address: '',
  terms: '',
  quotationValidityDays: undefined,
  estimatePrefix: 'EST-',
  orderPrefix: 'ORD-',
  receiptPrefix: 'RCP-',
  billPrefix: 'INV-',
  packages: [],
  team: [],
};
