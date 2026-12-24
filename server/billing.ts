import {
  claimNewDocuments,
  prepareDocumentSequences,
} from './documentNumbers.js';
import { createHash, randomUUID as uid } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { MongoClient } from 'mongodb';
import type { StudioCollections } from './database.js';
import type { EditingJob } from './editing.js';
import {
  type StudioData,
  type Split,
  type Payment,
  type FinancialEvent,
  type DocumentRecord,
  toPaise,
  splits,
  netReceived,
  onMilestone,
  money,
} from './workspaceModel.js';
import { issue } from './workspaceActions.js';
import {
  projectOptions,
  financialQuery,
  financialView,
  expensePage,
  legacyPage,
} from './financeViews.js';
import { blankWorkspace, WorkspaceError } from './workspaceCommands.js';
import { hasPermission } from './permissions.js';

const day = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const id = z.uuid(),
  cash = z.int().min(0).max(100000000000),
  positive = cash.min(1),
  reason = z.string().trim().min(1).max(300),
  date = z.iso.date();
const line = z.strictObject({
  label: reason,
  unit: reason,
  units: z.int().min(1).max(1000000),
  rate: cash,
  output: id.optional(),
});
// Order forms use stable instalment names. Existing custom milestones may use UUIDs.
const milestoneId = z.union([id, z.enum(['advance', 'event', 'delivery'])]);
const split = z.strictObject({
  project: id,
  milestone: milestoneId.optional(),
  invoice: id.optional(),
  paise: positive,
});
const allocations = z.array(split).max(100);
const project = { project: id };
const op = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('agreement'),
    ...project,
    pricing: z.enum(['Package', 'Items']),
    lines: z.array(line).min(1).max(100),
    reason,
  }),
  z.strictObject({
    type: z.literal('adjust'),
    ...project,
    paise: positive,
    discount: z.boolean(),
    reason,
    source: z.string().max(100).optional(),
  }),
  z.strictObject({
    type: z.literal('draft'),
    ...project,
    due: date.optional(),
    reason,
  }),
  z.strictObject({ type: z.literal('issue'), ...project }),
  z.strictObject({ type: z.literal('void'), ...project, doc: id, reason }),
  z.strictObject({
    type: z.literal('settle'),
    ...project,
    paise: cash,
    reason,
  }),
  z.strictObject({
    type: z.literal('collect'),
    autoProject: id.optional(),
    paise: positive,
    date,
    mode: z.enum(['Cash', 'UPI', 'Bank Transfer']),
    reference: z.string().trim().max(120),
    note: z.string().trim().max(300),
    confirmDuplicate: z.boolean().optional(),
    splits: allocations,
  }),
  z.strictObject({
    type: z.literal('allocate'),
    payment: id,
    splits: allocations.min(1),
  }),
  z.strictObject({
    type: z.literal('release'),
    payment: id,
    ...project,
    paise: positive,
    reason,
  }),
  z.strictObject({
    type: z.literal('reverse'),
    payment: id,
    paise: positive,
    project: id.optional(),
    milestone: milestoneId.optional(),
    reason,
    kind: z.enum(['Correction', 'Refund']),
  }),
  z.strictObject({
    type: z.literal('timing'),
    ...project,
    milestone: milestoneId,
    due: date,
    reason,
  }),
  z.strictObject({ type: z.literal('statement') }),
]);
const request = z.strictObject({
  requestId: id,
  client: id,
  revision: z.int().nonnegative(),
  operation: op,
});
function reject(message: string, status = 422): never {
  throw new WorkspaceError(status, message);
}
function must<T>(x: T | undefined | null): T {
  if (!x) return reject('Client or record unavailable.', 404);
  return x;
}
function sum(xs: number[]) {
  const n = xs.reduce((a, b) => a + b, 0);
  if (!Number.isSafeInteger(n)) reject('Amount outside supported range.');
  return n;
}
function available(entries: Payment[], p: Payment) {
  if (p.reservedFor) return 0;
  return sum(
    entries.map((t) => toPaise(t.amount) - sum(splits(t).map((s) => s.paise))),
  );
}
export function report(d: StudioData, jobs: EditingJob[]) {
  // Index references for this one snapshot. Keep the canonical split and
  // milestone calculations, including refunds and multi-project allocations.
  const numbers = new Map(d.documents.map((doc) => [doc.id, doc.number]));
  const clients = new Map(d.bookings.map((b) => [b.id, b.clientId]));
  const byProject = new Map<string, Payment[]>();
  const reversals = new Map<string, Payment[]>();
  function append(index: Map<string, Payment[]>, key: string, p: Payment) {
    const group = index.get(key) ?? [];
    group.push(p);
    index.set(key, group);
  }
  for (const payment of d.payments) {
    if (payment.reverses) append(reversals, payment.reverses, payment);
    for (const id of new Set(splits(payment).map((s) => s.project)))
      append(byProject, id, payment);
  }
  const events = d.finance || [];
  const histories = new Map<string, FinancialEvent[]>();
  for (const entry of events)
    if (entry.project) {
      const group = histories.get(entry.project) ?? [];
      group.push(entry);
      histories.set(entry.project, group);
    }
  const voids = new Set(
    events.filter((e) => e.type === 'void').map((e) => e.doc),
  );
  const invoices = d.documents.filter((x) => x.kind === 'Final Bill');
  const latestBill = new Map(invoices.map((x) => [x.bookingId || x.jobId, x]));
  const projects = [
    ...d.bookings.map((b) => ({
      id: b.id,
      client: b.clientId,
      name:
        (numbers.get(b.orderId) || 'Booking') +
        ' · ' +
        (b.events[0]?.name || b.date),
      booking: b,
      job: undefined,
    })),
    ...jobs
      .filter((j) => !j.bookingId)
      .map((j) => ({
        id: j._id,
        client: j.clientId,
        name: j.ref + ' · ' + j.name,
        booking: undefined,
        job: j,
      })),
  ].map(({ id, client, name, job, booking }) => {
    const history = histories.get(id) ?? [];
    const terms = history.findLast(
      (e) => e.type === 'agreement' || e.type === 'settle',
    );
    const adjustments = history
      .slice(terms?.type === 'settle' ? history.indexOf(terms) + 1 : 0)
      .filter((e) => e.type === 'adjust');
    const base = booking
      ? toPaise(booking.total)
      : job?.amount != null
        ? toPaise(job.amount)
        : null;
    const lines =
      terms?.lines ??
      (base === null
        ? []
        : [{ label: name, units: 1, rate: base, unit: 'package' }]);
    const subtotal = sum(lines.map((l) => l.units * l.rate));
    const extra = sum(adjustments.map((e) => Math.max(0, e.paise!))),
      discount = -sum(adjustments.map((e) => Math.min(0, e.paise!)));
    const agreed = base === null && !terms ? null : subtotal + extra - discount;
    const latest = latestBill.get(id);
    const scoped = { ...d, payments: byProject.get(id) ?? [] };
    const invoice = latest && !voids.has(latest.id) ? latest : undefined;
    const billed = invoice ? toPaise(invoice.total) : 0,
      paid = toPaise(netReceived(scoped, id));
    const last = history.findLast((entry) => entry.type !== 'timing');
    const cancelled = (booking?.status || job?.state) === 'Cancelled';
    return {
      id,
      client,
      name,
      reference: booking ? numbers.get(booking.orderId) : job?.ref,
      structured: !!booking?.acceptedOn,
      kind: booking ? 'Photography' : 'Editing',
      cancelled,
      settled: terms?.type === 'settle',
      agreed,
      subtotal,
      lines,
      pricing: terms?.pricing || 'Package',
      extra,
      discount,
      adjustments,
      billed,
      paid,
      invoice: invoice?.id,
      number: invoice?.number,
      receivable: Math.max(0, billed - paid),
      unbilled: Math.max(0, (agreed || 0) - billed),
      remaining: Math.max(0, (agreed || 0) - paid),
      draft: last?.type === 'draft' ? last : undefined,
      history,
      outputs: job?.outputs.map((o) => ({
        id: o.id,
        name: o.name,
        unit: o.unit,
        quantity: o.quantity,
        pages: o.pages,
      })),
      revisions: job?.history.flatMap((h, i) =>
        h.charge &&
        h.agreement === 'Agreed' &&
        !history.some((e) => e.source === String(i))
          ? [{ source: String(i), label: h.message, paise: toPaise(h.charge) }]
          : [],
      ),
      milestones: booking?.milestones.map((m) => ({
        id: m.id,
        label: m.label,
        ...(m.rule && {
          due: m.due,
          rule: m.rule,
          basis: m.basis,
          amountPaise: m.amountPaise,
        }),
        remaining: toPaise(m.amount) - toPaise(onMilestone(scoped, id, m.id)),
      })),
    };
  });
  const payments = d.payments.map((p) => ({
    ...p,
    client: p.clientId || (p.bookingId ? clients.get(p.bookingId) : undefined),
    number: p.receiptId ? numbers.get(p.receiptId) : undefined,
    available:
      p.kind === 'Payment'
        ? available([p, ...(reversals.get(p.id) ?? [])], p)
        : 0,
    splits: splits(p),
    left:
      toPaise(p.amount) +
      sum((reversals.get(p.id) ?? []).map((x) => toPaise(x.amount))),
  }));
  const projectIndex = new Map(projects.map((p) => [p.id, p]));
  return {
    projects,
    payments,
    events,
    documents: invoices.map((doc) => {
      const key = doc.bookingId || doc.jobId;
      const p = key ? projectIndex.get(key) : undefined;
      return {
        id: doc.id,
        number: doc.number,
        date: doc.date,
        total: toPaise(doc.total),
        client: doc.client.id,
        project: p?.id,
        status: voids.has(doc.id)
          ? 'Void'
          : p?.invoice !== doc.id
            ? 'Superseded'
            : !p.receivable
              ? 'Paid'
              : p.paid > 0
                ? 'Partially paid'
                : 'Unpaid',
      };
    }),
  };
}
// Apply in agreed order, independent of trigger dates. Any surplus stays on the receipt.
export function allocateInOrder(
  project: ReturnType<typeof report>['projects'][number],
  paise: number,
): Split[] {
  if (project.agreed === null || (project.cancelled && !project.settled))
    reject('Settle the cancellation or agree pricing first.');
  let left = Math.min(paise, project.remaining);
  const lines: Split[] = [];
  for (const row of project.milestones ?? [
    { id: undefined, remaining: left },
  ]) {
    const applied = Math.min(left, row.remaining);
    if (applied <= 0) continue;
    lines.push({ project: project.id, milestone: row.id, paise: applied });
    left -= applied;
  }
  return lines;
}

