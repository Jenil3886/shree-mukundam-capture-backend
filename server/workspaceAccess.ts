import { serviceLog } from './serviceLog.js';
import { canInvite } from './permissions.js';
import { securityNotice } from './invitation.js';
import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import {
  MongoServerError,
  type ClientSession,
  type MongoClient,
} from 'mongodb';
import { rateLimitRetryAfter, withinLimit } from './authRateLimit.js';
import type { StudioCollections, WorkspaceAccount } from './database.js';
import {
  hashPassword,
  isValidEmail,
  normalizeEmail,
  passwordPolicy,
} from './password.js';

export interface WorkspaceAccessOptions {
  initialAdminEmail?: string;
  adminEmails?: ReadonlySet<string>;
  mail?: {
    verify(): Promise<unknown>;
    send(email: string, subject: string, text: string): Promise<void>;
  };
}

type Purpose = 'setup' | 'reset';
const smtpErrorCodes = new Set([
  'EAUTH',
  'ERATELIMIT',
  'EPROVIDER',
  'ERESPONSE',
  'ECONNECTION',
  'ECONNREFUSED',
  'ECONNRESET',
  'EDNS',
  'EENVELOPE',
  'EMESSAGE',
  'ESOCKET',
  'ETIMEDOUT',
  'ETLS',
]);
const linkLifetimeMinutes = 30;
const confirmed = {
  message: 'If the address is eligible, a link will be emailed shortly.',
};
const unavailable = {
  message:
    'Email delivery is unavailable right now. Your email is still here. Please try again later.',
};
const setupClosed = {
  message: 'Studio setup is already complete. Sign in to continue.',
};
const rateLimited = {
  message: 'Too many requests. Please wait 15 minutes before trying again.',
};
const invalidLink = {
  message:
    'This link is invalid, expired or already used. Request a new link to continue.',
};

