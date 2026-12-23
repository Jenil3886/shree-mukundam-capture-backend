import { nextDocumentNumber, documentPrefix, documentSeries } from './documentNumbers.js';
import { paymentTriggerSchema } from './estimatePayments.js';
import { calculateMilestones, unique } from './structuredEstimate.js';
import {
  deliverableSummaries,
  legacyQuotationLine,
  quotationSelection,
} from './deliverables.js';
import { crewRequirements, crewTotal, maxPositions } from './crew.js';
import { z } from 'zod';
import {
  acceptQuote,
  issue,
  recordPayment,
} from './workspaceActions.js';
import {
  allShoots,
  dateLabel,
  expensesPaid,
  paymentRows,
  netReceived,
  outstanding,
  overlap,
  quoteTotal,
  today,
  toPaise,
  uid,
  emptySettings,
  type Booking,
  type Client,
  type Shoot,
  type StudioData,
} from './workspaceModel.js';

const id = z.uuid();
const short = z.string().trim().max(300);
const required = short.min(1);
const notes = z.string().trim().max(5000);
const date = z.iso.date();
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const money = z
  .number()
  .finite()
  .min(-1e8)
  .max(1e8)
  .refine(
    (n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001,
    'Use up to two decimal places',
  );
const positive = money.refine((n) => n > 0);
const nonnegative = money.refine((n) => n >= 0);
const stages = [
  'In editing',
  'Selections ready',
  'Design sent',
  'Approved',
  'Printing',
  'Delivered',
] as const;
const client = z.object({
  name: required,
  phone: short,
  couple: short,
  address: notes,
});
const timing = z.object({
  date,
  start: z.union([time, z.literal('')]).default(''),
  end: z.union([time, z.literal('')]).default(''),
  endDate: z.union([date, z.literal('')]).optional(),
  venue: short,
});
const coverage = z
  .array(z.enum(['Photography', 'Video', 'Drone']))
  .min(1)
  .max(3);
const event = timing.extend({ name: required, coverage });
const deliverableSelections = z
  .array(
    z.object({
      id,
      kind: z.enum([
        'Highlight Film',
        'Full Video',
        'Short Video',
        'Wedding Cinematic Film',
        'Raw Data',
        'Reels',
        'Edited Photos',
        'Photo Album',
        'Custom',
      ]),
      quantity: short.optional(),
      duration: short.optional(),
      resolution: z.enum(['Full HD', '4K']).optional(),
      functionCoverage: short.optional(),
      specificationsConfirmed: z.literal(true).optional(),
      photoCount: short.optional(),
      size: short.optional(),
      pages: short.optional(),
      name: short.optional(),
    }),
  )
  .max(50)
  .transform((items) =>
    items.filter((item) => item.kind !== 'Custom' || item.name?.trim()),
  )
  .refine(
    (items) =>
      new Set(items.map((item) => item.id)).size === items.length &&
      new Set(
        items.filter((item) => item.kind !== 'Custom').map((item) => item.kind),
      ).size === items.filter((item) => item.kind !== 'Custom').length,
    'Duplicate deliverables are not allowed.',
  );
const version = z.object({
  paymentTerms: z
    .array(
      z.object({
        id: z.union([id, z.enum(['advance', 'event', 'delivery'])]),
        name: required,
        mode: z.enum(['fixed', 'percentage', 'remaining']),
        paymentTrigger: paymentTriggerSchema.optional(),
        value: z.number().int().nonnegative().max(10000000000),
      }),
    )
    .max(24)
    .optional(),
  events: z
    .array(event.extend({ crewRequirements: crewRequirements.optional() }))
    .min(1)
    .max(100)
    .refine(
      (events) => crewTotal(events) <= maxPositions,
      'An estimate can have at most 250 crew positions.',
    ),
  deliverables: z.array(required).max(50),
  deliverableSelections: deliverableSelections
    .superRefine((items, ctx) => {
      items.forEach((item, index) => {
        if (
          item.kind !== 'Custom' &&
          item.kind !== 'Edited Photos' &&
          item.quantity &&
          !/^0*[1-9][0-9]*$/.test(item.quantity)
        ) {
          ctx.addIssue({
            code: 'custom',
            path: [index, 'quantity'],
            message: 'Enter a whole number of at least 1.',
          });
        }
      });
    })
    .optional(),
  price: nonnegative,
  extras: nonnegative,
  chargeableExtras: z.array(z.object({ label: required, value: nonnegative })).max(50).optional(),
  discount: nonnegative,
  terms: notes,
  change: notes,
});
const settings = z.object({
  name: required,
  contacts: notes,
  email: z.union([z.email(), z.literal('')]),
  address: notes,
  terms: notes,
  quotationValidityDays: z.number().int().min(1).max(365).optional(),
  estimatePrefix: short.min(1).max(32),
  orderPrefix: short.min(1).max(32),
  receiptPrefix: short.min(1).max(32),
  billPrefix: short.min(1).max(32),
  packages: z
    .array(
      z.object({
        id,
        name: required,
        price: nonnegative,
        deliverableSelections: deliverableSelections.optional(),
      }),
    )
    .max(100),
  team: z
    .array(
      z.object({
        id,
        name: required,
        role: z.enum(['Owner', 'Editor', 'Freelancer']),
      }),
    )
    .max(100),
});
export const commandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('client.create'), client }),
  z.object({
    type: z.literal('lead.create'),
    client: client.optional(),
    clientId: id.optional(),
    source: z.enum(['WhatsApp', 'Phone', 'Walk-in']),
    request: required,
    city: short.optional(),
    followup: date,
  }),
  z.object({
    type: z.literal('lead.followup'),
    id,
    followup: date,
    note: notes,
  }),
  z.object({
    type: z.literal('quote.save'),
    baseVersion: z.number().int().nonnegative().optional(),
    id: id.optional(),
    clientId: id.optional(),
    leadId: id.optional(),
    client,
    version,
  }),
  z.strictObject({
    type: z.literal('quote.accept'),
    recordOnly: z.literal(true).optional(),
    advancePayments: z.array(id).max(100).optional(),
    advanceException: z.string().trim().max(280).optional(),
    id,
    version: z.number().int().positive(),
    clientAccepted: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('quote.issue'),
    separateBookingConfirmation: z.literal(true).optional(),
    id,
    version: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('booking.change'),
    id,
    reason: required,
    change: z.discriminatedUnion('kind', [
      timing.extend({ kind: z.literal('schedule'), eventId: id }),
      z.object({ kind: z.literal('coverage'), eventId: id, coverage }),
      z.object({ kind: z.literal('cancel') }),
    ]),
  }),
  z.object({ type: z.literal('booking.complete'), id }),
  z.object({ type: z.literal('shoot.create'), clientId: id, event }),
  z.object({ type: z.literal('shoot.reschedule'), id, schedule: timing }),
  z.object({
    type: z.literal('shoot.crew'),
    id,
    crew: z.array(required).max(100),
  }),
  z.object({
    type: z.literal('delivery.update'),
    bookingId: id,
    id,
    owner: short,
    due: z.union([date, z.literal('')]),
    selected: z.number().int().min(0).max(100000),
    stage: z.enum(stages),
  }),
  z.object({
    type: z.literal('payment.record'),
    bookingId: id,
    milestoneId: z.union([id, z.enum(['advance', 'event', 'delivery'])]),
    amount: money,
    date,
    mode: z.enum(['UPI', 'Bank Transfer', 'Cash', 'Card']),
    note: notes,
    kind: z.enum(['Payment', 'Correction', 'Refund']),
  }),
  z.object({
    type: z.literal('expense.create'),
    jobId: id.optional(),
    reference: z.string().trim().max(300).optional(),
    bookingId: z.union([id, z.literal('')]),
    vendor: required,
    category: required,
    total: positive,
    date,
  }),
  z.object({ type: z.literal('expense.pay'), id, amount: positive, date }),
  z.object({ type: z.literal('bill.issue'), id }),
  z.object({ type: z.literal('settings.save'), settings }),
]);
export type WorkspaceCommand = z.infer<typeof commandSchema>;
export type Actor =
  | { role: 'owner' }
  | { role: 'manager' }
  | { role: 'portfolio-editor' }
  | { role: 'editor'; memberId: string };
