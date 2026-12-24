import { operationsRoutes } from './operations.js';
import { salesRoutes } from './sales.js';
import { clientRoutes } from './clients.js';
import { issueInvitation, securityNotice } from './invitation.js';
import { withinLimit } from './authRateLimit.js';
import { documentRegister } from './documentRegister.js';
import { auditDocumentNumbers } from './documentAudit.js';
import {
  claimNewDocuments,
  prepareDocumentSequences,
} from './documentNumbers.js';
import { documentDay, workspaceDocumentFilename } from './documentNames.js';
import {
  estimateDefaults,
  requireDefaults,
  contactLinks,
} from './estimateDefaults.js';
import { structuredEstimateRoutes } from './structuredEstimateRoutes.js';
import { createHash } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { MongoServerError, type Collection, type MongoClient } from 'mongodb';
import { crewTotal } from './crew.js';
import {
  assignmentRoutes,
  syncSchedule,
  openBookingPositions,
} from './assignments.js';
import { readReport, financialOverview } from './reporting.js';
import { summarizeReport } from './reportSummary.js';
import { teamPayRoutes } from './teamPay.js';
import { allocateInOrder, billingRoutes, post, report } from './billing.js';
import { editingRoutes, cancelEditing } from './editing.js';
import { memberRoutes } from './teamMembers.js';
import { activityPage, activityQuery } from './activityLog.js';
import { z } from 'zod';
import {
  applyCommand,
  blankWorkspace,
  commandSchema,
  viewFor,
  WorkspaceError,
  type Actor,
  type CommandResult,
} from './workspaceCommands.js';
import { isValidEmail, normalizeEmail, checkPassword } from './password.js';
import type { StudioCollections } from './database.js';
import type { WorkspaceAccessOptions } from './workspaceAccess.js';
import { hasPermission } from './permissions.js';
import {
  allShoots,
  toPaise,
  onMilestone,
  studioBrand,
  studioContactText,
  type StudioData,
} from './workspaceModel.js';

type Replay = {
  requestId: string;
  digest: string;
  actor: string;
  result: CommandResult;
};
export type WorkspaceDocument = {
  _id: 'studio';
  teamRevision?: number;
  scheduleRevision?: number;
  revision: number;
  data: StudioData;
  replays: Replay[];
};
type Identity = Actor & { email: string };

