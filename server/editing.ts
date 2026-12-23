import { syncDates, type Workflow } from './commitments.js';
import { captureAcceptance } from './teamPay.js';
import { randomUUID as uid, createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { MongoClient, ClientSession } from 'mongodb';
import type { StudioCollections } from './database.js';
import type { Assignment } from './assignments.js';
import type { Booking, Delivery, StudioData } from './workspaceModel.js';
import { WorkspaceError, blankWorkspace } from './workspaceCommands.js';
import { hasPermission } from './permissions.js';

export const editingProjection = {
  'data.bookings.id': 1,
  'data.bookings.estimateId': 1,
  'data.bookings.version': 1,
  'data.bookings.clientId': 1,
  'data.bookings.orderId': 1,
  'data.bookings.events.name': 1,
  'data.bookings.acceptedOn': 1,
  'data.bookings.date': 1,
  'data.bookings.status': 1,
  'data.bookings.deliverables': 1,
  'data.quotes.id': 1,
  'data.quotes.versions.number': 1,
  'data.quotes.versions.deliverableSelections': 1,
  'data.clients.id': 1,
  'data.clients.name': 1,
  'data.documents.id': 1,
  'data.documents.number': 1,
};
const studioDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
});
const day = () => studioDate.format(new Date());
const id = z.uuid(),
  short = z.string().trim().min(1).max(160),
  text = z.string().trim().max(2000),
  reason = text.refine((v) => !!v);
const qty = z.int().min(1).max(1000000),
  date = z.iso.date(),
  optionalDate = z.union([date, z.literal('')]).default('');
const amount = z
  .number()
  .nonnegative()
  .max(999999999)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 0.00001);
const url = z
  .url({ protocol: /^https$/ })
  .max(2048)
  .refine((s) => {
    const u = new URL(s);
    return !u.username && !u.password;
  });
const link = url.optional();
const spec = z
  .strictObject({
    name: short,
    service: short,
    quantity: qty,
    unit: short,
    duration: short.optional(),
    pages: qty.optional(),
    size: short.optional(),
    start: optionalDate,
    due: optionalDate,
    instructions: text.default(''),
    source: link,
    reference: link,
  })
  .refine((s) => !s.start || !s.due || s.start <= s.due);
const base = { id, revision: z.int().nonnegative() },
  out = { ...base, output: id },
  task = { ...out, task: id },
  batch = { ...out, batch: id };
const proof = { approver: short, approvedOn: date, method: short };
const operation = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('create'),
    clientId: id.optional(),
    client: short.optional(),
    phone: z.string().trim().max(40).optional(),
    name: short,
    due: optionalDate,
    amount: amount.optional(),
    brief: text.default(''),
    priority: short.default('Normal'),
    external: text.default(''),
    outputs: z.array(spec).min(1).max(100),
    repeat: id.optional(),
  }),
  z.strictObject({
    type: z.literal('details'),
    ...base,
    name: short,
    brief: text,
    priority: short,
    due: optionalDate,
    external: text,
  }),
  z.strictObject({ type: z.literal('terms'), ...base, amount }),
  z.strictObject({
    type: z.literal('state'),
    ...base,
    state: z.enum(['On hold', 'Active', 'Cancelled']),
    reason,
  }),
  z.strictObject({ type: z.literal('add'), ...base, spec }),
  z.strictObject({
    type: z.literal('update'),
    ...out,
    spec,
    selected: z.int().min(0).max(1000000).optional(),
  }),
  z.strictObject({
    type: z.literal('file'),
    ...out,
    kind: z.enum(['Source', 'Reference', 'Preview', 'Final']),
    url,
    label: short,
    received: date,
    expiry: optionalDate,
  }),
  z.strictObject({
    type: z.literal('assign'),
    ...out,
    member: id,
    quantity: qty,
    due: date,
  }),
  z.strictObject({
    type: z.literal('replace'),
    ...task,
    member: id,
    due: date,
    reason,
  }),
  z.strictObject({ type: z.literal('release'), ...task, reason }),
  z.strictObject({ type: z.literal('start'), ...task }),
  z.strictObject({
    type: z.literal('submit'),
    ...task,
    quantity: qty,
    preview: link,
    notes: text.default(''),
  }),
  z.strictObject({ type: z.literal('accept'), ...task, quantity: qty }),
  z.strictObject({ type: z.literal('return'), ...task, reason }),
  z.strictObject({
    type: z.literal('review'),
    ...batch,
    reason,
    preview: link,
  }),
  z.strictObject({
    type: z.literal('revise'),
    ...batch,
    reason,
    due: date,
    member: id,
    charge: amount.optional(),
    agreement: z.enum(['Proposed', 'Agreed']).optional(),
  }),
  z.strictObject({ type: z.literal('approve'), ...batch, ...proof }),
  z.strictObject({
    type: z.literal('deliver'),
    ...batch,
    approval: z.strictObject(proof).optional(),
    recipient: short,
    delivered: date,
    final: link,
    offline: short.optional(),
  }),
]);
type Op = z.infer<typeof operation>;
type FileEntry = {
  kind: string;
  url: string;
  label: string;
  received: string;
  expiry?: string;
  by: string;
};
type Batch = {
  id: string;
  task: string;
  quantity: number;
  version: number;
  stage:
    | 'Accepted'
    | 'Client review'
    | 'Revision required'
    | 'Approved'
    | 'Delivered';
  preview?: string;
  approval?: { approver: string; approvedOn: string; method: string };
  delivery?: {
    recipient: string;
    delivered: string;
    final?: string;
    offline?: string;
  };
};
type Output = z.infer<typeof spec> & {
  workflow?: Workflow;
  id: string;
  legacy?: Delivery;
  selected?: number;
  files: FileEntry[];
  batches: Batch[];
};
type Log = {
  actor: string;
  at: string;
  message: string;
  output?: string;
  batch?: string;
  version?: number;
  charge?: number;
  agreement?: string;
  details?: object;
};
export type EditingJob = {
  _id: string;
  ref: string;
  clientId: string;
  bookingId?: string;
  name: string;
  brief: string;
  external: string;
  priority: string;
  due: string;
  amount?: number;
  created: string;
  revision: number;
  state: 'Active' | 'On hold' | 'Cancelled';
  outputs: Output[];
  history: Log[];
  repeat?: string;
};
const fail = (message: string, status = 422): never => {
  throw new WorkspaceError(status, message);
};
function requireValue<T>(x: T | undefined | null): T {
  if (!x) return fail('Record not found.', 404);
  return x;
}
const ref = (key: string) =>
  'ED-' + key.replaceAll('-', '').slice(0, 12).toUpperCase();
