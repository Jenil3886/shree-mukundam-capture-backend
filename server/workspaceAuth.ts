import { securityNotice } from './invitation.js';
import { z } from 'zod';
import { thumbnail } from './teamMembers.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  Router,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { ClientSession, MongoClient } from 'mongodb';
import { workspaceRecords } from './workspaceRecords.js';
import {
  hasPermission,
  normalizeRole,
  rolePermissions,
} from './permissions.js';
import { rateLimitRetryAfter, withinLimit } from './authRateLimit.js';
import type { StudioCollections, WorkspaceAccount } from './database.js';
import {
  workspaceAccessRoutes,
  type WorkspaceAccessOptions,
} from './workspaceAccess.js';
import {
  checkPassword,
  passwordPolicy,
  hashPassword,
  isAcceptablePassword,
  isValidEmail,
  normalizeEmail,
} from './password.js';

const sessionDuration = 8 * 60 * 60 * 1000;
const hashToken = (token: string) =>
  createHash('sha256').update(token).digest('hex');
const invalidCredentials = { message: 'Invalid email or password.' };

export class SessionAlreadyReplaced extends Error {}

export interface WorkspaceAuthOptions {
  origin: string;
  studioOrigin?: string;
  secure: boolean;
  sameSite: 'lax' | 'none';
  portfolioOnStudioOrigin?: boolean;
}

