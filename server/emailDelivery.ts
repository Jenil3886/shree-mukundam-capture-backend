import nodemailer from 'nodemailer';
import { studioEmail } from './invitation.js';
import { isValidEmail } from './password.js';

export class EmailDeliveryError extends Error {
  constructor(
    public readonly code: string,
    public readonly responseCode?: number,
  ) {
    super('Email provider request failed.');
    this.name = 'EmailDeliveryError';
  }
}

export function emailDelivery(
  env: NodeJS.ProcessEnv,
  production: boolean,
  request: typeof fetch = fetch,
) {
  const provider = env.EMAIL_PROVIDER?.trim() || 'smtp';
  if (provider !== 'smtp' && provider !== 'brevo')
    throw new Error('EMAIL_PROVIDER must be smtp or brevo.');
  if (provider === 'brevo') {
    const key = env.BREVO_API_KEY?.trim();
    const from = env.EMAIL_FROM?.trim();
    if (!key || !from) return undefined;
    if (!isValidEmail(from))
      throw new Error('EMAIL_FROM must be a sender email address.');
    const name = env.EMAIL_FROM_NAME?.trim() || 'Shree Capture';
    async function call(path: string, body?: object) {
      const signal = AbortSignal.timeout(10_000);
      try {
        const response = await request('https://api.brevo.com/v3/' + path, {
          method: body ? 'POST' : 'GET',
          redirect: 'error',
          signal,
          headers: {
            'api-key': key!,
            Accept: 'application/json',
            ...(body && { 'Content-Type': 'application/json' }),
          },
          ...(body && { body: JSON.stringify(body) }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new EmailDeliveryError(
            response.status === 401 || response.status === 403
              ? 'EAUTH'
              : response.status === 429
                ? 'ERATELIMIT'
                : 'EPROVIDER',
            response.status,
          );
        }
        if (!body) {
          // Verification data is not needed. Never retain or log provider statistics.
          await response.body?.cancel();
          return;
        }
        const result = (await response.json()) as { messageId?: unknown };
        if (
          response.status !== 201 ||
          typeof result.messageId !== 'string' ||
          !result.messageId
        )
          throw new EmailDeliveryError('ERESPONSE');
      } catch (error) {
        if (error instanceof EmailDeliveryError) throw error;
        throw new EmailDeliveryError(
          signal.aborted ? 'ETIMEDOUT' : 'ECONNECTION',
        );
      }
    }
    return {
      provider,
      // Authenticated read-only request: this does not send a message or prove delivery.
      verify: () => call('smtp/statistics/aggregatedReport?days=1'),
      async send(email: string, subject: string, text: string) {
        await call('smtp/email', {
          sender: { email: from, name },
          to: [{ email }],
          subject,
          textContent: text,
          htmlContent: studioEmail(subject, text),
        });
      },
    };
  }
  let url: URL;
  if (!env.SMTP_URL?.trim()) return undefined;
  try {
    url = new URL(env.SMTP_URL);
    if (!['smtp:', 'smtps:'].includes(url.protocol)) throw new Error();
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new Error(
      'SMTP_URL must be a valid smtp:// or smtps:// URL with valid encoded credentials.',
    );
  }
  const from = env.SMTP_FROM?.trim();
  if (!from) return undefined;
  const options = {
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'smtps:' ? 465 : 587)),
    secure: url.protocol === 'smtps:',
    requireTLS: production && url.protocol === 'smtp:',
    auth: url.username
      ? {
          user: decodeURIComponent(url.username),
          pass: decodeURIComponent(url.password),
        }
      : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  };
  const transport = nodemailer.createTransport(options);
  return {
    provider,
    verify: () => transport.verify(),
    async send(email: string, subject: string, text: string) {
      const result = await transport.sendMail({
        from,
        to: email,
        subject,
        text,
        html: studioEmail(subject, text),
      });
      if (!result.accepted.length) throw new EmailDeliveryError('EENVELOPE');
    },
    verifyHealth:
      options.auth?.user && options.auth.pass
        ? async () => {
            const check = nodemailer.createTransport({
              ...options,
              forceAuth: true,
              requireTLS: !options.secure,
              socketTimeout: 10_000,
            });
            try {
              return await check.verify();
            } finally {
              check.close();
            }
          }
        : undefined,
  };
}