export function post(
  d: StudioData,
  jobs: EditingJob[],
  body: z.infer<typeof request>,
  actor: string,
  isOwner: boolean,
) {
  const op = body.operation,
    client = must(d.clients.find((c) => c.id === body.client));
  if (
    !isOwner &&
    ['reverse', 'void', 'settle', 'release', 'timing'].includes(op.type)
  )
    reject('Owner approval required.', 403);
  if (
    'project' in op &&
    ['agreement', 'adjust', 'settle'].includes(op.type) &&
    d.bookings.some((b) => b.id === op.project && b.acceptedOn)
  )
    reject('Accepted pricing requires an approved amendment.');
  const info = report(d, jobs),
    projects = info.projects.filter((p) => p.client === client.id),
    payments = info.payments.filter((p) => p.client === client.id);
  const get = (key: string) => must(projects.find((p) => p.id === key));
  const event: FinancialEvent = {
    client: client.id,
    type: op.type,
    actor,
    at: new Date().toISOString(),
    reason: 'reason' in op ? op.reason : '',
  };
  const snapshot = (doc: Partial<DocumentRecord>) => {
    const issued = issue(d, {
      kind: 'Final Bill',
      client,
      events: [],
      deliverables: [],
      date: day(),
      total: 0,
      received: 0,
      rows: [],
      note: '',
      financial: true,
      ...doc,
    });
    issued.studio.team = [];
    issued.studio.packages = [];
    d.documents.push(issued);
    event.doc = issued.id;
    return issued.id;
  };
  function check(lines: Split[], limit: number) {
    if (sum(lines.map((l) => l.paise)) > limit)
      reject('Allocations exceed available funds.');
    const seen = new Set<string>();
    for (const s of lines) {
      const p = get(s.project);
      if (p.invoice) s.invoice ??= p.invoice;
      const k = p.id + '/' + (s.milestone || '');
      if (seen.has(k)) reject('Combine duplicate allocation lines.');
      seen.add(k);
      if ((p.cancelled && !p.settled) || p.agreed === null)
        reject('Settle the cancellation or agree pricing first.');
      if (s.invoice && s.invoice !== p.invoice)
        reject('Invoice changed. Refresh.', 409);
      if (p.milestones) {
        if (
          must(p.milestones.find((m) => m.id === s.milestone)).remaining <
          s.paise
        )
          reject('Allocation exceeds milestone.');
      } else if (s.milestone) reject('Unexpected milestone.');
      if (
        sum(lines.filter((l) => l.project === p.id).map((l) => l.paise)) >
        p.remaining
      )
        reject(
          'Allocation exceeds project balance. Keep the excess as an advance.',
        );
    }
  }
  function receipt(p: Payment) {
    const balance = toPaise(p.amount) - sum(splits(p).map((s) => s.paise));
    const lines = splits(p).map((s) => {
      const project = get(s.project);
      return {
        label: [
          project.name,
          project.number,
          project.milestones?.find((m) => m.id === s.milestone)?.label,
        ]
          .filter(Boolean)
          .join(' · '),
        value: s.paise / 100,
      };
    });
    if (balance)
      lines.push({ label: 'Unallocated client advance', value: balance / 100 });
    const allocations = splits(p);
    const linked = [...new Set(allocations.map((line) => line.project))];
    const completelyPaid =
      linked.length > 0 &&
      !balance &&
      linked.every(
        (key) =>
          get(key).remaining ===
          sum(
            allocations
              .filter((line) => line.project === key)
              .map((line) => line.paise),
          ),
      );
    const advance =
      !linked.length ||
      allocations.every((line) =>
        d.bookings
          .find((booking) => booking.id === line.project)
          ?.milestones.some(
            (row) =>
              row.id === line.milestone &&
              (row.paymentTrigger === 'booking' ||
                row.paymentTrigger === 'acceptance'),
          ),
      );
    const receiptType =
      p.kind !== 'Payment'
        ? undefined
        : completelyPaid
          ? 'FinalReceipt'
          : advance
            ? 'AdvanceReceipt'
            : 'PartialReceipt';
    p.receiptId = snapshot({
      kind: 'Payment Receipt',
      receiptType,
      ...(linked.length === 1 && {
        projectReference: get(linked[0]).reference,
      }),
      total: p.amount,
      transaction: {
        amount: p.amount,
        kind: p.kind,
        note: p.note,
        mode: p.mode,
      },
      rows: lines,
      note: [p.date, p.mode, p.reference, p.note].filter(Boolean).join(' · '),
    });
    d.payments.push(p);
    event.payment = p.id;
    event.splits = splits(p);
    event.paise = toPaise(p.amount);
  }
  if (op.type === 'collect') {
    if (op.date > day()) reject('Payment date cannot be in the future.');
    if (
      op.reference &&
      d.payments.some(
        (p) => p.reference?.toLowerCase() === op.reference.toLowerCase(),
      )
    )
      reject('Transaction reference already recorded.', 409);
    if (
      !op.reference &&
      !op.confirmDuplicate &&
      payments.some(
        (t) =>
          t.kind === 'Payment' &&
          t.date === op.date &&
          t.mode === op.mode &&
          toPaise(t.amount) === op.paise,
      )
    )
      reject(
        'Similar payment already recorded. Confirm this is a separate transaction.',
        409,
      );
    if (op.autoProject && op.splits.length)
      reject('Choose automatic or manual allocation.');
    const lines = op.autoProject
      ? allocateInOrder(get(op.autoProject), op.paise)
      : op.splits;
    check(lines, op.paise);
    receipt({
      id: uid(),
      clientId: client.id,
      amount: op.paise / 100,
      date: op.date,
      mode: op.mode,
      kind: 'Payment',
      reference: op.reference,
      note: op.note,
      splits: lines,
      bookingId: '',
      milestoneId: '',
      receiptId: '',
      actor,
      at: event.at,
    });
  } else if (op.type === 'allocate') {
    const p = must(
      payments.find((p) => p.id === op.payment && p.kind === 'Payment'),
    );
    check(op.splits, p.available);
    const original = must(d.payments.find((x) => x.id === p.id));
    original.splits = [...splits(original), ...op.splits];
    event.payment = p.id;
    event.splits = op.splits;
    event.paise = sum(op.splits.map((l) => l.paise));
  } else if (op.type === 'release') {
    const p = must(
      payments.find((p) => p.id === op.payment && p.kind === 'Payment'),
    );
    const project = get(op.project);
    const applied = sum(
      payments
        .filter((t) => t.id === p.id || t.reverses === p.id)
        .flatMap((t) =>
          t.splits.filter((s) => s.project === project.id).map((s) => s.paise),
        ),
    );
    if (project.kind !== 'Editing' || op.paise > applied)
      reject('Check editing project allocation.');
    const original = must(d.payments.find((t) => t.id === p.id));
    const release = {
      project: project.id,
      paise: -op.paise,
      invoice: project.invoice,
    };
    original.splits = [...splits(original), release];
    event.payment = p.id;
    event.splits = [release];
    event.paise = op.paise;
  } else if (op.type === 'reverse') {
    const p = must(
      payments.find((p) => p.id === op.payment && p.kind === 'Payment'),
    );
    const amount = op.paise;
    const result: Split[] = [];
    if (op.project) {
      const project = get(op.project);
      const matching = (s: Split) =>
        s.project === project.id && (s.milestone ?? undefined) === op.milestone;
      const applied = sum(
        payments
          .filter((t) => t.id === p.id || t.reverses === p.id)
          .flatMap((t) => t.splits.filter(matching).map((s) => s.paise)),
      );
      const cap = project.milestones
        ? toPaise(onMilestone(d, project.id, must(op.milestone)))
        : project.paid;
      if (amount > Math.min(applied, cap))
        reject('Amount exceeds the reversible allocation.');
      result.push({
        project: project.id,
        invoice: project.invoice,
        milestone: op.milestone,
        paise: -amount,
      });
    } else if (amount > p.available)
      reject('Amount exceeds the unallocated advance.');
    if (amount > p.left) reject('Amount exceeds original payment.');
    receipt({
      id: uid(),
      clientId: client.id,
      bookingId: '',
      milestoneId: '',
      date: day(),
      kind: op.kind,
      reference: '',
      mode: p.mode,
      amount: -amount / 100,
      reverses: p.id,
      note: p.number + ' · ' + op.reason,
      splits: result,
      receiptId: '',
      actor,
      at: event.at,
    });
  } else if (op.type === 'timing') {
    const target = get(op.project);
    const milestone = must(
      target.milestones?.find((m) => m.id === op.milestone),
    );
    if (target.cancelled || milestone.remaining <= 0)
      reject('Choose an outstanding milestone on an active booking.');
    event.project = target.id;
    event.source = milestone.id;
    event.due = op.due;
  } else if (op.type === 'statement') {
    const billed = sum(projects.map((p) => p.billed)),
      received = sum(payments.map((p) => toPaise(p.amount)));
    snapshot({
      kind: 'Client Statement',
      total: billed / 100,
      received: received / 100,
      balance: sum(projects.map((p) => p.receivable)) / 100,
      advance: sum(payments.map((p) => p.available)) / 100,
      rows: [
        ...projects.map((p) => ({
          label:
            p.name +
            ' · ' +
            (p.number || 'Unbilled') +
            ' · Applied ' +
            money(p.paid / 100) +
            ' · Due ' +
            money(p.receivable / 100),
          value: p.billed / 100,
        })),
        ...payments.map((p) => ({
          label: [p.date, p.kind, p.mode, p.number].join(' · '),
          value: p.amount,
        })),
      ],
      note:
        'Issued bills and payments through ' +
        day() +
        '. Unbilled services are excluded from receivables.',
    });
  } else {
    const p = get(op.project);
    event.project = p.id;
    if (
      ['agreement', 'adjust'].includes(op.type) &&
      !p.history.some((h) => h.type === 'agreement') &&
      p.agreed !== null
    ) {
      (d.finance ??= []).push({
        type: 'agreement',
        at: event.at,
        actor,
        client: client.id,
        project: p.id,
        reason: 'Original job price',
        lines: p.lines,
        pricing: 'Package',
        paise: p.subtotal,
      });
    }
    if (op.type === 'void') {
      if (p.invoice !== op.doc) reject('Choose the current bill.');
      event.doc = op.doc;
    } else if (op.type === 'settle') {
      if (!p.cancelled || p.kind !== 'Editing' || p.invoice)
        reject(
          'Void any current invoice before settling a cancelled editing job.',
        );
      if (op.paise < p.paid)
        reject('Refund or release excess allocations before settling.');
      const settled = must(jobs.find((j) => j._id === p.id));
      settled.amount = op.paise / 100;
      settled.revision++;
      event.lines = [
        {
          label: 'Cancellation settlement',
          unit: 'settlement',
          units: 1,
          rate: op.paise,
        },
      ];
      event.paise = op.paise;
    } else {
      if (p.kind !== 'Editing' || p.invoice || (p.cancelled && !p.settled))
        reject('Use an eligible standalone job without an active invoice.');
      if (op.type === 'agreement') {
        if (p.cancelled || (p.agreed !== null && !isOwner))
          reject('Owner approval required for corrections.', 403);
        if (
          new Set(op.lines.filter((l) => l.output).map((l) => l.output))
            .size !== op.lines.filter((l) => l.output).length
        )
          reject('Duplicate service reference.');
        if (
          op.pricing === 'Package' &&
          (op.lines.length !== 1 || op.lines[0].units !== 1)
        )
          reject('Choose one fixed package.');
        for (const l of op.lines)
          if (l.output && !p.outputs?.some((o) => o.id === l.output))
            reject('Unknown output.');
        const value = sum(op.lines.map((l) => l.units * l.rate));
        if (
          value + p.extra - p.discount > 100000000000 ||
          value + p.extra - p.discount < p.paid
        )
          reject('Review the pricing and allocated payments.');
        event.lines = op.lines;
        event.pricing = op.pricing;
        event.paise = value;
        const j = must(jobs.find((j) => j._id === p.id));
        j.amount = value / 100;
        j.revision++;
      } else if (op.type === 'adjust') {
        if (p.agreed === null || p.cancelled) reject('Confirm pricing first.');
        if (
          op.source &&
          (!p.revisions?.some(
            (r) => r.source === op.source && r.paise === op.paise,
          ) ||
            op.discount)
        )
          reject('Revision already used or amount changed.');
        event.source = op.source;
        event.paise = op.discount ? -op.paise : op.paise;
        if (
          p.agreed + event.paise < p.paid ||
          p.agreed + event.paise > 100000000000
        )
          reject('Adjustment exceeds the available balance.');
      } else {
        if (!p.agreed) reject('Agree a positive amount first.');
        if (op.type === 'draft') {
          event.due = op.due;
          event.paise = p.agreed;
        } else {
          const draft = must(p.draft);
          snapshot({
            jobId: p.id,
            projectReference: p.reference,
            total: p.agreed / 100,
            received: p.paid / 100,
            note: draft.reason,
            due: draft.due,
            deliverables: [p.name],
            rows: [
              ...p.lines.map((l) => ({
                label: l.label,
                units: l.units,
                unit: l.unit,
                rate: l.rate / 100,
                value: (l.units * l.rate) / 100,
              })),
              ...p.adjustments.map((e) => ({
                label:
                  (e.paise! < 0 ? 'Discount · ' : 'Additional · ') + e.reason,
                value: e.paise! / 100,
              })),
            ],
            subtotal: p.subtotal / 100,
          });
        }
      }
    }
  }
  (d.finance ??= []).push(event);
  return { id: event.doc };
}

