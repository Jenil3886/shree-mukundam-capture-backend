import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request, type RequestHandler } from 'express';
import { withinLimit } from './authRateLimit.js';
import type { StudioCollections } from './database.js';

const minute = 60_000;
const sessionMs = 8 * 60 * minute;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const issueToken = () => randomBytes(32).toString('base64url');
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value);

export interface AuthOptions {
  origin: string;
  studioOrigin?: string;
  secure: boolean;
  sameSite: 'lax' | 'none';
  emailConfigured: boolean;
  approvedEmails: ReadonlySet<string>;
  sendLoginLink(email: string, link: string): Promise<void>;
}

export function studioAuth(
  collections: StudioCollections,
  options: AuthOptions,
) {
  const router = Router();
  const cookie = options.secure ? '__Host-studio' : 'studio';
  const cookieOptions = {
    httpOnly: true,
    secure: options.secure,
    sameSite: options.sameSite,
    path: '/',
  } as const;

  function sessionKey(req: Request) {
    const token: unknown = req.cookies[cookie];
    return validToken(token) ? hash(token) : undefined;
  }

  async function adminEmail(req: Request) {
    const key = sessionKey(req);
    if (!key) return undefined;
    const session = await collections.sessions.findOne({
      _id: key,
      expiresAt: { $gt: new Date() },
    });
    return session && options.approvedEmails.has(session.email)
      ? session.email
      : undefined;
  }

  async function emailLink(email: string, destination: string) {
    const token = issueToken();
    const key = hash(token);
    await collections.links.insertOne({
      _id: key,
      email,
      expiresAt: new Date(Date.now() + 15 * minute),
    });
    try {
      await options.sendLoginLink(
        email,
        `${destination}/studio/login#token=${token}`,
      );
    } catch {
      await collections.links.deleteOne({ _id: key });
      throw new Error('Login email delivery failed');
    }
  }

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/login', async (req, res) => {
    if (!options.emailConfigured) {
      res.status(503).json({
        message:
          'Email sign-in is unavailable because SMTP is not configured. Use Studio owner email and password sign-in.',
      });
      return;
    }
    const email =
      typeof req.body?.email === 'string'
        ? req.body.email.trim().toLowerCase()
        : '';
    const ip = req.ip ?? 'unknown';
    let emailDeliveryFailed = false;
    if (
      (await withinLimit(collections.limits, `login-ip:${ip}`, 10)) &&
      email.length <= 254 &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      const canSend = await withinLimit(
        collections.limits,
        `login-email:${email}`,
        3,
      );
      if (canSend && options.approvedEmails.has(email)) {
        const origin = req.get('Origin');
        const destination =
          options.studioOrigin && origin === options.studioOrigin
            ? options.studioOrigin
            : options.origin;
        try {
          await emailLink(email, destination);
        } catch {
          console.error('Studio sign-in email could not be delivered.');
          emailDeliveryFailed = true;
        }
      }
    }
    if (emailDeliveryFailed) {
      res.status(503).json({
        message:
          'Email delivery is temporarily unavailable. Please try again later.',
      });
      return;
    }
    res.status(202).json({
      message:
        'If this address is approved, a sign-in link will arrive shortly.',
    });
  });

  router.post('/verify', async (req, res) => {
    if (
      !(await withinLimit(
        collections.limits,
        `verify-ip:${req.ip ?? 'unknown'}`,
        30,
      ))
    ) {
      res
        .status(429)
        .json({ message: 'Too many attempts. Please try again later.' });
      return;
    }
    const token: unknown = req.body?.token;
    const link = validToken(token)
      ? await collections.links.findOneAndDelete({
          _id: hash(token),
          expiresAt: { $gt: new Date() },
        })
      : null;
    if (!link || !options.approvedEmails.has(link.email)) {
      res.status(401).json({
        message: 'This link is invalid or has expired. Request a new link.',
      });
      return;
    }

    const previous = sessionKey(req);
    if (previous) await collections.sessions.deleteOne({ _id: previous });
    const session = issueToken();
    const now = new Date();
    await collections.admins.updateOne(
      { _id: link.email },
      { $set: { lastSignIn: now } },
      { upsert: true },
    );
    await collections.sessions.insertOne({
      _id: hash(session),
      email: link.email,
      expiresAt: new Date(now.getTime() + sessionMs),
    });
    res
      .cookie(cookie, session, { ...cookieOptions, maxAge: sessionMs })
      .json({ authenticated: true });
  });

  router.get('/session', async (req, res) => {
    res.json({ authenticated: !!(await adminEmail(req)) });
  });
  router.post('/logout', async (req, res) => {
    const key = sessionKey(req);
    if (key) await collections.sessions.deleteOne({ _id: key });
    res.clearCookie(cookie, cookieOptions).status(204).end();
  });

  const requireAdmin: RequestHandler = async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!(await adminEmail(req))) {
      res.status(401).json({ message: 'Sign in to edit photos.' });
      return;
    }
    next();
  };

  return { router, requireAdmin };
}