const commandRequest = z.object({
  requestId: z.uuid(),
  revision: z.number().int().nonnegative(),
  command: commandSchema,
});
export function workspaceRecords(
  collections: StudioCollections,
  access: WorkspaceAccessOptions & { studioOrigin?: string },
  client: MongoClient,
  recheckAccount: (email: string) => void,
) {
  const {
    workspaceData,
    users,
    workspaceSessions,
    workspaceInvitations,
    workspaceAudit,
    workspaceAccessLocks,
  } = collections;
  const router = Router();

  // Both routes return the broad legacy payload, including command replays.
  function requireWorkspaceRead(actor: Identity) {
    if (
      ![
        'clients',
        'enquiries',
        'estimates',
        'bookings',
        'calendar',
        'delivery',
        'finance',
        'documents',
        'members',
      ].every((area) => hasPermission(actor.role, area + '.read'))
    )
      throw new WorkspaceError(403, 'Workspace access required.');
  }

  async function getData(): Promise<WorkspaceDocument> {
    const found = await workspaceData.findOne({ _id: 'studio' });
    if (
      found &&
      /^Shree Mukundam(?: Capture| Studio)?$/i.test(
        found.data.settings.name.trim(),
      )
    ) {
      const migrated = await workspaceData.findOneAndUpdate(
        { _id: 'studio', revision: found.revision },
        {
          $set: {
            'data.settings.name': studioBrand.name,
            'data.settings.contacts': studioContactText,
          },
          $inc: { revision: 1 },
        },
        { returnDocument: 'after' },
      );
      return migrated ?? (await getData());
    }
    return (
      found ?? {
        _id: 'studio' as const,
        revision: 0,
        data: blankWorkspace(),
        replays: [],
      }
    );
  }

  const onlyOwner: RequestHandler = (_req, res, next) => {
    if (res.locals.workspaceActor?.role !== 'owner') {
      res
        .status(403)
        .json({ message: 'This action requires Studio Owner access.' });
      return;
    }
    next();
  };
  const canReadDocuments: RequestHandler = (_req, res, next) => {
    if (!hasPermission(res.locals.workspaceActor?.role, 'documents.read')) {
      res.status(403).json({
        message: 'Your role does not have permission to view issued documents.',
      });
      return;
    }
    next();
  };

  async function verifyCurrentPassword(email: string, value: unknown) {
    if (!(await withinLimit(collections.limits, 'reauth:' + email, 15)))
      throw new WorkspaceError(429, 'Try again later.');
    const account = await users.findOne({
      _id: email,
      status: { $nin: ['suspended', 'deactivated'] },
    });
    if (
      typeof value !== 'string' ||
      !account ||
      !(await checkPassword(account.passwordHash, value))
    )
      throw new WorkspaceError(
        403,
        'Enter your current password to confirm this account change.',
      );
    return account;
  }

  async function audit(
    action: string,
    actor: string,
    target: string,
    result: 'success' | 'failure' = 'success',
  ) {
    await workspaceAudit.insertOne({
      action,
      actor,
      target,
      result,
      timestamp: new Date(),
    });
  }

  const manageInvites: RequestHandler = async (req, res, next) => {
    const actor = res.locals.workspaceActor;
    const account = await users.findOne({
      _id: actor.email,
      revision: res.locals.accountRevision,
      status: { $nin: ['suspended', 'deactivated'] },
    });
    if (!account || !['owner', 'manager'].includes(account.role)) {
      res.sendStatus(403);
      return;
    }
    if (
      req.method !== 'GET' &&
      !(await withinLimit(collections.limits, 'invite:' + actor.email, 20))
    ) {
      res.sendStatus(429);
      return;
    }
    res.locals.canInviteAdmins =
      account.role === 'owner' || account.inviteAdmins === true;
    next();
  };
  router.get('/my-shoots', async (_req, res) => {
    const actor = res.locals.workspaceActor;
    if (actor.role !== 'editor') {
      res.sendStatus(403);
      return;
    }
    if (!actor.memberId) {
      res.json([]);
      return;
    }
    const rows = await collections.workAssignments
      .find(
        {
          memberId: actor.memberId,
          'scope.kind': { $ne: 'editing' },
          status: { $in: ['Confirmed', 'In progress', 'Submitted'] },
        },
        {
          projection: {
            _id: 0,
            project: 1,
            role: 1,
            'intervals.eventId': 1,
            'intervals.name': 1,
            'intervals.venue': 1,
            'intervals.start': 1,
            'intervals.end': 1,
            'intervals.report': 1,
            'intervals.allDay': 1,
            status: 1,
          },
        },
      )
      .toArray();
    res.json(rows);
  });
  async function ownerChange(
    target: string,
    actor: string,
    patch: Record<string, unknown>,
    action: string,
  ) {
    try {
      await client.withSession((session) =>
        session.withTransaction(
          async () => {
            const update = { ...patch };
            await workspaceAccessLocks.updateOne(
              { _id: 'owner-bootstrap' },
              { $inc: { revision: 1 } },
              { upsert: true, session },
            );
            if (
              !(await users.findOne(
                {
                  _id: actor,
                  role: 'owner',
                  status: { $nin: ['suspended', 'deactivated'] },
                },
                { session },
              ))
            )
              throw new WorkspaceError(403, 'Owner access required.');
            const current = await users.findOne(
              { emailNormalized: target },
              { session },
            );
            if (!current)
              throw new WorkspaceError(404, 'Team account not found.');
            const unlink = update.memberId === null;
            if (unlink) delete update.memberId;
            if (
              update.memberId !== undefined ||
              (update.role === 'editor' && !update.teamAccess)
            ) {
              const memberId =
                typeof update.memberId === 'string'
                  ? update.memberId
                  : current.memberId;
              const workspace = await getData();
              if (
                !memberId ||
                !workspace.data.settings.team.some(
                  (member) =>
                    member.id === memberId &&
                    !member.inactive &&
                    (update.teamAccess === true || member.role === 'Editor'),
                )
              )
                throw new WorkspaceError(
                  422,
                  'Assign this account to a saved Studio team member with the Editor role first.',
                );
              update.memberId = memberId;
            }
            if (
              current.role === 'owner' &&
              ((update.role !== undefined && update.role !== 'owner') ||
                update.status === 'suspended' ||
                update.status === 'deactivated')
            ) {
              const activeOwners = await users.countDocuments(
                {
                  role: 'owner',
                  status: { $nin: ['suspended', 'deactivated'] },
                },
                { session },
              );
              if (activeOwners <= 1)
                throw new WorkspaceError(
                  409,
                  'This is the last active Owner. Promote another active member before changing or suspending this account.',
                );
            }
            await users.updateOne(
              { _id: current._id, revision: current.revision },
              {
                $set: update,
                ...(unlink ? { $unset: { memberId: '' as const } } : {}),
                $inc: { revision: 1 },
              },
              { session },
            );
            if (
              update.status === 'suspended' ||
              update.status === 'deactivated' ||
              (update.role &&
                !(update.role === 'manager' && update.inviteAdmins === true))
            ) {
              await workspaceInvitations.updateMany(
                {
                  invitedBy: current._id,
                  status: 'pending',
                  ...(update.role === 'manager'
                    ? { role: 'manager' as const }
                    : {}),
                },
                { $set: { status: 'revoked' } },
                { session },
              );
            }
            await workspaceSessions.deleteMany(
              { email: current._id },
              { session },
            );
            await workspaceAudit.insertOne(
              {
                actor,
                action,
                target,
                result: 'success',
                timestamp: new Date(),
              },
              { session },
            );
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          },
        ),
      );
      recheckAccount(target);
      void securityNotice(
        access.mail,
        target,
        'Account security settings changed',
      );
    } catch (error) {
      await workspaceAudit
        .insertOne({
          actor,
          action,
          target,
          result: 'failure',
          timestamp: new Date(),
        })
        .catch(() => undefined);
      throw error;
    }
  }

  // One conditional update commits each command and its replay receipt together.
  async function commit(
    records: Collection<WorkspaceDocument>,
    body: z.infer<typeof commandRequest>,
    actor: Identity,
  ) {
    if (body.command.type === 'delivery.update')
      throw new WorkspaceError(
        409,
        'Open Editing & Delivery to review this output.',
      );
    const requested = body.command;
    const module = {
      client: 'clients',
      lead: 'enquiries',
      quote: 'estimates',
      booking: 'bookings',
      shoot: 'calendar',
      payment: 'finance',
      expense: 'finance',
      bill: 'finance',
      settings: 'settings',
    }[requested.type.split('.')[0]];
    if (
      !module ||
      !hasPermission(actor.role, module + '.write') ||
      (requested.type === 'payment.record' &&
        requested.kind !== 'Payment' &&
        actor.role !== 'owner')
    )
      throw new WorkspaceError(403, 'This action requires additional access.');
    const before = await getData();
    const digest = createHash('sha256')
      .update(JSON.stringify(body.command))
      .digest('hex');
    const replay = before.replays.find(
      (item) => item.requestId === body.requestId,
    );
    if (replay) {
      if (replay.digest !== digest || replay.actor !== actor.email)
        throw new WorkspaceError(
          409,
          'This request ID was already used for a different action.',
        );
      return {
        revision: before.revision,
        data: viewFor(before.data, actor),
        result: replay.result,
      };
    }
    if (before.revision !== body.revision)
      throw new WorkspaceError(
        409,
        'Another change was saved. Your form input is still here. Review the updated record and try again.',
      );
    if (body.command.type === 'settings.save' && actor.role === 'owner') {
      const roster = before.data.settings.team;
      if (
        JSON.stringify(
          body.command.settings.team.map(({ id, name, role }) => [
            id,
            name,
            role,
          ]),
        ) !==
        JSON.stringify(roster.map(({ id, name, role }) => [id, name, role]))
      )
        throw new WorkspaceError(409, 'Manage the roster in Team Members.');
      Object.assign(body.command.settings, { team: roster });
    }
    if (requested.type === 'payment.record' && requested.kind !== 'Payment')
      throw new WorkspaceError(
        403,
        'Use the Owner reversal action on the original receipt.',
      );
    if (requested.type === 'bill.issue') {
      const voided = new Set(
        before.data.finance?.filter((e) => e.type === 'void').map((e) => e.doc),
      );
      const last = before.data.documents
        .filter((d) => d.kind === 'Final Bill' && d.bookingId === requested.id)
        .at(-1);
      if (last && !voided.has(last.id))
        throw new WorkspaceError(
          409,
          'This booking already has a current final bill.',
        );
    }
    if (requested.type === 'shoot.crew') {
      const prior = allShoots(before.data).find((s) => s.id === requested.id);
      if (requested.crew.some((name) => !prior?.crew.includes(name)))
        throw new WorkspaceError(422, 'Add crew using Work Assignments.');
    }
    let command = requested;
    if (
      requested.type === 'quote.save' &&
      !requested.id &&
      !requested.version.paymentTerms
    ) {
      const { approvedPaymentTerms } = await estimateDefaults(collections);
      if (approvedPaymentTerms) {
        command = {
          ...requested,
          version: {
            ...requested.version,
            paymentTerms: approvedPaymentTerms.map((term) => ({
              ...term,
              mode: 'percentage',
            })),
          },
        };
      }
    }
    if (
      [
        'quote.issue',
        'quote.accept',
        'bill.issue',
        'payment.record',
        'expense.pay',
      ].includes(command.type)
    )
      await prepareDocumentSequences(collections, before.data);
    const { data, result } = applyCommand(before.data, command, actor);
    // Only the new document receives today's defaults. Reprints reuse the stored snapshot.
    if (
      requested.type === 'quote.issue' &&
      !before.data.documents.some((d) => d.id === result.id)
    ) {
      const doc = data.documents.find((d) => d.id === result.id);
      if (!doc) throw new WorkspaceError(422, 'Estimate snapshot unavailable.');
      const standard = await requireDefaults(collections);
      const config = (
        await collections.quoteConfiguration.findOne({ _id: 'studio' })
      )?.value;
      const approved = config?.approved ? config : undefined;
      if (
        !doc.studio.contacts.trim() &&
        !doc.studio.email.trim() &&
        !(approved?.phone || approved?.email || approved?.whatsapp)
      )
        throw new WorkspaceError(
          422,
          'Complete studio contact details before issuing.',
        );
      // Older forms copied the studio's reusable wording into every draft.
      const standardText = new Set(
        standard.sections
          .map((section) => section.text)
          .map((text) => text.trim())
          .filter(Boolean),
      );
      doc.terms = (doc.terms ?? '').trim();
      for (const repeated of standardText) {
        if (doc.terms === repeated) doc.terms = '';
        else if (doc.terms.endsWith('\n\n' + repeated))
          doc.terms = doc.terms.slice(0, -repeated.length).trimEnd();
      }
      doc.standard = {
        ...standard,
        startOnNewPage: true,
        formattedTerms: true,
        quotationLayout: 1,
        links: contactLinks(standard, approved),
      };
    }
    const entry = {
      requestId: body.requestId,
      digest,
      actor: actor.email,
      result,
    };
    let after: WorkspaceDocument | null;
    try {
      const write = (session?: import('mongodb').ClientSession) =>
        records.findOneAndUpdate(
          { _id: 'studio', revision: before.revision },
          { $set: { data }, $inc: { revision: 1 }, $push: { replays: entry } },
          { upsert: before.revision === 0, returnDocument: 'after', session },
        );
      const operation = body.command;
      const savedCrew =
        operation.type === 'quote.save' &&
        (crewTotal(operation.version.events) > 0 ||
          crewTotal(
            before.data.quotes
              .find((q) => q.id === operation.id)
              ?.versions.at(-1)?.events ?? [],
          ) > 0);
      const recording =
        operation.type === 'quote.accept' && operation.recordOnly;
      const converting =
        operation.type === 'quote.accept' &&
        !recording &&
        !before.data.quotes.find((q) => q.id === operation.id)?.bookingId;
      if (
        converting ||
        recording ||
        savedCrew ||
        operation.type === 'expense.create' ||
        operation.type === 'expense.pay' ||
        operation.type === 'quote.issue' ||
        operation.type === 'booking.change' ||
        operation.type === 'shoot.crew' ||
        operation.type === 'shoot.reschedule' ||
        operation.type === 'payment.record' ||
        operation.type === 'bill.issue'
      ) {
        after = await client.withSession((session) =>
          session.withTransaction(async () => {
            if (operation.type === 'expense.create' && operation.jobId) {
              const job = await collections.editingJobs.findOne(
                { _id: operation.jobId },
                { session, projection: { bookingId: 1 } },
              );
              if (!job || job.bookingId)
                throw new WorkspaceError(
                  422,
                  'Choose a standalone editing job.',
                );
            }
            if (
              operation.type === 'quote.accept' &&
              (recording || converting)
            ) {
              const booking = data.bookings.find((row) => row.id === result.id);
              const quote = data.quotes.find((row) => row.id === operation.id)!;
              if (
                converting &&
                booking &&
                before.data.quotes.find((row) => row.id === quote.id)
                  ?.accepted === operation.version
              ) {
                const due = booking.milestones.reduce(
                  (sum, row) =>
                    sum +
                    (row.paymentTrigger === 'booking' ||
                    row.paymentTrigger === 'acceptance'
                      ? toPaise(row.amount)
                      : 0),
                  0,
                );
                let applied = 0;
                for (const paymentId of new Set(
                  operation.advancePayments ?? [],
                )) {
                  const ledger = report(data, []);
                  const receipt = ledger.payments.find(
                    (p) =>
                      p.id === paymentId &&
                      p.client === booking.clientId &&
                      p.available > 0,
                  );
                  if (!receipt)
                    throw new WorkspaceError(
                      422,
                      'One of the selected payments has no available credit.',
                    );
                  const project = ledger.projects.find(
                    (p) => p.id === booking.id,
                  )!;
                  const splits = allocateInOrder(project, receipt.available);
                  if (!splits.length) break;
                  post(
                    data,
                    [],
                    {
                      requestId: body.requestId,
                      revision: before.revision,
                      client: booking.clientId,
                      operation: {
                        type: 'allocate',
                        payment: receipt.id,
                        splits,
                      },
                    },
                    actor.email,
                    actor.role === 'owner',
                  );
                  applied += splits.reduce((sum, line) => sum + line.paise, 0);
                }
                const order = data.documents.find(
                  (document) => document.id === booking.orderId,
                )!;
                order.received = applied / 100;
                order.rows = booking.milestones.map((row) => ({
                  label: row.label,
                  agreed: row.amount,
                  value: onMilestone(data, booking.id, row.id),
                }));
                if (
                  applied < due &&
                  (actor.role !== 'owner' || !operation.advanceException)
                )
                  throw new WorkspaceError(
                    422,
                    'Apply the expected advance or record an Owner exception for the shortfall.',
                  );
                if (applied < due)
                  booking.activity.push(
                    'Advance shortfall approved by ' +
                      actor.email +
                      ' · ' +
                      operation.advanceException,
                  );
              }
              await workspaceAudit.insertOne(
                {
                  actor: actor.email,
                  category: 'business',
                  operationId: body.requestId,
                  action: recording
                    ? 'quote.acceptanceRecorded'
                    : 'quote.bookingConfirmed',
                  projectId: booking?.id,
                  target: operation.id,
                  timestamp: new Date(),
                  result: 'success',
                },
                { session },
              );
            }
            const updated = await write(session);
            if (updated)
              await claimNewDocuments(collections, session, before.data, data);
            if (updated && (savedCrew || converting)) {
              const booking = converting
                ? data.bookings.find((b) => b.id === result.id)
                : undefined;
              if (converting && !booking)
                throw new WorkspaceError(409, 'Booking creation failed.');
              const quote = data.quotes.find(
                (q) => q.id === (booking?.estimateId ?? result.id),
              )!;
              const version = booking?.version ?? quote.versions.at(-1)!.number;
              const positions = booking
                ? await openBookingPositions(
                    collections,
                    session,
                    data,
                    booking,
                    actor.email,
                  )
                : crewTotal(quote.versions.at(-1)!.events);
              if (savedCrew || positions)
                await workspaceAudit.insertOne(
                  {
                    actor: actor.email,
                    category: 'business',
                    operationId: body.requestId,
                    ...(booking && { projectId: booking.id }),
                    action: booking
                      ? 'assignment.vacanciesOpened'
                      : 'assignment.requirementsSaved',
                    target: result.id,
                    crew: {
                      estimateId: quote.id,
                      number: quote.number,
                      version,
                      positions,
                    },
                    timestamp: new Date(),
                    result: 'success',
                  },
                  { session },
                );
            }
            if (
              updated &&
              operation.type === 'expense.create' &&
              operation.reference
            ) {
              const ref = operation.reference.toLowerCase();
              if (
                before.data.expenses.some(
                  (x) => x.reference?.toLowerCase() === ref,
                ) ||
                (await collections.teamLedger.findOne(
                  { claim: ref },
                  { session, projection: { _id: 1 } },
                ))
              )
                throw new WorkspaceError(
                  409,
                  'This receipt reference is already recorded.',
                );
            }
            if (
              updated &&
              (operation.type === 'payment.record' ||
                operation.type === 'bill.issue' ||
                operation.type === 'quote.issue' ||
                operation.type === 'expense.pay')
            ) {
              await collections.workspaceAudit.insertOne(
                {
                  actor: actor.email,
                  category: 'business',
                  operationId: body.requestId,
                  projectId:
                    operation.type === 'payment.record'
                      ? operation.bookingId
                      : operation.id,
                  action: operation.type,
                  documentNumber:
                    data.documents.find((doc) => doc.id === result.id)
                      ?.number ??
                    (operation.type === 'expense.pay'
                      ? data.documents.at(-1)?.number
                      : undefined),
                  target: result.id,
                  timestamp: new Date(),
                  result: 'success',
                },
                { session },
              );
              return updated;
            }
            if (
              updated &&
              (operation.type === 'booking.change' ||
                operation.type === 'shoot.crew' ||
                operation.type === 'shoot.reschedule')
            )
              await syncSchedule(
                collections,
                session,
                data,
                actor.email,
                operation,
              );
            if (
              updated &&
              operation.type === 'booking.change' &&
              operation.change.kind === 'cancel'
            )
              await cancelEditing(
                collections,
                session,
                operation.id,
                actor.email,
                operation.reason,
              );
            return updated;
          }),
        );
      } else after = await write();
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000)
        throw error;
      after = null;
    }
    if (!after) {
      const latest = await getData();
      const committed = latest.replays.find(
        (item) => item.requestId === body.requestId,
      );
      if (committed?.digest === digest && committed.actor === actor.email)
        return {
          revision: latest.revision,
          data: viewFor(latest.data, actor),
          result: committed.result,
        };
      throw new WorkspaceError(
        409,
        'Another change was saved. Review the updated record and try again.',
      );
    }
    return {
      revision: after.revision,
      data: viewFor(after.data, actor),
      result,
    };
  }

  router.get('/reports', onlyOwner, async (req, res) => {
    const project = req.query.project;
    if (
      project !== undefined &&
      (typeof project !== 'string' || !project || project.length > 160)
    )
      return res.sendStatus(400);
    const filters =
      req.query.view === 'summary'
        ? z
            .object({
              kind: z
                .enum(['Combined', 'Photography', 'Editing'])
                .default('Combined'),
              start: z.union([z.iso.date(), z.literal('')]).default(''),
              end: z.union([z.iso.date(), z.literal('')]).default(''),
              period: z.enum(['month', 'year']).default('month'),
            })
            .safeParse(req.query)
        : undefined;
    if (filters && (!filters.success || project !== undefined))
      return res.sendStatus(400);
    const report = await readReport(collections, client, true);
    if (filters?.success && 'projects' in report) {
      const { kind, start, end, period } = filters.data;
      const summary = summarizeReport(
        report,
        kind,
        start,
        end,
        period === 'year',
      );
      res
        .set('Cache-Control', 'no-store')
        .json({ report, summary, kind, start, end });
      return;
    }
    if (project && 'projects' in report) {
      const projects = report.projects.filter((p) => p.id === project);
      if (!projects.length) return res.sendStatus(404);
      res.set('Cache-Control', 'no-store').json({
        projects,
        costs: report.costs.filter((r) => r.project === project),
        expenses: report.expenses.filter((r) => r.project === project),
        cash: report.cash.filter((r) => r.project === project),
      });
      return;
    }
    if (req.query.view === 'overview' && 'projects' in report) {
      res.set('Cache-Control', 'no-store').json(financialOverview(report));
      return;
    }
    res.set('Cache-Control', 'no-store').json(report);
  });
  router.get('/dashboard', async (req, res) => {
    const role = res.locals.workspaceActor.role;
    if (role !== 'owner' && role !== 'manager') return res.sendStatus(403);
    res.set('Cache-Control', 'no-store');
    const page = z.coerce.number().int().min(1).max(100000);
    const parsed = z
      .object({
        deadlines: page.default(1),
        members: page.default(1),
        backlog: page.optional(),
        work: page.optional(),
      })
      .safeParse(req.query);
    if (!parsed.success) return res.sendStatus(400);
    const report = await readReport(collections, client, false);
    if (req.query.view !== 'summary' || !('deadlines' in report)) {
      res.json(report);
      return;
    }
    const pages = parsed.data;
    const slice = <T>(rows: T[], n?: number) =>
      n ? rows.slice((n - 1) * 25, n * 25) : [];
    res.json({
      ...report,
      deadlines: slice(report.deadlines, pages.deadlines),
      members: slice(report.members, pages.members),
      backlog: slice(report.backlog, pages.backlog),
      work: slice(report.work, pages.work),
      counts: {
        deadlines: report.deadlines.length,
        members: report.members.length,
        backlog: report.backlog.length,
        work: report.work.length,
        overdue: report.overdue,
        hold: report.backlog.filter((j) => j.stage === 'On hold').length,
        review: report.backlog.filter((j) => /review/i.test(j.stage)).length,
        today: report.work.filter((w) => w.today).length,
      },
    });
  });
  router.get('/business-activity', onlyOwner, async (req, res) => {
    const query = z
      .object({
        category: z
          .enum(['team', 'billing', 'editing', 'assignment', 'all'])
          .default('all'),
        page: z.coerce.number().int().min(1).max(100000).default(1),
      })
      .safeParse(req.query);
    if (!query.success) return res.sendStatus(400);
    const { category, page } = query.data;
    const rows = await workspaceAudit
      .find(
        {
          category: 'business',
          ...(category !== 'all' && { action: new RegExp('^' + category) }),
        },
        {
          projection: {
            action: 1,
            timestamp: 1,
            actor: 1,
            projectId: 1,
            crew: 1,
            documentNumber: 1,
            result: 1,
          },
        },
      )
      .sort({ timestamp: -1, _id: -1 })
      .skip((page - 1) * 20)
      .limit(21)
      .toArray();
    res
      .set('Cache-Control', 'no-store')
      .json({ items: rows.slice(0, 20), more: rows.length > 20 });
  });
  router.use('/quotations', (req, res, next) => {
    const staff = req.app.locals.staffQuotations as RequestHandler | undefined;
    if (staff) {
      staff(req, res, next);
      return;
    }
    if (req.method === 'GET' && req.path === '/status') {
      res.json({ enabled: false });
      return;
    }
    throw new WorkspaceError(404, 'Quotation lifecycle is unavailable.');
  });
  router.use('/packages', (req, res, next) =>
    req.app.locals.staffPackages(req, res, next),
  );
  router.use(
    '/structured-estimates',
    structuredEstimateRoutes(collections, client),
  );
  router.use('/team-payments', onlyOwner, teamPayRoutes(collections, client));
  router.use('/billing', billingRoutes(collections, client));
  router.use('/editing', editingRoutes(collections, client));
  router.use('/assignments', assignmentRoutes(collections, client));
  router.use(
    '/members',
    memberRoutes(collections, client, verifyCurrentPassword),
  );
  router.use('/operations', operationsRoutes(collections));
  router.use('/sales', salesRoutes(collections));
  router.use('/clients', clientRoutes(collections, client));
  router.get('/records', async (_req, res) => {
    const actor = res.locals.workspaceActor as Identity;
    if (actor.role === 'editor') {
      const row = await workspaceData.findOne(
        { _id: 'studio' },
        { projection: { _id: 0, revision: 1 } },
      );
      res.json({ revision: row?.revision ?? 0, data: blankWorkspace() });
      return;
    }
    requireWorkspaceRead(actor);
    const { data, revision } = await getData();
    res.json({ revision, data: viewFor(data, actor) });
  });
  router.post('/commands', async (req, res) => {
    requireWorkspaceRead(res.locals.workspaceActor);
    const body = commandRequest.safeParse(req.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      res.status(422).json({
        message: `Check ${issue?.path.join('.') || 'the form'}: ${issue?.message || 'invalid value'}.`,
      });
      return;
    }
    if (collections.pilotWriter) {
      const result = await collections.pilotWriter.command(
        { ...body.data, epoch: collections.pilotWriter.epoch },
        res.locals.workspaceActor as Identity,
      );
      res.json({ revision: result.revision, result: result.result });
      return;
    }
    const saved = await commit(
      workspaceData,
      body.data,
      res.locals.workspaceActor as Identity,
    );
    if (
      (body.data.command.type === 'client.create' ||
        /^(lead|quote|booking|delivery|payment|bill|shoot|settings|expense)\./.test(
          body.data.command.type,
        )) &&
      req.query.response === 'receipt'
    ) {
      res.json({
        revision: saved.revision,
        result: { id: saved.result.id, clientId: saved.result.clientId },
      });
      return;
    }
    res.json(saved);
  });
  router.get('/document-register', canReadDocuments, async (req, res) => {
    const params = z
      .object({
        q: z.string().max(160).default(''),
        page: z.coerce.number().int().min(1).max(1000000).default(1),
      })
      .safeParse(req.query);
    if (!params.success)
      throw new WorkspaceError(422, 'Check the search and page.');
    const includeTeam = res.locals.workspaceActor.role === 'owner';
    const result = await client.withSession((session) =>
      session.withTransaction(
        () =>
          documentRegister(
            collections,
            session,
            includeTeam,
            params.data.q,
            params.data.page,
          ),
        { readConcern: { level: 'snapshot' } },
      ),
    );
    res.json(result);
  });
  router.get('/document-number-audit', onlyOwner, async (_req, res) => {
    const result = await client.withSession((session) =>
      session.withTransaction(
        () => auditDocumentNumbers(collections, session),
        {
          readConcern: { level: 'snapshot' },
        },
      ),
    );
    res.json(result);
  });
  router.get('/documents/:id', canReadDocuments, async (req, res) => {
    if (req.query.view === 'preview') {
      const id = req.params.id;
      const fields =
        'issuedOn receiptType projectReference separateBookingConfirmation paymentSchedule id number templateVersion crewLayout kind financial jobId due balance advance subtotal client.name client.address client.id client.phone client.couple studio.name studio.address studio.email studio.contacts date events deliverables total received transaction rows note standard terms validUntil estimateId bookingId';
      const row = await workspaceData
        .aggregate<{
          revision: number;
          selected: StudioData['documents'];
          links: Pick<
            StudioData['documents'][number],
            'id' | 'number' | 'kind' | 'bookingId' | 'estimateId'
          >[];
          finance: { type: string; doc: string }[];
        }>([
          { $match: { _id: 'studio', 'data.documents.id': id } },
          {
            $project: {
              revision: 1,
              selected: {
                $filter: {
                  input: '$data.documents',
                  as: 'doc',
                  cond: { $eq: ['$$doc.id', { $literal: id }] },
                },
              },
              links: '$data.documents',
              finance: {
                $filter: {
                  input: { $ifNull: ['$data.finance', []] },
                  as: 'e',
                  cond: {
                    $and: [
                      { $eq: ['$$e.doc', { $literal: id }] },
                      { $eq: ['$$e.type', 'void'] },
                    ],
                  },
                },
              },
            },
          },
          {
            $project: {
              revision: 1,
              ...Object.fromEntries(
                fields.split(' ').map((k) => ['selected.' + k, 1]),
              ),
              'links.id': 1,
              'links.kind': 1,
              'links.number': 1,
              'links.estimateId': 1,
              'links.bookingId': 1,
              'finance.type': 1,
              'finance.doc': 1,
            },
          },
        ])
        .next();
      const d = row?.selected[0];
      if (!row || !d) throw new WorkspaceError(404, 'Document not found.');
      const linked = row.links.filter(
        (x) =>
          x.id !== id &&
          ((d.bookingId && d.bookingId === x.bookingId) ||
            (d.estimateId && d.estimateId === x.estimateId)),
      );
      res.set('Cache-Control', 'no-store').json({
        revision: row.revision,
        data: { documents: [d, ...linked], finance: row.finance },
      });
      return;
    }
    const { data } = await getData();
    const document = data.documents.find((d) => d.id === req.params.id);
    if (!document) {
      res.status(404).json({ message: 'Document not found.' });
      return;
    }
    const audit = !document.issuedOn
      ? await collections.workspaceAudit.findOne(
          {
            target: document.id,
            action: { $in: ['quote.issue', 'bill.issue', 'payment.record'] },
          },
          { projection: { timestamp: 1 } },
        )
      : null;
    const pdfFilename = workspaceDocumentFilename(
      document,
      audit?.timestamp && documentDay(audit.timestamp),
    );
    res.json({ ...document, pdfFilename });
  });
  async function memberRows() {
    const members = await users
      .find(
        {},
        {
          projection: {
            _id: 1,
            name: 1,
            role: 1,
            status: 1,
            lastLogin: 1,
            inviteAdmins: 1,
            emailNormalized: 1,
            createdAt: 1,
            memberId: 1,
          },
        },
      )
      .sort({ createdAt: 1 })
      .toArray();
    return members.map(({ _id, ...member }) => ({
      email: member.emailNormalized ?? _id,
      ...member,
      status: member.status ?? 'active',
    }));
  }
  async function invitationRows(actor: Identity) {
    const now = new Date();
    await workspaceInvitations.updateMany(
      { status: 'pending', expiresAt: { $lte: now } },
      { $set: { status: 'expired' } },
    );
    const invitations = await workspaceInvitations
      .find(
        {
          status: { $in: ['expired', 'pending'] },
          ...(actor.role === 'owner' ? {} : { invitedBy: actor.email }),
        },
        {
          projection: {
            _id: 1,
            name: 1,
            email: 1,
            role: 1,
            status: 1,
            memberId: 1,
            delivery: 1,
            createdAt: 1,
            expiresAt: 1,
          },
        },
      )
      .sort({ createdAt: -1 })
      .toArray();
    return invitations;
  }

  router.get('/team/members', onlyOwner, async (_req, res) => {
    res.json(await memberRows());
  });
  router.get('/team/invitations', manageInvites, async (_req, res) => {
    res.json(await invitationRows(res.locals.workspaceActor));
  });
  router.get('/team/roster', onlyOwner, async (_req, res) => {
    const row = await workspaceData.findOne(
      { _id: 'studio' },
      {
        projection: {
          'data.settings.team.id': 1,
          'data.settings.team.name': 1,
          'data.settings.team.inactive': 1,
        },
      },
    );
    res
      .set('Cache-Control', 'no-store')
      .json(
        (row?.data.settings.team ?? [])
          .filter((m) => !m.inactive)
          .map(({ id, name }) => ({ id, name })),
      );
  });
  router.get('/team/directory', manageInvites, async (req, res) => {
    const query = z
      .object({
        page: z.coerce.number().int().min(1).max(100000).default(1),
        q: z.string().max(200).default(''),
        role: z.string().max(30).optional(),
        status: z.string().max(30).optional(),
      })
      .safeParse(req.query);
    if (!query.success) return res.sendStatus(400);
    const actor = res.locals.workspaceActor;
    const [members, links] = await Promise.all([
      actor.role === 'owner' ? memberRows() : [],
      invitationRows(actor),
    ]);
    const seen = new Set(members.map((m) => m.email));
    const invites = links
      .filter((link) => {
        if (seen.has(link.email)) return false;
        seen.add(link.email);
        return true;
      })
      .map((link) => ({
        ...link,
        status: link.status === 'pending' ? 'invited' : 'expired',
      }));
    const { page, q, role, status } = query.data;
    const items = [...members, ...invites].filter(
      (m) =>
        (!role || role === m.role) &&
        (!status || status === m.status) &&
        (m.email + ' ' + (m.name || ''))
          .toLowerCase()
          .includes(q.trim().toLowerCase()),
    );
    res.set('Cache-Control', 'no-store').json({
      items: items.slice((page - 1) * 25, page * 25),
      total: items.length,
      inviteAdmins: res.locals.canInviteAdmins,
    });
  });
  router.get('/team/sessions', onlyOwner, async (_req, res) => {
    const sessions = await workspaceSessions
      .find(
        { expiresAt: { $gt: new Date() }, replacedAt: { $exists: false } },
        {
          projection: { email: 1, role: 1, expiresAt: 1, createdAt: 1 },
        },
      )
      .sort({ createdAt: -1 })
      .toArray();
    res.json(
      sessions.map(({ _id, ...session }) => ({
        id: _id,
        ...session,
        current: _id === res.locals.currentSessionId,
      })),
    );
  });
  router.get('/audit', onlyOwner, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    // Older Studio builds expect a bare array for the unfiltered URL.
    if (Object.keys(req.query).length) {
      const query = activityQuery.safeParse(req.query);
      if (!query.success)
        return res.status(400).json({ message: 'Invalid activity filters.' });
      return res.json(
        await activityPage({ users, workspaceAudit }, query.data),
      );
    }
    const events = await workspaceAudit
      .find(
        { category: { $ne: 'business' } },
        {
          projection: {
            _id: 0,
            actor: 1,
            action: 1,
            target: 1,
            timestamp: 1,
            result: 1,
          },
        },
      )
      .sort({ timestamp: -1 })
      .limit(250)
      .toArray();
    res.json(events);
  });

  router.get('/team/delegation', manageInvites, (_req, res) => {
    res.json({ inviteAdmins: res.locals.canInviteAdmins });
  });
  router.post('/team/invitations', manageInvites, async (req, res) => {
    const actor = res.locals.workspaceActor.email;
    const parsed = z
      .object({
        email: z.string().trim().max(254),
        role: z.enum(['manager', 'editor', 'portfolio-editor']),
        name: z.string().max(120).optional(),
      })
      .safeParse(req.body);
    if (!parsed.success)
      throw new WorkspaceError(
        422,
        'Choose Admin or Team Member and enter a valid email.',
      );
    if (parsed.data.role === 'portfolio-editor')
      await verifyCurrentPassword(actor, req.body.currentPassword);
    const result = await issueInvitation(collections, client, access, {
      ...parsed.data,
      actor,
      revision: res.locals.accountRevision,
    });
    res.status(201).json(result);
  });
  router.post(
    '/team/invitations/:id/resend',
    manageInvites,
    async (req, res) => {
      const actor = res.locals.workspaceActor.email;
      const old = await workspaceInvitations.findOne({ _id: req.params.id });
      if (
        !old ||
        old.bootstrap ||
        old.role === 'owner' ||
        (res.locals.workspaceActor.role !== 'owner' && old.invitedBy !== actor)
      )
        throw new WorkspaceError(403, 'Cannot resend this invitation.');
      const result = await issueInvitation(collections, client, access, {
        actor,
        email: old.email,
        name: old.name,
        role: old.role,
        memberId: old.memberId,
        resend: old._id,
        revision: res.locals.accountRevision,
      });
      res.status(201).json(result);
    },
  );
  router.post(
    '/team/invitations/:id/revoke',
    manageInvites,
    async (req, res) => {
      const actor = res.locals.workspaceActor.email;
      await verifyCurrentPassword(actor, req.body?.currentPassword);
      const old = await workspaceInvitations.findOneAndUpdate(
        {
          _id: req.params.id,
          status: 'pending',
          ...(res.locals.workspaceActor.role === 'owner'
            ? {}
            : {
                invitedBy: actor,
                role: {
                  $in: res.locals.canInviteAdmins
                    ? ['manager', 'editor']
                    : ['editor'],
                },
              }),
        },
        { $set: { status: 'revoked' } },
      );
      if (!old) throw new WorkspaceError(409, 'No pending invitation.');
      await audit('invitation.revoke', actor, old.email);
      res.status(204).end();
    },
  );
  router.post('/team/members/:email/revoke', onlyOwner, async (req, res) => {
    const actor = res.locals.workspaceActor.email;
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    await ownerChange(
      normalizeEmail(String(req.params.email)),
      actor,
      { sessionsRevokedAt: new Date() },
      'session.revoke-all',
    );
    res.status(204).end();
  });
  router.post('/team/transfer', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    const owner = await verifyCurrentPassword(actor, req.body?.currentPassword);
    const target = normalizeEmail(String(req.body?.email ?? ''));
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await workspaceAccessLocks.updateOne(
          { _id: 'owner-bootstrap' },
          { $inc: { revision: 1 } },
          { session, upsert: true },
        );
        const next = await users.findOne(
          { emailNormalized: target, role: 'manager', status: 'active' },
          { session },
        );
        if (
          !next ||
          owner.role !== 'owner' ||
          !(
            await users.updateOne(
              { _id: actor, role: 'owner', revision: owner.revision },
              {
                $set: { role: 'manager', inviteAdmins: false },
                $inc: { revision: 1 },
              },
              { session },
            )
          ).modifiedCount
        )
          throw new WorkspaceError(409, 'Choose an active Admin.');
        await users.updateOne(
          { _id: next._id },
          {
            $set: { role: 'owner', inviteAdmins: false },
            $inc: { revision: 1 },
          },
          { session },
        );
        await workspaceInvitations.updateMany(
          { invitedBy: actor, status: 'pending', role: { $ne: 'editor' } },
          { $set: { status: 'revoked' } },
          { session },
        );
        await workspaceSessions.deleteMany(
          { email: { $in: [actor, next._id] } },
          { session },
        );
        await workspaceAudit.insertOne(
          {
            actor,
            target,
            action: 'ownership.transfer',
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
      }),
    );
    recheckAccount(target);
    recheckAccount(owner.emailNormalized);
    for (const email of [target, owner.emailNormalized])
      void securityNotice(access.mail, email, 'Studio ownership changed');
    res.status(204).end();
  });
  router.patch('/team/members/:email/role', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    const encodedEmail = Array.isArray(req.params.email)
      ? req.params.email[0]
      : req.params.email;
    const target = normalizeEmail(encodedEmail);
    if (!isValidEmail(target))
      throw new WorkspaceError(422, 'Enter a valid account email.');
    if (target === normalizeEmail(actor))
      throw new WorkspaceError(
        403,
        'You cannot change your own role. Ask another Owner to make this change.',
      );
    const current = await users.findOne(
      { emailNormalized: target },
      { projection: { role: 1 } },
    );
    if (!current) throw new WorkspaceError(404, 'Team account not found.');
    const requestedRole = req.body?.role;
    const role =
      typeof requestedRole === 'string' ? requestedRole : current.role;
    if (
      role === 'owner' ||
      !['manager', 'editor', 'portfolio-editor'].includes(role)
    )
      throw new WorkspaceError(422, 'Choose a valid role.');
    await ownerChange(
      target,
      actor,
      {
        role,
        teamAccess: role === 'editor',
        inviteAdmins: role === 'manager' && req.body?.inviteAdmins === true,
        ...(role === 'editor' &&
          (req.body?.memberId === null ||
            typeof req.body?.memberId === 'string') && {
            memberId: req.body.memberId,
          }),
      },
      requestedRole ? 'member.role.change' : 'member.assignment.change',
    );
    res.status(204).end();
  });
  router.patch('/team/members/:email/status', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    const encodedEmail = Array.isArray(req.params.email)
      ? req.params.email[0]
      : req.params.email;
    const target = normalizeEmail(encodedEmail);
    if (!isValidEmail(target))
      throw new WorkspaceError(422, 'Enter a valid account email.');
    if (target === normalizeEmail(actor))
      throw new WorkspaceError(
        403,
        'You cannot suspend your own account. Ask another Owner to make this change.',
      );
    const status = req.body?.status;
    if (
      status !== 'active' &&
      status !== 'suspended' &&
      status !== 'deactivated'
    )
      throw new WorkspaceError(422, 'Choose active or suspended.');
    await ownerChange(
      target,
      actor,
      { status },
      status === 'deactivated'
        ? 'member.deactivate'
        : status === 'suspended'
          ? 'member.suspend'
          : 'member.reactivate',
    );
    res.status(204).end();
  });
  router.post('/team/sessions/revoke', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    const id =
      typeof req.body?.sessionId === 'string' ? req.body.sessionId : '';
    const session = await workspaceSessions.findOne({
      _id: id,
      replacedAt: { $exists: false },
    });
    if (!session)
      throw new WorkspaceError(404, 'Session not found or already signed out.');
    await workspaceSessions.deleteOne({ _id: id });
    recheckAccount(session.email);
    await audit('session.revoke', actor, session.email);
    res.status(204).end();
  });
  router.post('/team/sessions/revoke-all', async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    const account = await verifyCurrentPassword(
      actor,
      req.body?.currentPassword,
    );
    await workspaceSessions.deleteMany({ email: account._id });
    recheckAccount(account._id);
    await audit('session.revoke-all', actor, account._id);
    res.status(204).end();
  });
  router.get('/editors', onlyOwner, async (_req, res) => {
    const items = await users
      .find({ role: 'editor' }, { projection: { _id: 1, memberId: 1 } })
      .toArray();
    res.json(
      items.map((item) => ({ email: item._id, memberId: item.memberId })),
    );
  });
  router.post('/editors', onlyOwner, (_req, res) =>
    res.status(410).json({
      message:
        'Direct password assignment is disabled. Send a Team & Access invitation instead.',
    }),
  );
  router.post('/editors/revoke', onlyOwner, (_req, res) =>
    res.status(410).json({
      message:
        'Use Team & Access to suspend the member and revoke their sessions.',
    }),
  );
  router.use(
    (
      error: unknown,
      _req: unknown,
      res: import('express').Response,
      next: import('express').NextFunction,
    ) => {
      if (!(error instanceof WorkspaceError)) {
        next(error);
        return;
      }
      res.status(error.status).json({ message: error.message });
    },
  );
  return router;
}
