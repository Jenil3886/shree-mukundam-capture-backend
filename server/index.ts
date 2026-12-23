import { studioEmail } from './invitation.js';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import express from 'express';
import { MongoClient } from 'mongodb';
import nodemailer from 'nodemailer';
import { createApp } from './app.js';
import { mountHostedFrontends } from './hostedFrontends.js';
import { errorDetails, serviceLog } from './serviceLog.js';
import { cloudinaryStorage } from './services/cloudinary.js';
import { isValidEmail, normalizeEmail } from './password.js';
import { localAccessMailbox } from './localAccessMailbox.js';

// Let fatal exceptions terminate the process so the supervisor can replace it.
process.on('uncaughtExceptionMonitor', (error, origin) => {
  serviceLog('error', 'process.fatal', { origin, ...errorDetails(error) });
});

const env = process.env;
const production = env.NODE_ENV === 'production';

function required(name: string, developmentFallback?: string) {
  const value = env[name]?.trim() || developmentFallback;
  if (!value) throw new Error(`${name} is required in production.`);
  return value;
}

function configuredOrigin(name: string, fallback?: string) {
  const value = required(name, fallback);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTP(S) origin.`);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${name} must contain only an HTTP(S) origin.`);
  }
  if (production && url.protocol !== 'https:') {
    throw new Error(`${name} must use HTTPS in production.`);
  }
  return url.origin;
}

const origin = configuredOrigin(
  'SITE_ORIGIN',
  production ? undefined : 'http://localhost:5175',
);
const studioOrigin = configuredOrigin(
  'STUDIO_ORIGIN',
  production ? undefined : 'http://localhost:5181',
);
if (env.STUDIO_APP_URL && configuredOrigin('STUDIO_APP_URL') !== studioOrigin)
  throw new Error('STUDIO_APP_URL must match STUDIO_ORIGIN.');
if (env.INITIAL_ADMIN_EMAIL && !env.STUDIO_APP_URL)
  throw new Error('Set STUDIO_APP_URL before owner initialization.');
// Development ignores hosted database credentials. The package stack can opt into a separate loopback database.
const packageMongoUri = production
  ? undefined
  : env.SHREE_PACKAGES_LOCAL_MONGO_URI || undefined;
const packageDatabase = production
  ? undefined
  : env.SHREE_PACKAGES_LOCAL_MONGO_DB || undefined;
if (
  (packageMongoUri || packageDatabase) &&
  (!/^mongodb:\/\/(?:localhost|127\.0\.0\.1):\d+\/(?:\?[^#]*)?$/.test(
    packageMongoUri ?? '',
  ) ||
    !/^shree_packages_(?:local|test)(?:_[a-z0-9]+)?$/.test(
      packageDatabase ?? '',
    ))
) {
  throw new Error(
    'Use a dedicated loopback MongoDB database for local packages.',
  );
}
const managedMongoPort = production
  ? undefined
  : env.SHREE_DEV_MONGO_PORT || undefined;
if (
  managedMongoPort !== undefined &&
  (!/^\d+$/.test(managedMongoPort) ||
    Number(managedMongoPort) < 1 ||
    Number(managedMongoPort) > 65535 ||
    packageMongoUri)
)
  throw new Error('Invalid managed local MongoDB port.');
const mongoUri = production
  ? required('MONGODB_URI')
  : (packageMongoUri ??
    'mongodb://127.0.0.1:' +
      (managedMongoPort ?? '27017') +
      '/?directConnection=true');
const databaseName = production
  ? required('MONGODB_DB')
  : (packageDatabase ??
    (managedMongoPort ? 'shree_local_development' : 'shree_mukundam'));
if (!/^mongodb(?:\+srv)?:\/\//i.test(mongoUri)) {
  throw new Error('MONGODB_URI must use mongodb:// or mongodb+srv://.');
}
const port = Number(env.PORT ?? 3001);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer from 1 to 65535.');
}
const host = env.HOST?.trim() || '0.0.0.0';
const trustProxy = Number(env.TRUST_PROXY_HOPS ?? (production ? 1 : 0));
if (!Number.isSafeInteger(trustProxy) || trustProxy < 0) {
  throw new Error('TRUST_PROXY_HOPS must be a non-negative integer.');
}
const sameSiteValue = env.SESSION_COOKIE_SAME_SITE?.toLowerCase() || 'lax';
if (sameSiteValue !== 'lax' && sameSiteValue !== 'none') {
  throw new Error('SESSION_COOKIE_SAME_SITE must be lax or none.');
}
const sameSite = sameSiteValue as 'lax' | 'none';
if (sameSite === 'none' && !production) {
  throw new Error('SESSION_COOKIE_SAME_SITE=none requires production HTTPS.');
}

