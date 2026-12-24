import {
  claimNewDocuments,
  prepareDocumentSequences,
} from './documentNumbers.js';
import { approvals, binding } from './reconciliation.js';
import { Router } from 'express';
import { randomUUID as uid } from 'node:crypto';
import { z } from 'zod';
import type { Db } from 'mongodb';
import type { StudioCollections } from './database.js';
import { WorkspaceError } from './workspaceCommands.js';
import { canonical, checksum, describeDue } from './quotationContent.js';
import type { QuotationService, Actor } from './quotationService.js';
import type { QuotationRuntime } from './quotationArtifacts.js';
import {
  free,
  assetSchema,
  availability,
  holds,
  localTime,
  type Reservation,
} from './equipment.js';
import { post, report, allocateInOrder } from './billing.js';
import { issue } from './workspaceActions.js';
import {
  toPaise,
  onMilestone,
  netReceived,
  type Booking,
  type Shoot,
} from './workspaceModel.js';
import {
  interval,
  clashes,
  unavailable,
  openBookingPositions,
  syncSchedule,
} from './assignments.js';
import { linkedJob, cancelEditing } from './editing.js';
import { economics } from './reporting.js';
import { studioDay, syncDates } from './commitments.js';
import { crewTotal } from './crew.js';

const id = z.uuid(),
  reason = z.string().trim().min(1).max(280),
  amount = z.int().min(0).max(10000000000),
  date = z.iso.date();
const stages = z
  .array(reason.max(80))
  .min(1)
  .max(25)
  .refine((a) => new Set(a).size === a.length && !a.includes('Delivered'));