export function workspaceAuth(
  collections: StudioCollections,
  {
    origin,
    studioOrigin,
    secure,
    sameSite,
    portfolioOnStudioOrigin,
  }: WorkspaceAuthOptions,
  client: MongoClient,
  accessOptions: WorkspaceAccessOptions,
) {
  const {
    users: accounts,
    workspaceSessions: sessions,
    workspaceData,
    workspaceAudit,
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
  const sessionListeners = new Map<
    string,
    {
      email: string;
      responses: Set<Response>;
      heartbeat?: ReturnType<typeof setTimeout>;
    }
  >();
  function notifySessionChange(ids: string[]) {
    for (const id of ids) {
      for (const listener of sessionListeners.get(id)?.responses ?? []) {
        listener.write('event: changed\ndata: {}\n\n');
        listener.end();
      }
    }
  }

  // Notify only invalid sessions. A new login can race the commit, or a
  // reset can already have created a replacement session for this account.
  function recheckAccount(email: string) {
    for (const [id, group] of sessionListeners) {
      if (group.email !== email) continue;
      void resolveSession(id)
        .then((current) => {
          if (!current) notifySessionChange([id]);
        })
        .catch(() => {
          /* Heartbeat retries transient database failures. */
        });
    }
  }

  let dummyHash: Promise<string> | undefined;
  const audit = (
    action: string,
    target: string | undefined,
    result: 'success' | 'failure',
    actor?: string,
  ) =>
    workspaceAudit
      .insertOne({ action, target, result, actor, timestamp: new Date() })
      .catch(() => undefined);
  const oldCookieNames = [
    'studio',
    '__Host-studio',
    secure ? 'workspace' : '__Host-workspace',
  ];
  function sessionId(req: Request, name = cookie) {
    const token: unknown = req.cookies[name];
    return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token)
      ? hashToken(token)
      : undefined;
  }

  function clearOldCookies(req: Request, res: Response) {
    for (const name of oldCookieNames) {
      if (req.cookies[name] !== undefined)
        res.clearCookie(name, {
          ...cookieOptions,
          secure: secure || name.startsWith('__Host-'),
        });
    }
  }

  async function revokePresentedSessions(
    req: Request,
    session?: ClientSession,
  ) {
    const current = sessionId(req);
    const alternate = sessionId(req, secure ? 'workspace' : '__Host-workspace');
    const now = new Date();
    if (current) {
      const previous = await sessions.findOneAndUpdate(
        {
          _id: current,
          expiresAt: { $gt: now },
          replacedAt: { $exists: false },
        },
        { $set: { replacedAt: now } },
        { session, returnDocument: 'before' },
      );
      // Retain the revoked row until its existing TTL so parallel replacements
      // cannot both succeed or let a late logout clear the winning cookie.
      if (
        !previous &&
        (await sessions.findOne(
          {
            _id: current,
            expiresAt: { $gt: now },
            replacedAt: { $exists: true },
          },
          { session, projection: { _id: 1 } },
        ))
      )
        throw new SessionAlreadyReplaced();
    }
    if (alternate && alternate !== current)
      await sessions.deleteOne({ _id: alternate }, { session });
    return [current, alternate].filter((id): id is string => !!id);
  }

  function identity(account: WorkspaceAccount) {
    return {
      email: account.emailNormalized,
      name: account.name,
      draftOwner: String(account._id),
    };
  }

  async function activeRole(
    account: Pick<
      WorkspaceAccount,
      'teamAccess' | 'role' | 'memberId' | 'status'
    >,
    session?: ClientSession,
  ) {
    if (account.status === 'suspended' || account.status === 'deactivated')
      return undefined;
    const role = normalizeRole(account.role);
    if (!role) return undefined;
    if (role === 'owner' || role === 'manager' || role === 'portfolio-editor')
      return { role };
    // A pending roster assignment must never match an operational record.
    if (account.teamAccess && !account.memberId)
      return { role: 'editor' as const, memberId: '' };
    const record = await workspaceData.findOne(
      { _id: 'studio' },
      { projection: { 'data.settings.team': 1 }, session },
    );
    const member = record?.data.settings.team.find(
      (m) =>
        m.id === account.memberId &&
        !m.inactive &&
        (account.teamAccess || m.role === 'Editor'),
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
    const replaced = await revokePresentedSessions(req, session);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + sessionDuration);
    await sessions.insertOne(
      {
        _id: hashToken(token),
        email: account._id,
        accountRevision: account.revision,
        role: account.role,
        expiresAt,
        createdAt: new Date(),
      },
      { session },
    );
    const actor = await activeRole(account, session);
    return (res: Response, status = 200) => {
      res.once('finish', () => notifySessionChange(replaced));
      clearOldCookies(req, res);
      res
        .status(status)
        .cookie(cookie, token, { ...cookieOptions, maxAge: sessionDuration })
        .json({
          authenticated: true,
          ...identity(account),
          role: actor?.role ?? account.role,
          permissions: actor ? rolePermissions[actor.role] : [],
          expiresAt,
        });
    };
  }

  async function resolveSession(id: string | undefined, includePhoto = false) {
    const signal = AbortSignal.timeout(3000);
    const session =
      id &&
      (await sessions.findOne(
        {
          _id: id,
          expiresAt: { $gt: new Date() },
          replacedAt: { $exists: false },
        },
        { signal },
      ));
    const account =
      session &&
      (await accounts.findOne(
        {
          _id: session.email,
          revision: session.accountRevision,
          role: session.role ?? 'owner',
          status: { $ne: 'suspended' },
        },
        {
          signal,
          projection: {
            role: 1,
            memberId: 1,
            teamAccess: 1,
            status: 1,
            emailNormalized: 1,
            name: 1,
            ...(includePhoto ? { profilePhoto: 1, profile: 1 } : {}),
          },
        },
      ));
    const actor = account ? await activeRole(account) : undefined;
    return session && account && actor
      ? { session, account, actor }
      : undefined;
  }

  const requireSession: RequestHandler = async (req, res, next) => {
    const readProfile =
      req.method === 'GET' &&
      req.path === '/session' &&
      !res.locals.portfolioOnly;
    const resolved = await resolveSession(sessionId(req), readProfile);
    if (!resolved) {
      res.status(401).json({ message: 'Studio sign-in required.' });
      return;
    }
    const { session, account, actor } = resolved;
    res.locals.workspaceActor = {
      ...actor,
      email: session.email,
      accountId: String(account._id),
    };
    res.locals.currentSessionId = session._id;
    res.locals.accountRevision = session.accountRevision;
    res.locals.ownerSession = {
      authenticated: true,
      ...identity(account),
      role: actor.role,
      permissions: rolePermissions[actor.role],
      expiresAt: session.expiresAt,
    };
    if (readProfile) {
      let name = account.name?.trim();
      if (name?.includes('@')) name = undefined;
      let photo = account.profilePhoto;
      // A legacy login label may just repeat the email handle.
      const handleOnly =
        name?.toLowerCase() === account.emailNormalized.split('@')[0];
      let memberId: string | undefined;
      if (account.memberId) {
        const roster = await workspaceData.findOne(
          { _id: 'studio', 'data.settings.team.id': account.memberId },
          { projection: { 'data.settings.team': 1 } },
        );
        const member = roster?.data.settings.team.find(
          (m) => m.id === account.memberId,
        );
        if (member) {
          memberId = member.id;
          const linked = await collections.teamMembers.findOne(
            { _id: member.id },
            { projection: { name: 1, photo: 1 } },
          );
          if (!name || (!account.profile && handleOnly))
            name = linked?.name || member.name || name;
          photo ??= linked?.photo;
        }
      }
      Object.assign(res.locals.ownerSession, {
        name,
        photo,
        memberId,
        profile: account.profile,
      });
    }
    next();
  };

  const requireWorkspace: RequestHandler = (req, res, next) =>
    requireSession(req, res, (error?: unknown) => {
      if (error) return next(error);
      if (!hasPermission(res.locals.workspaceActor.role, 'studio.read')) {
        res.status(403).json({
          message:
            'This account has portfolio access only. Open the public portfolio editor.',
        });
        return;
      }
      next();
    });

  const requireOwner: RequestHandler = (req, res, next) =>
    requireSession(req, res, (error?: unknown) => {
      if (error) return next(error);
      if (!hasPermission(res.locals.workspaceActor.role, 'portfolio.write')) {
        res.status(403).json({
          message:
            'Your account does not have permission to edit portfolio photos.',
        });
        return;
      }
      next();
    });

  function protectOrigin(
    ...allowedOrigins: (string | undefined)[]
  ): RequestHandler {
    return (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        (!req.get('Origin') ||
          !allowedOrigins.includes(req.get('Origin')) ||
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
      recheckAccount,
    ),
  );

  function sessionRoutes(ownerOnly: boolean) {
    const sessionRouter = Router();
    if (ownerOnly)
      sessionRouter.use((_req, res, next) => {
        res.locals.portfolioOnly = true;
        next();
      });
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
          .set('Retry-After', rateLimitRetryAfter())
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
          .set('Retry-After', rateLimitRetryAfter())
          .status(429)
          .json({ message: 'Too many attempts. Try again in a few minutes.' });
        return;
      }

      const owner = await accounts.findOne({ emailNormalized: email });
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
      if (
        !actor ||
        !owner ||
        owner.status === 'suspended' ||
        (ownerOnly && !hasPermission(actor.role, 'portfolio.write'))
      ) {
        await audit('auth.login', email || undefined, 'failure');
        res.status(401).json(invalidCredentials);
        return;
      }

      const respond = await client.withSession((transaction) =>
        transaction.withTransaction(() =>
          prepareSession(req, owner, transaction),
        ),
      );
      await accounts.updateOne(
        { _id: owner._id },
        { $set: { lastLogin: new Date() } },
      );
      await audit('auth.login', email, 'success', email);
      respond(res);
    });

    sessionRouter.get(
      '/session',
      ownerOnly ? requireOwner : requireSession,
      (_req, res) => {
        res.json(res.locals.ownerSession);
      },
    );

    sessionRouter.get(
      '/session/changes',
      ownerOnly ? requireOwner : requireSession,
      (_req, res) => {
        const id: string = res.locals.currentSessionId;
        const existing = sessionListeners.get(id);
        const group = existing ?? {
          email: String(res.locals.workspaceActor.email),
          responses: new Set<Response>(),
        };
        if (!existing) sessionListeners.set(id, group);
        group.responses.add(res);
        res.set({
          'Content-Type': 'text/event-stream',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        res.write('event: heartbeat\ndata: {}\n\n');
        async function check() {
          if (!group.responses.size) return;
          try {
            if (!(await resolveSession(id))) {
              notifySessionChange([id]);
              return;
            }
            for (const listener of group.responses) {
              listener.write('event: heartbeat\ndata: {}\n\n');
            }
          } catch {
            for (const listener of group.responses) listener.end();
            return;
          }
          if (group.responses.size)
            group.heartbeat = setTimeout(() => void check(), 15_000);
        }
        if (!existing) group.heartbeat = setTimeout(() => void check(), 15_000);
        res.on('close', () => {
          group.responses.delete(res);
          if (!group.responses.size) {
            clearTimeout(group.heartbeat);
            sessionListeners.delete(id);
          }
        });
      },
    );

    sessionRouter.post('/logout', async (req, res) => {
      const id = sessionId(req);
      if (id) {
        const session = await sessions.findOne(
          { _id: id },
          { projection: { email: 1 } },
        );
        await audit('auth.logout', session?.email, 'success', session?.email);
      }
      const revoked = await revokePresentedSessions(req);
      res.once('finish', () => notifySessionChange(revoked));
      clearOldCookies(req, res);
      res.clearCookie(cookie, cookieOptions).status(204).end();
    });
    sessionRouter.post(
      '/sessions/revoke-all',
      requireSession,
      async (req, res) => {
        const email = String(res.locals.workspaceActor.email);
        if (!(await withinLimit(limits, 'reauth:' + email, 15))) {
          res.sendStatus(429);
          return;
        }
        const account = await accounts.findOne({ _id: email });
        const password =
          typeof req.body?.currentPassword === 'string'
            ? req.body.currentPassword
            : '';
        if (
          !account ||
          !(await checkPassword(account.passwordHash, password))
        ) {
          res.status(403).json({
            message: 'Enter your current password to sign out all devices.',
          });
          return;
        }
        const revoked = await sessions
          .find({ email }, { projection: { _id: 1 } })
          .toArray();
        await sessions.deleteMany({ email });
        res.once('finish', () =>
          notifySessionChange(revoked.map(({ _id }) => _id)),
        );
        await audit('session.revoke-all', email, 'success', email);
        clearOldCookies(req, res);
        res.clearCookie(cookie, cookieOptions).status(204).end();
      },
    );
    return sessionRouter;
  }

  router.use(sessionRoutes(false));
  router.post('/password/change', requireSession, async (req, res) => {
    const email = String(res.locals.workspaceActor.email);
    if (!(await withinLimit(collections.limits, 'change:' + email, 6))) {
      res.sendStatus(429);
      return;
    }
    const { currentPassword, password, confirmation } = req.body ?? {};
    const user = await accounts.findOne({
      _id: email,
      revision: res.locals.accountRevision,
    });
    if (
      !user ||
      typeof currentPassword !== 'string' ||
      !isAcceptablePassword(currentPassword) ||
      !(await checkPassword(user.passwordHash, currentPassword))
    ) {
      res.status(403).json({ message: 'Check your current password.' });
      return;
    }
    if (
      typeof password !== 'string' ||
      !passwordPolicy(password) ||
      password !== confirmation ||
      password === currentPassword
    ) {
      res.status(422).json({
        message:
          'Use matching new passwords of at least 15 characters and at most 256 bytes.',
      });
      return;
    }
    const passwordHash = await hashPassword(password);
    const changed = await client.withSession((session) =>
      session.withTransaction(async () => {
        const result = await accounts.updateOne(
          { _id: email, revision: user.revision },
          { $set: { passwordHash }, $inc: { revision: 1 } },
          { session },
        );
        if (!result.modifiedCount) return false;
        await sessions.deleteMany({ email }, { session });
        await collections.workspaceAudit.insertOne(
          {
            actor: email,
            target: email,
            action: 'auth.password-change',
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
        return true;
      }),
    );
    if (!changed) {
      res.sendStatus(409);
      return;
    }
    recheckAccount(email);
    void securityNotice(
      accessOptions.mail,
      user.emailNormalized,
      'Password changed',
    );
    res.clearCookie(cookie, cookieOptions).status(204).end();
  });
  router.post('/profile', requireSession, async (req, res) => {
    const label = z
      .string()
      .trim()
      .max(100)
      .regex(/^[^@\p{Cc}\p{Cf}]*$/u);
    const input = z
      .strictObject({
        name: label.min(1),
        firstName: label.min(1),
        lastName: label.optional(),
        designation: z
          .string()
          .trim()
          .max(100)
          .regex(/^[^\p{Cc}\p{Cf}]*$/u)
          .optional(),
        mobile: z
          .string()
          .trim()
          .max(32)
          .transform((value) => value.replace(/[ ()-]/g, ''))
          .pipe(z.union([z.literal(''), z.string().regex(/^\+[1-9]\d{7,14}$/)]))
          .optional(),
        about: z.string().trim().max(300).optional(),
        photo: z.string().max(400000).optional(),
      })
      .safeParse(req.body);
    if (!input.success) {
      res
        .status(422)
        .json({ message: 'Check your profile details and try again.' });
      return;
    }
    const { name, photo, ...profile } = input.data;
    const changes: Pick<WorkspaceAccount, 'name' | 'profile' | 'profilePhoto'> =
      { name, profile };
    if (photo !== undefined) {
      try {
        changes.profilePhoto = await thumbnail(photo);
      } catch {
        res
          .status(422)
          .json({ message: 'Choose a valid JPEG, PNG or WebP photo.' });
        return;
      }
    }
    const id = res.locals.workspaceActor.accountId;
    const result = await accounts.updateOne(
      {
        _id: id,
        revision: res.locals.accountRevision,
        status: { $ne: 'suspended' },
      },
      { $set: changes },
    );
    if (!result.matchedCount) {
      res.status(409).json({
        message: 'Account changed. Check your session and try again.',
      });
      return;
    }
    await audit('profile.update', id, 'success', id);
    res.json({ name });
  });

  router.use(requireWorkspace);
  router.use((req, res, next) => {
    const actor = res.locals.workspaceActor;
    if (
      actor.role === 'editor' &&
      !/^\/(?:editing(?:\/|$)|records$|my-shoots$|team\/sessions\/revoke-all$)/i.test(
        req.path,
      )
    ) {
      res.status(403).json({ message: 'Assigned work only.' });
      return;
    }
    next();
  });
  router.use(
    workspaceRecords(
      collections,
      { ...accessOptions, studioOrigin },
      client,
      recheckAccount,
    ),
  );
  router.use((_req, res) => {
    res
      .status(404)
      .json({ message: 'This Studio endpoint is not implemented.' });
  });
  const portfolio = Router();
  portfolio.use(
    protectOrigin(origin, portfolioOnStudioOrigin ? studioOrigin : undefined),
    sessionRoutes(true),
  );
  function closeSessionStreams() {
    for (const group of sessionListeners.values()) {
      clearTimeout(group.heartbeat);
      for (const res of group.responses) res.end();
    }
  }
  return {
    router,
    portfolio,
    requireOwner,
    requireSession,
    requireWorkspace,
    closeSessionStreams,
  };
}
