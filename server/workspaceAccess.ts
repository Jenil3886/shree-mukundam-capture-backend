import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import {
  MongoServerError,
  type ClientSession,
  type MongoClient,
} from 'mongodb';
import { withinLimit } from './authRateLimit.js';
import type { StudioCollections, WorkspaceAccount } from './database.js';
import {
  hashPassword,
  isValidEmail,
  normalizeEmail,
  passwordPolicy,
} from './password.js';

export interface WorkspaceAccessOptions {
  bootstrapEmail?: string;
  mail?: {
    verify(): Promise<unknown>;
    send(email: string, subject: string, text: string): Promise<void>;
  };
}

type Purpose = 'setup' | 'reset';
const smtpErrorCodes = new Set([
  'EAUTH',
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
const linkLifetimeMinutes = 20;
const confirmed = {
  message: 'If the address is eligible, a link will be emailed shortly.',
};
const unavailable = {
  message:
    'Email delivery is unavailable right now. Your email is still here. Please try again later.',
};
const invalidLink = {
  message:
    'This link is invalid, expired or already used. Request a new link to continue.',
};

export function workspaceAccessRoutes(
  {
    workspaceAccounts: accounts,
    workspaceAccessLinks: links,
    workspaceAccessLocks: locks,
    limits,
  }: StudioCollections,
  client: MongoClient,
  studioOrigin: string | undefined,
  { bootstrapEmail, mail }: WorkspaceAccessOptions,
  isActive: (
    account: WorkspaceAccount,
    session?: ClientSession,
  ) => Promise<boolean>,
  prepareSession: (
    req: Request,
    account: WorkspaceAccount,
    transaction: ClientSession,
  ) => Promise<(res: Response) => void>,
) {
  const router = Router();

  async function setupIneligibility(email: string, session?: ClientSession) {
    if (email !== bootstrapEmail) return 'address-not-approved';
    const existing = await accounts.findOne(
      { $or: [{ role: 'owner' }, { _id: email }] },
      { projection: { _id: 1 }, session },
    );
    return existing ? 'workspace-account-already-exists' : undefined;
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
      purpose === 'reset' ? await accounts.findOne({ _id: email }) : null;
    const ineligible =
      purpose === 'setup'
        ? await setupIneligibility(email)
        : !account || !(await isActive(account))
          ? 'no-active-account'
          : undefined;
    if (ineligible) {
      console.info('Studio access email', {
        requestId,
        purpose,
        event: ineligible,
      });
      return;
    }
    const token = randomBytes(32).toString('base64url');
    const id = digest(token);
    await links.insertOne({
      _id: id,
      purpose,
      email,
      ...(account && {
        accountRevision: account.revision,
        accountCreatedAt: account.createdAt,
      }),
      expiresAt: new Date(Date.now() + linkLifetimeMinutes * 60_000),
    });
    console.info('Studio access email', {
      requestId,
      purpose,
      event: 'setup-or-reset-link-stored',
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
      console.info('Studio access email', {
        requestId,
        purpose,
        event: 'smtp-accepted',
      });
    } catch (error) {
      logSmtpFailure(requestId, purpose, 'smtp-send-failed', error);
      await links.deleteOne({ _id: id });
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
      { _id: digest(token), purpose, expiresAt: { $gt: new Date() } },
      { session },
    );
    if (!link) return null;
    if (purpose === 'setup') {
      return (await setupIneligibility(link.email, session))
        ? null
        : { link, account: null };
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
      const requestId = randomUUID();
      res.set('X-Request-Id', requestId);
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
        res.status(429).json({
          message:
            'Too many requests. Please wait 15 minutes before trying again.',
        });
        return;
      }
      if (purpose === 'setup' && !bootstrapEmail) {
        res.status(503).json({
          message:
            'First-time setup is not enabled. If you already have a Studio account, use Forgot password.',
        });
        return;
      }
      if (!mail || !studioOrigin) {
        res.status(503).json(unavailable);
        return;
      }
      // Verify server-wide SMTP availability before checking any identity.
      try {
        await mail.verify();
      } catch (error) {
        logSmtpFailure(requestId, purpose, 'smtp-verify-failed', error);
        res.status(503).json(unavailable);
        return;
      }
      const permitted = await withinLimit(
        limits,
        `workspace-access-${purpose}-email:${email}`,
        3,
      );
      res.status(202).json(confirmed);
      if (permitted) {
        void deliver(
          purpose,
          email,
          studioOrigin,
          mail,
          requestId,
          req.body?.returnTo === 'portfolio',
        ).catch(() => {
          console.error('Studio access email', {
            requestId,
            purpose,
            event: 'database-operation-failed',
          });
        });
      } else {
        console.info('Studio access email', {
          requestId,
          purpose,
          event: 'address-rate-limited',
        });
      }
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
      res.status(429).json({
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
            'Use matching passwords with at least 8 characters and at most 256 UTF-8 bytes.',
        });
        return;
      }
      const passwordHash = await hashPassword(password);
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
                  { upsert: true, session },
                );
              }
              const pending = await findLink(req, purpose, session);
              if (!pending) return;
              const { link, account } = pending;
              await links.deleteOne({ _id: link._id }, { session });
              if (!account) {
                const created: WorkspaceAccount = {
                  _id: link.email,
                  role: 'owner',
                  passwordHash,
                  revision: 1,
                  createdAt: new Date(),
                };
                await accounts.insertOne(created, { session });
                return prepareSession(req, created, session);
              }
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
      respond(res);
    });
  }
  return router;
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function logSmtpFailure(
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
  console.error('Studio access email', {
    requestId,
    purpose,
    event,
    code,
    status,
  });
}