const newOutput = (s: z.infer<typeof spec>): Output => ({
  ...s,
  id: uid(),
  files: [
    ...(s.source
      ? [
          {
            kind: 'Source',
            url: s.source,
            label: 'Source files',
            received: day(),
            by: '',
          },
        ]
      : []),
    ...(s.reference
      ? [
          {
            kind: 'Reference',
            url: s.reference,
            label: 'Reference',
            received: day(),
            by: '',
          },
        ]
      : []),
  ],
  batches: [],
});
function jobLookups(data: StudioData) {
  return {
    quotes: new Map(data.quotes.map((q) => [q.id, q])),
    names: new Map(data.clients.map((c) => [c.id, c.name])),
    orders: new Map(data.documents.map((d) => [d.id, d.number])),
  };
}
export function linkedJob(
  data: StudioData,
  b: Booking,
  index = jobLookups(data),
): EditingJob {
  const quote = index.quotes
    .get(b.estimateId)
    ?.versions.find((v) => v.number === b.version);
  const key = createHash('sha256')
    .update('editing/' + b.id)
    .digest('hex')
    .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-5$3-8$4-$5');
  return {
    _id: key,
    ref: ref(key),
    clientId: b.clientId,
    bookingId: b.id,
    name:
      (index.names.get(b.clientId) || 'Booking') +
      ' · ' +
      (index.orders.get(b.orderId) || b.events[0]?.name || 'Booking'),
    brief: '',
    priority: 'Normal',
    external: '',
    created: b.date,
    due: '',
    revision: 0,
    state: b.status === 'Cancelled' ? 'Cancelled' : 'Active',
    history: [],
    outputs: b.deliverables.map((d) => {
      const s = quote?.deliverableSelections?.find((s) => s.id === d.id);
      // Photo estimates use a separate, sometimes descriptive, count field.
      // Preserve ranges for manual confirmation instead of guessing a quantity.
      const count = s?.kind === 'Edited Photos' && s.photoCount?.trim();
      const quantity = count
        ? /^\d+$/.test(count) && qty.safeParse(Number(count)).success
          ? Number(count)
          : 0
        : Number(s?.quantity);
      return {
        id: d.id,
        legacy: { ...d },
        name: d.name,
        service: s?.kind || 'Custom',
        quantity: Number.isInteger(quantity) && quantity > 0 ? quantity : 0,
        unit: s?.kind === 'Edited Photos' ? 'photos' : 'items',
        duration: s?.duration,
        size: s?.size,
        pages: Number(s?.pages) || undefined,
        start: '',
        due: d.due,
        instructions: '',
        files: [],
        batches: [],
      };
    }),
  };
}
const active = (a: Assignment) =>
  !['Replaced', 'Cancelled', 'Completed'].includes(a.status);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