export type CommandResult = { id?: string; clientId?: string };

export class WorkspaceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function reject(message: string): never {
  throw new WorkspaceError(422, message);
}
function existing<T>(value: T | undefined, message: string): T {
  if (!value) throw new WorkspaceError(404, message);
  return value;
}

function bookingFor(data: StudioData, id: string) {
  return existing(
    data.bookings.find((b) => b.id === id),
    'Booking not found.',
  );
}
export const phoneKey = (phone: string) =>
  phone.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
function clientFor(data: StudioData, id: string) {
  return existing(
    data.clients.find((c) => c.id === id),
    'Client not found.',
  );
}

function timingCheck(shoot: Pick<Shoot, 'date' | 'start' | 'end' | 'endDate'>) {
  if (!date.safeParse(shoot.date).success)
    reject('Set a valid date for every event.');
  if (shoot.endDate && (!shoot.date || shoot.endDate < shoot.date))
    reject('Choose an end date on or after the event date.');
  if (
    (!shoot.endDate || shoot.endDate === shoot.date) &&
    shoot.start &&
    shoot.end &&
    shoot.start >= shoot.end
  )
    reject('Choose an end time after the start time, or set a later end date.');
}

function checkCrew(data: StudioData, next: Shoot) {
  const conflict = allShoots(data).find((event) => overlap(event, next));
  if (conflict)
    reject(
      `Crew conflict with ${conflict.name} on ${dateLabel(conflict.date)}. Choose available crew or change the schedule.`,
    );
}

