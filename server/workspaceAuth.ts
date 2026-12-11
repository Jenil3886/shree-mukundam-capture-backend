import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import type { AuthOptions } from './auth.js';
import { workspaceRecords } from './workspaceRecords.js';
import { withinLimit } from './authRateLimit.js';
import type { StudioCollections } from './database.js';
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

export function workspaceAuth(
  collections: StudioCollections,
  {
    studioOrigin,
    secure,
    sameSite,
  }: Pick<AuthOptions, 'studioOrigin' | 'secure' | 'sameSite'>,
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

  async function activeRole(account: {
    role: 'owner' | 'editor';
    memberId?: string;
  }) {
    if (account.role === 'owner') return { role: 'owner' as const };
    const record = await workspaceData.findOne(
      { _id: 'studio' },
      { projection: { 'data.settings.team': 1 } },
    );
    const member = record?.data.settings.team.find(
      (m) => m.id === account.memberId && m.role === 'Editor',
    );
    return member
      ? { role: 'editor' as const, memberId: member.id }
      : undefined;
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

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      (!studioOrigin ||
        req.get('Origin') !== studioOrigin ||
        !req.is('application/json'))
    ) {
      res
        .status(403)
        .json({ message: 'This request must come from the Studio app.' });
      return;
    }
    next();
  });

  router.post('/login', async (req, res) => {
    const email =
      typeof req.body?.email === 'string' ? normalizeEmail(req.body.email) : '';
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
    if (!actor || !owner) {
      res.status(401).json(invalidCredentials);
      return;
    }

    const previous = sessionId(req);
    if (previous) await sessions.deleteOne({ _id: previous });
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + sessionDuration);
    await sessions.insertOne({
      _id: hashToken(token),
      email: owner._id,
      accountRevision: owner.revision,
      role: actor.role,
      expiresAt,
    });
    res
      .cookie(cookie, token, { ...cookieOptions, maxAge: sessionDuration })
      .json({ authenticated: true, role: actor.role, expiresAt });
  });

  router.get('/session', requireWorkspace, (_req, res) => {
    res.json(res.locals.ownerSession);
  });

  router.post('/logout', async (req, res) => {
    const id = sessionId(req);
    if (id) await sessions.deleteOne({ _id: id });
    res.clearCookie(cookie, cookieOptions).status(204).end();
  });

  router.use(requireWorkspace);
  router.use(workspaceRecords(collections));
  router.use((_req, res) => {
    res
      .status(404)
      .json({ message: 'This Studio endpoint is not implemented.' });
  });
  return router;
}
