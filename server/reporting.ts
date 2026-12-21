import type { MongoClient } from 'mongodb';
import type { StudioCollections } from './database.js';
import { report } from './billing.js';
import { calculate, buildWork, type TeamEntry } from './teamPay.js';
import { describe, jobsFor, type EditingJob } from './editing.js';
import { type StudioData, toPaise } from './workspaceModel.js';
import { blankWorkspace } from './workspaceCommands.js';
import type { Assignment } from './assignments.js';

const ist = (value: string | Date) =>
  new Date(value).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const sum = (xs: number[]) =>
  xs.reduce((a, b) => {
    if (!Number.isSafeInteger(a + b))
      throw new Error('Invalid reporting amount');
    return a + b;
  }, 0);
export function economics(
  data: StudioData,
  jobs: EditingJob[],
  tasks: Assignment[],
  events: TeamEntry[],
) {
  const billing = report(data, jobs);
  const team = calculate(
    buildWork(
      tasks,
      jobs,
      data.bookings.filter((b) => b.status === 'Cancelled').map((b) => b.id),
    ),
    events,
  );
  const ids = new Set(billing.projects.map((p) => p.id));
  const key = (id: string) => (ids.has(id) ? id : 'unmatched');
  const projectOf = new Map(
    team.rows.map((r) => [r.id, key(r.bookingId || r.projectId)]),
  );
  const cash: {
    date: string;
    project: string;
    type: string;
    label: string;
    amount: number;
  }[] = [];
  function move(
    date: string,
    project: string,
    type: string,
    label: string,
    amount: number,
  ) {
    if (amount) cash.push({ date, project, type, label, amount });
  }
  // Attribute current splits to their original cash date. Reallocation never posts new cash.
  for (const p of billing.payments) {
    const label = p.kind + ' · ' + (p.number || p.id);
    for (const l of p.splits)
      move(p.date, key(l.project), 'Client', label, l.paise);
    move(
      p.date,
      'advance',
      'Client',
      label,
      toPaise(p.amount) - sum(p.splits.map((l) => l.paise)),
    );
  }
  for (const p of team.payments) {
    const label = 'Transfer · ' + (p.number || p.id);
    for (const l of p.allocations)
      move(
        p.date,
        projectOf.get(l.assignment) || 'unmatched',
        'Team',
        label,
        -l.amount,
      );
    move(p.date, 'advance', 'Team', label, -p.available);
    // Net allocations include reversals. Restore the original outflow and post its return on its own date.
    for (const e of events) {
      const op = e.op;
      if (
        op.type !== 'reverse' ||
        op.source !== p.id ||
        op.kind === 'Release to advance'
      )
        continue;
      const id = op.assignment
        ? projectOf.get(op.assignment) || 'unmatched'
        : 'advance';
      move(p.date, id, 'Team', label, -op.amount);
      move(
        ist(e.at),
        id,
        'Team',
        op.kind + ' · ' + (p.number || p.id),
        op.amount,
      );
    }
  }
  const expenses = data.expenses.map((e) => {
    const project =
      e.jobId || e.bookingId ? key(e.jobId || e.bookingId) : 'overhead';
    for (const t of e.transactions)
      move(
        t.date,
        project,
        'Vendor',
        e.vendor + ' · ' + e.category,
        -toPaise(t.amount),
      );
    return {
      project,
      date: e.date,
      category: e.category,
      vendor: e.vendor,
      total: toPaise(e.total),
      due: toPaise(e.total) - sum(e.transactions.map((t) => toPaise(t.amount))),
      review:
        !e.reference &&
        /freelance|staff|crew|reimburs|photographer|editor/i.test(e.category),
    };
  });
  const costs = team.rows.map((r) => ({
    project: projectOf.get(r.id)!,
    id: r.id,
    name: r.memberName,
    role: r.role,
    group:
      r.kind === 'editing' || /editor|designer/i.test(r.role)
        ? 'Editing'
        : /photo/i.test(r.role)
          ? 'Photography'
          : /video|cinema/i.test(r.role)
            ? 'Video'
            : 'Other',
    earned: r.earned,
    committed: r.committed,
    pending: r.pending,
    due: r.due,
    paid: r.paid,
    reimbursed: r.reimbursed,
    review:
      !r.closed &&
      !r.coveredBy &&
      ((!r.excluded && (!r.terms || r.terms.propose)) ||
        (r.stopped && r.status !== 'Completed')),
  }));
  const projects = billing.projects.map((p) => {
    const b = data.bookings.find((b) => b.id === p.id);
    const quote = data.quotes
      .find((q) => q.id === b?.estimateId)
      ?.versions.find((v) => v.number === b?.version);
    const job = jobs.find((j) => (b ? j.bookingId === b.id : j._id === p.id));
    const delivered =
      job &&
      describe(
        job,
        data,
        tasks.filter(
          (t) => t.scope.kind === 'editing' && t.scope.projectId === job._id,
        ),
      ).stage === 'Delivered';
    const delivery = delivered
      ? job.outputs
          .flatMap((o) =>
            o.batches.flatMap((batch) =>
              batch.delivery ? [batch.delivery.delivered] : [],
            ),
          )
          .sort()
          .at(-1)
      : undefined;
    const settle = p.history.findLast((h) => h.type === 'settle');
    const date = p.cancelled
      ? settle
        ? ist(settle.at)
        : ''
      : (b?.status === 'Completed' && b.completedOn) || delivery || '';
    const value = p.cancelled && !settle ? null : p.agreed;
    const lines = costs.filter((c) => c.project === p.id);
    const bills = expenses.filter((e) => e.project === p.id);
    const vendor = sum(bills.map((e) => e.total));
    const incurred = sum([vendor, ...lines.map((c) => c.earned)]);
    const committed = sum([vendor, ...lines.map((c) => c.committed)]);
    const reasons: string[] = [];
    if (p.cancelled && !settle) reasons.push('Cancellation unsettled');
    else if (value === null) reasons.push('Price pending');
    if (!date && (b?.status === 'Completed' || delivered))
      reasons.push('Missing close date');
    if (lines.some((l) => l.review)) reasons.push('Check team terms');
    if (
      !lines.length ||
      tasks.some(
        (t) =>
          !t.memberId &&
          !['Cancelled', 'Replaced'].includes(t.status) &&
          [p.id, job?._id].includes(t.scope.projectId),
      )
    )
      reasons.push('Verify staffing');
    if (bills.some((e) => e.review)) reasons.push('Check legacy expense');
    if (lines.some((c) => c.committed !== c.earned))
      reasons.push('Open commitment');
    if (p.revisions?.length) reasons.push('Unposted revision');
    return {
      id: p.id,
      name: p.name,
      client: data.clients.find((c) => c.id === p.client)?.name || '',
      kind: p.kind,
      date,
      value,
      original: p.agreed,
      cancelled: p.cancelled,
      billed: p.billed,
      invoice: p.number,
      invoiceDate:
        billing.documents.find((d) => d.id === p.invoice)?.date || '',
      paid: p.paid,
      due: value === null ? 0 : Math.max(0, value - p.paid),
      credit:
        value === null ? Math.max(0, p.paid) : Math.max(0, p.paid - value),
      receivable: p.receivable,
      extra: p.extra + (b ? toPaise(quote?.extras || 0) : 0),
      discount: p.discount + (b ? toPaise(quote?.discount || 0) : 0),
      vendor,
      incurred,
      committed,
      projected: value === null ? null : value - committed,
      profit: date && value !== null ? value - incurred : null,
      teamDue: sum(lines.map((l) => l.due)),
      cash: sum(cash.filter((c) => c.project === p.id).map((c) => c.amount)),
      reasons,
    };
  });
  return { projects, cash, costs, expenses };
}

