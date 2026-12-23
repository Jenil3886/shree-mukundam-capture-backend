import {
  claimNumber,
  nextSeriesNumber,
  prepareDocumentSequences,
  teamDocumentSeries,
} from './documentNumbers.js';
import { documentDay, teamDocumentFilename } from './documentNames.js';
import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { MongoClient, ClientSession } from 'mongodb';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import type { Assignment } from './assignments.js';
import type { Settings } from './workspaceModel.js';
import { WorkspaceError } from './workspaceCommands.js';

const units = [
  'Assignment',
  'Booking',
  'Function',
  'Day',
  'Shift',
  'Hour',
  'Edited photo',
  'Retouched photo',
  'Video',
  'Reel',
  'Film',
  'Album',
  'Album page',
  'Custom',
  'Editing job',
] as const;
const arrangements = [
  'Freelancer',
  'Internal per assignment',
  'Fixed salary',
  'Core partner',
  'External collaborator',
] as const;
const categories = [
  'Extra hours',
  'Event coverage',
  'Editing',
  'Revision',
  'Travel',
  'Food',
  'Equipment',
  'Other',
] as const;
const kinds = [
  'Member statement',
  'Settlement summary',
  'Payment acknowledgement',
  'Salary slip',
] as const;
const key = z.uuid(),
  text = z.string().trim().min(1).max(300),
  date = z.iso.date(),
  amount = z.int().min(1).max(100000000000),
  optional = z.string().trim().max(300).default('');
const line = z.strictObject({ assignment: key, amount });
const splits = z.array(line).max(100);
type Split = z.infer<typeof line>;
const operations = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('basis'),
    basis: z.enum(arrangements),
    reason: text,
  }),
  z.strictObject({
    type: z.literal('rate'),
    role: text,
    service: optional,
    unit: z.enum(units),
    rate: amount,
    effective: date,
  }),
  z.strictObject({ type: z.literal('retire'), source: key, reason: text }),
  z.strictObject({
    type: z.literal('terms'),
    assignment: key,
    unit: z.enum(units),
    quantity: z.number().positive().max(1000000),
    rate: amount,
    service: optional,
    due: date.optional(),
    extra: z.boolean().default(false),
    reason: text,
    propose: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal('exclude'),
    assignment: key,
    coverage: z.enum([
      'Salary covered',
      'Partner covered',
      'Unpaid by agreement',
    ]),
    reason: text,
  }),
  z.strictObject({ type: z.literal('approve'), assignment: key }),
  z.strictObject({
    type: z.literal('adjust'),
    assignment: key,
    amount,
    category: z.enum(categories),
    kind: z.enum(['Extra', 'Reimbursement', 'Reduction']),
    proof: optional,
    reason: text,
    checked: z.boolean().default(false),
  }),
  z.strictObject({
    type: z.literal('close'),
    assignment: key,
    fee: z.int().min(0).max(100000000000),
    reason: text,
  }),
  z.strictObject({
    type: z.literal('pay'),
    date,
    amount,
    mode: z.enum(['Cash', 'UPI', 'Bank Transfer']),
    reference: optional,
    note: optional,
    lines: splits,
    advance: z.boolean().default(false),
    repeat: optional,
  }),
  z.strictObject({
    type: z.literal('apply'),
    source: key,
    lines: splits.min(1),
  }),
  z.strictObject({
    type: z.literal('reverse'),
    source: key,
    assignment: key.optional(),
    amount,
    reason: text,
    kind: z.enum(['Correction', 'Refund', 'Release to advance']),
  }),
  z.strictObject({
    type: z.literal('issue'),
    kind: z.enum(kinds),
    source: key.optional(),
    month: z
      .string()
      .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/)
      .optional(),
  }),
]);
const request = z.strictObject({
  requestId: key,
  version: text,
  member: key,
  operation: operations,
});
type Operation = z.infer<typeof operations>;
type Terms = Extract<Operation, { type: 'terms' }>;
type Snapshot = {
  project: string;
  role: string;
  projectId: string;
  bookingId?: string;
  eventId?: string;
  label: string;
  events: string[];
  basis: string;
  memberName: string;
  tasks: string[];
  pagesPerUnit?: number;
};
type Paper = {
  number: string;
  title: string;
  issuedOn?: string;
  period?: string;
  references?: string[];
  studio: Pick<Settings, 'name' | 'address' | 'email' | 'contacts'>;
  member: string;
  phone: string;
  date: string;
  method: string;
  rows: {
    label: string;
    amount: number;
    detail?: string;
    allocation?: boolean;
  }[];
  paid: number;
  outstanding: number;
  credit: number;
  approved: number;
  earned: number;
  amount?: number;
};
export type TeamEntry = {
  claim?: string;
  _id: string;
  seq: number;
  actor: string;
  at: string;
  member: string;
  digest: string;
  op: Operation | { type: 'earn'; assignment: string; quantity: number };
  snapshot?: Snapshot;
  earned?: number;
  approved?: number;
  paper?: Paper;
  settled?: string[];
};
type Entry = TeamEntry;
const fail = (msg: string, status = 422): never => {
  throw new WorkspaceError(status, msg);
};
function must<T>(value: T | null | undefined): T {
  return value ?? fail('Team record not found.', 404);
}
const today = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
function total(ns: number[]) {
  const value = ns.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(value)) fail('Amount outside the supported range.');
  return value;
}
function product(quantity: number, rate: number) {
  const value = quantity * rate;
  if (!Number.isSafeInteger(value) || value > 100000000000)
    fail('Use an exact amount in paise within the supported range.');
  return value;
}
const taskKey = (e: Entry) =>
  'assignment' in e.op ? e.op.assignment : undefined;
