import assert from 'node:assert/strict';
import test from 'node:test';
import { emailDelivery, EmailDeliveryError } from '../server/emailDelivery.js';
import { studioEmail } from '../server/invitation.js';

const env = {
  EMAIL_PROVIDER: 'brevo',
  BREVO_API_KEY: 'synthetic-secret',
  EMAIL_FROM: 'studio@example.test',
};

test('Brevo verification uses only transactional permissions and never sends mail or follows redirects', async () => {
  const mail = emailDelivery(env, true, (async (url, init) => {
    assert.equal(
      url,
      'https://api.brevo.com/v3/smtp/statistics/aggregatedReport?days=1',
    );
    assert.equal(init?.method, 'GET');
    assert.equal(init?.body, undefined);
    assert.equal(init?.redirect, 'error');
    assert.equal(
      (init?.headers as Record<string, string>)['api-key'],
      env.BREVO_API_KEY,
    );
    assert.ok(init?.signal);
    return new Response('{"private":"do not retain"}');
  }) as typeof fetch)!;
  assert.equal(mail.provider, 'brevo');
  assert.equal(await mail.verify(), undefined);
});

test('Brevo sends existing HTML and text templates with official Studio token links', async () => {
  let calls = 0;
  const mail = emailDelivery(env, true, (async (url, init) => {
    calls++;
    assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.sender.email, env.EMAIL_FROM);
    assert.deepEqual(body.to, [{ email: 'owner@example.test' }]);
    assert.equal(body.htmlContent, studioEmail(body.subject, body.textContent));
    assert.match(
      body.textContent,
      /https:\/\/studio-shreecapture.onrender.com\/studio\//,
    );
    return Response.json({ messageId: 'synthetic-message' }, { status: 201 });
  }) as typeof fetch)!;
  for (const path of ['set-password', 'reset-password', 'invitations/accept'])
    await mail.send(
      'owner@example.test',
      'Studio access',
      `Open:\nhttps://studio-shreecapture.onrender.com/studio/${path}#token=synthetic`,
    );
  await mail.send(
    'owner@example.test',
    'Password changed',
    'See https://studio-shreecapture.onrender.com/studio/login',
  );
  assert.equal(calls, 4);
});

for (const [status, code] of [
  [401, 'EAUTH'],
  [403, 'EAUTH'],
  [429, 'ERATELIMIT'],
  [503, 'EPROVIDER'],
] as const)
  test(`Brevo HTTP ${status} exposes only a safe code and status`, async () => {
    const mail = emailDelivery(
      env,
      true,
      (async () =>
        new Response('synthetic-secret and recipient data', {
          status,
        })) as typeof fetch,
    )!;
    await assert.rejects(mail.verify(), (error: unknown) => {
      assert.ok(error instanceof EmailDeliveryError);
      assert.equal(error.code, code);
      assert.equal(error.responseCode, status);
      assert.ok(!JSON.stringify(error).includes('synthetic-secret'));
      return true;
    });
  });

test('Brevo rejects malformed acceptance and network errors without retrying sends', async () => {
  for (const respond of [
    () => Response.json({}),
    () => {
      throw new Error('secret URL');
    },
  ]) {
    let calls = 0;
    const mail = emailDelivery(env, true, (async () => {
      calls++;
      return respond();
    }) as typeof fetch)!;
    await assert.rejects(
      mail.send('owner@example.test', 'subject', 'text'),
      EmailDeliveryError,
    );
    assert.equal(calls, 1);
  }
});

test('Brevo aborts stalled requests within the deadline', async () => {
  const mail = emailDelivery(
    env,
    true,
    ((_url, init) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener(
          'abort',
          () => reject(init!.signal!.reason),
          { once: true },
        );
      })) as typeof fetch,
  )!;
  // Keep this synthetic request alive while AbortSignal's unref'ed deadline runs.
  const alive = setInterval(() => {}, 1000);
  try {
    await assert.rejects(
      mail.verify(),
      (error: unknown) =>
        error instanceof EmailDeliveryError && error.code === 'ETIMEDOUT',
    );
  } finally {
    clearInterval(alive);
  }
});

test('provider selection fails closed and retains SMTP as the development default', () => {
  assert.equal(emailDelivery({}, false), undefined);
  assert.equal(emailDelivery({ ...env, BREVO_API_KEY: '' }, true), undefined);
  assert.equal(emailDelivery({ ...env, EMAIL_FROM: '' }, true), undefined);
  assert.throws(() => emailDelivery({ ...env, EMAIL_FROM: 'invalid' }, true));
  assert.throws(() => emailDelivery({ EMAIL_PROVIDER: 'unknown' }, true));
  assert.throws(() =>
    emailDelivery(
      { SMTP_URL: 'https://invalid', SMTP_FROM: 'a@example.test' },
      false,
    ),
  );
  assert.equal(
    emailDelivery(
      {
        SMTP_URL: 'smtp://test:password@127.0.0.1:2525',
        SMTP_FROM: 'a@example.test',
      },
      false,
    )?.provider,
    'smtp',
  );
  // Selecting Brevo must ignore stale SMTP configuration, rather than fall back.
  assert.equal(
    emailDelivery({ ...env, SMTP_URL: 'invalid' }, true)?.provider,
    'brevo',
  );
});