export function billingRoutes(c: StudioCollections, client: MongoClient) {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (
      !hasPermission(
        res.locals.workspaceActor.role,
        req.method === 'GET' ? 'finance.read' : 'finance.write',
      )
    )
      reject('Finance access required.', 403);
    next();
  });
  router.get('/', async (_req, res) => {
    const view =
      _req.query.view === undefined ? undefined : financialQuery(_req.query);
    if (view?.view === 'options') {
      const [row, jobs] = await Promise.all([
        c.workspaceData.findOne(
          { _id: 'studio' },
          {
            projection: {
              revision: 1,
              'data.clients.name': 1,
              'data.clients.id': 1,
              'data.documents.id': 1,
              'data.documents.number': 1,
              'data.bookings.id': 1,
              'data.bookings.date': 1,
              'data.bookings.events.name': 1,
              'data.bookings.orderId': 1,
              'data.bookings.clientId': 1,
            },
          },
        ),
        c.editingJobs
          .find(view.who ? { clientId: view.who } : {}, {
            projection: { name: 1, ref: 1, bookingId: 1, clientId: 1 },
          })
          .toArray(),
      ]);
      return res.json({
        revision: row?.revision ?? 0,
        ...projectOptions(row?.data ?? blankWorkspace(), jobs, view),
      });
    }
    if (view?.view === 'expenses' || view?.view === 'legacy') {
      const legacy = view.view === 'legacy';
      const row = await c.workspaceData.findOne(
        { _id: 'studio' },
        {
          projection: {
            revision: 1,
            'data.clients.id': 1,
            'data.clients.name': 1,
            'data.expenses': 1,
            'data.bookings.id': 1,
            'data.bookings.clientId': 1,
            ...(legacy
              ? {
                  'data.bookings.date': 1,
                  'data.bookings.status': 1,
                  'data.bookings.total': 1,
                  'data.bookings.events.date': 1,
                  'data.payments': 1,
                }
              : {
                  'data.documents.id': 1,
                  'data.documents.number': 1,
                  'data.documents.projectReference': 1,
                }),
          },
        },
      );
      const d = row?.data ?? blankWorkspace(),
        revision = row?.revision ?? 0;
      if (legacy) return res.json({ revision, ...legacyPage(d, view) });
      const result = expensePage(d, view);
      const ids = result.data.expenses.flatMap((e) =>
        e.jobId ? [e.jobId] : [],
      );
      const jobs = ids.length
        ? await c.editingJobs
            .find({ _id: { $in: ids } }, { projection: { name: 1, ref: 1 } })
            .toArray()
        : [];
      return res.json({
        revision,
        total: result.total,
        data: {
          ...result.data,
          jobs: jobs.map((j) => ({ id: j._id, name: j.ref + ' · ' + j.name })),
        },
      });
    }
    const booking =
      _req.query.booking === undefined
        ? undefined
        : id.safeParse(_req.query.booking);
    if (
      booking &&
      !hasPermission(res.locals.workspaceActor.role, 'bookings.read')
    )
      reject('Booking access required.', 403);
    if (booking && !booking.success) reject('Invalid booking.', 400);
    const result = await client.withSession((session) =>
      session.withTransaction(
        async () => {
          const workspace = await c.workspaceData.findOne(
            { _id: 'studio' },
            {
              session,
              projection: {
                revision: 1,
                'data.clients.id': 1,
                'data.clients.name': 1,
                'data.bookings': 1,
                'data.payments': 1,
                'data.finance': 1,
                'data.documents.id': 1,
                'data.documents.number': 1,
                'data.documents.date': 1,
                'data.documents.total': 1,
                'data.documents.kind': 1,
                'data.documents.client.id': 1,
                'data.documents.bookingId': 1,
                'data.documents.jobId': 1,
              },
            },
          );
          if (!workspace && view)
            return {
              revision: 0,
              ...financialView(
                blankWorkspace(),
                report(blankWorkspace(), []),
                view,
              ),
            };
          if (!workspace)
            return {
              revision: 0,
              projects: [],
              payments: [],
              documents: [],
              events: [],
            };
          const target = booking?.success
            ? must(workspace.data.bookings.find((b) => b.id === booking.data))
            : undefined;
          const jobs = await c.editingJobs
            .find(target ? { clientId: target.clientId } : {}, {
              session,
              projection: { 'outputs.files': 0, 'outputs.batches': 0 },
            })
            .toArray();
          const ledger = report(workspace.data, jobs);
          if (view)
            return {
              revision: workspace.revision,
              ...financialView(workspace.data, ledger, view),
            };
          if (target) {
            const projects = ledger.projects
              .filter((p) => p.client === target.clientId)
              .map(
                ({
                  id,
                  name,
                  client,
                  kind,
                  cancelled,
                  settled,
                  agreed,
                  paid,
                  remaining,
                  milestones,
                  invoice,
                  structured,
                }) => ({
                  id,
                  name,
                  client,
                  kind,
                  cancelled,
                  settled,
                  agreed,
                  paid,
                  remaining,
                  milestones,
                  invoice,
                  structured,
                }),
              );
            return {
              revision: workspace.revision,
              projects,
              events: [],
              payments: [],
              documents: [],
            };
          }
          return {
            ...ledger,
            revision: workspace.revision,
          };
        },
        { readConcern: { level: 'snapshot' } },
      ),
    );
    res.json(result);
  });
  router.post('/', async (req, res) => {
    const parsed = request.safeParse(req.body);
    if (!parsed.success)
      return reject('Check client, amounts, required fields and dates.');
    const body = parsed.data,
      { role, email } = res.locals.workspaceActor;
    const digest = createHash('sha256')
      .update('billing' + body.client + JSON.stringify(body.operation))
      .digest('hex');
    const result = await client.withSession((session) =>
      session.withTransaction(async () => {
        const w = must(
          await c.workspaceData.findOne({ _id: 'studio' }, { session }),
        );
        const replay = w.replays.find((r) => r.requestId === body.requestId);
        if (replay) {
          if (replay.digest !== digest || replay.actor !== email)
            reject('Request ID already used.', 409);
          return replay.result;
        }
        if (body.revision !== w.revision)
          reject('Balances changed. Refresh and review before saving.', 409);
        const jobs = await c.editingJobs
          .find({ clientId: body.client }, { session })
          .toArray();
        await prepareDocumentSequences(c, w.data, session);
        const before = { ...w.data, documents: [...w.data.documents] };
        const result = post(w.data, jobs, body, email, role === 'owner');
        await claimNewDocuments(c, session, before, w.data);
        const event = w.data.finance!.at(-1)!;
        if (
          event.project &&
          ['agreement', 'settle', 'adjust'].includes(event.type)
        ) {
          const target = jobs.find((j) => j._id === event.project);
          if (target) {
            const project = report(w.data, jobs).projects.find(
              (x) => x.id === target._id,
            )!;
            const entry = {
              actor: email,
              at: event.at,
              message: 'Billing · ' + event.type + ' · ' + event.reason,
            };
            await c.editingJobs.updateOne(
              { _id: target._id },
              {
                $push: { history: entry },
                $set: { amount: project.agreed! / 100 },
                $inc: { revision: 1 },
              },
              { session },
            );
          }
        }
        const op = body.operation;
        const write = await c.workspaceData.updateOne(
          { _id: 'studio', revision: w.revision },
          {
            $set: { data: w.data },
            $inc: { revision: 1 },
            $push: {
              replays: {
                actor: email,
                requestId: body.requestId,
                digest,
                result,
              },
            },
          },
          { session },
        );
        if (!write.matchedCount) reject('Refresh balances.', 409);
        await c.workspaceAudit.insertOne(
          {
            category: 'business',
            actor: email,
            action: 'billing.' + op.type,
            documentNumber: w.data.documents.find((doc) => doc.id === event.doc)
              ?.number,
            operationId: body.requestId,
            projectId: 'project' in op ? op.project : undefined,
            target: result.id || body.client,
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
        return result;
      }),
    );
    res.json(result);
  });
  return router;
}
