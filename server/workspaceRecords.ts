import { documentRegister } from './documentRegister.js';
import { auditDocumentNumbers } from './documentAudit.js';
import { claimNewDocuments, prepareDocumentSequences } from './documentNumbers.js';
import { documentDay, workspaceDocumentFilename } from './documentNames.js';
import { estimateDefaults, requireDefaults, contactLinks } from './estimateDefaults.js';
import { structuredEstimateRoutes } from './structuredEstimateRoutes.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { MongoServerError, type Collection, type MongoClient } from 'mongodb';
import { crewTotal } from './crew.js';
import {
  assignmentRoutes,
  syncSchedule,
  openBookingPositions,
} from './assignments.js';
import { readReport } from './reporting.js';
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
    const account = await users.findOne({
      _id: email,
      status: { $ne: 'suspended' },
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

  async function invite(
    email: string,
    name: string,
    role: string,
    memberId: string | undefined,
    actor: string,
  ) {
    if (!access.mail || !access.studioOrigin)
      throw new WorkspaceError(
        503,
        'Invitation email is unavailable. Configure SMTP and the Studio origin first.',
      );
    if (!['owner', 'manager', 'editor', 'portfolio-editor'].includes(role))
      throw new WorkspaceError(422, 'Choose a valid account role.');
    if (role === 'editor') {
      const data = await getData();
      if (
        !memberId ||
        !data.data.settings.team.some(
          (member) => member.id === memberId && member.role === 'Editor',
        )
      )
        throw new WorkspaceError(
          422,
          'Choose a saved Studio team member for Editor access.',
        );
    }
    if (await users.findOne({ emailNormalized: email }))
      throw new WorkspaceError(
        409,
        'An account already exists for this email. Change its role or status from Team & Access.',
      );
    await workspaceInvitations.updateMany(
      { email, status: 'pending' },
      { $set: { status: 'revoked' } },
    );
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await workspaceInvitations.insertOne({
      _id: id,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      email,
      name,
      role: role as 'owner' | 'manager' | 'editor' | 'portfolio-editor',
      ...(memberId && { memberId }),
      invitedBy: actor,
      createdAt: new Date(),
      expiresAt,
      status: 'pending',
    });
    const link = new URL('/studio/invitations/accept', access.studioOrigin);
    link.hash = `token=${token}`;
    try {
      await access.mail.send(
        email,
        'Invitation to Shree Capture Studio',
        `Hello ${name},\n\nYou have been invited to Shree Capture with the ${role} role. Set your password using this single-use link (expires in 7 days):\n\n${link.href}`,
      );
    } catch {
      await workspaceInvitations.updateOne(
        { _id: id, status: 'pending' },
        { $set: { status: 'revoked' } },
      );
      throw new WorkspaceError(
        503,
        'The invitation could not be emailed. Check the email service and try again.',
      );
    }
    await audit('invitation.create', actor, email);
    return {
      id,
      email,
      name,
      role,
      createdAt: new Date(),
      expiresAt,
      status: 'pending' as const,
    };
  }

  async function ownerChange(
    target: string,
    actor: string,
    update: Record<string, unknown>,
    action: string,
  ) {
    try {
      await client.withSession((session) =>
        session.withTransaction(
          async () => {
            await workspaceAccessLocks.updateOne(
              { _id: 'owner-team-admin' },
              { $inc: { revision: 1 } },
              { upsert: true, session },
            );
            const current = await users.findOne(
              { emailNormalized: target },
              { session },
            );
            if (!current)
              throw new WorkspaceError(404, 'Team account not found.');
            if (update.role === 'editor' || update.memberId !== undefined) {
              const memberId =
                typeof update.memberId === 'string'
                  ? update.memberId
                  : current.memberId;
              const workspace = await getData();
              if (
                !memberId ||
                !workspace.data.settings.team.some(
                  (member) =>
                    member.id === memberId && member.role === 'Editor',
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
                update.status === 'suspended')
            ) {
              const activeOwners = await users.countDocuments(
                { role: 'owner', status: { $ne: 'suspended' } },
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
              { $set: update, $inc: { revision: 1 } },
              { session },
            );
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
    const requested = body.command;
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
    if (requested.type === 'quote.save' && !requested.id && !requested.version.paymentTerms) {
      const { approvedPaymentTerms } = await estimateDefaults(collections);
      if (approvedPaymentTerms) {
        command = {
          ...requested,
          version: {
            ...requested.version,
            paymentTerms: approvedPaymentTerms.map((term) => ({ ...term, mode: 'percentage' })),
          },
        };
      }
    }
    if (['quote.issue', 'quote.accept', 'bill.issue', 'payment.record', 'expense.pay'].includes(command.type))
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
      const recording = operation.type === 'quote.accept' && operation.recordOnly;
      const converting =
        operation.type === 'quote.accept' && !recording &&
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
            if (operation.type === 'quote.accept' && (recording || converting)) {
              const booking = data.bookings.find(row => row.id === result.id);
              const quote = data.quotes.find(row => row.id === operation.id)!;
              if (converting && booking && before.data.quotes.find(row => row.id === quote.id)?.accepted === operation.version) {
                const due = booking.milestones.reduce((sum, row) =>
                  sum + (row.paymentTrigger === 'booking' || row.paymentTrigger === 'acceptance' ? toPaise(row.amount) : 0), 0);
                let applied = 0;
                for (const paymentId of new Set(operation.advancePayments ?? [])) {
                  const ledger = report(data, []);
                  const receipt = ledger.payments.find(p => p.id === paymentId && p.client === booking.clientId && p.available > 0);
                  if (!receipt) throw new WorkspaceError(422, 'One of the selected payments has no available credit.');
                  const project = ledger.projects.find(p => p.id === booking.id)!;
                  const splits = allocateInOrder(project, receipt.available);
                  if (!splits.length) break;
                  post(data, [], { requestId: body.requestId, revision: before.revision, client: booking.clientId,
                    operation: {type:'allocate', payment: receipt.id, splits} }, actor.email, actor.role === 'owner');
                  applied += splits.reduce((sum,line)=>sum+line.paise,0);
                }
                const order = data.documents.find(document => document.id === booking.orderId)!;
                order.received = applied / 100;
                order.rows = booking.milestones.map(row => ({
                  label: row.label, agreed: row.amount,
                  value: onMilestone(data, booking.id, row.id),
                }));
                if (applied < due && (actor.role !== 'owner' || !operation.advanceException))
                  throw new WorkspaceError(422, 'Apply the expected advance or record an Owner exception for the shortfall.');
                if (applied < due)
                  booking.activity.push('Advance shortfall approved by ' + actor.email + ' · ' + operation.advanceException);
              }
              await workspaceAudit.insertOne({
                actor: actor.email, category: 'business', operationId: body.requestId,
                action: recording ? 'quote.acceptanceRecorded' : 'quote.bookingConfirmed',
                projectId: booking?.id, target: operation.id, timestamp: new Date(), result: 'success',
              }, {session});
            }
            const updated = await write(session);
            if (updated) await claimNewDocuments(collections, session, before.data, data);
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
                  documentNumber: data.documents.find((doc) => doc.id === result.id)?.number ??
                    (operation.type === 'expense.pay' ? data.documents.at(-1)?.number : undefined),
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

  router.get('/reports', onlyOwner, async (_req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json(await readReport(collections, client, true));
  });
  router.get('/dashboard', async (_req, res) => {
    const role = res.locals.workspaceActor.role;
    if (role !== 'owner' && role !== 'manager') return res.sendStatus(403);
    res
      .set('Cache-Control', 'no-store')
      .json(await readReport(collections, client, false));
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
  router.get('/records', async (_req, res) => {
    const { data, revision } = await getData();
    res.json({
      revision,
      data:
        res.locals.workspaceActor.role === 'editor'
          ? blankWorkspace()
          : viewFor(data, res.locals.workspaceActor as Identity),
    });
  });
  router.post('/commands', async (req, res) => {
    const body = commandRequest.safeParse(req.body);
    if (!body.success) {
      const issue = body.error.issues[0];
      res.status(422).json({
        message: `Check ${issue?.path.join('.') || 'the form'}: ${issue?.message || 'invalid value'}.`,
      });
      return;
    }
    res.json(
      await commit(
        workspaceData,
        body.data,
        res.locals.workspaceActor as Identity,
      ),
    );
  });
  router.get('/document-register', canReadDocuments, async (req, res) => {
    const params = z.object({
      q: z.string().max(160).default(''),
      page: z.coerce.number().int().min(1).max(1000000).default(1),
    }).safeParse(req.query);
    if (!params.success) throw new WorkspaceError(422, 'Check the search and page.');
    const includeTeam = res.locals.workspaceActor.role === 'owner';
    const result = await client.withSession((session) =>
      session.withTransaction(
        () => documentRegister(collections, session, includeTeam, params.data.q, params.data.page),
        { readConcern: { level: 'snapshot' } },
      ),
    );
    res.json(result);
  });
  router.get('/document-number-audit', onlyOwner, async (_req, res) => {
    const result = await client.withSession((session) =>
      session.withTransaction(() => auditDocumentNumbers(collections, session), {
        readConcern: { level: 'snapshot' },
      }),
    );
    res.json(result);
  });
  router.get('/documents/:id', canReadDocuments, async (req, res) => {
    const { data } = await getData();
    const document = data.documents.find((d) => d.id === req.params.id);
    if (!document) {
      res.status(404).json({ message: 'Document not found.' });
      return;
    }
    const audit = !document.issuedOn
      ? await collections.workspaceAudit.findOne({
          target: document.id, action: { $in: ['quote.issue', 'bill.issue', 'payment.record'] },
        }, { projection: { timestamp: 1 } })
      : null;
    const pdfFilename = workspaceDocumentFilename(document, audit?.timestamp && documentDay(audit.timestamp));
    res.json({ ...document, pdfFilename });
  });
  router.get('/team/members', onlyOwner, async (_req, res) => {
    const members = await users
      .find(
        {},
        {
          projection: {
            _id: 1,
            name: 1,
            role: 1,
            status: 1,
            createdAt: 1,
            memberId: 1,
          },
        },
      )
      .sort({ createdAt: 1 })
      .toArray();
    res.json(
      members.map(({ _id, ...member }) => ({
        email: _id,
        ...member,
        status: member.status ?? 'active',
      })),
    );
  });
  router.get('/team/invitations', onlyOwner, async (_req, res) => {
    const now = new Date();
    await workspaceInvitations.updateMany(
      { status: 'pending', expiresAt: { $lte: now } },
      { $set: { status: 'expired' } },
    );
    const invitations = await workspaceInvitations
      .find(
        {},
        {
          projection: { tokenHash: 0 },
        },
      )
      .sort({ createdAt: -1 })
      .limit(250)
      .toArray();
    res.json(invitations);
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
  router.post('/team/invitations', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    const email =
      typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!isValidEmail(email) || !name || name.length > 120)
      throw new WorkspaceError(
        422,
        'Enter a valid email address and member name.',
      );
    const item = await invite(
      email,
      name,
      String(req.body?.role ?? ''),
      typeof req.body?.memberId === 'string' ? req.body.memberId : undefined,
      actor,
    );
    res.status(201).json(item);
  });
  router.post('/team/invitations/:id/resend', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    const old = await workspaceInvitations.findOne({ _id: req.params.id });
    if (!old || old.status === 'accepted')
      throw new WorkspaceError(
        409,
        'This invitation can no longer be resent. Create a new invitation instead.',
      );
    const item = await invite(
      old.email,
      old.name,
      old.role,
      old.memberId,
      actor,
    );
    await audit('invitation.resend', actor, old.email);
    res.status(201).json(item);
  });
  router.post('/team/invitations/:id/revoke', onlyOwner, async (req, res) => {
    const actor = String(res.locals.workspaceActor.email);
    await verifyCurrentPassword(actor, req.body?.currentPassword);
    const invitation = await workspaceInvitations.findOneAndUpdate(
      { _id: req.params.id, status: 'pending' },
      { $set: { status: 'revoked' } },
      { returnDocument: 'before' },
    );
    if (!invitation)
      throw new WorkspaceError(409, 'This invitation is no longer pending.');
    await audit('invitation.revoke', actor, invitation.email);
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
    if (!['owner', 'manager', 'editor', 'portfolio-editor'].includes(role))
      throw new WorkspaceError(422, 'Choose a valid role.');
    await ownerChange(
      target,
      actor,
      {
        role,
        ...(typeof req.body?.memberId === 'string' && {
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
    if (status !== 'active' && status !== 'suspended')
      throw new WorkspaceError(422, 'Choose active or suspended.');
    await ownerChange(
      target,
      actor,
      { status },
      status === 'suspended' ? 'member.suspend' : 'member.reactivate',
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