function progress(o: Output, tasks: Assignment[]) {
  const work = tasks.filter((a) => a.scope.eventId === o.id && active(a));
  const historical = o.legacy?.stage === 'Delivered';
  const completed = historical
    ? o.quantity
    : sum(o.batches.map((b) => b.quantity));
  const delivered = historical
    ? o.quantity
    : sum(
        o.batches.filter((b) => b.stage === 'Delivered').map((b) => b.quantity),
      );
  const free =
    o.quantity -
    completed -
    sum(
      work
        .filter((a) => !a.editing!.batch)
        .map((a) => a.editing!.quantity - a.editing!.accepted),
    );
  const stage =
    historical || (o.quantity > 0 && delivered === o.quantity)
      ? 'Delivered'
      : o.batches.some((b) => b.stage === 'Revision required')
        ? 'Revision required'
        : work.some((a) => a.status === 'Submitted')
          ? 'Internal review'
          : o.batches.some((b) => b.stage === 'Client review')
            ? 'Client review'
            : o.batches.some((b) => b.stage === 'Approved')
              ? 'Ready for delivery'
              : completed === o.quantity && completed
                ? 'Accepted'
                : work.some((a) => a.status === 'In progress') || completed
                  ? 'In editing'
                  : work.length
                    ? 'Assigned'
                    : o.files.some((f) => f.kind === 'Source')
                      ? 'Ready for editing'
                      : o.legacy
                        ? o.legacy.stage
                        : 'Awaiting source files';
  return { completed, delivered, free, stage };
}
export function describe(
  j: EditingJob,
  data: StudioData,
  tasks: Assignment[],
  editor?: string,
  names?: Map<string, string>,
) {
  const rows = tasks.filter(
    (a) =>
      a.scope.kind === 'editing' &&
      a.scope.projectId === j._id &&
      (!editor || (a.memberId === editor && active(a))),
  );
  const outputs = j.outputs
    .filter((o) => !editor || rows.some((a) => a.scope.eventId === o.id))
    .map((o) => {
      const info = progress(o, tasks);
      if (!editor) return { ...o, ...info };
      const own = rows.filter((a) => a.scope.eventId === o.id);
      return {
        id: o.id,
        name: o.name,
        service: o.service,
        unit: o.unit,
        duration: o.duration,
        pages: o.pages,
        size: o.size,
        start: o.start,
        due: o.due,
        instructions: o.instructions,
        source: o.source,
        reference: o.reference,
        workflow: o.workflow,
        legacy: undefined,
        selected: undefined,
        batches: [],
        files: o.files
          .filter((f) => ['Reference', 'Source'].includes(f.kind))
          .map(({ kind, url, label, received, expiry }) => ({
            kind,
            url,
            label,
            received,
            expiry,
            by: '',
          })),
        ...info,
        free: 0,
        delivered: 0,
        quantity: sum(own.map((a) => a.editing!.quantity)),
        completed: sum(own.map((a) => a.editing!.accepted)),
        stage: own.some((a) => a.status === 'Submitted')
          ? 'Internal review'
          : own.some((a) => a.status === 'In progress')
            ? 'In editing'
            : 'Assigned',
      };
    });
  const finished =
    !!outputs.length && outputs.every((o) => o.stage === 'Delivered');
  const stage =
    j.state !== 'Active'
      ? j.state
      : finished
        ? 'Delivered'
        : [
            'Revision required',
            'Internal review',
            'Client review',
            'In editing',
            'Assigned',
            'Awaiting source files',
            'Accepted',
            'Ready for delivery',
            'Ready for editing',
            'Design sent',
            'Approved',
            'Printing',
            'Selections ready',
          ].find((s) => outputs.some((o) => o.stage === s)) || 'Job received';
  const due =
    [
      j.due,
      ...outputs.filter((o) => o.stage !== 'Delivered').map((o) => o.due),
      ...rows.filter(active).map((a) => a.editing!.due),
    ]
      .filter(Boolean)
      .sort()[0] || '';
  return {
    ...(editor
      ? {
          _id: j._id,
          ref: j.ref,
          name: j.name,
          priority: j.priority,
          due: j.due,
          created: j.created,
          revision: j.revision,
          state: j.state,
          amount: undefined,
          brief: '',
          external: '',
          clientId: '',
          bookingId: undefined,
          history: [],
          repeat: undefined,
        }
      : { ...j, amount: j.amount ?? undefined }),
    client: editor
      ? ''
      : (names
          ? names.get(j.clientId)
          : data.clients.find((c) => c.id === j.clientId)?.name) || '',
    outputs,
    stage,
    nextDue: due,
    overdue: !!due && due < day() && j.state === 'Active' && !finished,
    unassigned:
      j.state === 'Active' &&
      outputs.some(
        (o) => o.stage !== 'Delivered' && (o.free > 0 || !o.quantity),
      ),
    completed: sum(outputs.map((o) => o.completed)),
    quantity: sum(outputs.map((o) => o.quantity)),
    tasks: editor
      ? rows.map((a) => ({
          _id: a._id,
          revision: a.revision,
          scope: {
            kind: 'editing' as const,
            projectId: a.scope.projectId,
            eventId: a.scope.eventId!,
          },
          project: a.project,
          role: a.role,
          leadMinutes: a.leadMinutes,
          responsibilities: a.responsibilities,
          memberId: a.memberId,
          memberName: a.memberName,
          status: a.status,
          intervals: [],
          editing: a.editing && {
            name: a.editing.name,
            unit: a.editing.unit,
            quantity: a.editing.quantity,
            due: a.editing.due,
            batch: a.editing.batch,
            submitted: a.editing.submitted,
            accepted: a.editing.accepted,
            preview: a.editing.preview,
          },
          history: [],
          notes: '',
          previousId: undefined,
        }))
      : rows,
  };
}
export function jobsFor(data: StudioData, stored: EditingJob[]) {
  const index = jobLookups(data);
  const keys = new Set(stored.map((j) => j.bookingId));
  return [
    ...stored,
    ...data.bookings
      .filter((b) => !keys.has(b.id))
      .map((b) => linkedJob(data, b, index)),
  ];
}
function record(
  j: EditingJob,
  actor: string,
  message: string,
  other: Partial<Log> = {},
) {
  j.history.push({ actor, message, at: new Date().toISOString(), ...other });
}
function move(
  a: Assignment,
  status: Assignment['status'],
  actor: string,
  message: string,
) {
  a.status = status;
  a.revision++;
  a.history.push({ actor, status, message, at: new Date() });
}
export async function cancelEditing(
  c: StudioCollections,
  session: ClientSession,
  bookingId: string,
  actor: string,
  reason: string,
) {
  const j = await c.editingJobs.findOne({ bookingId }, { session });
  if (!j) return;
  j.state = 'Cancelled';
  j.revision++;
  record(j, actor, 'Booking cancelled · ' + reason);
  await c.editingJobs.replaceOne({ _id: j._id }, j, { session });
  await c.workspaceAudit.insertOne(
    {
      actor,
      action: 'editing.booking.cancel',
      target: j.ref,
      category: 'business',
      projectId: j._id,
      timestamp: new Date(),
      result: 'success',
    },
    { session },
  );
  for (const a of await c.workAssignments
    .find({ 'scope.projectId': j._id }, { session })
    .toArray())
    if (active(a)) {
      move(a, 'Cancelled', actor, reason);
      await c.workAssignments.replaceOne({ _id: a._id }, a, { session });
    }
}