let smtpUrl: URL | undefined;
try {
  smtpUrl = env.SMTP_URL ? new URL(env.SMTP_URL) : undefined;
} catch {
  throw new Error('SMTP_URL must be a valid smtp:// or smtps:// URL.');
}
if (smtpUrl && !['smtp:', 'smtps:'].includes(smtpUrl.protocol)) {
  throw new Error('SMTP_URL must use smtp:// or smtps://.');
}
const smtp =
  !packageDatabase && smtpUrl
    ? nodemailer.createTransport({
        host: smtpUrl.hostname,
        port: Number(
          smtpUrl.port || (smtpUrl.protocol === 'smtps:' ? 465 : 587),
        ),
        secure: smtpUrl.protocol === 'smtps:',
        requireTLS: production && smtpUrl.protocol === 'smtp:',
        auth: smtpUrl.username
          ? {
              user: decodeURIComponent(smtpUrl.username),
              pass: decodeURIComponent(smtpUrl.password),
            }
          : undefined,
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 20000,
      })
    : undefined;
const emailFrom = env.SMTP_FROM?.trim();
const adminEmails = new Set(
  (env.STUDIO_ADMIN_EMAILS ?? '')
    .split(',')
    .map(normalizeEmail)
    .filter(Boolean),
);
if ([...adminEmails].some((email) => !isValidEmail(email))) {
  throw new Error('STUDIO_ADMIN_EMAILS must contain valid email addresses.');
}
const storage =
  !packageDatabase &&
  env.CLOUDINARY_CLOUD_NAME &&
  env.CLOUDINARY_API_KEY &&
  env.CLOUDINARY_API_SECRET
    ? cloudinaryStorage({
        cloudName: env.CLOUDINARY_CLOUD_NAME,
        key: env.CLOUDINARY_API_KEY,
        secret: env.CLOUDINARY_API_SECRET,
      })
    : undefined;

const mailboxDirectory = env.SHREE_DEV_MAIL_DIR?.trim();
if (
  mailboxDirectory &&
  (production ||
    !managedMongoPort ||
    !['localhost', '127.0.0.1'].includes(new URL(studioOrigin).hostname))
)
  throw new Error(
    'Local access mail requires the managed development database and a loopback Studio origin.',
  );
const localMailbox = mailboxDirectory
  ? localAccessMailbox(mailboxDirectory)
  : undefined;
if (!storage) console.warn('Portfolio photo uploads require Cloudinary.');
if (!localMailbox && (!smtp || !emailFrom))
  console.warn('Studio setup and password recovery require SMTP.');

const hostedFrontendRoot = env.HOSTED_FRONTENDS_DIR?.trim();
const hostedFrontends = hostedFrontendRoot
  ? {
      studio: resolve(hostedFrontendRoot, 'studio'),
      portfolio: resolve(hostedFrontendRoot, 'portfolio'),
    }
  : undefined;

if (hostedFrontends && sameSite !== 'lax') {
  throw new Error('Hosted Studio requires SESSION_COOKIE_SAME_SITE=lax.');
}
const client = new MongoClient(mongoUri, {
  ...(!production && { directConnection: true }),
  serverSelectionTimeoutMS: 5_000,
  connectTimeoutMS: 5_000,
  maxPoolSize: 20,
  maxConnecting: 2,
  waitQueueTimeoutMS: 3_000,
});
const startup = new AbortController();
const started = performance.now();
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let warmingFrontend: ReturnType<typeof express> | undefined;
let phase = 'http.bind';
const server = createServer(
  {
    // Bound HTTP input without imposing an execution deadline on writes or SSE.
    headersTimeout: 125_000,
    requestTimeout: 130_000,
    keepAliveTimeout: 120_000,
    connectionsCheckingInterval: 5_000,
  },
  (req, res) => {
    if (app && !startup.signal.aborted) {
      app(req, res);
      return;
    }
    const live = req.url?.split('?')[0] === '/livez' && !startup.signal.aborted;
    if (
      warmingFrontend &&
      !startup.signal.aborted &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      !/^\/(?:api|healthz|readyz|livez|quotation)(?:[/?]|$)/i.test(
        req.url ?? '',
      )
    ) {
      warmingFrontend(req, res);
      return;
    }
    sendStatus(res, live);
  },
);