const norm = (s: string) => s.trim().toLowerCase();
const piece = (u: string) =>
  units.slice(6, 13).includes(u as (typeof units)[number]);
const money = (p: number) =>
  (p / 100).toLocaleString('en-IN', { style: 'currency', currency: 'INR' });
const sumLine = (lines: Split[], id: string) =>
  total(lines.filter((l) => l.assignment === id).map((l) => l.amount));

// Original transfers never change. Later applications and reversals are separate postings.
function transfers(events: Entry[]) {
  return events.flatMap((e) => {
    const p = e.op;
    if (p.type !== 'pay') return [];
    const lines = [...p.lines];
    let net = p.amount;
    for (const { op } of events) {
      if (!('source' in op) || op.source !== e._id) continue;
      if (op.type === 'apply') lines.push(...op.lines);
      if (op.type === 'reverse') {
        if (op.kind !== 'Release to advance') net -= op.amount;
        if (op.assignment)
          lines.push({ assignment: op.assignment, amount: -op.amount });
      }
    }
    const allocations = [...new Set(lines.map((l) => l.assignment))]
      .map((assignment) => ({ assignment, amount: sumLine(lines, assignment) }))
      .filter((l) => l.amount > 0);
    return [
      {
        ...p,
        id: e._id,
        member: e.member,
        number: e.paper?.number,
        net,
        allocations,
        available: net - total(allocations.map((l) => l.amount)),
      },
    ];
  });
}
type Work = ReturnType<typeof buildWork>[number];
export function buildWork(
  tasks: Assignment[],
  jobs: { _id: string; bookingId?: string; state: string; ref: string }[],
  cancelled: string[],
) {
  return tasks.flatMap((a) => {
    if (!a.memberId) return [];
    const job = jobs.find((j) => j._id === a.scope.projectId);
    const bookingId =
      a.scope.kind === 'booking' ? a.scope.projectId : job?.bookingId;
    return [
      {
        id: a._id,
        member: a.memberId,
        memberName: a.memberName || '',
        project: a.project,
        projectId: a.scope.projectId,
        bookingId,
        role: a.role,
        kind: a.scope.kind,
        eventId: a.scope.eventId,
        label: a.editing
          ? [job?.ref, a.editing.name, a.editing.batch ? 'Revision' : '']
              .filter(Boolean)
              .join(' · ')
          : a.intervals.map((i) => i.name).join(' / '),
        events: a.intervals.map((i) => i.eventId),
        status: a.status,
        stopped:
          ['Replaced', 'Cancelled'].includes(a.status) ||
          job?.state === 'Cancelled' ||
          cancelled.includes(bookingId || ''),
        accepted: a.editing?.accepted ?? a.accepted?.length ?? 0,
        quantity: a.editing?.quantity ?? a.intervals.length,
        unit: a.editing?.unit,
        date: a.editing?.due || a.intervals[0]?.start.slice(0, 10) || '',
        batch: a.editing?.batch,
      },
    ];
  });
}
// Fixed and time agreements earn once. Unit agreements earn only the cumulative accepted delta.
function target(t: Terms, s: Snapshot, work: Work[]) {
  const tasks = s.tasks.map((id) => must(work.find((w) => w.id === id)));
  const a = tasks[0];
  if (t.unit === 'Album page')
    return Math.min(a.accepted * (s.pagesPerUnit || 1), t.quantity);
  if (piece(t.unit)) return Math.min(a.accepted, t.quantity);
  if (t.unit === 'Function') return Math.min(t.quantity, a.accepted);
  return tasks.every((x) => x.status === 'Completed') ? t.quantity : 0;
}
export function calculate(work: Work[], events: Entry[]) {
  const payments = transfers(events);
  const rows = work.map((a) => {
    const history = events.filter((e) => taskKey(e) === a.id);
    const latest = history
      .filter((e) => e.op.type === 'terms' || e.op.type === 'exclude')
      .at(-1);
    const terms = latest?.op.type === 'terms' ? latest.op : undefined;
    const excluded =
      latest?.op.type === 'exclude' ? latest.op.coverage : undefined;
    const snapshot = latest?.snapshot;
    const coveredBy = events.findLast(
      (e) =>
        e.op.type === 'terms' &&
        e.op.assignment !== a.id &&
        e.snapshot?.tasks.includes(a.id) &&
        !events.some(
          (l) =>
            l.seq > e.seq &&
            taskKey(l) === taskKey(e) &&
            ['terms', 'exclude'].includes(l.op.type),
        ),
    )?.op;
    const closed = history.some((e) => e.op.type === 'close');
    const stopped =
      a.stopped ||
      Boolean(
        snapshot?.tasks.some((id) => work.find((w) => w.id === id)?.stopped),
      );
    const approved = total(history.map((e) => e.approved || 0)),
      earned = total(history.map((e) => e.earned || 0));
    const paid = total(payments.map((p) => sumLine(p.allocations, a.id)));
    const changes = history.filter((e) =>
      ['adjust', 'close'].includes(e.op.type),
    );
    const reimbursed = total(
      changes.map((e) =>
        e.op.type === 'adjust' && e.op.kind === 'Reimbursement'
          ? e.approved || 0
          : 0,
      ),
    );
    const adjustments = total(changes.map((e) => e.earned || 0)) - reimbursed;
    const committed = closed
      ? earned
      : (!terms || terms.propose ? 0 : product(terms.quantity, terms.rate)) +
        adjustments +
        reimbursed;
    const pending = earned - approved,
      due = approved - paid;
    const status =
      closed && !due && !pending
        ? 'Closed'
        : pending
          ? 'Pending approval'
          : due
            ? paid
              ? 'Partially paid'
              : 'Payable'
            : approved && approved === committed
              ? 'Paid'
              : excluded ||
                (coveredBy
                  ? 'Covered'
                  : terms
                    ? terms.propose
                      ? 'Proposed'
                      : 'Agreed'
                    : 'Price pending');
    return {
      ...a,
      stopped,
      terms,
      excluded,
      coveredBy: coveredBy?.type === 'terms' ? coveredBy.assignment : undefined,
      snapshot,
      closed,
      committed,
      earned,
      approved,
      paid,
      adjustments,
      reimbursed,
      pending,
      due,
      statusLabel: status,
      history: history.map((e) => e._id),
    };
  });
  return { rows, payments };
}
type Row = ReturnType<typeof calculate>['rows'][number];
function earning(
  entry: Entry,
  terms: Terms,
  s: Snapshot,
  work: Work[],
  events: Entry[],
) {
  const accepted = target(terms, s, work);
  const prior = total(
    events
      .filter(
        (e) =>
          taskKey(e) === terms.assignment &&
          ['terms', 'earn'].includes(e.op.type),
      )
      .map((e) => e.earned || 0),
  );
  entry.earned = Math.max(0, product(accepted, terms.rate) - prior);
  return accepted;
}
async function save(c: StudioCollections, session: ClientSession, e: Entry) {
  await c.teamLedger.insertOne(e, { session });
  const op = e.op;
  const actions = [
    'team.' + (op.type === 'pay' && op.advance ? 'advance' : op.type),
  ];
  if (op.type === 'pay' && op.advance && op.lines.length)
    actions.push('team.pay');
  if (e.earned && op.type === 'terms') actions.push('team.earn');
  if (e.settled?.length) actions.push('team.settled');
  for (const action of actions)
    await c.workspaceAudit.insertOne(
      {
        actor: e.actor,
        action,
        category: 'business',
        timestamp: new Date(e.at),
        target: e._id,
        operationId: e._id,
        documentNumber: e.paper?.number,
        result: 'success',
      },
      { session },
    );
}
export async function captureAcceptance(
  c: StudioCollections,
  session: ClientSession,
  a: Assignment,
  actor: string,
) {
  if (!a.memberId || (!a.accepted?.length && !a.editing?.accepted)) return;
  const events = await c.teamLedger
    .find({ member: a.memberId }, { session, projection: { paper: 0 } })
    .sort({ seq: 1 })
    .toArray();
  const last = events.filter((e) => e.snapshot?.tasks.includes(a._id)).at(-1);
  if (!last || last.op.type !== 'terms' || last.op.propose || !last.snapshot)
    return;
  const t = last.op;
  if (
    events.some(
      (e) =>
        e.seq > last.seq &&
        taskKey(e) === t.assignment &&
        ['terms', 'exclude', 'close'].includes(e.op.type),
    )
  )
    return;
  const tasks = await c.workAssignments
    .find({ _id: { $in: last.snapshot.tasks } }, { session })
    .toArray();
  const entry: Entry = {
    _id: randomUUID(),
    member: a.memberId,
    actor,
    at: new Date().toISOString(),
    digest: 'operational',
    seq: 0,
    op: { type: 'earn', assignment: t.assignment, quantity: 0 },
  };
  const quantity = earning(
    entry,
    t,
    last.snapshot,
    buildWork(tasks, [], []),
    events,
  );
  if (!entry.earned) return;
  entry.op = { type: 'earn', assignment: t.assignment, quantity };
  entry.seq = must(
    await c.workspaceData.findOneAndUpdate(
      { _id: 'studio' },
      { $inc: { teamRevision: 1 } },
      { session, returnDocument: 'after', projection: { teamRevision: 1 } },
    ),
  ).teamRevision!;
  await save(c, session, entry);
}