function editBooking(b: Booking) {
  if (b.status !== 'Confirmed')
    reject('Only confirmed bookings can be changed.');
}

function issueBill(data: StudioData, b: Booking) {
  if (b.status === 'Cancelled')
    reject('A cancelled booking cannot issue a final bill.');
  const paid = netReceived(data, b.id);
  const doc = issue(data, {
    kind: 'Final Bill',
    client: clientFor(data, b.clientId),
    date: today(),
    events: b.events,
    deliverables: b.deliverables.map((d) => d.name),
    total: b.total,
    received: paid,
    rows: paymentRows(data, b.id).map((p) => ({
      label: p.kind,
      value: p.amount,
      receiptNumber: data.documents.find((doc) => doc.id === p.receiptId)
        ?.number,
      date: p.date,
      method: p.mode,
    })),
    note: outstanding(data, b) === 0 ? 'Paid in full' : 'Balance due',
    bookingId: b.id,
    estimateId: b.estimateId,
  });
  data.documents.push(doc);
  b.activity.push('Final bill issued · ' + doc.number);
  return { id: doc.id };
}

export function applyCommand(
  data: StudioData,
  command: WorkspaceCommand,
  actor: Actor,
): { data: StudioData; result: CommandResult } {
  if (
    actor.role !== 'owner' &&
    command.type === 'payment.record' &&
    command.kind !== 'Payment'
  )
    throw new WorkspaceError(
      403,
      'Owner approval required for financial reversals.',
    );
  const next = structuredClone(data);
  if (actor.role === 'editor' && command.type !== 'delivery.update')
    throw new WorkspaceError(
      403,
      'Editors can only update their assigned deliveries.',
    );
  if (actor.role === 'portfolio-editor')
    throw new WorkspaceError(
      403,
      'Portfolio Editor accounts cannot access Studio records.',
    );
  if (actor.role === 'manager' && command.type === 'settings.save')
    throw new WorkspaceError(
      403,
      'Studio settings and team access require Owner permission.',
    );
  function apply(): CommandResult {
    switch (command.type) {
      case 'client.create': {
        const record = { id: uid(), ...command.client };
        next.clients.push(record);
        return { id: record.id };
      }
      case 'lead.create': {
        let clientId = command.clientId;
        if (clientId) clientFor(next, clientId);
        else {
          if (!command.client) reject('Choose or enter a client.');
          const record = { id: uid(), ...command.client };
          next.clients.push(record);
          clientId = record.id;
        }
        const record = {
          id: uid(),
          clientId,
          source: command.source,
          request: command.request,
          city: command.city,
          followup: command.followup,
        };
        next.leads.push(record);
        return { id: record.id, clientId };
      }
      case 'lead.followup': {
        const lead = existing(
          next.leads.find((l) => l.id === command.id),
          'Enquiry not found.',
        );
        lead.followup = command.followup;
        lead.followupNote = command.note;
        return { id: lead.id };
      }
      case 'quote.save': {
        const q = command.id
          ? existing(
              next.quotes.find((q) => q.id === command.id),
              'Estimate not found.',
            )
          : undefined;
        if (q && command.baseVersion !== undefined && command.baseVersion !== q.versions.at(-1)?.number)
          throw new WorkspaceError(409, 'This estimate has a newer revision. Reopen the latest revision.');
        if (q?.format === 'structured')
          reject('Open structured estimate authoring.');
        if (q?.bookingId) reject('An accepted estimate is locked.');
        if (
          crewTotal(q?.versions.at(-1)?.events ?? []) &&
          command.version.events.some((e) => !e.crewRequirements)
        )
          reject(
            'Refresh the estimate to review crew requirements before saving a revision.',
          );
        const lead = command.leadId
          ? existing(
              next.leads.find((l) => l.id === command.leadId),
              'Enquiry not found.',
            )
          : undefined;
        if (lead?.estimateId && lead.estimateId !== q?.id)
          reject('This enquiry already has an estimate.');
        if (lead && command.clientId && lead.clientId !== command.clientId)
          reject('Use the client linked to this enquiry.');
        const clientId =
          q?.clientId ?? lead?.clientId ?? command.clientId ?? uid();
        const c: Client = { id: clientId, ...command.client };
        const phone = phoneKey(c.phone);
        if (!q && !lead && !command.clientId && phone &&
          next.clients.some((other) => phoneKey(other.phone) === phone))
          reject('This mobile number belongs to an existing client. Select that client.');
        if ((command.version.chargeableExtras ?? []).reduce((total, row) => total + toPaise(row.value), 0) > toPaise(command.version.extras))
          reject('Chargeable services exceed the saved extras total.');
        if (q || lead || command.clientId) clientFor(next, clientId);
        next.clients = [...next.clients.filter((x) => x.id !== clientId), c];
        const selections =
          command.version.deliverableSelections?.map(quotationSelection);
        const v = {
          ...command.version,
          ...(selections && { deliverableSelections: selections }),
          deliverables: selections
            ? deliverableSummaries(selections)
            : command.version.deliverables.map(legacyQuotationLine),
          number: (q?.versions.at(-1)?.number ?? 0) + 1,
          date: today(),
          events: command.version.events.map((e) => ({
            ...e,
            id: uid(),
            clientId,
            crew: [],
          })),
        };
        v.events.forEach((event) => timingCheck(event));
        if (quoteTotal(v) < 0)
          reject('Discount cannot exceed the price and extras.');
        if (q && !v.change) reject('Explain what changed in this revision.');
        const quote = q ?? {
          id: uid(),
          clientId,
          versions: [],
        };
        quote.versions.push(v);
        if (!q) next.quotes.push(quote);
        if (lead) lead.estimateId = quote.id;
        return { id: quote.id };
      }
      case 'quote.accept': {
        const quote = existing(
          next.quotes.find((q) => q.id === command.id),
          'Estimate not found.',
        );
        if (quote.format === 'structured')
          reject(
            'Structured booking conversion will require the agreed payment schedule integration.',
          );
        if (quote.bookingId) {
          if (quote.accepted !== command.version)
            reject('A different version has already been accepted.');
          return { id: quote.bookingId };
        }
        const version = existing(
          quote.versions.find((item) => item.number === command.version),
          'Choose a valid estimate version to accept.',
        );
        const issued = next.documents.find(
          (doc) =>
            doc.kind === 'Estimate / Quotation' &&
            doc.estimateId === quote.id &&
            doc.note.startsWith(`Version ${version.number} · `),
        );
        if (!issued)
          reject(
            'Issue this estimate version before recording client acceptance.',
          );
        if (!command.clientAccepted)
          reject('Confirm the client accepted this issued version.');
        if (!issued.paymentSchedule)
          reject(
            'This issued revision has no saved payment schedule. Issue a new revision and confirm the client accepted it.',
          );
        if (command.recordOnly) {
          quote.accepted = version.number;
          return { id: quote.id };
        }
        if ((issued.separateBookingConfirmation || quote.accepted !== undefined) && quote.accepted !== version.number)
          reject('Record client acceptance for this revision first.');
        issued.events.forEach(timingCheck);
        const accepted = acceptQuote(
          next,
          quote,
          version.number,
          issued,
          issued.paymentSchedule,
          version.deliverableSelections,
        );
        Object.assign(next, accepted.next);
        return { id: accepted.booking.id };
      }
      case 'quote.issue': {
        const quote = existing(
          next.quotes.find((q) => q.id === command.id),
          'Estimate not found.',
        );
        if (quote.format === 'structured')
          reject('Structured estimates are available as staff previews only.');
        const v = existing(
          quote.versions.find((v) => v.number === command.version),
          'Estimate version not found.',
        );
        const prefix = `Version ${v.number} · `;
        const snapshot = next.documents.find(
          (d) =>
            d.kind === 'Estimate / Quotation' &&
            d.estimateId === quote.id &&
            d.note.startsWith(prefix),
        );
        if (snapshot) return { id: snapshot.id };
        v.events.forEach(timingCheck);
        const total = quoteTotal(v);
        const terms = v.paymentTerms ?? [];
        if (total > 0 && !terms.length)
          reject('Add payment milestones to a new revision before issuing.');
        unique(terms.map((term) => term.id), 'payment milestones');
        if (terms.some((term) => !term.paymentTrigger || (term.mode === 'remaining' ? term.value !== 0 : !term.value)))
          reject('Choose a trigger and a positive value for each payment milestone.');
        if (terms.length && terms.every((term) => term.mode === 'percentage') &&
          terms.reduce((sum, term) => sum + term.value, 0) !== 10000)
          reject('Percentage payment milestones must total 100%.');
        const amounts = calculateMilestones(toPaise(total), terms);
        const paymentSchedule = terms.map((term, index) => ({
          id: term.id,
          label: term.name,
          paymentTrigger: term.paymentTrigger,
          amount: amounts[index].amountPaise / 100,
          ...(term.mode === 'percentage' && { percentage: term.value / 100 }),
        }));
        const validityDays = next.settings.quotationValidityDays;
        const validUntil = validityDays
          ? (() => {
              const date = new Date(v.date + 'T00:00:00Z');
              date.setUTCDate(date.getUTCDate() + validityDays);
              return date.toISOString().slice(0, 10);
            })()
          : undefined;
        quote.number ||= next.documents.find((doc) =>
          doc.kind === 'Estimate / Quotation' && doc.estimateId === quote.id && doc.number
        )?.number || nextDocumentNumber(next, 'Estimate / Quotation');
        const doc = issue(
          next,
          {
            kind: 'Estimate / Quotation',
            client: clientFor(next, quote.clientId),
            date: v.date,
            events: v.events,
            ...(crewTotal(v.events) > 0 && { crewLayout: 1 as const }),
            deliverables: v.deliverables,
            total,
            paymentSchedule,
            ...(command.separateBookingConfirmation && { separateBookingConfirmation: true as const }),
            received: 0,
            ...(validUntil && { validUntil }),
            rows: [
              { label: 'Package', value: v.price },
              ...(v.chargeableExtras ?? []),
              {
                label: 'Extras',
                value: (toPaise(v.extras) - (v.chargeableExtras ?? []).reduce((sum, row) => sum + toPaise(row.value), 0)) / 100,
              },
              ...(v.discount > 0
                ? [{ label: 'Discount', value: -v.discount }]
                : []),
            ],
            note: prefix + v.terms,
            terms: v.terms,
            estimateId: quote.id,
          },
          quote.number,
        );
        next.documents.push(doc);
        return { id: doc.id };
      }
      case 'booking.change': {
        const booking = bookingFor(next, command.id);
        editBooking(booking);
        if (booking.acceptedOn)
          reject(
            'Use accepted booking operations. Scope changes require an amendment.',
          );
        const change = command.change;
        if (change.kind === 'cancel') booking.status = 'Cancelled';
        else {
          const event = existing(
            booking.events.find((e) => e.id === change.eventId),
            'Booking event not found.',
          );
          if (change.kind === 'schedule') {
            const updated = {
              ...event,
              date: change.date,
              start: change.start,
              end: change.end,
              endDate: change.endDate || undefined,
              venue: change.venue,
            };
            timingCheck(updated);
            checkCrew(next, updated);
            Object.assign(event, updated);
          } else event.coverage = [...new Set(change.coverage)];
        }
        booking.activity.push(
          `${{ schedule: 'Reschedule', coverage: 'Revise coverage', cancel: 'Cancel booking' }[change.kind]} · ${command.reason} · ${dateLabel(today())}`,
        );
        return { id: booking.id };
      }
      case 'booking.complete': {
        const b = bookingFor(next, command.id);
        editBooking(b);
        if (
          !b.deliverables.length ||
          b.deliverables.some((d) => d.stage !== 'Delivered')
        )
          reject(
            'Mark all deliverables delivered before completing this booking.',
          );
        b.status = 'Completed';
        b.completedOn = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Kolkata',
        }).format(new Date());
        b.activity.push('Booking completed');
        return { id: b.id };
      }
      case 'shoot.create': {
        clientFor(next, command.clientId);
        const shoot = {
          ...command.event,
          clientId: command.clientId,
          id: uid(),
          crew: [],
        };
        timingCheck(shoot);
        next.shoots.push(shoot);
        return { id: shoot.id };
      }
      case 'shoot.reschedule': {
        const shoot = existing(
          next.shoots.find((s) => s.id === command.id),
          'Shoot not found.',
        );
        const updated = { ...shoot, ...command.schedule };
        timingCheck(updated);
        checkCrew(next, updated);
        Object.assign(shoot, updated);
        return { id: shoot.id };
      }
      case 'shoot.crew': {
        if (
          next.bookings.some(
            (b) => b.acceptedOn && b.events.some((e) => e.id === command.id),
          )
        )
          reject('Use event work assignments.');
        const shoot = existing(
          allShoots(next).find((s) => s.id === command.id),
          'Shoot not found.',
        );
        if (
          command.crew.some(
            (name) =>
              !next.settings.team.some(
                (t) =>
                  t.name === name && (!t.inactive || shoot.crew.includes(name)),
              ),
          )
        )
          reject('Choose active crew from Team Members.');
        const crew = [...new Set(command.crew)];
        checkCrew(next, { ...shoot, crew });
        shoot.crew = crew;
        next.bookings
          .find((b) => b.events.some((e) => e.id === shoot.id))
          ?.activity.push('Crew updated · ' + shoot.name);
        return { id: shoot.id };
      }
      case 'delivery.update': {
        const b = bookingFor(next, command.bookingId);
        if (b.acceptedOn) reject('Use Editing & Delivery.');
        editBooking(b);
        const item = existing(
          b.deliverables.find((d) => d.id === command.id),
          'Delivery item not found.',
        );
        if (actor.role === 'editor') {
          const member = next.settings.team.find(
            (m) => m.id === actor.memberId && m.role === 'Editor',
          );
          if (
            !member ||
            item.owner !== member.name ||
            command.owner !== item.owner ||
            command.due !== item.due ||
            ['Approved', 'Printing', 'Delivered'].includes(command.stage) ||
            ['Approved', 'Printing', 'Delivered'].includes(item.stage)
          )
            throw new WorkspaceError(
              403,
              'Editors may submit selections and designs for their own assignments. The Owner confirms approval, printing and delivery.',
            );
        }
        if (
          command.owner &&
          !next.settings.team.some(
            (t) =>
              t.name === command.owner &&
              (!t.inactive || item.owner === command.owner),
          )
        )
          reject('Choose an owner from the Studio team.');
        const step = stages.indexOf(command.stage) - stages.indexOf(item.stage);
        if (step < 0 || step > 1)
          reject('Advance through delivery stages one at a time.');
        if (command.stage !== 'In editing' && command.selected < 1)
          reject('Record at least one selection.');
        Object.assign(item, {
          owner: command.owner,
          due: command.due,
          selected: command.selected,
          stage: command.stage,
        });
        b.activity.push(item.name + ' · ' + item.stage);
        return { id: item.id };
      }
      case 'payment.record': {
        const b = bookingFor(next, command.bookingId);
        if (b.acceptedOn) reject('Use Billing to record structured payments.');
        if (
          (command.kind === 'Refund' && command.amount >= 0) ||
          (command.kind === 'Payment' && command.amount <= 0) ||
          (command.kind !== 'Payment' && !command.note)
        )
          reject(
            'Enter a valid amount and a reason for a correction or refund.',
          );
        const tx = recordPayment(next, b, {
          milestoneId: command.milestoneId,
          amount: command.amount,
          date: command.date,
          mode: command.mode,
          note: command.note,
          kind: command.kind,
        });
        if (!tx)
          reject(
            'Amount must be within the milestone’s remaining or previously received amount.',
          );
        Object.assign(next, tx.next);
        return { id: tx.receipt.id };
      }
      case 'expense.create': {
        if (command.jobId && command.bookingId)
          reject('Select one expense project.');
        if (command.bookingId) bookingFor(next, command.bookingId);
        const expense = {
          ...(command.jobId && { jobId: command.jobId }),
          id: uid(),
          bookingId: command.bookingId,
          vendor: command.vendor,
          ...(command.reference && { reference: command.reference }),
          category: command.category,
          total: command.total,
          transactions: [],
          date: command.date,
        };
        next.expenses.push(expense);
        return { id: expense.id };
      }
      case 'expense.pay': {
        const expense = existing(
          next.expenses.find((e) => e.id === command.id),
          'Expense not found.',
        );
        if (
          Math.round((expensesPaid(expense) + command.amount) * 100) >
          Math.round(expense.total * 100)
        )
          reject('Amount exceeds the vendor balance.');
        const voucher = issue(next, {
          kind: 'Expense Voucher',
          client: { id: expense.id, name: expense.vendor, phone: '', address: '', couple: '' },
          bookingId: expense.bookingId || undefined,
          jobId: expense.jobId,
          date: command.date,
          total: expense.total,
          received: (toPaise(expensesPaid(expense)) + toPaise(command.amount)) / 100,
          events: [],
          deliverables: [],
          rows: [{ label: expense.category, value: command.amount, date: command.date }],
          note: expense.reference || '',
        });
        expense.transactions.push({ date: command.date, amount: command.amount, voucherId: voucher.id });
        next.documents.push(voucher);
        return { id: expense.id };
      }
      case 'bill.issue':
        return issueBill(next, bookingFor(next, command.id));
      case 'settings.save': {
        const series = ['estimate', 'booking', 'receipt', 'invoice'] as const;
        const prefixes = series.map((key) => documentPrefix(key, command.settings).toUpperCase());
        if (series.some((key) => documentPrefix(key, command.settings) !== documentPrefix(key, next.settings)) && (
          new Set(prefixes).size !== prefixes.length ||
          prefixes.some((prefix) => !/^[A-Z][A-Z _.-]{0,23}$/.test(prefix)) ||
          Object.entries(documentSeries).some(([key, prefix]) => !series.some((configured) => configured === key) && prefixes.includes(prefix)) ||
          prefixes.includes('TM-')
        )) reject('Document prefixes must be distinct and use letters, spaces, dots, underscores or hyphens.');

        for (const list of [command.settings.team, command.settings.packages]) {
          if (
            new Set(list.map((x) => x.id)).size !== list.length ||
            new Set(list.map((x) => x.name.toLowerCase())).size !== list.length
          )
            reject('Use unique names and IDs in team and package lists.');
        }
        const original = next.settings.team;
        for (const member of original) {
          const updated = command.settings.team.find((x) => x.id === member.id);
          if (updated?.name !== member.name) {
            const assigned =
              next.bookings.some((b) =>
                b.deliverables.some((d) => d.owner === member.name),
              ) || allShoots(next).some((s) => s.crew.includes(member.name));
            if (assigned)
              reject(
                'Reassign the crew and deliveries before renaming or removing ' +
                  member.name +
                  '.',
              );
          }
        }
        next.settings = command.settings;
        return {};
      }
    }
  }
  const result = apply();
  return { data: next, result };
}