export async function readReport(
  c: StudioCollections,
  client: MongoClient,
  owner: boolean,
) {
  return client.withSession((session) =>
    session.withTransaction(
      async () => {
        const data =
          (
            await c.workspaceData.findOne(
              { _id: 'studio' },
              { session, projection: { data: 1 } },
            )
          )?.data || blankWorkspace();
        const jobs = await c.editingJobs.find({}, { session }).toArray();
        const tasks = await c.workAssignments
          .find({}, { session, projection: { history: 0, notes: 0 } })
          .toArray();
        if (owner) {
          const events = await c.teamLedger
            .find({}, { session, projection: { paper: 0 } })
            .sort({ seq: 1 })
            .toArray();
          const report = economics(data, jobs, tasks, events);
          const structured = data.bookings.filter((b) => b.acceptedOn);
          const plans = await c.estimateCostPlans
            .find(
              {
                _id: {
                  $in: structured.map((b) => b.estimateId + ':' + b.version),
                },
              },
              { session },
            )
            .toArray();
          for (const b of structured) {
            const p = report.projects.find((x) => x.id === b.id)!;
            const rows = plans.find(
              (x) => x._id === b.estimateId + ':' + b.version,
            )?.rows;
            const estimate =
              rows?.length && rows.every((x) => x.amountPaise !== null)
                ? sum(rows.map((x) => x.amountPaise!))
                : null;
            if (estimate === null) p.reasons.push('Cost plan incomplete');
            if (p.incurred === 0) p.reasons.push('Verify recorded costs');
            Object.assign(p, {
              estimate,
              estimatedGross:
                estimate !== null && p.value !== null
                  ? p.value - estimate
                  : null,
            });
          }
          return report;
        }
        const today = ist(new Date());
        const profiles = await c.teamMembers
          .find({}, { session, projection: { active: 1, unavailable: 1 } })
          .toArray();
        const pending = tasks.filter(
          (t) => !['Completed', 'Replaced', 'Cancelled'].includes(t.status),
        );
        const members = data.settings.team
          .filter((m) => !m.inactive)
          .map((m) => {
            const profile = profiles.find((p) => p._id === m.id);
            const assigned = pending.filter((t) => t.memberId === m.id);
            const away = profile?.unavailable.some(
              (x) => x.from <= today && today <= x.to,
            );
            const booked =
              assigned.some((a) =>
                a.intervals.some(
                  (i) =>
                    i.report.slice(0, 10) <= today &&
                    i.end.slice(0, 10) >= today,
                ),
              ) ||
              [
                ...data.shoots,
                ...data.bookings
                  .filter((b) => b.status === 'Confirmed')
                  .flatMap((b) => b.events),
              ].some(
                (e) =>
                  e.crew.includes(m.name) &&
                  e.date <= today &&
                  today <= (e.endDate || e.date),
              );
            return {
              id: m.id,
              name: m.name,
              count: assigned.length,
              status:
                away || profile?.active === false
                  ? 'Away'
                  : booked
                    ? 'Booked'
                    : 'No reservation',
            };
          })
          .sort((a, b) => b.count - a.count);
        const queue = jobsFor(data, jobs)
          .map((j) =>
            describe(
              j,
              data,
              tasks.filter(
                (t) =>
                  t.scope.kind === 'editing' && t.scope.projectId === j._id,
              ),
            ),
          )
          .filter((j) => !['Cancelled', 'Delivered'].includes(j.stage));
        const deadlines = queue
          .filter((j) => j.nextDue && j.state === 'Active')
          .map((j) => ({ id: j._id, name: j.name, due: j.nextDue }))
          .sort((a, b) => a.due.localeCompare(b.due));
        return {
          members,
          deadlines,
          backlog: queue.map((j) => ({
            id: j._id,
            name: j.name,
            stage: j.stage,
          })),
          work: pending.map((t) => ({
            id: t._id,
            name: t.project,
            member: t.memberName,
            role: t.role,
            today: t.intervals.some(
              (i) =>
                i.report.slice(0, 10) <= today && today <= i.end.slice(0, 10),
            ),
          })),
          active: queue.filter((j) => j.state === 'Active').length,
          pending: pending.length,
          vacant: pending.filter((t) => !t.memberId).length,
          bookings: data.bookings.filter((b) => b.status === 'Confirmed')
            .length,
        };
      },
      { readConcern: { level: 'snapshot' } },
    ),
  );
}
