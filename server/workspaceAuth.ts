import { createHash, randomBytes } from 'node:crypto';
import {
  Router,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { ClientSession, MongoClient } from 'mongodb';
import { workspaceRecords } from './workspaceRecords.js';
import { withinLimit } from './authRateLimit.js';
import type { StudioCollections, WorkspaceAccount } from './database.js';
import {
  workspaceAccessRoutes,
  type WorkspaceAccessOptions,
} from './workspaceAccess.js';
import {
  checkPassword,
  hashPassword,
  isAcceptablePassword,
  isValidEmail,
  normalizeEmail,
} from './password.js';

const sessionDuration = 8 * 60 * 60 * 1000;
const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');
const invalidCredentials = { message: 'Invalid email or password.' };

export interface WorkspaceAuthOptions {
  origin: string;
  studioOrigin?: string;
  secure: boolean;
  sameSite: 'lax' | 'none';
}

export function workspaceAuth(
  collections: StudioCollections,
  { origin, studioOrigin, secure, sameSite }: WorkspaceAuthOptions,
  client: MongoClient,
  accessOptions: WorkspaceAccessOptions,
) {
  const {
    workspaceAccounts: accounts,
    workspaceSessions: sessions,
    workspaceData,
    limits,
  } = collections;
  const router = Router();
  const cookie = secure ? '__Host-workspace' : 'workspace';
  const cookieOptions = {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
  } as const;
  let dummyHash: Promise<string> | undefined;
  function sessionId(req: Request) {
    const token: unknown = req.cookies[cookie];
    return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
      ? hashToken(token)
      : undefined;
  }

  async function activeRole(
    account: Pick<WorkspaceAccount, 'role' | 'memberId'>,
    session?: ClientSession,
  ) {
    if (account.role === 'owner') return { role: 'owner' as const };
    const record = await workspaceData.findOne(
      { _id: 'studio' },
      { projection: { 'data.settings.team': 1 }, session },
    );
    const member = record?.data.settings.team.find(
      (m) => m.id === account.memberId && m.role === 'Editor',
    );
    return member
      ? { role: 'editor' as const, memberId: member.id }
      : undefined;
  }

  async function prepareSession(
    req: Request,
    account: WorkspaceAccount,
    session?: ClientSession,
  ) {
    const previous = sessionId(req);
    if (previous) await sessions.deleteOne({ _id: previous }, { session });
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + sessionDuration);
    await sessions.insertOne(
      {
        _id: hashToken(token),
        email: account._id,
        accountRevision: account.revision,
        role: account.role,
        expiresAt,
      },
      { session },
    );
    return (res: Response) => {
      res
        .cookie(cookie, token, { ...cookieOptions, maxAge: sessionDuration })
        .json({ authenticated: true, role: account.role, expiresAt });
    };
  }

  const requireWorkspace: RequestHandler = async (req, res, next) => {
    const id = sessionId(req);
    const session =
      id &&
      (await sessions.findOne({ _id: id, expiresAt: { $gt: new Date() } }));
    const account =
      session &&
      (await accounts.findOne(
        {
          _id: session.email,
          revision: session.accountRevision,
          role: session.role ?? 'owner',
        },
        { projection: { role: 1, memberId: 1 } },
      ));
    const actor = account ? await activeRole(account) : undefined;
    if (!session || !actor) {
      res.status(401).json({ message: 'Studio sign-in required.' });
      return;
    }
    res.locals.workspaceActor = { ...actor, email: session.email };
    res.locals.ownerSession = {
      authenticated: true,
      role: actor.role,
      expiresAt: session.expiresAt,
    };
    next();
  };

  const requireOwner: RequestHandler = (req, res, next) =>
    requireWorkspace(req, res, (error?: unknown) => {
      if (error) return next(error);
      if (res.locals.workspaceActor.role !== 'owner') {
        res
          .status(403)
          .json({ message: 'Only the Studio Owner can edit photos.' });
        return;
      }
      next();
    });

  function protectOrigin(allowedOrigin: string | undefined): RequestHandler {
    return (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        (!allowedOrigin ||
          req.get('Origin') !== allowedOrigin ||
          !req.is('application/json'))
      ) {
        res
          .status(403)
          .json({ message: 'This request must come from the Studio app.' });
        return;
      }
      next();
    };
  }

  router.use(protectOrigin(studioOrigin));

  router.use(
    '/access',
    workspaceAccessRoutes(
      collections,
      client,
      studioOrigin,
      accessOptions,
      async (account, transaction) =>
        !!(await activeRole(account, transaction)),
      prepareSession,
    ),
  );

  function sessionRoutes(ownerOnly: boolean) {
    const sessionRouter = Router();
    sessionRouter.post('/login', async (req, res) => {
      const email =
        typeof req.body?.email === 'string'
          ? normalizeEmail(req.body.email)
          : '';
      const password =
        typeof req.body?.password === 'string' ? req.body.password : '';
      if (
        !(await withinLimit(
          limits,
          `workspace-login-ip:${req.ip ?? 'unknown'}`,
          20,
        ))
      ) {
        res
          .status(429)
          .json({ message: 'Too many attempts. Try again in a few minutes.' });
        return;
      }

      if (!isValidEmail(email) || !isAcceptablePassword(password)) {
        res.status(401).json(invalidCredentials);
        return;
      }

      if (!(await withinLimit(limits, `workspace-login-email:${email}`, 8))) {
        res
          .status(429)
          .json({ message: 'Too many attempts. Try again in a few minutes.' });
        return;
      }

      const owner = await accounts.findOne({ _id: email });
      if (!dummyHash) {
        dummyHash = hashPassword(randomBytes(32).toString('base64url')).catch(
          (error) => {
            dummyHash = undefined;
            throw error;
          },
        );
      }
      const fallback = await dummyHash;
      const match = await checkPassword(
        owner?.passwordHash ?? fallback,
        password,
      );
      const actor = match && owner ? await activeRole(owner) : undefined;
      if (!actor || !owner || (ownerOnly && actor.role !== 'owner')) {
        res.status(401).json(invalidCredentials);
        return;
      }

      const respond = await prepareSession(req, owner);
      respond(res);
    });

    sessionRouter.get(
      '/session',
      ownerOnly ? requireOwner : requireWorkspace,
      (_req, res) => {
        res.json(res.locals.ownerSession);
      },
    );

    sessionRouter.post('/logout', async (req, res) => {
      const id = sessionId(req);
      if (id) await sessions.deleteOne({ _id: id });
      res.clearCookie(cookie, cookieOptions).status(204).end();
    });
    return sessionRouter;
  }

  router.use(sessionRoutes(false));

  router.use(requireWorkspace);
  router.use(workspaceRecords(collections));
  router.use((_req, res) => {
    res
      .status(404)
      .json({ message: 'This Studio endpoint is not implemented.' });
  });
  const portfolio = Router();
  portfolio.use(protectOrigin(origin), sessionRoutes(true));
  return { router, portfolio, requireOwner };
}