function sendStatus(res: ServerResponse, live: boolean) {
  res.writeHead(live ? 200 : 503, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Request-ID': randomUUID(),
    ...(!live && { 'Retry-After': '2' }),
  });
  res.end(JSON.stringify({ status: live ? 'ok' : 'unavailable' }));
}

async function shutdown(reason: string, exitCode = 0) {
  if (startup.signal.aborted) return;
  startup.abort();
  process.exitCode = exitCode;
  serviceLog('info', 'service.draining', { reason });
  app?.emit('shutdown');
  const deadline = setTimeout(() => server.closeAllConnections(), 20_000);
  deadline.unref();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  clearTimeout(deadline);
  await client.close();
  serviceLog('info', 'service.stopped', { reason, exitCode });
}

function stop(reason: string, exitCode?: number) {
  void shutdown(reason, exitCode).catch((error: unknown) => {
    serviceLog('error', 'service.shutdown.failure', errorDetails(error));
    process.exitCode = 1;
  });
}

process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));

server.on('error', (error) => {
  serviceLog('error', 'http.server.failure', errorDetails(error));
  stop('http-error', 1);
});

async function initialize() {
  try {
    phase = 'assets.check';
    if (hostedFrontends) {
      await Promise.all(
        Object.values(hostedFrontends).map((directory) =>
          access(resolve(directory, 'index.html')),
        ),
      );
    }

    if (hostedFrontends && !startup.signal.aborted) {
      warmingFrontend = express();
      warmingFrontend.disable('x-powered-by');
      warmingFrontend.use((_req, res, next) => {
        res.set('Referrer-Policy', 'no-referrer');
        next();
      });
      mountHostedFrontends(warmingFrontend, hostedFrontends);
      warmingFrontend.use((_req, res) => sendStatus(res, false));
    }

    phase = 'mongo.connect';
    const connecting = performance.now();
    for (let attempt = 1; ; attempt++) {
      startup.signal.throwIfAborted();
      try {
        await client.connect();
        break;
      } catch (error) {
        const details = errorDetails(error);
        if (details.errorType !== 'MongoServerSelectionError' || attempt >= 3)
          throw error;
        serviceLog('warn', 'mongo.connect.retry', { attempt, ...details });
        await delay(attempt * 1_000, undefined, { signal: startup.signal });
      }
    }
    serviceLog('info', 'mongo.connected', {
      durationMs: Math.round(performance.now() - connecting),
    });
    startup.signal.throwIfAborted();

    if (!production) {
      phase = 'mongo.replica-set';
      const hello = await client.db('admin').command({ hello: 1 });
      if (!hello.setName || !hello.isWritablePrimary)
        throw new Error('Studio requires a writable MongoDB replica set.');
    }

    phase = 'app.initialize';
    await localMailbox?.verify();
    app = await createApp({
      db: client.db(databaseName),
      workspaceAccess: {
        adminEmails,
        initialAdminEmail: env.INITIAL_ADMIN_EMAIL,
        mail:
          localMailbox ??
          (smtp && emailFrom
            ? {
                verify: () => smtp.verify(),
                async send(email, subject, text) {
                  const result = await smtp.sendMail({
                    from: emailFrom,
                    to: email,
                    subject,
                    text,
                    html: studioEmail(subject, text),
                  });
                  if (!result.accepted.length)
                    throw new Error('SMTP did not accept the recipient.');
                },
              }
            : undefined),
      },
      auth: {
        origin,
        studioOrigin,
        secure: production,
        sameSite,
      },
      storage,
      trustProxy,
      hostedFrontends,
    });
    if (startup.signal.aborted) {
      app.emit('shutdown');
      return;
    }
    serviceLog('info', 'service.ready', {
      durationMs: Math.round(performance.now() - started),
      rssMiB: Math.round(process.memoryUsage.rss() / 1024 ** 2),
    });
  } catch (error) {
    if (startup.signal.aborted) return;
    serviceLog('error', 'service.startup.failure', {
      phase,
      ...errorDetails(error),
      durationMs: Math.round(performance.now() - started),
    });
    stop('startup-error', 1);
  }
}

server.listen(port, host, () => {
  serviceLog('info', 'http.listening', {
    host,
    port,
    durationMs: Math.round(performance.now() - started),
  });
  void initialize();
});
