import { studioBrand } from './workspaceModel.js';
import { MongoClient } from 'mongodb';
import nodemailer from 'nodemailer';
import { createApp } from './app.js';
import { cloudinaryStorage } from './services/cloudinary.js';

const env = process.env;
const production = env.NODE_ENV === 'production';
const origin = new URL(env.SITE_ORIGIN ?? 'http://localhost:5175').origin;
const studioUrl =
  env.STUDIO_ORIGIN || (production ? undefined : 'http://localhost:5181');
const studioOrigin = studioUrl ? new URL(studioUrl).origin : undefined;
if (
  production &&
  [origin, studioOrigin].some((value) => value && !value.startsWith('https://'))
)
  throw new Error(
    'SITE_ORIGIN and STUDIO_ORIGIN must use HTTPS in production.',
  );

const approvedEmails = new Set(
  (env.STUDIO_ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean),
);
const smtpUrl = env.SMTP_URL ? new URL(env.SMTP_URL) : undefined;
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
const emailFrom = env.SMTP_FROM;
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

if (!storage || !smtp || !emailFrom || !approvedEmails.size) {
  console.warn(
    'Portfolio photo editing uses Cloudinary, SMTP and approved portfolio admin emails. Studio Owner password sign-in works separately.',
  );
}

const client = new MongoClient(env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017', {
  serverSelectionTimeoutMS: 5000,
});
await client.connect();
const app = await createApp({
  db: client.db(env.MONGODB_DB ?? 'shree_mukundam'),
  auth: {
    origin,
    studioOrigin,
    secure: production,
    approvedEmails,
    async sendLoginLink(email, link) {
      if (!smtp || !emailFrom) throw new Error('SMTP is not configured');
      await smtp.sendMail({
        from: emailFrom,
        to: email,
        subject: 'Sign in to ' + studioBrand.name,
        text: `Open this link to sign in to the studio:\n\n${link}\n\nThis link expires in 15 minutes and can be used once.`,
      });
    },
  },
  storage,
  trustProxy: Number(env.TRUST_PROXY_HOPS ?? 0),
});

const port = Number(env.PORT ?? 3001);
const host = env.HOST ?? '127.0.0.1';
const server = app.listen(port, host, () =>
  console.log(`Studio server listening on ${host}:${port}`),
);
function shutdown() {
  server.close(() => {
    void client.close();
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