async function update(
  c: StudioCollections,
  session: ClientSession,
  data: StudioData,
  j: EditingJob,
  tasks: Assignment[],
  op: Exclude<Op, { type: 'create' }>,
  actor: string,
  editor?: string,
) {
  const booking = j.bookingId
    ? requireValue(data.bookings.find((b) => b.id === j.bookingId))
    : undefined;
  if (booking?.acceptedOn && ['add', 'update', 'remove'].includes(op.type))
    fail('Accepted deliverables require an amendment.');
  if (booking && booking.status !== 'Confirmed') fail('Booking is closed.');
  if (j.state === 'Cancelled') fail('Job cancelled.');
  if (op.type === 'state') {
    if (
      op.state === j.state ||
      (op.state === 'Active' && j.state !== 'On hold') ||
      (op.state === 'Cancelled' && booking)
    )
      fail('Use the booking to cancel linked work.');
    if (describe(j, data, tasks).stage === 'Delivered')
      fail('Job already delivered.');
    j.state = op.state;
    if (j.state === 'Cancelled')
      for (const a of tasks)
        if (active(a)) move(a, 'Cancelled', actor, op.reason);
    record(j, actor, j.state + ' · ' + op.reason);
    return;
  }
  if (j.state !== 'Active') fail('Resume the job first.');
  if (op.type === 'details') {
    const { name, brief, priority, due, external } = op;
    record(j, actor, 'Job details updated · ' + (due || 'No deadline'), {
      details: { previousDue: j.due },
    });
    Object.assign(j, { name, brief, priority, due, external });
    for (const a of tasks)
      if (active(a) && a.project !== name) {
        a.project = name;
        move(a, a.status, actor, 'Project renamed');
      }
    return;
  }
  if (op.type === 'terms')
    return fail('Use Billing to update the commercial agreement.', 409);
  if (op.type === 'add') {
    if (j.outputs.length >= 100) fail('This job already has 100 outputs.');
    const o = newOutput(op.spec);
    j.outputs.push(o);
    record(j, actor, 'Added ' + o.name, { output: o.id });
    return;
  }
  const o = requireValue(j.outputs.find((o) => o.id === op.output));
  const log = (message: string, fields: Partial<Log> = {}) =>
    record(j, actor, o.name + ' · ' + message, { output: o.id, ...fields });
  const info = progress(o, tasks);
  if (info.stage === 'Delivered')
    fail('This output has already been delivered.');
  if (op.type === 'update') {
    if (op.spec.quantity < o.quantity - info.free)
      fail('Release allocated units first.');
    if (
      o.quantity !== info.free &&
      (op.spec.service !== o.service || op.spec.unit !== o.unit)
    )
      fail('Keep the service and unit of allocated work.');
    if (o.batches.length) fail('Use a revision for accepted work.');
    if (op.selected !== undefined && booking) {
      const original = booking.deliverables.find((d) => d.id === o.id);
      if (original) {
        o.selected = op.selected;
        original.selected = op.selected;
        log('Selected photos · ' + op.selected);
      }
    }
    Object.assign(o, op.spec);
    log('Scope updated');
    return;
  }
  if (op.type === 'file') {
    if (op.received > day() || (op.expiry && op.expiry < op.received))
      fail('Check receipt and expiry dates.');
    const { kind, url, label, received, expiry } = op;
    o.files.push({ kind, url, label, received, expiry, by: actor });
    log(kind + ' added · ' + label);
    return;
  }
  async function assign(
    member: string,
    quantity: number,
    due: string,
    batch?: string,
    previousId?: string,
    instructions = o.instructions,
  ) {
    const m = requireValue(
      data.settings.team.find((m) => m.id === member && !m.inactive),
    );
    if (o.start && due < o.start) fail('Deadline precedes the start date.');
    const name =
      (await c.teamMembers.findOne({ _id: m.id }, { session }))?.name || m.name;
    const a: Assignment = {
      _id: uid(),
      revision: 0,
      scope: { kind: 'editing', projectId: j._id, eventId: o.id },
      project: j.name,
      role: o.service,
      leadMinutes: 0,
      memberId: m.id,
      memberName: name,
      notes: '',
      responsibilities: instructions,
      previousId,
      status: 'Confirmed',
      intervals: [],
      history: [],
      editing: {
        quantity,
        due,
        batch,
        accepted: 0,
        submitted: 0,
        name: o.name,
        unit: o.unit,
      },
    };
    move(
      a,
      'Confirmed',
      actor,
      'Assigned ' + quantity + ' ' + o.unit + ' to ' + name,
    );
    tasks.push(a);
    log(
      (batch ? 'Revision assigned to ' : 'Assigned to ') +
        name +
        ' · ' +
        quantity +
        ' ' +
        o.unit,
      { batch, details: { task: a._id, due } },
    );
    return a;
  }
  if (op.type === 'assign') {
    if (op.quantity > info.free)
      fail('Quantity exceeds remaining unassigned work.');
    await assign(op.member, op.quantity, op.due);
    return;
  }
  if ('task' in op) {
    const a = requireValue(
      tasks.find((a) => a._id === op.task && a.scope.eventId === o.id),
    );
    const e = requireValue(a.editing);
    if (editor && a.memberId !== editor)
      fail('Only your own assignment is available.', 403);
    if (!active(a)) fail('Assignment closed.');
    const remaining = e.quantity - e.accepted;
    const change = (status: Assignment['status'], message: string) => {
      move(a, status, actor, message);
      log(a.memberName + ' · ' + message, {
        details: { task: a._id, preview: e.preview },
      });
    };
    if (op.type === 'replace' || op.type === 'release') {
      if (e.submitted) fail('Accept or return submitted work first.');
      if (op.type === 'replace') {
        if (a.memberId === op.member) fail('Choose a different editor.');
        const next = await assign(
          op.member,
          remaining,
          op.due,
          e.batch,
          a._id,
          a.responsibilities,
        );
        a.nextId = next._id;
        change(
          'Replaced',
          'Reassigned to ' + next.memberName + ' · ' + op.reason,
        );
      } else {
        if (e.batch) fail('Reassign this revision instead.');
        change('Cancelled', 'Released · ' + op.reason);
      }
      return;
    }
    if (op.type === 'start') {
      if (a.status !== 'Confirmed') fail('Work has already started.');
      change('In progress', 'Editing started');
      return;
    }
    if (op.type === 'submit') {
      if (
        e.submitted ||
        op.quantity > remaining ||
        (e.batch && op.quantity !== remaining)
      )
        fail('Check remaining or pending quantity.');
      e.submitted = op.quantity;
      e.preview = op.preview;
      change('Submitted', 'Submitted ' + op.quantity + ' · ' + op.notes);
      return;
    }
    if (!e.submitted || a.status !== 'Submitted')
      fail('Only submitted work can be reviewed.');
    if (op.type === 'return') {
      e.submitted = 0;
      a.responsibilities = op.reason;
      change('In progress', 'Returned · ' + op.reason);
      return;
    }
    if (op.quantity > e.submitted || (e.batch && op.quantity !== e.submitted))
      fail('Invalid acceptance quantity.');
    if (e.batch) {
      const b = requireValue(
        o.batches.find(
          (b) => b.id === e.batch && b.stage === 'Revision required',
        ),
      );
      b.stage = 'Accepted';
      b.preview = e.preview;
      b.task = a._id;
      log('Revision accepted · ' + a.memberName, {
        batch: b.id,
        version: b.version,
      });
    } else {
      const key = uid();
      o.batches.push({
        id: key,
        quantity: op.quantity,
        version: 1,
        task: a._id,
        stage: 'Accepted',
        preview: e.preview,
      });
      log('Batch accepted · ' + op.quantity + ' ' + o.unit, {
        batch: key,
        version: 1,
      });
    }
    e.submitted -= op.quantity;
    e.accepted += op.quantity;
    change(
      e.submitted
        ? 'Submitted'
        : e.accepted === e.quantity
          ? 'Completed'
          : 'In progress',
      'Accepted ' + op.quantity + ' ' + o.unit,
    );
    return;
  }
  const b = requireValue(o.batches.find((b) => b.id === op.batch));
  if (b.stage === 'Delivered' || b.stage === 'Revision required')
    fail('Batch is closed or awaiting revision.');
  const ctx = { batch: b.id, version: b.version };
  if (op.type === 'review') {
    if (b.approval) fail('Open a revision to replace approved work.');
    b.stage = 'Client review';
    b.preview = op.preview || b.preview;
    log('Client review · ' + op.reason, {
      ...ctx,
      details: { preview: b.preview },
    });
    return;
  }
  if (op.type === 'revise') {
    log('Revision requested · ' + op.reason, {
      ...ctx,
      agreement:
        op.charge !== undefined ? op.agreement || 'Proposed' : undefined,
      charge: op.charge,
      details: { preview: b.preview, approval: b.approval, due: op.due },
    });
    b.version++;
    b.stage = 'Revision required';
    delete b.approval;
    delete b.preview;
    await assign(op.member, b.quantity, op.due, b.id, undefined, op.reason);
    return;
  }
  const approval = op.type === 'approve' ? op : op.approval;
  if (approval) {
    if (b.approval || approval.approvedOn > day())
      fail('Check the approval date or existing approval.');
    const { approver, approvedOn, method } = approval;
    b.approval = { approver, approvedOn, method };
    b.stage = 'Approved';
    log('Approved by ' + approver + ' · ' + approvedOn + ' · ' + method, ctx);
  }
  if (op.type === 'deliver') {
    const dependency = o.workflow?.source.deadline?.anchor;
    if (
      dependency &&
      ['dependency', 'selections'].includes(dependency) &&
      !o.workflow?.trigger
    )
      fail('The owner must record the agreed client input before handoff.');
    if (o.workflow?.trigger && op.delivered < o.workflow.trigger)
      fail('Delivery precedes the recorded input.');
    if (
      !b.approval ||
      op.delivered < b.approval.approvedOn ||
      op.delivered > day() ||
      (!op.final && !op.offline)
    )
      fail(
        'Record approval, a valid date and a final link or offline handoff.',
      );
    const { recipient, delivered, final, offline } = op;
    b.delivery = { recipient, delivered, final, offline };
    b.stage = 'Delivered';
    log('Delivered ' + b.quantity + ' to ' + recipient + ' · ' + delivered, {
      ...ctx,
      details: b.delivery,
    });
  }
}