async function read(
  c: StudioCollections,
  session: ClientSession,
  summary = false,
) {
  const w = await c.workspaceData.findOne(
    { _id: 'studio' },
    {
      session,
      ...(summary && {
        projection: {
          revision: 1,
          teamRevision: 1,
          scheduleRevision: 1,
          'data.settings.team.id': 1,
          'data.settings.team.name': 1,
          'data.bookings.id': 1,
          'data.bookings.status': 1,
        },
      }),
    },
  );
  const profiles = await c.teamMembers
    .find(
      {},
      {
        session,
        projection: { name: 1, phone: 1, type: 1, roles: 1, skills: 1 },
      },
    )
    .toArray();
  const jobs = await c.editingJobs
    .find({}, { session, projection: { bookingId: 1, ref: 1, state: 1 } })
    .toArray();
  const tasks = await c.workAssignments
    .find(
      { memberId: { $exists: true } },
      { session, projection: { history: 0, notes: 0 } },
    )
    .toArray();
  const events = await c.teamLedger
    .find({}, { session, projection: { 'paper.rows': 0 } })
    .sort({ seq: 1 })
    .toArray();
  const members = (w?.data.settings.team || []).map((m) => {
    const profile = profiles.find((p) => p._id === m.id);
    const op = events.findLast(
      (e) => e.member === m.id && e.op.type === 'basis',
    )?.op;
    return {
      id: m.id,
      name: profile?.name || m.name,
      phone: profile?.phone || '',
      roles: profile?.roles || [],
      skills: profile?.skills || [],
      basis:
        op?.type === 'basis'
          ? op.basis
          : profile?.type === 'Internal'
            ? 'Internal · unspecified'
            : profile?.type || 'Unspecified',
    };
  });
  const work = buildWork(
    tasks,
    jobs,
    w?.data.bookings.filter((b) => b.status === 'Cancelled').map((b) => b.id) ||
      [],
  );
  const rates = events.flatMap((e) =>
    e.op.type === 'rate' &&
    !events.some((l) => l.op.type === 'retire' && l.op.source === e._id)
      ? [{ ...e.op, id: e._id, member: e.member }]
      : [],
  );
  const ledger = {
    units,
    arrangements,
    categories,
    kinds,
    version: [
      w?.teamRevision || 0,
      w?.scheduleRevision || 0,
      w?.revision || 0,
    ].join('/'),
    members,
    rates,
    ...calculate(work, events),
    events: events.map(
      ({
        _id,
        op,
        member,
        paper,
        actor,
        at,
        earned,
        approved,
        settled,
        snapshot,
      }) => ({
        id: _id,
        op,
        member,
        number: paper?.number,
        title: paper?.title,
        actor,
        at,
        earned,
        approved,
        settled,
        snapshot,
      }),
    ),
  };
  return { w, events, work, ledger };
}
type State = Awaited<ReturnType<typeof read>>;
function validateTerms(op: Terms, r: Row, rows: Row[]) {
  if ((r.stopped && r.status !== 'Completed') || r.closed || r.coveredBy)
    fail('Select active or completed work.');
  const u = op.unit;
  const quantity = op.quantity;
  if (!Number.isInteger(quantity * (u === 'Day' ? 2 : u === 'Hour' ? 4 : 1)))
    fail('Use whole units, half-days or quarter-hours.');
  if (
    ['Assignment', 'Custom', 'Booking', 'Editing job'].includes(u) &&
    quantity !== 1
  )
    fail('Fixed compensation requires one unit.');
  if (u === 'Booking' && (r.kind !== 'booking' || r.eventId))
    fail('Select a booking-wide assignment.');
  if (u === 'Function' && (r.kind === 'editing' || quantity !== r.quantity))
    fail('Match the number of assigned functions.');
  const byAlbum = u === 'Album page' && /^albums?$/i.test(r.unit || '');
  if (byAlbum && quantity % r.quantity !== 0)
    fail('Enter a whole number of agreed pages per assigned album.');
  if (
    piece(u) &&
    (r.kind !== 'editing' || (!byAlbum && quantity !== r.quantity))
  )
    fail('Match the editing quantity allocated to this member.');
  if (u === 'Editing job' && r.kind !== 'editing') fail('Select editing work.');
  product(quantity, op.rate);
  const grouped =
    u === 'Editing job'
      ? rows.filter(
          (x) =>
            x.kind === 'editing' &&
            x.projectId === r.projectId &&
            !x.stopped &&
            !x.batch,
        )
      : [r];
  if (
    !grouped.includes(r) ||
    grouped.some(
      (x) =>
        x.id !== r.id &&
        (x.terms ||
          (x.coveredBy && x.coveredBy !== r.id) ||
          x.excluded ||
          x.committed),
    )
  )
    fail(
      'Editing work already covered. Use a separate assignment or adjustment.',
    );
  if (
    r.kind !== 'editing' &&
    rows.some(
      (x) =>
        x.id !== r.id &&
        x.terms &&
        (!x.closed || x.earned) &&
        x.kind !== 'editing' &&
        x.projectId === r.projectId &&
        norm(x.snapshot?.role || x.role) === norm(r.role) &&
        (x.snapshot?.events || x.events).some((i) => r.events.includes(i)),
    )
  )
    fail('This role and function already have an agreement for this member.');
  return grouped.map((a) => a.id);
}
function processEntry(e: Entry, state: State) {
  const { work, events, ledger } = state;
  const member = must(ledger.members.find((m) => m.id === e.member));
  const rows = ledger.rows.filter((r) => r.member === e.member);
  const payments = ledger.payments.filter((p) => p.member === e.member);
  const op = e.op;
  const history = events.filter((t) => t.member === e.member);
  const row = (id: string) => must(rows.find((r) => r.id === id));
  const transfer = (id: string) => must(payments.find((p) => p.id === id));
  function check(lines: Split[], balance: number) {
    if (lines.length !== new Set(lines.map((l) => l.assignment)).size)
      fail('Combine duplicate lines.');
    for (const l of lines)
      if (l.amount > row(l.assignment).due)
        fail('Allocation exceeds the approved balance.');
    const left = balance - total(lines.map((l) => l.amount));
    if (left < 0) fail('Allocation exceeds funds.');
    return left;
  }
  if (op.type === 'rate') {
    if (
      ledger.rates.some(
        (r) =>
          r.member === e.member &&
          norm(r.role) === norm(op.role) &&
          norm(r.service) === norm(op.service) &&
          r.unit === op.unit &&
          r.effective === op.effective &&
          r.rate === op.rate,
      )
    )
      fail('This rate already exists.', 409);
  } else if (op.type === 'retire') {
    must(ledger.rates.find((r) => r.member === e.member && r.id === op.source));
  } else if (op.type === 'pay') {
    if (op.date > today()) fail('Choose a payment date up to today.');
    const remainder = check(op.lines, op.amount);
    if (Boolean(remainder) !== op.advance)
      fail('Explicitly authorize any unallocated advance.');
    if (
      op.reference &&
      ledger.payments.some((p) => norm(p.reference) === norm(op.reference))
    )
      fail('Transaction reference already used.', 409);
    if (
      !op.reference &&
      !op.repeat &&
      payments.some(
        (p) =>
          p.amount === op.amount && p.date === op.date && op.mode === p.mode,
      )
    )
      fail(
        'Similar transfer found. Give a repeat reason if this is a separate payment.',
        409,
      );
  } else if (op.type === 'apply') {
    check(op.lines, transfer(op.source).available);
  } else if (op.type === 'reverse') {
    const p = transfer(op.source);
    if (!op.assignment && op.kind === 'Release to advance')
      fail('Select an applied allocation.');
    if (
      op.amount >
      (op.assignment ? sumLine(p.allocations, op.assignment) : p.available)
    )
      fail('Amount exceeds remaining original funds.');
  } else if (op.type === 'issue') {
    if (op.kind === 'Payment acknowledgement') transfer(must(op.source));
    else if (op.source) fail('Unexpected transfer.');
    if (op.kind === 'Salary slip') {
      if (
        member.basis !== 'Fixed salary' ||
        !op.month ||
        op.month > documentDay().slice(0, 7)
      )
        fail(
          'Choose a current or past salary period for a fixed-salary team member.',
        );
      if (
        !payments.some(
          (payment) => payment.date.startsWith(op.month!) && payment.net > 0,
        )
      )
        fail('Record a payment for this salary period before issuing a slip.');
    } else if (op.month) fail('A salary period is only used on salary slips.');
  } else if ('assignment' in op) {
    const r = row(op.assignment);
    if (op.type === 'terms' || op.type === 'exclude') {
      if (
        r.coveredBy ||
        r.closed ||
        r.earned ||
        history.some((x) => taskKey(x) === r.id && x.earned)
      )
        fail('Accepted or covered work requires a separate adjustment.');
      if (op.type === 'exclude') {
        if (
          (op.coverage === 'Salary covered' &&
            member.basis !== 'Fixed salary') ||
          (op.coverage === 'Partner covered' && member.basis !== 'Core partner')
        )
          fail('Review the member payment basis.');
      } else {
        if (
          ['Fixed salary', 'Core partner'].includes(member.basis) &&
          !op.extra
        )
          fail('Explicit extra compensation approval is required.');
        if (r.batch && !op.extra) fail('Authorize revision work separately.');
        if (r.terms && !r.terms.propose && op.propose)
          fail('An agreement cannot return to proposal.');
        const tasks = validateTerms(op, r, rows);
        e.snapshot = {
          tasks,
          ...(op.unit === 'Album page' && {
            pagesPerUnit: op.quantity / r.quantity,
          }),
          project: r.project,
          projectId: r.projectId,
          bookingId: r.bookingId,
          eventId: r.eventId,
          events: r.events,
          role: r.role,
          memberName: member.name,
          basis: member.basis,
          label: r.label,
        };
        if (!op.propose) earning(e, op, e.snapshot, work, events);
      }
    } else if (op.type === 'approve') {
      if (!r.pending || (r.stopped && !r.closed))
        fail('Review cancellation or check pending earnings.');
      e.approved = r.pending;
    } else if (op.type === 'adjust') {
      if (
        r.closed ||
        r.stopped ||
        r.coveredBy ||
        (!r.excluded && (!r.terms || r.terms.propose))
      )
        fail('Select agreed work or review cancellation.');
      if (op.kind === 'Reimbursement') {
        if (!op.checked || !op.proof)
          fail('Verify against Expenses and enter the unique claim reference.');
        if (
          events.some(
            (x) =>
              x.op.type === 'adjust' && norm(x.op.proof) === norm(op.proof),
          )
        )
          fail('Claim reference already reimbursed.', 409);
        e.claim = norm(op.proof);
        if (
          state.w?.data.expenses.some(
            (x) =>
              norm(x.id) === e.claim || x.reference?.toLowerCase() === e.claim,
          )
        )
          fail('Expense already recorded.');
      } else if (op.proof) fail('Only reimbursements have claim references.');
      if (
        op.kind === 'Reduction' &&
        op.amount > Math.min(r.due, r.approved - r.reimbursed)
      )
        fail(
          'Only unpaid approved compensation can be reduced. Correct payments first.',
        );
      if (history.some((x) => JSON.stringify(x.op) === JSON.stringify(op)))
        fail('Adjustment already recorded. Use a distinct reason.', 409);
      e.earned = e.approved = op.kind === 'Reduction' ? -op.amount : op.amount;
    } else if (op.type === 'close') {
      if (!r.stopped || r.closed || r.coveredBy)
        fail('Select cancelled or replaced work requiring settlement.');
      e.earned = op.fee;
      e.approved = op.fee + r.pending;
    }
  }
  if (op.type === 'pay' || op.type === 'apply')
    e.settled = op.lines
      .filter((l) => row(l.assignment).due === l.amount)
      .map((l) => l.assignment);
  if (['pay', 'issue', 'reverse', 'apply'].includes(op.type)) {
    const after = calculate(work, [...events, e]);
    const own = after.rows.filter((x) => x.member === e.member);
    const paid = after.payments.filter((p) => p.member === e.member);
    const studioData = must(state.w).data;
    const studio = studioData.settings;
    const { name, email, address, contacts } = studio;
    const title =
      op.type === 'issue'
        ? op.kind
        : op.type === 'pay'
          ? 'Payment voucher'
          : op.type === 'reverse'
            ? op.kind
            : 'Advance allocation';
    const period =
      op.type === 'issue' && op.kind === 'Salary slip' ? op.month : undefined;
    const periodPayments = period
      ? paid.filter((payment) => payment.date.startsWith(period))
      : [];
    const lines: Paper['rows'] = [];
    const references = new Set<string>();
    const label = (id: string) => {
      const r = row(id);
      const bookingId =
        r.snapshot?.bookingId ||
        (r.kind === 'booking' ? r.projectId : undefined);
      const order = studioData.bookings.find(
        (booking) => booking.id === bookingId,
      )?.orderId;
      const reference = studioData.documents.find(
        (doc) => doc.id === order,
      )?.number;
      if (reference) references.add(reference);
      return [
        r.snapshot?.project || r.project,
        r.snapshot?.label || r.label,
        r.snapshot?.role || r.role,
        id.slice(0, 8),
      ].join(' · ');
    };
    const source =
      op.type === 'pay'
        ? op
        : op.type === 'issue' && op.source
          ? transfer(op.source)
          : undefined;
    if (period) {
      lines.push(
        ...periodPayments.map((payment) => ({
          label: [payment.number, payment.date, payment.mode]
            .filter(Boolean)
            .join(' · '),
          amount: payment.net,
        })),
      );
    } else if (source) {
      lines.push(
        ...source.lines.map((l) => ({
          label: label(l.assignment),
          amount: l.amount,
        })),
      );
      const advance = source.amount - total(source.lines.map((l) => l.amount));
      if (advance)
        lines.push({
          label: 'Unallocated advance at payment',
          amount: advance,
        });
    } else if (op.type === 'reverse') {
      lines.push({
        label:
          transfer(op.source).number +
          ' · ' +
          (op.assignment ? label(op.assignment) : 'Advance'),
        amount: -op.amount,
      });
    } else if (op.type === 'apply') {
      lines.push(
        ...op.lines.map((l) => ({
          label: transfer(op.source).number + ' · ' + label(l.assignment),
          amount: l.amount,
        })),
      );
    } else {
      for (const r of own.filter((r) => r.committed || r.earned || r.closed)) {
        const detail = [
          'Committed ' + money(r.committed),
          'Approved ' + money(r.approved),
          'Applied ' + money(r.paid),
          'Due ' + money(r.due),
          r.adjustments ? 'Adjustments ' + money(r.adjustments) : '',
          r.reimbursed ? 'Reimbursement ' + money(r.reimbursed) : '',
        ]
          .filter(Boolean)
          .join(' · ');
        lines.push({ label: label(r.id), detail, amount: r.earned });
      }
      for (const p of paid) {
        const summary = op.type === 'issue' && op.kind === 'Settlement summary';
        const detail = [
          ...(summary
            ? p.allocations.map(
                (l) => row(l.assignment).project + ' ' + money(l.amount),
              )
            : []),
          'Available advance ' + money(p.available),
        ].join(' · ');
        lines.push({
          label: [p.number, p.date, p.mode, p.reference]
            .filter(Boolean)
            .join(' · '),
          detail,
          allocation: true,
          amount: p.net,
        });
      }
    }
    e.paper = {
      title,
      number: '', // Set only when the entry and its sequence are committed.
      issuedOn: documentDay(new Date(e.at)),
      ...(period && { period }),
      ...(references.size && { references: [...references] }),
      studio: { name, email, address, contacts },
      member: member.name,
      phone: member.phone,
      date: source?.date || today(),
      method: source
        ? [
            source.mode,
            source.reference,
            op.type === 'issue' && op.source ? transfer(op.source).number : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : '',
      rows: lines,
      amount: period
        ? total(periodPayments.map((payment) => payment.net))
        : source?.amount,
      paid: total(paid.map((p) => p.net)),
      credit: total(paid.map((p) => p.available)),
      approved: total(own.map((r) => r.approved)),
      outstanding: total(own.map((r) => r.due)),
      earned: total(own.map((r) => r.earned)),
    };
  }
}
const views = [
  'Overview',
  'Pending approvals',
  'Outstanding',
  'Upcoming settlements',
  'Partially paid',
  'Paid',
  'Advances',
  'Payment history',
  'Activity & documents',
];

const ledgerQuery = z.object({
  view: z.enum(['list', 'member', 'rates']),
  page: z.coerce.number().int().min(0).max(100000).default(0),
  tab: z.string().max(50).default(views[0]),
  assignment: z.string().max(160).optional(),
  member: z.string().max(160).optional(),
  project: z.string().max(160).optional(),
  q: z.string().max(300).optional(),
  start: z.string().max(10).optional(),
  end: z.string().max(10).optional(),
  sort: z.string().max(30).optional(),
  role: z.string().max(100).optional(),
  status: z.string().max(100).optional(),
});
function ledgerPage(
  l: Awaited<ReturnType<typeof read>>['ledger'],
  filters: z.infer<typeof ledgerQuery>,
) {
  const { member: who, project: where, assignment, page, tab } = filters;
  const names = new Map(l.members.map((m) => [m.id, m.name]));
  const name = (key: string) => names.get(key) || 'Former member';
  const label = (r: Row) =>
    [r.project, r.label, r.snapshot?.role || r.role]
      .filter(Boolean)
      .join(' · ');
  const rates = l.rates.filter((r) => r.member === who);
  if (filters.view !== 'list') {
    if (!who) throw new WorkspaceError(400, 'Choose a member.');
    return {
      ...l,
      members: l.members.filter((m) => m.id === who),
      rates,
      events: [],
      rows:
        filters.view === 'rates' ? [] : l.rows.filter((r) => r.member === who),
      payments:
        filters.view === 'rates'
          ? []
          : l.payments.filter((p) => p.member === who),
    };
  }
  const dateMatch = (d: string) =>
    (!filters.start || d >= filters.start) &&
    (!filters.end || d <= filters.end);
  const search = (s: string) =>
    s.toLowerCase().includes((filters.q || '').trim().toLowerCase());
  const match = (id: string) => !who || who === id;
  const relevant = (r: Row) =>
    match(r.member) &&
    (!assignment || assignment === r.id) &&
    (!where || r.projectId === where || r.bookingId === where);
  const account = l.rows.filter(relevant);
  const all = l.payments.filter((p) => match(p.member));
  const scope = Boolean(where || assignment);
  const paid = total(account.map((r) => r.paid));
  const metrics: [string, number][] = [
    ['Committed', total(account.map((r) => r.committed))],
    ['Earned', total(account.map((r) => r.earned))],
    ['Approved', total(account.map((r) => r.approved))],
    ['Applied', paid],
    ['Outstanding', total(account.map((r) => r.due))],
    ...(scope
      ? [
          ['Reimbursed costs', total(account.map((r) => r.reimbursed))] as [
            string,
            number,
          ],
        ]
      : ([
          ['Reimbursements', total(account.map((r) => r.reimbursed))],
          ['Net paid', total(all.map((p) => p.net))],
          ['Advances', total(all.map((p) => p.available))],
        ] as [string, number][])),
  ];
  const date = (r: Row) => r.terms?.due || r.date;
  const applicable = account.filter(
    (r) =>
      (!filters.role || filters.role === r.role) &&
      (!filters.status || filters.status === r.statusLabel),
  );
  const rowMap = new Map(l.rows.map((x) => [x.id, x]));
  const row = (id: string) => rowMap.get(id);
  const relatedIds = new Set(applicable.map((x) => x.id));
  const related = (id: string) => relatedIds.has(id);
  const limited = scope || filters.role || filters.status;
  const entries = l.events
    .slice()
    .reverse()
    .filter(
      (e) =>
        match(e.member) &&
        dateMatch(
          new Date(e.at).toLocaleDateString('en-CA', {
            timeZone: 'Asia/Kolkata',
          }),
        ) &&
        (!limited ||
          ('assignment' in e.op && related(e.op.assignment ?? '')) ||
          ('lines' in e.op &&
            e.op.lines?.some((x) => related(x.assignment)))) &&
        search(
          [
            name(e.member),
            'reason' in e.op ? e.op.reason : '',
            e.op.type,
            e.number,
            'assignment' in e.op &&
              e.op.assignment &&
              row(e.op.assignment)?.project,
          ].join(' '),
        ),
    );
  const payments = all
    .slice()
    .reverse()
    .filter(
      (p) =>
        (tab !== 'Advances' || p.available > 0) &&
        dateMatch(p.date) &&
        (!limited ||
          [...p.lines, ...p.allocations].some((x) => related(x.assignment))) &&
        search(
          [
            p.reference,
            p.mode,
            p.number,
            name(p.member),
            p.note,
            ...p.allocations.map((x) => row(x.assignment)?.project),
          ].join(' '),
        ),
    );
  const list = applicable.filter(
    (r) =>
      dateMatch(date(r)) &&
      search([label(r), name(r.member), r.status, r.statusLabel].join(' ')) &&
      (tab === views[1]
        ? r.pending > 0 || (r.stopped && !r.closed && !r.coveredBy)
        : tab === views[2]
          ? r.due > 0
          : tab === views[3]
            ? r.due > 0 && r.terms?.due
            : tab === views[4]
              ? r.due > 0 && r.paid > 0
              : tab === views[5]
                ? r.approved > 0 &&
                  !r.due &&
                  !r.pending &&
                  r.earned === r.committed
                : true),
  );
  const sort = filters.sort || 'Default';
  if (sort === 'Member') {
    list.sort((a, b) => name(a.member).localeCompare(name(b.member)));
    payments.sort((a, b) => name(a.member).localeCompare(name(b.member)));
    entries.sort((a, b) => name(a.member).localeCompare(name(b.member)));
  } else if (sort === 'Amount') {
    list.sort((a, b) => b.due - a.due);
    payments.sort((a, b) => b.net - a.net);
    entries.sort(
      (a, b) =>
        (('amount' in b.op && b.op.amount) || b.earned || 0) -
        (('amount' in a.op && a.op.amount) || a.earned || 0),
    );
  } else if (sort === 'Newest') {
    list.sort((a, b) => date(b).localeCompare(date(a)));
    payments.sort((a, b) => b.date.localeCompare(a.date));
  } else if (tab === views[3])
    list.sort((a, b) => date(a).localeCompare(date(b)));
  else
    list.sort(
      (a, b) =>
        b.pending - a.pending || b.due - a.due || b.committed - a.committed,
    );
  const activity = tab === views[8],
    cash = tab === views[6] || tab === views[7];
  const size = 12,
    n = activity ? entries.length : cash ? payments.length : list.length;
  const last = Math.max(0, Math.ceil(n / size) - 1),
    current = Math.min(page, last),
    start = current * size;

  const visibleEvents = activity ? entries.slice(start, start + size) : [];
  const visiblePayments = cash ? payments.slice(start, start + size) : [];
  const ids = new Set(
    visiblePayments.flatMap((p) => p.allocations.map((a) => a.assignment)),
  );
  const sources = new Set<string>();
  for (const e of visibleEvents) {
    if ('assignment' in e.op && e.op.assignment) ids.add(e.op.assignment);
    if ('source' in e.op && e.op.source) sources.add(e.op.source);
  }
  const options = Array.from(
    new Map(
      l.rows.map((r) => [r.projectId, { id: r.projectId, name: r.project }]),
    ).values(),
  );
  return {
    ...l,
    members: l.members.map(({ id, name, basis }) => ({ id, name, basis })),
    rates: [],
    events: visibleEvents,
    payments: visiblePayments,
    rows: activity || cash ? [] : list.slice(start, start + size),
    pageInfo: {
      metrics,
      n,
      last,
      current,
      roles: [...new Set(l.rows.map((r) => r.role))],
      statuses: [...new Set(l.rows.map((r) => r.statusLabel))],
      projects: options,
      labels: l.rows
        .filter((r) => ids.has(r.id))
        .map((r) => ({ id: r.id, label: label(r) })),
      numbers: l.payments
        .filter((p) => sources.has(p.id))
        .map((p) => ({ id: p.id, number: p.number })),
    },
  };
}
export function teamPayRoutes(c: StudioCollections, client: MongoClient) {
  const router = Router();
  router.get('/', async (_req, res) => {
    const params =
      _req.query.view === undefined
        ? undefined
        : ledgerQuery.safeParse(_req.query);
    if (params && !params.success) return res.sendStatus(400);
    const data = await client.withSession((s) =>
      s.withTransaction(async () => (await read(c, s, true)).ledger, {
        readConcern: { level: 'snapshot' },
      }),
    );
    res
      .set('Cache-Control', 'no-store')
      .json(params?.success ? ledgerPage(data, params.data) : data);
  });
  router.get('/:id', async (req, res) => {
    const entry = await c.teamLedger.findOne(
      { _id: req.params.id },
      { projection: { paper: 1, at: 1 } },
    );
    const paper = must(entry?.paper);
    const filename = teamDocumentFilename(paper, entry?.at);
    res.json({ ...paper, pdfFilename: filename });
  });
  router.post('/', async (req, res) => {
    const parsed = request.safeParse(req.body);
    if (!parsed.success)
      return fail('Check required fields, positive amounts, date and reason.');
    const { requestId, member, operation, version } = parsed.data;
    const actor = String(res.locals.workspaceActor.email);
    const digest = createHash('sha256')
      .update(JSON.stringify({ member, operation }))
      .digest('hex');
    const result = await client.withSession((s) =>
      s.withTransaction(async () => {
        // Same write lock as operational acceptance, cancellations and roster changes.
        const w = await c.workspaceData.findOneAndUpdate(
          { _id: 'studio' },
          { $inc: { teamRevision: 1 } },
          {
            session: s,
            returnDocument: 'before',
            projection: { revision: 1, scheduleRevision: 1, teamRevision: 1 },
          },
        );
        const prior = await c.teamLedger.findOne(
          { _id: requestId },
          { session: s },
        );
        if (prior) {
          if (prior.actor !== actor || prior.digest !== digest)
            fail('Request ID already used.', 409);
          await c.workspaceData.updateOne(
            { _id: 'studio' },
            { $inc: { teamRevision: -1 } },
            { session: s },
          );
          return { id: requestId, document: Boolean(prior.paper) };
        }
        if (
          !w ||
          [w.teamRevision || 0, w.scheduleRevision || 0, w.revision].join(
            '/',
          ) !== version
        )
          fail('Balances changed. Refresh and review before saving.', 409);
        const entry: Entry = {
          _id: requestId,
          member,
          actor,
          digest,
          at: new Date().toISOString(),
          op: operation,
          seq: (must(w).teamRevision || 0) + 1,
        };
        const state = await read(c, s);
        processEntry(entry, state);
        if (entry.paper) {
          const data = must(state.w).data;
          const series = teamDocumentSeries(entry.paper.title);
          await prepareDocumentSequences(c, data, s);
          entry.paper.number = nextSeriesNumber(data, series);
          await claimNumber(
            c,
            s,
            series,
            entry.paper.number,
            'team:' + entry._id,
            entry.paper.issuedOn!,
          );
          await c.workspaceData.updateOne(
            { _id: 'studio' },
            {
              $set: { 'data.documentSequences': data.documentSequences },
              $inc: { revision: 1 },
            },
            { session: s },
          );
        }
        await save(c, s, entry);
        return { id: requestId, document: Boolean(entry.paper) };
      }),
    );
    res.json(result);
  });
  return router;
}