export function workspaceAccessRoutes(
  {
    workspaceData,
    users: accounts,
    workspaceSessions: sessions,
    workspaceAccessLinks: links,
    workspaceAccessLocks: locks,
    workspaceInvitations: invitations,
    workspaceAudit,
    teamMembers,
    limits,
  }: StudioCollections,
  client: MongoClient,
  studioOrigin: string | undefined,
  {
    adminEmails,
    mail,
    initialAdminEmail: optionsBootstrap,
  }: WorkspaceAccessOptions,
  isActive: (
    account: WorkspaceAccount,
    session?: ClientSession,
  ) => Promise<boolean>,
  prepareSession: (
    req: Request,
    account: WorkspaceAccount,
    transaction: ClientSession,
  ) => Promise<(res: Response, status?: number) => void>,
  recheckAccount: (email: string) => void,
) {
  const router = Router();

  const validInvite = {
    workspace: 'studio',
    purpose: 'invite',
    status: 'pending',
    $or: [
      {
        role: { $in: ['manager', 'editor', 'portfolio-editor'] },
        bootstrap: { $ne: true },
      },
      { role: 'owner', bootstrap: true },
    ],
  } as import('mongodb').Filter<import('./database.js').WorkspaceInvitation>;
  router.post('/invite/verify', async (req, res) => {
    if (!(await withinLimit(limits, 'invite-check:' + req.ip, 40))) {
      res.status(429).json(rateLimited);
      return;
    }
    const token = req.body?.token;
    const invite =
      typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
        ? await invitations.findOne({
            ...validInvite,
            tokenHash: digest(token),
          })
        : null;
    if (
      !invite ||
      invite.status !== 'pending' ||
      invite.expiresAt <= new Date()
    ) {
      res.status(410).json({
        message:
          'This invitation is invalid, expired or already used. Ask the Owner to resend it.',
      });
      return;
    }
    res.json({ email: invite.email, name: invite.name, role: invite.role });
  });

  router.post('/invite/accept', async (req, res) => {
    const token = req.body?.token;
    const { password, confirmation } = req.body ?? {};
    if (
      typeof password !== 'string' ||
      !passwordPolicy(password) ||
      password !== confirmation
    ) {
      res.status(422).json({
        message:
          'Use matching passwords with at least 15 characters and at most 256 UTF-8 bytes.',
      });
      return;
    }
    if (
      !(await withinLimit(
        limits,
        `workspace-invite-accept-ip:${req.ip ?? 'unknown'}`,
        20,
      ))
    ) {
      res
        .set('Retry-After', rateLimitRetryAfter())
        .status(429)
        .json({ message: 'Too many attempts. Try again shortly.' });
      return;
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      res.status(410).json(invalidLink);
      return;
    }
    const invitation = await invitations.findOne({
      ...validInvite,
      tokenHash: digest(token),
      status: 'pending',
      expiresAt: { $gt: new Date() },
    });
    if (!invitation) {
      res.status(410).json(invalidLink);
      return;
    }
    const passwordHash = await hashPassword(password);
    let accepted: boolean;
    try {
      accepted = await client.withSession((session) =>
        session.withTransaction(
          async () => {
            await locks.updateOne(
              { _id: 'owner-bootstrap' },
              { $inc: { revision: 1 } },
              { session },
            );
            if (invitation.bootstrap) {
              if (
                (await accounts.findOne({}, { session })) ||
                (await workspaceData.findOne(
                  {},
                  { session, projection: { _id: 1 } },
                )) ||
                (await teamMembers.findOne(
                  {},
                  { session, projection: { _id: 1 } },
                ))
              )
                return false;
            } else {
              const inviter = await accounts.findOne(
                {
                  _id: invitation.invitedBy,
                  status: { $nin: ['deactivated', 'suspended'] },
                },
                { session },
              );
              if (
                !inviter ||
                !canInvite(inviter.role, invitation.role, inviter.inviteAdmins)
              )
                return false;
            }
            if (
              invitation.memberId &&
              !(await teamMembers.findOne(
                {
                  _id: invitation.memberId,
                  email: invitation.email,
                  active: true,
                },
                { session, collation: { locale: 'en', strength: 2 } },
              ))
            )
              return false;
            const current = await invitations.findOneAndUpdate(
              {
                _id: invitation._id,
                ...validInvite,
                tokenHash: digest(token),
                email: invitation.email,
                role: invitation.role,
                status: 'pending',
                expiresAt: { $gt: new Date() },
              },
              { $set: { status: 'accepted' } },
              { returnDocument: 'before', session },
            );
            if (!current) return false;
            const account: WorkspaceAccount = {
              _id: current.email,
              emailNormalized: current.email,
              name: current.name,
              verifiedAt: new Date(),
              teamAccess: current.role === 'editor',
              role: current.role,
              ...(current.memberId && { memberId: current.memberId }),
              passwordHash,
              revision: 1,
              createdAt: new Date(),
              status: 'active',
            };
            await accounts.insertOne(account, { session });
            await workspaceAudit.insertOne(
              {
                actor: current.email,
                action: 'invitation.accept',
                target: current.email,
                timestamp: new Date(),
                result: 'success',
              },
              { session },
            );
            return true;
          },
          {
            readConcern: { level: 'snapshot' },
            writeConcern: { w: 'majority' },
          },
        ),
      );
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000)
        throw error;
      await invitations.updateOne(
        { tokenHash: digest(token), status: 'pending' },
        { $set: { status: 'revoked' } },
      );
      res.status(409).json({
        message:
          'An account already exists for this email. Sign in or ask the Owner to review access.',
      });
      return;
    }
    if (!accepted) {
      res.status(410).json(invalidLink);
      return;
    }
    res.status(201).json({ accepted: true });
  });

  async function setupRequired(session?: ClientSession) {
    return (
      !optionsBootstrap &&
      !(await workspaceData.findOne({}, { projection: { _id: 1 }, session })) &&
      !(await teamMembers.findOne({}, { projection: { _id: 1 }, session })) &&
      !(await invitations.findOne({ bootstrap: true }, { session })) &&
      !(await accounts.findOne({}, { projection: { _id: 1 }, session }))
    );
  }

  router.get('/bootstrap-status', async (_req, res) => {
    res.json({ setupRequired: await setupRequired() });
  });

  async function setupEligible(email: string, session?: ClientSession) {
    return adminEmails?.has(email) && (await setupRequired(session));
  }

  async function deliver(
    purpose: Purpose,
    email: string,
    origin: string,
    sender: NonNullable<WorkspaceAccessOptions['mail']>,
    requestId: string,
    returnToPortfolio: boolean,
  ) {
    const account =
      purpose === 'reset'
        ? await accounts.findOne({ emailNormalized: email })
        : null;
    if (purpose === 'reset' && (!account || !(await isActive(account)))) return;

    const token = randomBytes(32).toString('base64url');
    const id = digest(token);
    const expiresAt = new Date(Date.now() + linkLifetimeMinutes * 60_000);
    if (purpose === 'setup') {
      const stored = await client.withSession((session) =>
        session.withTransaction(async () => {
          await locks.updateOne(
            { _id: 'owner-bootstrap' },
            { $inc: { revision: 1 } },
            { session },
          );
          if (!(await setupEligible(email, session))) return false;
          await links.insertOne(
            { _id: id, purpose: 'bootstrap', email, expiresAt },
            { session },
          );
          return true;
        }),
      );
      if (!stored) return 'closed';
    } else if (account) {
      await links.insertOne({
        _id: id,
        purpose,
        email: account._id,
        accountRevision: account.revision,
        accountCreatedAt: account.createdAt,
        expiresAt,
      });
    }
    serviceLog('info', 'email.access.setup-or-reset-link-stored', {
      requestId,
      purpose,
    });
    const action =
      purpose === 'setup'
        ? 'Set up your Studio Owner account'
        : 'Reset your Studio password';
    const page = purpose === 'setup' ? 'set-password' : 'reset-password';
    const link = new URL(`/studio/${page}`, origin);
    if (returnToPortfolio) link.searchParams.set('returnTo', 'portfolio');
    link.hash = `token=${token}`;
    try {
      await sender.send(
        email,
        `${action} · Shree Capture`,
        `${action}:\n\n${link.href}\n\nThis link expires after ${linkLifetimeMinutes} minutes and can be used once. If you did not request it, you can ignore this email.`,
      );
      serviceLog('info', 'email.access.provider-accepted', {
        requestId,
        purpose,
      });
      if (account)
        await workspaceAudit.insertOne({
          action: 'auth.reset-request',
          actor: account._id,
          target: account._id,
          timestamp: new Date(),
          result: 'success',
        });
      return 'accepted';
    } catch (error) {
      logEmailFailure(requestId, purpose, 'provider-send-failed', error);
      if (account)
        await workspaceAudit.insertOne({
          action: 'auth.reset-request',
          target: account._id,
          timestamp: new Date(),
          result: 'failure',
        });
      await links.deleteOne({ _id: id });
      return 'failed';
    }
  }

  async function findLink(
    req: Request,
    purpose: Purpose,
    session?: ClientSession,
  ) {
    const token: unknown = req.body?.token;
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token))
      return null;
    const link = await links.findOne(
      {
        _id: digest(token),
        purpose: purpose === 'setup' ? 'bootstrap' : purpose,
        expiresAt: { $gt: new Date() },
      },
      { session },
    );
    if (!link) return null;
    if (purpose === 'setup') {
      return (await setupEligible(link.email, session))
        ? { link, account: null }
        : null;
    }
    const account = await accounts.findOne(
      {
        _id: link.email,
        revision: link.accountRevision,
        createdAt: link.accountCreatedAt,
      },
      { session },
    );
    return account && (await isActive(account, session))
      ? { link, account }
      : null;
  }

  for (const purpose of ['setup', 'reset'] as const) {
    router.post(`/${purpose}/request`, async (req, res) => {
      const requestId: string = res.locals.requestId;
      const email =
        typeof req.body?.email === 'string'
          ? normalizeEmail(req.body.email)
          : '';
      if (!isValidEmail(email)) {
        res
          .status(422)
          .json({ message: 'Enter a valid Studio email address.' });
        return;
      }
      if (
        !(await withinLimit(
          limits,
          `workspace-access-request-ip:${req.ip ?? 'unknown'}`,
          12,
        ))
      ) {
        res
          .set('Retry-After', rateLimitRetryAfter())
          .status(429)
          .json(rateLimited);
        return;
      }
      if (purpose === 'setup') {
        if (!adminEmails?.has(email)) {
          serviceLog('info', 'email.access.setup-address-rejected', {
            requestId,
            purpose,
          });
          res.status(403).json({
            message: 'This email is not authorised for Studio setup.',
          });
          return;
        }
        if (!(await setupRequired())) {
          res.status(409).json(setupClosed);
          return;
        }
      }
      if (!mail || !studioOrigin) {
        res.status(503).json(unavailable);
        return;
      }
      const permitted = await withinLimit(
        limits,
        `workspace-access-${purpose}-email:${email}`,
        3,
      );
      if (!permitted) {
        serviceLog('info', 'email.access.address-rate-limited', {
          requestId,
          purpose,
        });
        if (purpose === 'setup')
          res
            .set('Retry-After', rateLimitRetryAfter())
            .status(429)
            .json(rateLimited);
        else res.status(202).json(confirmed);
        return;
      }
      try {
        await mail.verify();
      } catch (error) {
        logEmailFailure(requestId, purpose, 'provider-verify-failed', error);
        res.status(503).json(unavailable);
        return;
      }
      const delivery = deliver(
        purpose,
        email,
        studioOrigin,
        mail,
        requestId,
        req.body?.returnTo === 'portfolio',
      );
      if (purpose === 'setup') {
        const outcome = await delivery;
        if (outcome === 'accepted') res.status(200).json({ accepted: true });
        else if (outcome === 'closed') res.status(409).json(setupClosed);
        else res.status(503).json(unavailable);
        return;
      }
      res.status(202).json(confirmed);
      void delivery.catch(() => {
        serviceLog('error', 'email.access.database-operation-failed', {
          requestId,
          purpose,
        });
      });
    });

    async function allowVerification(req: Request, res: Response) {
      if (
        await withinLimit(
          limits,
          `workspace-access-verify-ip:${req.ip ?? 'unknown'}`,
          30,
        )
      )
        return true;
      res.set('Retry-After', rateLimitRetryAfter()).status(429).json({
        message:
          'Too many attempts. Please wait 15 minutes before trying again.',
      });
      return false;
    }

    router.post(`/${purpose}/verify`, async (req, res) => {
      if (!(await allowVerification(req, res))) return;
      if (!(await findLink(req, purpose))) {
        res.status(410).json(invalidLink);
        return;
      }
      res.status(204).end();
    });

    router.post(`/${purpose}/complete`, async (req, res) => {
      if (!(await allowVerification(req, res))) return;
      if (!(await findLink(req, purpose))) {
        res.status(410).json(invalidLink);
        return;
      }
      const { password, confirmation } = req.body;
      if (
        typeof password !== 'string' ||
        !passwordPolicy(password) ||
        password !== confirmation
      ) {
        res.status(422).json({
          message:
            'Use matching passwords with at least 15 characters and at most 256 UTF-8 bytes.',
        });
        return;
      }
      const passwordHash = await hashPassword(password);
      let resetTarget = '';
      let respond: ((res: Response) => void) | undefined;
      try {
        respond = await client.withSession((session) =>
          session.withTransaction(
            async () => {
              if (purpose === 'setup') {
                // Serialize setup links, including across backend instances.
                await locks.updateOne(
                  { _id: 'owner-bootstrap' },
                  { $inc: { revision: 1 } },
                  { session },
                );
              }
              const pending = await findLink(req, purpose, session);
              if (!pending) return;
              const { link, account } = pending;
              await links.deleteOne({ _id: link._id }, { session });
              if (!account) {
                const created: WorkspaceAccount = {
                  _id: link.email,
                  emailNormalized: link.email,
                  role: 'owner',
                  status: 'active',
                  passwordHash,
                  revision: 1,
                  createdAt: new Date(),
                };
                await accounts.insertOne(created, { session });
                await links.deleteMany({ purpose: 'bootstrap' }, { session });
                await workspaceAudit.insertOne(
                  {
                    actor: created._id,
                    action: 'auth.owner-setup',
                    target: created._id,
                    result: 'success',
                    timestamp: new Date(),
                  },
                  { session },
                );
                return prepareSession(req, created, session);
              }
              resetTarget = account._id;
              const updated = {
                ...account,
                passwordHash,
                revision: account.revision + 1,
              };
              await accounts.updateOne(
                { _id: account._id },
                { $set: { passwordHash, revision: updated.revision } },
                { session },
              );
              await sessions.deleteMany({ email: account._id }, { session });
              await workspaceAudit.insertOne(
                {
                  actor: account._id,
                  action:
                    purpose === 'setup'
                      ? 'auth.owner-setup'
                      : 'auth.password-reset',
                  target: account._id,
                  result: 'success',
                  timestamp: new Date(),
                },
                { session },
              );
              return prepareSession(req, updated, session);
            },
            {
              readConcern: { level: 'snapshot' },
              writeConcern: { w: 'majority' },
            },
          ),
        );
      } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000)
          throw error;
      }
      if (!respond) {
        res.status(410).json(invalidLink);
        return;
      }
      if (purpose === 'reset') {
        const user = await accounts.findOne({ _id: resetTarget });
        if (user) {
          recheckAccount(user.emailNormalized);
          void securityNotice(mail, user.emailNormalized, 'Password changed');
        }
      }
      respond(res);
    });
  }
  return router;
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function logEmailFailure(
  requestId: string,
  purpose: Purpose,
  event: string,
  error: unknown,
) {
  const smtp = error as
    { code?: unknown; responseCode?: unknown } | null | undefined;
  const code =
    typeof smtp?.code === 'string' && smtpErrorCodes.has(smtp.code)
      ? smtp.code
      : undefined;
  const status =
    typeof smtp?.responseCode === 'number' &&
    Number.isInteger(smtp.responseCode) &&
    smtp.responseCode >= 400 &&
    smtp.responseCode <= 599
      ? smtp.responseCode
      : undefined;
  serviceLog('warn', 'email.access.failure', {
    requestId,
    purpose,
    stage: event,
    code,
    status,
  });
}
