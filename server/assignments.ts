import { captureAcceptance } from './teamPay.js';
import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { ClientSession, Filter, MongoClient } from 'mongodb';
import type { StudioCollections } from './database.js';
import { roleKey, type CrewRequirement } from './crew.js';
import type { StudioData, Shoot, Booking } from './workspaceModel.js';
import { allShoots, eventBounds } from './workspaceModel.js';
import { WorkspaceError } from './workspaceCommands.js';
import { hasPermission } from './permissions.js';

const statuses = [
  'Vacant',
  'Planned',
  'Confirmed',
  'In progress',
  'Submitted',
  'Completed',
  'Cancelled',
  'Replaced',
] as const;
type Status = (typeof statuses)[number];
const closed: Status[] = ['Completed', 'Cancelled', 'Replaced'];
const reserved: Status[] = ['Confirmed', 'In progress', 'Submitted'];
const moves: Record<Status, Status[]> = {
  Vacant: ['Planned'],
  Planned: ['Confirmed'],
  Confirmed: ['In progress'],
  'In progress': ['Submitted'],
  Submitted: ['Completed', 'In progress'],
  Completed: [],
  Cancelled: [],
  Replaced: [],
};
const id = z.uuid(),
  reason = z.string().trim().min(1).max(300);
const scope = z.strictObject({
  kind: z.enum(['booking', 'shoot']),
  projectId: id,
  eventId: id.optional(),
});
const brief = {
  role: z.string().trim().min(1).max(64),
  leadMinutes: z.int().min(0).max(1440).default(0),
  responsibilities: z.string().trim().max(500).default(''),
  notes: z.string().trim().max(1000).default(''),
};
const base = { id, revision: z.int().positive() };
const op = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('create'),
    scope,
    ...brief,
    memberId: id.optional(),
  }),
  z.strictObject({ type: z.literal('edit'), ...base, ...brief }),
  z.strictObject({ type: z.literal('assign'), ...base, memberId: id }),
  z.strictObject({
    type: z.literal('replace'),
    ...base,
    memberId: id,
    reason,
    accepted: z.array(id).optional(),
    compatible: z.boolean().optional(),
  }),
  z.strictObject({ type: z.literal('cancel'), ...base, reason }),
  z.strictObject({
    type: z.literal('advance'),
    ...base,
    status: z.enum(statuses),
    reason: reason.optional(),
    compatible: z.boolean().optional(),
  }),
]);
const command = z.strictObject({ requestId: id, operation: op });
type Operation = z.infer<typeof op>;
export type Interval = {
  eventId: string;
  name: string;
  venue: string;
  start: string;
  end: string;
  report: string;
  allDay?: true;
};
type Entry = {
  at: Date;
  actor: string;
  status: Status;
  message: string;
  before?: Interval[];
};
export type Assignment = {
  _id: string;
  revision: number;
  crewPositionKey?: string;
  crewSource?: {
    code: CrewRequirement['code'];
    position: number;
    version: number;
    estimateId: string;
  };
  scope:
    | z.infer<typeof scope>
    | { kind: 'editing'; projectId: string; eventId: string };
  editing?: {
    name: string;
    unit: string;
    quantity: number;
    due: string;
    batch?: string;
    submitted: number;
    accepted: number;
    preview?: string;
  };
  project: string;
  role: string;
  leadMinutes: number;
  responsibilities: string;
  notes: string;
  memberId?: string;
  memberName?: string;
  status: Status;
  intervals: Interval[];
  history: Entry[];
  accepted?: string[];
  previousId?: string;
  nextId?: string;
  compatibleWith?: string[];
};
const ist = 'Asia/Kolkata';
const stamp = (date: Date) =>
  date.toLocaleDateString('en-CA', { timeZone: ist }) +
  'T' +
  date.toLocaleTimeString('en-GB', {
    timeZone: ist,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
const fail = (message: string): never => {
  throw new WorkspaceError(422, message);
};
export function interval(s: Shoot, lead = 0): Interval {
  const { start, end, allDay } = eventBounds(s);
  if (!s.date || end <= start)
    fail('Set a valid shoot date and schedule first.');
  return {
    eventId: s.id,
    name: s.name,
    venue: s.venue,
    start,
    end,
    ...(allDay && { allDay: true as const }),
    report: allDay
      ? start
      : stamp(new Date(Date.parse(start + ':00+05:30') - lead * 60000)),
  };
}

export function clashes(a: Interval, b: Interval) {
  return a.report < b.end && b.report < a.end;
}
function schedule(
  data: StudioData,
  scope: Assignment['scope'],
  lead: number,
  remaining?: string[],
) {
  const booking = data.bookings.find(
    (b) => b.id === scope.projectId && scope.kind === 'booking',
  );
  const events =
    scope.kind === 'shoot'
      ? data.shoots.filter((s) => s.id === scope.projectId && !scope.eventId)
      : booking?.events.filter((s) => !scope.eventId || s.id === scope.eventId);
  if (!events?.length || (booking && booking.status !== 'Confirmed'))
    return fail('Choose a confirmed booking or an existing shoot.');
  const project =
    data.clients.find((c) => c.id === (booking?.clientId || events[0].clientId))
      ?.name || events[0].name;
  const intervals = events
    .filter((e) => !remaining || remaining.includes(e.id))
    .map((s) => interval(s, lead))
    .sort((a, b) => a.report.localeCompare(b.report));
  const timed = intervals.filter((slot) => !slot.allDay);
  if (timed.some((a, i) => i > 0 && clashes(a, timed[i - 1])))
    fail('Overlapping functions need separate crew slots.');
  return { project, intervals };
}
export function unavailable(
  blocks: { from: string; to: string }[],
  i: Interval,
) {
  return blocks.some(
    (b) => i.report < b.to + 'T24:00' && b.from + 'T00:00' < i.end,
  );
}
async function checkReservation(
  c: StudioCollections,
  session: ClientSession | undefined,
  data: StudioData,
  a: Assignment,
  compatible = false,
) {
  const m = data.settings.team.find((m) => m.id === a.memberId);
  if (!m || m.inactive) return fail('Choose an active team member.');
  const profile = await c.teamMembers.findOne({ _id: m.id }, { session });
  const others = await c.workAssignments
    .find(
      { _id: { $ne: a._id }, memberId: m.id, status: { $in: reserved } },
      { session },
    )
    .toArray();
  const approvals = new Set(a.compatibleWith);
  for (const slot of a.intervals) {
    if (unavailable(profile?.unavailable || [], slot))
      fail('Unavailable during ' + slot.name + ' including reporting time.');
    for (const shoot of allShoots(data)) {
      if (!shoot.crew.includes(m.name) || !shoot.date) continue;
      if (clashes(slot, interval(shoot)))
        fail(
          'Existing crew reservation for ' +
            shoot.name +
            '. Review the original crew first.',
        );
    }
    for (const other of others)
      for (const busy of other.intervals) {
        if (!clashes(slot, busy)) continue;
        if (
          slot.eventId !== busy.eventId ||
          a.role.toLowerCase() === other.role.toLowerCase()
        )
          fail(
            'Schedule conflict with ' +
              busy.name +
              ' · ' +
              other.role +
              ' (' +
              (busy.allDay
                ? busy.start.slice(0, 10)
                : busy.report.replace('T', ' ')) +
              ').',
          );
        if (
          !compatible &&
          !approvals.has(other._id) &&
          !other.compatibleWith?.includes(a._id)
        )
          fail(
            'Confirm compatible roles with ' +
              other.role +
              ' at ' +
              busy.name +
              ' before continuing.',
          );
        approvals.add(other._id);
      }
  }
  a.compatibleWith = [...approvals];
}
function note(
  a: Assignment,
  actor: string,
  message: string,
  before?: Interval[],
) {
  a.revision++;
  a.history.push({
    actor,
    message,
    at: new Date(),
    status: a.status,
    ...(before && { before }),
  });
}
function newAssignment(
  data: StudioData,
  actor: string,
  plan: Pick<
    Assignment,
    | 'scope'
    | 'role'
    | 'leadMinutes'
    | 'responsibilities'
    | 'notes'
    | 'memberId'
    | 'memberName'
  >,
): Assignment {
  const assignment: Assignment = {
    ...plan,
    _id: randomUUID(),
    revision: 0,
    ...schedule(data, plan.scope, plan.leadMinutes),
    status: plan.memberId ? 'Planned' : 'Vacant',
    history: [],
  };
  note(
    assignment,
    actor,
    plan.memberId
      ? 'Planned for ' + plan.memberName
      : 'Staffing requirement opened',
  );
  return assignment;
}

// Caller holds the workspace revision write in the quote acceptance transaction.
export async function openBookingPositions(
  c: StudioCollections,
  session: ClientSession,
  data: StudioData,
  booking: Booking,
  actor: string,
) {
  const positions: Assignment[] = [];
  for (const event of booking.events) {
    for (const row of event.crewRequirements ?? []) {
      const roleId =
        row.code === 'custom' ? ['custom', roleKey(row.label)] : [row.code];
      for (let position = 1; position <= row.quantity; position++) {
        const assignment = newAssignment(data, actor, {
          scope: { kind: 'booking', projectId: booking.id, eventId: event.id },
          role: row.label,
          leadMinutes: 0,
          notes: '',
          responsibilities: '',
        });
        assignment.crewPositionKey = JSON.stringify([
          booking.id,
          event.id,
          roleId,
          position,
        ]);
        assignment.crewSource = {
          code: row.code,
          position,
          version: booking.version,
          estimateId: booking.estimateId,
        };
        positions.push(assignment);
      }
    }
  }
  if (positions.length)
    await c.workAssignments.insertMany(positions, { session });
  return positions.length;
}

async function mutate(
  c: StudioCollections,
  session: ClientSession,
  data: StudioData,
  actor: string,
  input: Operation,
) {
  const person = async (memberId: string) => {
    const m = data.settings.team.find((x) => x.id === memberId);
    if (!m || m.inactive) return fail('Choose an active team member.');
    const profile = await c.teamMembers.findOne({ _id: memberId }, { session });
    return { memberId, memberName: profile?.name || m.name };
  };
  if (input.type === 'create') {
    const { memberId, scope, leadMinutes, role, responsibilities, notes } =
      input;
    const values = { scope, leadMinutes, role, responsibilities, notes };
    const assignment = newAssignment(data, actor, {
      ...values,
      ...(memberId && (await person(memberId))),
    });
    await c.workAssignments.insertOne(assignment, { session });
    return assignment._id;
  }
  const a = await c.workAssignments.findOne({ _id: input.id }, { session });
  if (!a) throw new WorkspaceError(404, 'Assignment not found.');
  if (a.editing) return fail('Use Editing & Delivery for editing work.');
  if (a.revision !== input.revision)
    throw new WorkspaceError(
      409,
      'Assignment changed. Refresh before continuing.',
    );
  if (closed.includes(a.status)) fail('This assignment is closed.');
  let result = a._id;
  switch (input.type) {
    case 'edit': {
      if (!['Vacant', 'Planned'].includes(a.status))
        fail('Only open plans can be edited.');
      const before = a.intervals;
      const { role, leadMinutes, notes, responsibilities } = input;
      if (a.crewSource && role !== a.role)
        fail('The role is fixed by the accepted estimate.');
      Object.assign(
        a,
        { role, leadMinutes, notes, responsibilities },
        schedule(data, a.scope, leadMinutes),
      );
      note(a, actor, 'Plan updated', before);
      break;
    }
    case 'assign':
      if (a.status !== 'Vacant') fail('Only vacancies can be filled.');
      Object.assign(a, await person(input.memberId));
      a.status = 'Planned';
      note(a, actor, 'Assigned to ' + a.memberName);
      break;
    case 'advance': {
      if (!moves[a.status].includes(input.status))
        fail('Invalid assignment transition.');
      const returning =
        a.status === 'Submitted' && input.status === 'In progress';
      if (returning && !input.reason) fail('Give a reason for returning work.');
      if (input.status === 'Confirmed')
        await checkReservation(c, session, data, a, input.compatible);
      if (input.status === 'Completed')
        a.accepted = a.intervals.map((i) => i.eventId);
      a.status = input.status;
      note(
        a,
        actor,
        returning
          ? 'Returned · ' + input.reason
          : a.status === 'Confirmed' && a.compatibleWith?.length
            ? 'Confirmed compatible roles'
            : input.status,
      );
      break;
    }
    case 'cancel':
      a.status = 'Cancelled';
      note(a, actor, input.reason);
      break;
    case 'replace': {
      if (!a.memberId || input.memberId === a.memberId)
        fail('Choose another member.');
      const next: Assignment = {
        ...a,
        ...(await person(input.memberId)),
        _id: randomUUID(),
        revision: 0,
        previousId: a._id,
        compatibleWith: [],
        history: [],
        status: reserved.includes(a.status) ? 'Confirmed' : 'Planned',
      };
      // Only the original position holds the unique key, including after replacement.
      delete next.crewPositionKey;
      if (input.accepted?.length) {
        if (
          a.status !== 'Submitted' ||
          input.accepted.some(
            (id) => !a.intervals.some((i) => i.eventId === id),
          )
        )
          fail('Accept submitted functions only.');
        next.intervals = a.intervals.filter(
          (i) => !input.accepted!.includes(i.eventId),
        );
        if (!next.intervals.length)
          fail('Mark complete if all functions were accepted.');
        a.accepted = [...new Set(input.accepted)];
      }
      if (next.status === 'Confirmed')
        await checkReservation(c, session, data, next, input.compatible);
      a.nextId = next._id;
      a.status = 'Replaced';
      note(
        a,
        actor,
        (a.accepted
          ? 'Accepted ' +
            a.intervals
              .filter((i) => a.accepted?.includes(i.eventId))
              .map((i) => i.name)
              .join(', ') +
            '. '
          : '') +
          'Reassigned to ' +
          next.memberName +
          ' · ' +
          input.reason,
      );
      note(
        next,
        actor,
        (next.compatibleWith?.length ? 'Compatible roles confirmed. ' : '') +
          'Reassigned from ' +
          a.memberName +
          ' · ' +
          input.reason,
      );
      await c.workAssignments.insertOne(next, { session });
      result = next._id;
      break;
    }
  }
  await c.workAssignments.replaceOne({ _id: a._id }, a, { session });
  await captureAcceptance(c, session, a, actor);
  return result;
}

// Run under the same workspace write lock as the booking command.
export async function syncSchedule(
  c: StudioCollections,
  session: ClientSession,
  data: StudioData,
  actor: string,
  input:
    | {
        type: 'booking.change';
        id: string;
        reason: string;
        change: { kind: string; eventId?: string };
      }
    | { type: 'shoot.crew'; id: string }
    | { type: 'shoot.reschedule'; id: string },
) {
  if (input.type === 'shoot.crew') {
    const s = allShoots(data).find((x) => x.id === input.id)!;
    const ids = data.settings.team
      .filter((m) => s.crew.includes(m.name))
      .map((m) => m.id);
    if (!ids.length || !s.date) return;
    const slot = interval(s);
    const busy = await c.workAssignments
      .find({ memberId: { $in: ids }, status: { $in: reserved } }, { session })
      .toArray();
    if (busy.some((a) => a.intervals.some((i) => clashes(slot, i))))
      fail('Crew conflict with an existing work assignment.');
    return;
  }
  const standalone = input.type === 'shoot.reschedule';
  if (!standalone && input.change.kind === 'coverage') return;
  const eventId = standalone ? input.id : input.change.eventId;
  const affected = await c.workAssignments
    .find(
      {
        'scope.kind': standalone ? 'shoot' : 'booking',
        'scope.projectId': input.id,
        status: { $nin: closed },
      },
      { session },
    )
    .toArray();
  for (const a of affected) {
    if (!standalone && input.change.kind === 'cancel') {
      a.status = 'Cancelled';
      note(a, actor, 'Booking cancelled · ' + input.reason);
    } else {
      if (!a.intervals.some((i) => i.eventId === eventId)) continue;
      const before = a.intervals;
      a.intervals = schedule(
        data,
        a.scope,
        a.leadMinutes,
        before.map((i) => i.eventId),
      ).intervals;
      if (reserved.includes(a.status))
        await checkReservation(c, session, data, a);
      note(
        a,
        actor,
        standalone ? 'Shoot schedule updated' : 'Rescheduled · ' + input.reason,
        before,
      );
    }
    await c.workAssignments.replaceOne({ _id: a._id }, a, { session });
  }
  if (eventId)
    await syncSchedule(c, session, data, actor, {
      type: 'shoot.crew',
      id: eventId,
    });
}

const filters = z.strictObject({
  page: z
    .string()
    .regex(/^[1-9]\d{0,5}$/)
    .default('1')
    .transform(Number),
  size: z.enum(['10', '25', '50']).default('25').transform(Number),
  memberId: id.optional(),
  projectId: id.optional(),
  eventId: id.optional(),
  role: z.string().max(64).optional(),
  kind: z.enum(['booking', 'shoot', 'editing']).optional(),
  status: z.enum(statuses).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  view: z
    .enum([
      'Today',
      'Upcoming',
      'Overdue',
      'Unassigned',
      'In progress',
      'Completed',
    ])
    .optional(),
  q: z.string().max(100).optional(),
});
export function assignmentRoutes(c: StudioCollections, client: MongoClient) {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (
      !hasPermission(
        res.locals.workspaceActor.role,
        req.method === 'GET' ? 'assignments.read' : 'assignments.write',
      )
    )
      throw new WorkspaceError(403, 'Studio scheduling access required.');
    next();
  });
  router.post('/', async (req, res) => {
    const parsed = command.safeParse(req.body);
    if (!parsed.success)
      return fail('Check assignment details, role, timing and reason.');
    const { requestId, operation } = parsed.data;
    const actor = String(res.locals.workspaceActor.email);
    const digest = createHash('sha256')
      .update(JSON.stringify(operation))
      .digest('hex');
    const result = await client.withSession((session) =>
      session.withTransaction(async () => {
        // Serialize reservations with roster edits and legacy schedule changes, including concurrent inserts.
        const workspace = await c.workspaceData.findOneAndUpdate(
          { _id: 'studio' },
          { $inc: { scheduleRevision: 1 } },
          { session, returnDocument: 'after' },
        );
        if (!workspace) return fail('Add a project first.');
        const replay = workspace.replays.find((r) => r.requestId === requestId);
        if (replay) {
          if (replay.actor !== actor || replay.digest !== digest)
            throw new WorkspaceError(409, 'Request already used.');
          return replay.result;
        }
        const result = {
          id: await mutate(c, session, workspace.data, actor, operation),
        };
        await c.workspaceAudit.insertOne(
          {
            actor,
            operationId: requestId,
            category: 'business',
            action: 'assignment.' + operation.type,
            target: result.id,
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
        await c.workspaceData.updateOne(
          { _id: 'studio' },
          { $push: { replays: { requestId, actor, digest, result } } },
          { session },
        );
        return result;
      }),
    );
    res.json(result);
  });
  router.get('/', async (req, res) => {
    const parsed = filters.safeParse(req.query);
    if (!parsed.success) return fail('Invalid assignment filters.');
    const {
      memberId,
      projectId,
      eventId,
      role,
      status,
      kind,
      page,
      size,
      view,
      from,
      to,
      q,
    } = parsed.data;
    if (from && to && from > to) fail('Check date range.');
    const filter: Filter<Assignment> = {};
    if (memberId) filter.memberId = memberId;
    if (projectId) filter['scope.projectId'] = projectId;
    if (kind) filter['scope.kind'] = kind;
    if (role) filter.role = role;
    if (status) filter.status = status;
    if (q) {
      const search = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { project: search },
        { memberName: search },
        { role: search },
        { 'intervals.name': search },
        { 'intervals.venue': search },
      ];
    }
    const now = stamp(new Date()),
      day = now.slice(0, 10);
    const range: Filter<Interval> = {};
    if (eventId) range.eventId = eventId;
    if (from) range.end = { $gt: from + 'T00:00' };
    if (to) range.report = { $lt: to + 'T24:00' };
    if (view === 'Today' && ((from && from > day) || (to && to < day)))
      filter._id = { $in: [] };
    if (view === 'Today') {
      range.end = { $gt: day + 'T00:00' };
      range.report = { $lt: day + 'T24:00' };
    }
    if (view === 'Upcoming')
      range.report = { $gt: now, ...(to && { $lt: to + 'T24:00' }) };
    if (view === 'Unassigned') filter.status = 'Vacant';
    if (view === 'In progress' || view === 'Completed') filter.status = view;
    if (
      status &&
      ['Unassigned', 'In progress', 'Completed'].includes(view || '') &&
      status !== filter.status
    )
      filter._id = { $in: [] };
    if (view === 'Overdue')
      filter.$nor = [{ intervals: { $elemMatch: { end: { $gt: now } } } }];
    if (['Today', 'Upcoming', 'Overdue'].includes(view || ''))
      filter.status =
        status && closed.includes(status)
          ? { $in: [] }
          : status || { $nin: closed };
    if (Object.keys(range).length || view === 'Overdue') {
      const shoot: Filter<Assignment> = {
        'scope.kind': { $ne: 'editing' },
        ...(Object.keys(range).length && { intervals: { $elemMatch: range } }),
        ...(filter.$nor && { $nor: filter.$nor }),
      };
      delete filter.$nor;
      const editing: Filter<Assignment> = {
        'scope.kind': 'editing',
        ...(eventId && { 'scope.eventId': eventId }),
        'editing.due': {
          ...(from && { $gte: from }),
          ...(to && { $lte: to }),
          ...(view === 'Today' && { $eq: day }),
          ...(view === 'Upcoming' && { $gt: day }),
          ...(view === 'Overdue' && { $lt: day }),
        },
      };
      filter.$and = [{ $or: [shoot, editing] }];
    }
    const [items, total, roles] = await Promise.all([
      c.workAssignments
        .find(filter, { projection: { history: 0, notes: 0 } })
        .sort({ 'intervals.report': 1, _id: 1 })
        .skip((page - 1) * size)
        .limit(size)
        .toArray(),
      c.workAssignments.countDocuments(filter),
      c.workAssignments.distinct('role'),
    ]);
    const projects = await c.editingJobs
      .find({}, { projection: { name: 1, ref: 1 } })
      .toArray();
    res.json({
      items,
      total,
      roles,
      projects: projects.map((j) => ({
        id: j._id,
        title: j.name + ' · ' + j.ref,
      })),
    });
  });
  router.get('/availability', async (req, res) => {
    const query = z
      .object({
        projectId: id,
        eventId: id.optional(),
        kind: z.enum(['booking', 'shoot']),
        memberId: id,
        role: z.string().max(64),
        lead: z.coerce.number().int().min(0).max(1440),
        source: id.optional(),
        accepted: z.string().optional(),
      })
      .safeParse(req.query);
    if (!query.success)
      return fail('Choose a project and check reporting time.');
    const { projectId, eventId, kind, memberId, role, lead, source } =
      query.data;
    const workspace = await c.workspaceData.findOne({ _id: 'studio' });
    if (!workspace) return fail('Choose a project first.');
    const data = workspace.data;
    const original = source
      ? await c.workAssignments.findOne({ _id: source })
      : null;
    const scope = { projectId, eventId, kind };
    const plan: Assignment = {
      ...schedule(
        data,
        scope,
        lead,
        original?.intervals
          .map((i) => i.eventId)
          .filter((id) => !query.data.accepted?.split(',').includes(id)),
      ),
      scope,
      _id: source || '',
      revision: 0,
      role,
      leadMinutes: lead,
      memberId,
      status: 'Planned',
      history: [],
      notes: '',
      responsibilities: '',
    };
    const m = data.settings.team.find((m) => m.id === memberId);
    const deadlines = data.bookings
      .filter((b) => b.status !== 'Cancelled')
      .flatMap((b) =>
        b.deliverables
          .filter(
            (d) =>
              d.stage !== 'Delivered' &&
              d.owner === m?.name &&
              plan.intervals.some((i) =>
                unavailable([{ from: d.due, to: d.due }], i),
              ),
          )
          .map((d) => d.name),
      );
    try {
      await checkReservation(c, undefined, data, plan);
    } catch (error) {
      if (error instanceof WorkspaceError) {
        res.json({ warning: error.message, deadlines });
        return;
      }
      throw error;
    }
    res.json({ deadlines });
  });
  router.get('/project/:id', async (req, res) => {
    const items = await c.workAssignments
      .find(
        { 'scope.projectId': req.params.id },
        { projection: { history: 0, notes: 0 } },
      )
      .sort({ 'intervals.report': 1 })
      .toArray();
    res.json({ items });
  });
  router.get('/schedule', async (req, res) => {
    const month = z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .safeParse(req.query.month);
    if (!month.success) return fail('Select a calendar month.');
    const from = month.data + '-01',
      to = month.data + '-31';
    const items = await c.workAssignments
      .find(
        {
          status: { $nin: ['Cancelled', 'Replaced'] },
          intervals: {
            $elemMatch: {
              report: { $lte: to + 'T24:00' },
              end: { $gt: from + 'T00:00' },
            },
          },
        },
        { projection: { history: 0, notes: 0 } },
      )
      .toArray();
    const members = await c.teamMembers
      .find(
        {},
        {
          projection: {
            name: 1,
            roles: 1,
            skills: 1,
            unavailable: 1,
            active: 1,
          },
        },
      )
      .toArray();
    res.json({ items, members });
  });
  router.get('/:id', async (req, res) => {
    const item = await c.workAssignments.findOne({ _id: req.params.id });
    if (!item) throw new WorkspaceError(404, 'Assignment not found.');
    res.json(item);
  });
  return router;
}
