import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MongoClient } from 'mongodb';
import nodemailer from 'nodemailer';
import { createApp } from './app.js';
import { cloudinaryStorage } from './services/cloudinary.js';
import { isValidEmail, normalizeEmail } from './password.js';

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
// Development must never inherit hosted database credentials from .env or the shell.
const mongoUri = production
  ? required('MONGODB_URI')
  : 'mongodb://127.0.0.1:27017/?directConnection=true';
const databaseName = production ? required('MONGODB_DB') : 'shree_mukundam';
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
const smtp = smtpUrl
  ? nodemailer.createTransport({
      host: smtpUrl.hostname,
      port: Number(smtpUrl.port || (smtpUrl.protocol === 'smtps:' ? 465 : 587)),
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
  env.CLOUDINARY_CLOUD_NAME &&
  env.CLOUDINARY_API_KEY &&
  env.CLOUDINARY_API_SECRET
    ? cloudinaryStorage({
        cloudName: env.CLOUDINARY_CLOUD_NAME,
        key: env.CLOUDINARY_API_KEY,
        secret: env.CLOUDINARY_API_SECRET,
      })
    : undefined;

if (!storage) console.warn('Portfolio photo uploads require Cloudinary.');
if (!smtp || !emailFrom)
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
  serverSelectionTimeoutMS: 5000,
  connectTimeoutMS: 5000,
});
let server:
  ReturnType<Awaited<ReturnType<typeof createApp>>['listen']> | undefined;
let shuttingDown = false;

try {
  if (hostedFrontends) {
    await Promise.all(
      Object.values(hostedFrontends).map((directory) =>
        access(resolve(directory, 'index.html')),
      ),
    );
  }
  await client.connect();
  const app = await createApp({
    db: client.db(databaseName),
    workspaceAccess: {
      adminEmails,
      mail:
        smtp && emailFrom
          ? {
              verify: () => smtp.verify(),
              async send(email, subject, text) {
                const result = await smtp.sendMail({
                  from: emailFrom,
                  to: email,
                  subject,
                  text,
                });
                if (!result.accepted.length)
                  throw new Error('SMTP did not accept the recipient.');
              },
            }
          : undefined,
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

  server = app.listen(port, host, () => {
    console.log(`Studio server listening on ${host}:${port}`);
  });
  server.once('close', () => app.emit('shutdown'));
  server.on('error', (error: NodeJS.ErrnoException) => {
    console.error(
      `HTTP server failed to listen (${error.code ?? 'unknown error'}). Verify PORT and HOST.`,
    );
    process.exitCode = 1;
    void client.close();
  });
} catch (error) {
  const reason = error instanceof Error ? error.name : 'UnknownError';
  console.error(
    `Backend startup failed (${reason}). Check required environment variables, MongoDB availability and database permissions.`,
  );
  await client.close().catch(() => undefined);
  process.exitCode = 1;
}

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; closing HTTP and MongoDB connections.`);
  if (!server) {
    await client.close();
    return;
  }
  const closing = server;
  const deadline = setTimeout(() => closing.closeAllConnections(), 5_000);
  deadline.unref();
  await new Promise<void>((resolve) => {
    closing.close((error) => {
      if (error) {
        console.error('HTTP server did not close cleanly.');
        process.exitCode = 1;
      }
      resolve();
    });
  });
  clearTimeout(deadline);
  await client.close();
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