export function editingRoutes(c: StudioCollections, client: MongoClient) {
  const router = Router();
  router.use((_req, res, next) => {
    const actor = res.locals.workspaceActor;
    res.set('Cache-Control', 'no-store');
    if (
      !hasPermission(actor.role, 'delivery.read') ||
      (actor.role === 'editor' && !actor.memberId)
    )
      fail('Editing access required.', 403);
    next();
  });
  router.post('/', async (req, res) => {
    const parsed = z
      .strictObject({ requestId: id, operation })
      .safeParse(req.body);
    if (!parsed.success)
      return fail('Check required fields, quantities, dates and HTTPS links.');
    const { requestId, operation: op } = parsed.data;
    const { role, memberId, email: actor } = res.locals.workspaceActor;
    const editor = role === 'editor' ? memberId : undefined;
    if (
      !hasPermission(role, 'delivery.write') ||
      (editor && !['start', 'submit'].includes(op.type))
    )
      fail('Scheduling permission required.', 403);
    const digest = createHash('sha256')
      .update('editing' + JSON.stringify(op))
      .digest('hex');
    const result = await client.withSession((session) =>
      session.withTransaction(async () => {
        const w = await c.workspaceData.findOneAndUpdate(
          { _id: 'studio' },
          {
            $inc: { scheduleRevision: 1 },
            $setOnInsert: { data: blankWorkspace(), revision: 0, replays: [] },
          },
          { session, upsert: true, returnDocument: 'after' },
        );
        const { data, replays } = requireValue(w);
        if (
          editor &&
          (!('task' in op) ||
            !(await c.workAssignments.findOne(
              {
                _id: op.task,
                memberId: editor,
                'scope.projectId': op.id,
                'scope.kind': 'editing',
              },
              { session },
            )))
        )
          fail('Assignment unavailable.', 403);
        const replay = replays.find((r) => r.requestId === requestId);
        if (replay) {
          if (replay.actor !== actor || replay.digest !== digest)
            fail('Request ID already used.', 409);
          return replay.result;
        }
        let job: EditingJob;
        if (op.type === 'create') {
          let clientId = op.clientId;
          if (!clientId) {
            if (!op.client) return fail('Choose or create a client.');
            clientId = uid();
            data.clients.push({
              id: clientId,
              name: op.client,
              phone: op.phone || '',
              address: '',
              couple: '',
            });
          }
          requireValue(data.clients.find((x) => x.id === clientId));
          if (
            op.repeat &&
            !jobsFor(
              data,
              await c.editingJobs
                .find({ _id: op.repeat }, { session })
                .toArray(),
            ).some((j) => j._id === op.repeat)
          )
            fail('Unknown original job.');
          const key = uid();
          job = {
            _id: key,
            ref: ref(key),
            clientId,
            name: op.name,
            brief: op.brief,
            external: op.external,
            priority: op.priority,
            due: op.due,
            created: day(),
            revision: 0,
            outputs: op.outputs.map(newOutput),
            state: 'Active',
            history: [],
            amount: op.amount,
            repeat: op.repeat,
          };
          record(
            job,
            actor,
            op.repeat ? 'Repeat scope confirmed' : 'Job received',
          );
        } else {
          const existing = await c.editingJobs.findOne(
            { _id: op.id },
            { session },
          );
          job =
            existing ||
            requireValue(jobsFor(data, []).find((j) => j._id === op.id));
          if (job.revision !== op.revision)
            fail('Work changed. Refresh and review before saving.', 409);
          const tasks = await c.workAssignments
            .find(
              { 'scope.kind': 'editing', 'scope.projectId': job._id },
              { session },
            )
            .toArray();
          const prior = new Map(tasks.map((a) => [a._id, a.revision]));
          await update(c, session, data, job, tasks, op, actor, editor);
          for (const a of tasks)
            if (prior.get(a._id) !== a.revision) {
              await c.workAssignments.replaceOne({ _id: a._id }, a, {
                upsert: true,
                session,
              });
              await captureAcceptance(c, session, a, actor);
            }
          if (job.bookingId) {
            const booking = requireValue(
              data.bookings.find((b) => b.id === job.bookingId),
            );
            for (const o of job.outputs) {
              let d = booking.deliverables.find((d) => d.id === o.id);
              if (!d) {
                d = {
                  id: o.id,
                  name: o.name,
                  owner: '',
                  due: o.due,
                  selected: 0,
                  stage: 'In editing',
                };
                booking.deliverables.push(d);
              }
              d.due = o.due;
              const { stage } = progress(o, tasks);
              if (stage === 'Delivered') d.stage = 'Delivered';
              else if (
                stage === 'Ready for delivery' &&
                o.batches.reduce((n, b) => n + b.quantity, 0) === o.quantity &&
                o.batches.every((b) =>
                  ['Approved', 'Delivered'].includes(b.stage),
                )
              )
                d.stage = 'Approved';
              else if (stage === 'Revision required') d.stage = 'In editing';
            }
            syncDates(booking, job);
          }
        }
        for (const o of job.outputs)
          for (const f of o.files) if (!f.by) f.by = actor;
        job.revision++;
        await c.editingJobs.replaceOne({ _id: job._id }, job, {
          session,
          upsert: true,
        });
        await c.workspaceAudit.insertOne(
          {
            actor,
            action: 'editing.' + op.type,
            category: 'business',
            target: job.ref,
            operationId: requestId,
            projectId: job._id,
            ...('output' in op && { outputId: op.output }),
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
        const result = { id: job._id };
        await c.workspaceData.updateOne(
          { _id: 'studio' },
          {
            $set: { data },
            $inc: { revision: 1 },
            $push: { replays: { actor, digest, requestId, result } },
          },
          { session },
        );
        return result;
      }),
    );
    res.json(result);
  });

  router.get('/workload/:memberId', async (req, res) => {
    if (!['manager', 'owner'].includes(res.locals.workspaceActor.role))
      return fail('Scheduling permission required.', 403);
    const tasks = await c.workAssignments
      .find(
        {
          'scope.kind': 'editing',
          memberId: req.params.memberId,
          status: { $in: ['Confirmed', 'In progress', 'Submitted'] },
        },
        { projection: { 'editing.due': 1 } },
      )
      .toArray();
    res.json({
      total: tasks.length,
      deadlines: tasks.map((a) => a.editing!.due),
    });
  });
  router.get(['/', '/:id'], async (req, res) => {
    const { role, memberId } = res.locals.workspaceActor;
    const editor = role === 'editor' ? memberId : undefined;
    const month = req.query.month;
    if (
      req.params.id === 'calendar' &&
      month !== undefined &&
      (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    )
      return res.sendStatus(400);
    const single = !!req.params.id && req.params.id !== 'calendar';
    const [workspace, stored, tasks] = await Promise.all([
      c.workspaceData.findOne(
        { _id: 'studio' },
        {
          projection: editingProjection,
        },
      ),
      c.editingJobs
        .find(single ? { _id: req.params.id } : {}, {
          projection: single && !editor ? {} : { history: 0 },
        })
        .toArray(),
      c.workAssignments
        .find(
          {
            'scope.kind': 'editing',
            ...(single && { 'scope.projectId': req.params.id }),
            ...(editor && { memberId: editor }),
          },
          { projection: { history: 0 } },
        )
        .toArray(),
    ]);
    const data = workspace?.data || blankWorkspace();
    const grouped = new Map<string, Assignment[]>();
    for (const a of tasks) {
      const id = a.scope.projectId;
      const group = grouped.get(id) || [];
      group.push(a);
      grouped.set(id, group);
    }
    const names = new Map(data.clients.map((c) => [c.id, c.name]));
    const all = jobsFor(data, stored)
      .filter((j) => !single || j._id === req.params.id)
      .map((j) => describe(j, data, grouped.get(j._id) || [], editor, names))
      .filter((j) => !editor || (j.tasks.length && j.state !== 'Cancelled'));
    if (req.params.id === 'calendar' && !editor) {
      const deadlines = all
        .filter((j) => j.state === 'Active' && j.stage !== 'Delivered')
        .flatMap((j) => [
          ...j.outputs
            .filter(
              (o) =>
                o.due &&
                o.stage !== 'Delivered' &&
                !j.tasks.some(
                  (a) =>
                    active(a) &&
                    a.scope.eventId === o.id &&
                    a.editing?.due === o.due,
                ),
            )
            .map((o) => ({
              id: j._id + o.id,
              job: j._id,
              name: o.name,
              due: o.due,
              owner: j.name,
            })),
          ...j.tasks.filter(active).map((a) => ({
            id: a._id,
            job: j._id,
            name: j.name + ' · ' + a.editing!.name,
            due: a.editing!.due,
            memberId: a.memberId,
            owner: a.memberName,
          })),
          ...(j.due &&
          !j.outputs.some((o) => o.due === j.due && o.stage !== 'Delivered')
            ? [
                {
                  id: j._id,
                  job: j._id,
                  name: j.name,
                  due: j.due,
                  owner: 'Job',
                },
              ]
            : []),
        ]);
      res.json({
        deadlines: month
          ? deadlines.filter((d) => d.due?.startsWith(String(month)))
          : deadlines,
      });
      return;
    }
    if (req.params.id) {
      const job = requireValue(all.find((j) => j._id === req.params.id));
      const b =
        !editor && job.bookingId
          ? data.bookings.find((b) => b.id === job.bookingId)
          : undefined;
      res.json({
        ...job,
        ...(b && {
          booking: {
            status: b.status,
            ...(b.acceptedOn && {
              estimateId: b.estimateId,
              version: b.version,
            }),
          },
        }),
      });
      return;
    }
    const {
      q = '',
      clientId,
      bookingId,
      member,
      view,
      service,
      sort,
      size = '25',
      page = '1',
      from,
      to,
    } = req.query;
    const matches = all.filter(
      (j) =>
        (!clientId || clientId === j.clientId) &&
        (!bookingId || bookingId === j.bookingId) &&
        (!member || j.tasks.some((a) => a.memberId === member)) &&
        (!service || j.outputs.some((o) => o.service === service)) &&
        (!from || j.nextDue >= String(from)) &&
        (!to || (j.nextDue && j.nextDue <= String(to))) &&
        [j.name, j.ref, j.client, j.external, ...j.outputs.map((o) => o.name)]
          .join(' ')
          .toLowerCase()
          .includes(String(q).toLowerCase()),
    );
    const views: Record<string, typeof matches> = {
      'All jobs': matches,
      'Booking-based': matches.filter((j) => j.bookingId),
      Standalone: matches.filter((j) => !j.bookingId),
      Unassigned: matches.filter((j) => j.unassigned && j.state === 'Active'),
      'In progress': matches.filter(
        (j) =>
          j.state === 'Active' &&
          j.tasks.some((a) => a.status === 'In progress'),
      ),
      'Awaiting review': matches.filter(
        (j) =>
          j.state === 'Active' &&
          j.outputs.some(
            (o) =>
              ['Internal review', 'Client review', 'Accepted'].includes(
                o.stage,
              ) ||
              o.batches.some(
                (b) => b.stage === 'Accepted' || b.stage === 'Client review',
              ),
          ),
      ),
      Overdue: matches.filter((j) => j.overdue),
      Delivered: matches.filter((j) => j.stage === 'Delivered'),
      'On hold': matches.filter((j) => j.state === 'On hold'),
      Cancelled: matches.filter((j) => j.state === 'Cancelled'),
    };
    if (req.query.active === '1')
      views['All jobs'] = matches.filter(
        (j) => j.state === 'Active' && j.stage !== 'Delivered',
      );
    const rows = Object.hasOwn(views, String(view))
      ? views[String(view)]
      : matches;
    rows.sort(
      (a, b) =>
        (sort === 'Name'
          ? a.name.localeCompare(b.name)
          : sort === 'Newest'
            ? b.created.localeCompare(a.created)
            : (a.nextDue || 'z').localeCompare(b.nextDue || 'z')) ||
        a._id.localeCompare(b._id),
    );
    const n = [10, 25, 50].includes(Number(size)) ? Number(size) : 25,
      offset = Math.max(0, (Number(page) || 1) - 1) * n;
    res.json({
      counts: Object.fromEntries(
        Object.entries(views).map(([k, v]) => [k, v.length]),
      ),
      total: rows.length,
      services: [
        ...new Set(all.flatMap((j) => j.outputs.map((o) => o.service))),
      ],
      items: rows.slice(offset, offset + n).map((j) => ({
        id: j._id,
        ref: j.ref,
        name: j.name,
        client: j.client,
        bookingId: j.bookingId,
        stage: j.stage,
        progress: Array.from(new Set(j.outputs.map((o) => o.unit))).map(
          (unit) => {
            const lines = j.outputs.filter((o) => o.unit === unit);
            return {
              unit,
              quantity: sum(lines.map((o) => o.quantity)),
              completed: sum(lines.map((o) => o.completed)),
            };
          },
        ),
        overdue: j.overdue,
        due: j.nextDue,
        scope: j.outputs.map((o) => o.name),
        editors: [...new Set(j.tasks.filter(active).map((a) => a.memberName))],
        unassigned: j.unassigned,
      })),
    });
  });
  return router;
}