export function viewFor(data: StudioData, actor: Actor): StudioData {
  if (actor.role === 'owner' || actor.role === 'manager') {
    const {
      clients,
      leads,
      quotes,
      bookings,
      shoots,
      payments,
      expenses,
      documents,
      settings,
      finance,
      documentSequences,
    } = data;
    return {
      clients,
      leads,
      quotes,
      bookings,
      shoots,
      payments,
      expenses,
      documents,
      settings,
      finance,
      documentSequences,
    };
  }
  if (actor.role === 'portfolio-editor') return blankWorkspace();
  const name = data.settings.team.find(
    (member) => member.id === actor.memberId && member.role === 'Editor',
  )?.name;
  return {
    ...blankWorkspace(),
    bookings: data.bookings
      .filter(
        (b) =>
          b.status === 'Confirmed' &&
          name &&
          b.deliverables.some((item) => item.owner === name),
      )
      .map((b) => ({
        id: b.id,
        status: b.status,
        deliverables: b.deliverables.filter((item) => item.owner === name),
        clientId: '',
        estimateId: '',
        version: 0,
        total: 0,
        events: [],
        milestones: [],
        activity: [],
        orderId: '',
        date: '',
      })),
  };
}

export function blankWorkspace(): StudioData {
  return {
    clients: [],
    leads: [],
    quotes: [],
    bookings: [],
    shoots: [],
    payments: [],
    expenses: [],
    documents: [],
    settings: structuredClone(emptySettings),
  };
}