const actions = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('preview') }),
  z.strictObject({
    type: z.literal('timing'),
    item: id,
    start: z.iso.time({ precision: -1 }),
    end: z.iso.time({ precision: -1 }),
    venue: reason.max(160),
    reason,
  }),
  z.strictObject({
    type: z.literal('internal'),
    item: id,
    asset: id,
    quantity: z.int().positive().max(10000),
  }),
  z.strictObject({ type: z.literal('approve'), required: amount, reason }),
  z.strictObject({
    type: z.literal('collect'),
    paise: amount.positive(),
    date,
    mode: z.enum(['Cash', 'UPI', 'Bank Transfer']),
    reference: reason.max(120),
    reason,
  }),
  z.strictObject({ type: z.literal('verify'), payment: id, reason }),
  z.strictObject({
    type: z.literal('refund'),
    payment: id,
    reason,
    paise: amount.positive(),
  }),
  z.strictObject({ type: z.literal('supplier'), item: id, reason }),
  z.strictObject({
    type: z.literal('confirm'),
    advanceException: z.string().trim().max(280),
    resourceException: z.string().trim().max(280),
    reviewed: z.literal(true),
    fingerprint: z.string().length(64),
  }),
  z.strictObject({ type: z.literal('cancel'), reason }),
  z.strictObject({
    type: z.literal('equipment'),
    item: id,
    state: z.enum(['Prepared', 'Returned']),
  }),
  z.strictObject({ type: z.literal('reserve') }),
  z.strictObject({ type: z.literal('completeEvent'), item: id, date }),
  z.strictObject({ type: z.literal('trigger'), item: id, date, reason }),
  z.strictObject({ type: z.literal('deadline'), item: id, date, reason }),
  z.strictObject({ type: z.literal('workflow'), item: id, stages }),
  z.strictObject({ type: z.literal('stage'), item: id, stage: reason }),
  z.strictObject({
    type: z.literal('handoff'),
    item: id,
    date,
    reason,
    recipient: reason,
    approver: reason,
  }),
]);
type RecordState = {
  _id: string;
  version: number;
  bookingId?: string;
  required?: number;
  timing?: Record<string, { start: string; end: string; venue: string }>;
  proof: Record<string, string>;
  equipment: Reservation[];
  advances: { payment: string; verified?: string; evidence: string }[];
  history: string[];
  advance?: number;
  exceptions?: string[];
};
const request = z.strictObject({
  quoteId: id,
  version: z.int().positive(),
  requestId: id,
  action: actions,
});
function fail(message: string, status = 409): never {
  throw new WorkspaceError(status, message);
}
function must<T>(v: T | null | undefined) {
  return v ?? fail('Record missing or stale. Refresh the agreement.');
}
function workflow(name: string) {
  if (/album/i.test(name))
    return [
      'Selection',
      'Design',
      'Client approval',
      'Printing',
      'Quality check',
    ];
  if (/video|film|reel|teaser/i.test(name))
    return [
      'Footage received',
      'Backup verified',
      'Editing',
      'Colour and sound review',
      'Client revision',
      'Final export',
    ];
  if (/photo|portrait/i.test(name))
    return [
      'Media received',
      'Backup verified',
      'Selection',
      'Editing',
      'Quality review',
      'Client review',
    ];
  return ['Preparation', 'Quality review'];
}
export async function bookingOperations(
  db: Db,
  c: StudioCollections,
  service: QuotationService,
  runtime: QuotationRuntime,
) {
  const router = Router(),
    ops = db.collection<RecordState>('bookingOperations'),
    assets = db.collection<z.infer<typeof assetSchema>>('equipmentInventory'),
    receipts = db.collection<{
      _id: string;
      digest: string;
      bookingId?: string;
    }>('operationReceipts');
  await ops.createIndex({ bookingId: 1 }, { unique: true, sparse: true });
  await assets.createIndex(
    { serial: 1 },
    { unique: true, partialFilterExpression: { serial: { $gt: '' } } },
  );
  router.use((_, res, next) => {
    if ((res.locals.workspaceActor as Actor).role !== 'owner')
      fail('Owner approval required.', 403);
    next();
  });
  router.get('/equipment', async (req, res) => {
    const range = z
      .object({
        start: z.iso.datetime({ local: true }),
        end: z.iso.datetime({ local: true }),
      })
      .safeParse(req.query);
    if (
      (req.query.start || req.query.end) &&
      (!range.success ||
        ![range.data.start, range.data.end].every((x) =>
          Number.isFinite(localTime(x)),
        ) ||
        range.data.start >= range.data.end)
    )
      fail('Choose a valid availability window.', 422);
    const paging = z
      .object({ page: z.coerce.number().int().min(1).max(100000).default(1) })
      .safeParse(req.query);
    if (!paging.success) return res.sendStatus(400);
    const offset = (paging.data.page - 1) * 25;
    const rows = await ops
      .find(
        { bookingId: { $exists: true } },
        { projection: { bookingId: 1, equipment: 1 } },
      )
      .toArray();
    const holds = rows
      .flatMap((x) =>
        x.equipment.map((r) => ({ ...r, bookingId: x.bookingId })),
      )
      .sort(
        (a, b) => a.start - b.start || a.bookingId!.localeCompare(b.bookingId!),
      );
    const reservations = new Map<string, number>();
    for (const r of holds)
      if (r.asset && ['Reserved', 'Prepared'].includes(r.state))
        reservations.set(r.asset, (reservations.get(r.asset) ?? 0) + 1);
    const inventory = await assets
      .find()
      .sort({ _id: 1 })
      .skip(offset)
      .limit(26)
      .toArray();
    res.json({
      more: inventory.length > 25 || holds.length > offset + 25,
      assets: inventory.slice(0, 25).map((a) => ({
        reservations: reservations.get(a._id) ?? 0,
        ...a,
        ...(range.success && {
          free: free(
            a,
            localTime(range.data.start) - (a.prep + a.transport) * 60000,
            localTime(range.data.end) + a.transport * 60000,
            holds,
          ),
        }),
      })),
      reservations: holds
        .slice(offset, offset + 25)
        .map(
          ({
            bookingId,
            name,
            variant,
            quantity,
            state,
            source,
            asset,
            start,
            end,
          }) => ({
            bookingId,
            name,
            variant,
            quantity,
            state,
            source,
            asset,
            start,
            end,
          }),
        ),
    });
  });
  router.post('/equipment', async (req, res) => {
    const parsed = assetSchema.safeParse(req.body);
    if (!parsed.success)
      fail('Check asset details, serial capacity and maintenance dates.', 422);
    const a = parsed.data;
    await db.client.withSession((s) =>
      s.withTransaction(async () => {
        const opt = { session: s };
        await c.workspaceData.updateOne(
          { _id: 'studio' },
          { $inc: { revision: 1 } },
          opt,
        );
        if (
          await ops.findOne(
            {
              equipment: {
                $elemMatch: {
                  asset: a._id,
                  state: { $in: ['Reserved', 'Prepared'] },
                },
              },
            },
            opt,
          )
        )
          fail(
            'Return or release current reservations before changing this asset.',
          );
        if (
          a.serial &&
          (await assets.findOne({ serial: a.serial, _id: { $ne: a._id } }, opt))
        )
          fail('Serial already registered.');
        await assets.replaceOne({ _id: a._id }, a, { ...opt, upsert: true });
        await c.workspaceAudit.insertOne(
          {
            action: 'equipment.save',
            target: a._id,
            actor: res.locals.workspaceActor.email,
            category: 'business',
            timestamp: new Date(),
            result: 'success',
          },
          opt,
        );
      }),
    );
    res.json({ saved: true });
  });
  router.post('/', async (req, res) => {
    const parsed = request.safeParse(req.body);
    if (!parsed.success)
      fail('Check operation details and required evidence.', 422);
    const { quoteId, version, requestId, action: a } = parsed.data,
      actor = res.locals.workspaceActor as Actor;
    const key = quoteId + ':' + version,
      digest = checksum(canonical({ actor, ...parsed.data })),
      now = runtime.now?.() ?? new Date(),
      today = studioDay(now);
    const archived =
      a.type === 'confirm' || a.type === 'preview'
        ? await service.archive(actor, quoteId, version)
        : null;
    const result = await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const opt = { session },
          writing = a.type !== 'preview';
        const replay = await receipts.findOne({ _id: requestId }, opt);
        if (replay) {
          if (replay.digest !== digest) fail('Request already used.');
          return { bookingId: replay.bookingId };
        }
        // All workspace writers compete on the same document. Retry re-reads inventory and holds.
        const ws = must(
          writing
            ? await c.workspaceData.findOneAndUpdate(
                { _id: 'studio' },
                { $inc: { revision: 1 } },
                { ...opt, returnDocument: 'after' },
              )
            : await c.workspaceData.findOne({ _id: 'studio' }, opt),
        );
        const d = ws.data;
        if (writing) await prepareDocumentSequences(c, d, session);
        const beforeDocuments = { ...d, documents: [...d.documents] };
        const doc = must(await c.quoteIssues.findOne({ _id: key }, opt)),
          proof = must(await c.quoteEvidence.findOne({ _id: quoteId }, opt)),
          control = must(await c.quoteControls.findOne({ _id: quoteId }, opt)),
          pdf = must(await c.quoteArtifacts.findOne({ _id: key }, opt));
        const src = must(await c.estimateVersions.findOne({ _id: key }, opt)),
          { estimate, totals, client } = src,
          q = doc.content;
        const quote = must(
          d.quotes.find((x) => x.id === quoteId && x.format === 'structured'),
        );
        const historical = doc.sourceHash
          ? null
          : await approvals(db).findOne({ _id: key }, opt);
        const attestation = binding(
          key,
          historical?.sourceHash ?? '',
          doc.checksum,
          proof.pdfChecksum,
          proof,
        );
        if (
          (!doc.sourceHash &&
            (!historical ||
              historical.fingerprint !== attestation ||
              runtime.historicalManifest?.get(key) !== attestation)) ||
          control.accepted !== key ||
          doc.state !== 'accepted' ||
          doc.quoteId !== quoteId ||
          doc.version !== version ||
          proof.issue !== key ||
          proof.version !== version ||
          !(proof.acceptedAt instanceof Date) ||
          !Number.isFinite(+proof.acceptedAt) ||
          proof.acceptedAt > now ||
          !proof.operationId ||
          !proof.identity ||
          !proof.method ||
          !proof.actor ||
          proof.terms !== q.acknowledgement ||
          proof.acceptedAt < new Date(q.issuedAt) ||
          proof.acceptedAt >= new Date(q.expiresAt) ||
          proof.checksum !== doc.checksum ||
          checksum(canonical(q)) !== doc.checksum ||
          proof.pdfChecksum !== pdf.checksum ||
          (archived &&
            (archived.checksum !== pdf.checksum || pdf.state !== 'ready')) ||
          (doc.sourceHash ?? historical?.sourceHash) !==
            checksum(canonical({ estimate, client, totals })) ||
          src.version !== version ||
          src.quoteId !== quoteId ||
          q.revision !== version ||
          q.number !== src.number ||
          q.client.name !== client.name ||
          quote.clientId !== client.id ||
          !d.clients.some(
            (x) => x.id === client.id && x.name === client.name,
          ) ||
          q.pricing.totalPaise !== totals.totalPaise ||
          q.milestones.reduce((n, m) => n + m.amountPaise, 0) !==
            totals.totalPaise
        )
          fail('Accepted revision, client, evidence or archive mismatch.');
        const state: RecordState = (await ops.findOne(
          { _id: quoteId },
          opt,
        )) ?? {
          _id: quoteId,
          version,
          proof: {},
          equipment: [],
          advances: [],
          history: [],
        };
        if (state.version !== version || state.bookingId !== quote.bookingId)
          fail('Existing booking relationship changed.');
        const booking = d.bookings.find((x) => x.estimateId === quoteId);
        if (booking?.id !== state.bookingId)
          fail('Existing booking relationship changed.');
        const before = !!booking;
        const events: Shoot[] = estimate.events.map(
          ({
            id,
            name,
            date,
            endDate,
            start,
            end,
            venue,
            coverage,
            crewRequirements,
          }) => ({
            id,
            name,
            date,
            endDate,
            start,
            end,
            venue,
            coverage,
            crewRequirements,
            crew: [],
            clientId: client.id,
          }),
        );
        for (const e of events) Object.assign(e, state.timing?.[e.id]);
        const assetsList = await assets
          .find({}, opt)
          .sort({ _id: 1 })
          .toArray();
        const other = (
          await ops
            .find({ _id: { $ne: quoteId }, bookingId: { $exists: true } }, opt)
            .toArray()
        ).flatMap((x) => x.equipment.filter(holds));
        const schedule =
          events.every((e) => e.venue && e.start && e.end) &&
          q.timezone === 'Asia/Kolkata';
        const availableCrew: Record<string, number> = {};
        if (schedule && !booking) {
          const profiles = await c.teamMembers.find({}, opt).toArray();
          const assignments = await c.workAssignments
            .find(
              { status: { $in: ['Confirmed', 'In progress', 'Submitted'] } },
              opt,
            )
            .toArray();
          for (const e of events) {
            const slot = interval(e);
            availableCrew[e.id] = d.settings.team.filter(
              (m) =>
                !m.inactive &&
                !unavailable(
                  profiles.find((x) => x._id === m.id)?.unavailable ?? [],
                  slot,
                ) &&
                !assignments.some(
                  (x) =>
                    x.memberId === m.id &&
                    x.intervals.some((r) => clashes(r, slot)),
                ) &&
                ![
                  ...d.shoots,
                  ...d.bookings
                    .filter((b) => b.status !== 'Cancelled')
                    .flatMap((b) => b.events),
                ].some(
                  (x) =>
                    x.date &&
                    x.crew.includes(m.name) &&
                    clashes(interval(x), slot),
                ),
            ).length;
          }
        }
        const plan = schedule
          ? availability(
              events,
              estimate.events,
              assetsList,
              other,
              state.proof,
            )
          : [];
        const equipment = booking ? state.equipment : plan;
        const pending = equipment.filter((r) => r.state === 'Pending');
        const advances = state.advances.map((x) => {
          const p = must(
            d.payments.find(
              (t) => t.id === x.payment && t.acceptedIssue === key,
            ),
          );
          const net =
            toPaise(p.amount) +
            d.payments
              .filter((t) => t.reverses === p.id)
              .reduce((n, t) => n + toPaise(t.amount), 0);
          return {
            ...x,
            net,
            reference: p.reference,
            date: p.date,
            mode: p.mode,
            receipt: p.receiptId,
          };
        });
        const paid = advances.reduce((n, x) => n + (x.verified ? x.net : 0), 0);
        const total = totals.totalPaise;
        const expectedAdvance = q.milestones.reduce((sum, m, i) => {
          const rule = estimate.milestones[i].due;
          return (rule.anchor === 'acceptance' || rule.anchor === 'booking') &&
            (rule.days ?? 0) <= 0
            ? sum + m.amountPaise
            : sum;
        }, 0);
        const hasBookingAdvance = estimate.milestones.some(
          ({ due }, index) =>
            due.anchor === 'booking' &&
            (due.days ?? 0) <= 0 &&
            q.milestones[index].amountPaise > 0,
        );
        const requiredAdvance =
          state.required === undefined
            ? undefined
            : hasBookingAdvance
              ? expectedAdvance
              : state.required;
        const unverified = advances.some((x) => !x.verified && x.net);
        const fingerprint = checksum(
          canonical({
            key,
            availableCrew,
            hash: doc.checksum,
            paid,
            required: state.required ?? null,
            equipment,
            advances,
            history: state.history,
          }),
        );
        const status =
          booking?.status ??
          (state.required === undefined
            ? 'Accepted quotation'
            : paid < requiredAdvance!
              ? 'Awaiting advance'
              : pending.length || unverified || !schedule
                ? 'Awaiting operational review'
                : 'Ready for confirmation');
        const job = booking
          ? must(await c.editingJobs.findOne({ bookingId: booking.id }, opt))
          : null;
        if (a.type === 'preview') {
          const costs =
            (await c.estimateCostPlans.findOne({ _id: key }, opt))?.rows ?? [];
          const estimated =
            costs.length && !costs.some((x) => x.amountPaise === null)
              ? costs.reduce((n, x) => n + x.amountPaise!, 0)
              : null;
          const ledger = booking
            ? economics(
                d,
                await c.editingJobs.find({}, opt).toArray(),
                await c.workAssignments.find({}, opt).toArray(),
                await c.teamLedger.find({}, opt).sort({ seq: 1 }).toArray(),
              )
            : null;
          const actual = ledger?.projects.find((x) => x.id === booking?.id);
          const assignedOutputs = job
            ? await c.workAssignments.distinct(
                'scope.eventId',
                { 'scope.projectId': job._id },
                opt,
              )
            : [];
          const tasks = booking
            ? await c.workAssignments
                .find({ 'scope.projectId': booking.id }, opt)
                .toArray()
            : [];
          return {
            inventory: assetsList.map((x) => ({
              id: x._id,
              label: [x.name, x.variant, x.serial].filter(Boolean).join(' · '),
            })),
            availableCrew,
            status,
            fingerprint,
            number: q.number,
            client: client.name,
            title: q.title,
            total,
            acceptedAt: proof.acceptedAt,
            version,
            bookingId: booking?.id,
            paid,
            expectedAdvance,
            required: requiredAdvance,
            advance: state.advance,
            received: booking
              ? toPaise(netReceived(d, booking.id))
              : advances.reduce((n, x) => n + x.net, 0),
            advances,
            schedule,
            unverified,
            equipment,
            events: booking?.events ?? events,
            positions: crewTotal(events),
            tasks: tasks.map((x) => ({
              event: x.scope.eventId,
              role: x.role,
              name: x.memberName,
              status: x.status,
            })),
            outputs: q.outputs.map((o, i) => ({
              ...o,
              deadline: describeDue(
                estimate.deliverables[i].deadline!,
                estimate,
              ),
              id: estimate.deliverables[i].id,
              anchor: estimate.deliverables[i].deadline!.anchor,
              work: job?.outputs[i].workflow,
              due: job?.outputs[i].due,
              assigned:
                assignedOutputs.includes(estimate.deliverables[i].id) ||
                !!job?.outputs[i].batches.length,
              delivery: job?.outputs[i].batches.map((x) => x.delivery),
            })),
            milestones: q.milestones.map((m, i) => {
              const row = booking?.milestones[i];
              const allocated = row
                ? toPaise(onMilestone(d, booking!.id, row.id))
                : 0;
              const effectiveDate =
                row &&
                (d.finance?.findLast(
                  (e) =>
                    e.type === 'timing' &&
                    e.project === booking?.id &&
                    e.source === row.id,
                )?.due ??
                  row.due);
              return {
                ...m,
                id: estimate.milestones[i].id,
                allocated,
                date: effectiveDate,
                anchor: estimate.milestones[i].due.anchor,
                status:
                  allocated >= m.amountPaise
                    ? 'Paid'
                    : effectiveDate && effectiveDate < today
                      ? 'Overdue'
                      : allocated
                        ? 'Partially paid'
                        : 'Unpaid',
              };
            }),
            history: state.history,
            exceptions: state.exceptions,
            estimated,
            actual,
            supplierDue: ledger?.expenses
              .filter((e) => e.project === booking?.id)
              .reduce((n, x) => n + x.due, 0),
          };
        }
        const bill = (operation: Parameters<typeof post>[2]['operation']) =>
          post(
            d,
            [],
            { requestId, client: client.id, revision: ws.revision, operation },
            actor.email,
            true,
          );
        let note: string = a.type;
        if ('reason' in a) note += ' · ' + a.reason;
        if ('item' in a) note += ' · ' + a.item;
        if ('date' in a) note += ' · ' + a.date;
        if (booking && booking.status !== 'Confirmed' && a.type !== 'equipment')
          fail('Booking closed.');
        if (
          booking &&
          ['approve', 'collect', 'verify', 'refund', 'confirm'].includes(a.type)
        )
          fail('Already converted. Use Billing for transactions.');
        switch (a.type) {
          case 'timing': {
            const e = must(events.find((x) => x.id === a.item));
            if (
              booking ||
              (e.venue && e.venue !== a.venue) ||
              (e.start && e.start !== a.start) ||
              (e.end && e.end !== a.end) ||
              (e.start && e.venue)
            )
              fail('Agreed event details require an amendment.');
            interval({ ...e, ...a, id: e.id });
            (state.timing ??= {})[e.id] = {
              start: a.start,
              end: a.end,
              venue: a.venue,
            };
            note += ' · ' + a.start + '–' + a.end + ' ' + a.venue;
            break;
          }
          case 'internal': {
            const e = must(must(booking).events.find((x) => x.id === a.item)),
              asset = must(assetsList.find((x) => x._id === a.asset));
            const slot = interval(e),
              start =
                localTime(slot.start) - (asset.prep + asset.transport) * 60000,
              end = localTime(slot.end) + asset.transport * 60000;
            if (free(asset, start, end, [...other, ...equipment]) < a.quantity)
              fail('Required inventory is unavailable.');
            equipment.push({
              id: uid(),
              event: e.id,
              name: asset.name,
              variant: asset.variant,
              quantity: a.quantity,
              source: 'internal',
              asset: a.asset,
              start,
              end,
              state: 'Reserved',
            });
            note += ' · ' + asset.name + ' × ' + a.quantity;
            break;
          }
          case 'approve':
            if (
              a.required > expectedAdvance ||
              (hasBookingAdvance && a.required !== expectedAdvance)
            )
              fail(
                hasBookingAdvance
                  ? 'Approve the agreed advance. Record a confirmation exception for any shortfall.'
                  : 'Approve only an amount due by booking confirmation.',
              );
            state.required = a.required;
            note += ' · ' + a.required + ' paise';
            break;
          case 'collect': {
            if (a.date < studioDay(proof.acceptedAt) || a.date > today)
              fail('Check payment date.');
            bill({
              type: 'collect',
              paise: a.paise,
              mode: a.mode,
              date: a.date,
              reference: a.reference,
              note: q.number + ' V' + version,
              splits: [],
            });
            const p = d.payments.at(-1)!;
            p.reservedFor = p.acceptedIssue = key;
            state.advances.push({ payment: p.id, evidence: a.reason });
            note += ' · ' + a.reference + ' · ' + a.paise + ' paise';
            break;
          }
          case 'verify':
          case 'refund': {
            const record = must(
              state.advances.find((x) => x.payment === a.payment),
            );
            const p = must(
              d.payments.find(
                (x) => x.id === a.payment && x.reservedFor === key,
              ),
            );
            if (a.type === 'verify') {
              if (record.verified) fail('Already verified.');
              record.verified = a.reason;
            } else {
              delete p.reservedFor;
              bill({
                type: 'reverse',
                payment: p.id,
                paise: a.paise,
                kind: 'Refund',
                reason: a.reason,
              });
              p.reservedFor = key;
            }
            note += ' · ' + p.reference;
            break;
          }
          case 'supplier': {
            const r = must(
              equipment.find(
                (x) =>
                  x.id === a.item &&
                  x.state === 'Pending' &&
                  x.source !== 'studio',
              ),
            );
            state.proof[r.id] = a.reason;
            r.state = 'Supplier confirmed';
            r.proof = a.reason;
            break;
          }
          case 'confirm': {
            if (
              a.fingerprint !== fingerprint ||
              !schedule ||
              state.required === undefined ||
              unverified
            )
              fail(
                'Refresh preview, approve the advance, reconcile payments and check event timing.',
              );
            if (paid < requiredAdvance! && !a.advanceException)
              fail('Advance outstanding.');
            if (pending.length && !a.resourceException)
              fail('Equipment unresolved.');
            state.exceptions = [a.advanceException, a.resourceException].filter(
              Boolean,
            );
            state.equipment = plan;
            for (const e of events)
              if (
                [...d.shoots, ...d.bookings.flatMap((b) => b.events)].some(
                  (x) => x.id === e.id,
                )
              ) {
                e.sourceId = e.id;
                e.id = uid();
                for (const r of plan)
                  if (r.event === e.sourceId) r.event = e.id;
              }
            state.advance = Math.min(paid, total);
            const bookingId = uid();
            state.bookingId = quote.bookingId = bookingId;
            quote.accepted = version;
            const milestones = q.milestones.map((m, i) => ({
              id: estimate.milestones[i].id,
              label: m.name,
              amount: m.amountPaise / 100,
              amountPaise: m.amountPaise,
              basis: m.basis,
              rule: estimate.milestones[i].due,
            }));
            const b: Booking = {
              id: bookingId,
              clientId: client.id,
              estimateId: quoteId,
              version,
              total: total / 100,
              events,
              deliverables: estimate.deliverables.map((o) => ({
                id: o.id,
                name: o.name,
                owner: '',
                due: '',
                selected: 0,
                stage: 'In editing',
              })),
              milestones,
              status: 'Confirmed',
              activity: ['Confirmed ' + q.number + ' V' + version],
              orderId: uid(),
              date: today,
              acceptedOn: studioDay(proof.acceptedAt),
            };
            d.bookings.push(b);
            for (const x of advances) {
              const p = must(
                d.payments.find(
                  (t) => t.id === x.payment && t.reservedFor === key,
                ),
              );
              delete p.reservedFor;
              const project = must(
                report(d, []).projects.find((row) => row.id === b.id),
              );
              const splits = allocateInOrder(project, x.net);
              if (splits.length)
                bill({ type: 'allocate', payment: p.id, splits });
            }
            const order = issue(d, {
              kind: 'Booking Order Form',
              client,
              date: today,
              events,
              deliverables: q.outputs.map(
                (x) => x.quantity + ' ' + x.unit + ' · ' + x.name,
              ),
              total: b.total,
              received: state.advance / 100,
              rows: milestones.map((m) => ({
                label: m.label,
                agreed: m.amount,
                value: onMilestone(d, b.id, m.id),
              })),
              note: q.number + ' · Accepted revision ' + version,
              bookingId,
              estimateId: quoteId,
              terms: [
                ...q.terms.map((t) => t.text),
                ...(q.standard?.sections
                  .slice(0, -2)
                  .map((s) => s.heading + '\n' + s.text) ?? []),
              ].join('\n'),
            });
            b.orderId = order.id;
            d.documents.push(order);
            await openBookingPositions(c, session, d, b, actor.email);
            const j = linkedJob(d, b);
            j.revision = 1;
            j.outputs = estimate.deliverables.map((o, i) => ({
              id: o.id,
              name: o.name,
              unit: o.unit,
              service: o.name,
              quantity: o.quantity,
              duration: o.specifications.duration,
              pages: o.specifications.pages,
              size: o.specifications.dimensions,
              start: '',
              due: '',
              instructions: [
                o.deliveryMethod,
                o.dependencies,
                describeDue(o.deadline!, estimate),
                o.description,
                q.outputs[i].scope,
                o.editingStyle,
                o.aspectRatio,
                o.specifications.resolution,
              ]
                .filter(Boolean)
                .join(' · '),
              files: [],
              batches: [],
              workflow: {
                source: { ...o, notes: '' },
                stages: workflow(o.name),
                current: 'Pending',
              },
            }));
            syncDates(b, j);
            await c.editingJobs.insertOne(j, opt);
            note += ' · ' + b.id + ' · ' + state.exceptions.join(' · ');
            break;
          }
          case 'cancel': {
            const b = must(booking);
            b.status = 'Cancelled';
            for (const r of state.equipment)
              if (
                r.end > +now &&
                ['Reserved', 'Supplier confirmed', 'Pending'].includes(r.state)
              )
                r.state = 'Released';
            await syncSchedule(c, session, d, actor.email, {
              type: 'booking.change',
              id: b.id,
              reason: a.reason,
              change: { kind: 'cancel' },
            });
            await cancelEditing(c, session, b.id, actor.email, a.reason);
            break;
          }
          case 'equipment': {
            const rows = state.equipment.filter(
              (r) =>
                r.id === a.item &&
                (a.state === 'Prepared'
                  ? ['Reserved', 'Supplier confirmed'].includes(r.state)
                  : r.state === 'Prepared'),
            );
            if (
              !rows.length ||
              (booking?.status !== 'Confirmed' && a.state === 'Prepared')
            )
              fail('Invalid equipment transition.');
            rows.forEach((r) => (r.state = a.state));
            note += ' · ' + a.state;
            break;
          }
          case 'reserve': {
            must(booking);
            if (
              equipment.some((x) => ['Prepared', 'Returned'].includes(x.state))
            )
              fail('Preparation already started.');
            for (const r of plan) {
              const e = booking!.events.find((e) => e.sourceId === r.event);
              if (e) r.event = e.id;
            }
            if (plan.some((x) => x.state === 'Pending'))
              fail('Capacity or supplier confirmation still pending.');
            const internal = equipment.filter((x) => x.source === 'internal');
            for (const asset of assetsList)
              for (const r of internal.filter((x) => x.asset === asset._id))
                if (
                  free(asset, r.start, r.end, [
                    ...other,
                    ...internal,
                    ...plan,
                  ]) < 0
                )
                  fail('Internal commitments conflict.');
            state.equipment = [...plan, ...internal];
            break;
          }
          default: {
            const b = must(booking),
              j = must(job);
            if (j.state !== 'Active') fail('Resume editing first.');
            if (a.type === 'completeEvent') {
              const e = must(b.events.find((x) => x.id === a.item));
              if (
                e.completed ||
                a.date < (e.endDate || e.date) ||
                a.date > today ||
                localTime((e.endDate || e.date) + 'T' + e.end) > +now
              )
                fail('Check actual event completion.');
              e.completed = a.date;
            } else {
              const m = b.milestones.find((x) => x.id === a.item);
              if (m && a.type === 'trigger') {
                if (
                  !['approval', 'selections', 'dependency'].includes(
                    m.rule!.anchor,
                  ) ||
                  m.trigger ||
                  a.date > today ||
                  a.date < b.acceptedOn!
                )
                  fail('Invalid payment trigger.');
                m.trigger = a.date;
              } else {
                const o = must(j.outputs.find((x) => x.id === a.item)),
                  w = must(o.workflow);
                if (w.current === 'Delivered')
                  fail('Output already delivered.');
                if (a.type === 'trigger') {
                  if (
                    !['approval', 'selections', 'dependency'].includes(
                      w.source.deadline!.anchor,
                    ) ||
                    w.trigger ||
                    a.date > today ||
                    a.date < b.acceptedOn!
                  )
                    fail('Invalid client trigger.');
                  w.trigger = a.date;
                } else if (a.type === 'deadline') {
                  note += ' · previously ' + (o.due || 'pending');
                  w.override = a.date;
                } else if (a.type === 'workflow') {
                  if (w.current !== 'Pending') fail('Work already started.');
                  w.stages = a.stages;
                  note += ' · ' + a.stages.join(', ');
                } else if (a.type === 'stage') {
                  if (!w.stages.includes(a.stage))
                    fail('Choose an approved stage.');
                  w.current = a.stage;
                  note += ' · ' + a.stage;
                } else if (a.type === 'handoff') {
                  if (
                    a.date > today ||
                    a.date < b.acceptedOn! ||
                    a.date < (w.trigger || b.acceptedOn!) ||
                    o.batches.length ||
                    (await c.workAssignments.findOne(
                      { 'scope.projectId': j._id, 'scope.eventId': o.id },
                      opt,
                    ))
                  )
                    fail(
                      'Use Editing & Delivery for assigned work or check handoff date.',
                    );
                  if (
                    ['approval', 'selections', 'dependency'].includes(
                      w.source.deadline!.anchor,
                    ) &&
                    !w.trigger
                  )
                    fail('Record the dependency first.');
                  o.batches.push({
                    id: uid(),
                    task: requestId,
                    quantity: o.quantity,
                    version: 1,
                    stage: 'Delivered',
                    approval: {
                      approver: a.approver,
                      method: a.reason,
                      approvedOn: a.date,
                    },
                    delivery: {
                      delivered: a.date,
                      recipient: a.recipient,
                      offline: a.reason,
                    },
                  });
                }
              }
            }
            syncDates(b, j);
            j.revision++;
            await c.editingJobs.replaceOne({ _id: j._id }, j, opt);
          }
        }
        const activeBooking = d.bookings.find((x) => x.id === state.bookingId);
        if (activeBooking)
          for (const e of activeBooking.events)
            e.resources = state.equipment
              .filter((x) => x.event === e.id)
              .map((x) => x.name + ' · ' + x.state);
        const entry = now.toISOString() + ' · ' + actor.email + ' · ' + note;
        state.history.push(entry);
        if (before)
          booking!.activity.push(a.type + ' · ' + actor.email + ' · ' + today);
        await claimNewDocuments(c, session, beforeDocuments, d);
        await ops.replaceOne({ _id: quoteId }, state, { ...opt, upsert: true });
        await c.workspaceData.updateOne(
          { _id: 'studio' },
          { $set: { data: d } },
          opt,
        );
        await c.workspaceAudit.insertOne(
          {
            actor: actor.email,
            category: 'business',
            action: 'operations.' + a.type,
            documentNumber: d.documents
              .slice(beforeDocuments.documents.length)
              .at(-1)?.number,
            target: key,
            projectId: state.bookingId,
            operationId: requestId,
            timestamp: now,
            result: 'success',
          },
          opt,
        );
        await receipts.insertOne(
          {
            _id: requestId,
            digest,
            ...(state.bookingId ? { bookingId: state.bookingId } : {}),
          },
          opt,
        );
        if (a.type === 'confirm') await runtime.beforeConversionCommit?.();
        return { bookingId: state.bookingId };
      }),
    );
    res.json(result);
  });
  return router;
}
