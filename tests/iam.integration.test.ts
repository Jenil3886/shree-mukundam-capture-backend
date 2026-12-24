import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/password.js';

const mongoUri = process.env.IAM_TEST_MONGODB_URI;
const it = mongoUri ? test : test.skip;
const siteOrigin = 'http://localhost:5175';
const studioOrigin = 'http://localhost:5181';

type SentMail = { email: string; subject: string; text: string };

async function waitFor<T>(get: () => T | undefined): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const value = get();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Test email did not arrive.');
}

function tokenFrom(text: string) {
  const match = text.match(/#token=([A-Za-z0-9_-]{43})/);
  assert.ok(match, 'email should contain a one-time token');
  return match[1];
}

it('sets up an Owner, accepts a role invitation once, and enforces role boundaries', async () => {
  const client = new MongoClient(mongoUri!, { serverSelectionTimeoutMS: 4000 });
  const dbName = `iam_test_${randomUUID().replaceAll('-', '')}`;
  const sent: SentMail[] = [];
  const approved = 'gajerajenil08@gmail.com';
  const adminEmails = new Set([approved]);
  let verifyCalls = 0;
  let sendCalls = 0;
  let rejectSend = false;
  let acceptSend: Promise<void> | undefined;
  let server: Server | undefined;
  try {
    await client.connect();
    const db = client.db(dbName);
    const makeApp = () =>
      createApp({
        db,
        auth: {
          origin: siteOrigin,
          studioOrigin,
          secure: false,
          sameSite: 'lax',
        },
        workspaceAccess: {
          adminEmails,
          mail: {
            verify: async () => {
              verifyCalls += 1;
            },
            send: async (email, subject, text) => {
              sendCalls += 1;
              if (rejectSend) throw new Error('Simulated transport rejection');
              await acceptSend;
              sent.push({ email, subject, text });
            },
          },
        },
      });
    async function start() {
      server = (await makeApp()).listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      return `http://127.0.0.1:${address.port}/api`;
    }
    let base = await start();
    const call = async (
      path: string,
      body?: object,
      cookie?: string,
      origin = studioOrigin,
      method = 'POST',
    ) => {
      const response = await fetch(base + path, {
        method,
        headers: {
          Origin: origin,
          ...(body && { 'Content-Type': 'application/json' }),
          ...(cookie && { Cookie: cookie }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
      return response;
    };

    const status = () =>
      call(
        '/workspace/access/bootstrap-status',
        undefined,
        undefined,
        studioOrigin,
        'GET',
      );
    const requestSetup = (email: string) =>
      call('/workspace/access/setup/request', { email });
    const users = db.collection('users');
    const setupLinks = db.collection<{
      _id: string;
      purpose: string;
      email: string;
      expiresAt: Date;
    }>('workspaceAccessLinks');
    assert.deepEqual(await (await status()).json(), { setupRequired: true });
    for (const email of [
      'unapproved@example.test',
      'gajerrajenil08@gmail.com',
      'gajerajenil08+alias@gmail.com',
    ]) {
      const denied = await requestSetup(email);
      assert.equal(denied.status, 403);
      assert.deepEqual(await denied.json(), {
        message: 'This email is not authorised for Studio setup.',
      });
    }
    assert.equal(await setupLinks.countDocuments(), 0);
    assert.equal(await users.countDocuments(), 0);
    assert.equal(verifyCalls, 0);
    assert.equal(sendCalls, 0);

    rejectSend = true;
    const failed = await requestSetup(approved);
    assert.equal(failed.status, 503);
    assert.equal(verifyCalls, 1);
    assert.equal(sendCalls, 1);
    assert.equal(await setupLinks.countDocuments(), 0);
    assert.equal(await users.countDocuments(), 0);
    assert.equal(sent.length, 0);
    rejectSend = false;

    const expired = randomBytes(32).toString('base64url');
    await setupLinks.insertOne({
      _id: createHash('sha256').update(expired).digest('hex'),
      purpose: 'bootstrap',
      email: approved,
      expiresAt: new Date(Date.now() - 1000),
    });
    const complete = (token: string) =>
      call('/workspace/access/setup/complete', {
        token,
        password: 'Owner-password-184!',
        confirmation: 'Owner-password-184!',
      });
    assert.equal((await complete(expired)).status, 410);
    let acceptTransport!: () => void;
    acceptSend = new Promise<void>((resolve) => {
      acceptTransport = resolve;
    });
    let responseReceived = false;
    const pending = requestSetup(' GAJERAJENIL08@gmail.com ').then(
      (response) => {
        responseReceived = true;
        return response;
      },
    );
    try {
      await waitFor(() => (sendCalls === 2 ? true : undefined));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        responseReceived,
        false,
        'setup must wait for SMTP acceptance',
      );
    } finally {
      acceptTransport();
    }
    const accepted = await pending;
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { accepted: true });
    assert.equal(sent.length, 1);
    assert.equal((await requestSetup(approved)).status, 200);
    assert.equal((await requestSetup(approved)).status, 429);
    assert.equal(verifyCalls, 3);
    assert.equal(sendCalls, 3);
    assert.ok(sent.every(({ email }) => email === approved));
    const [token, competing] = sent.map(({ text }) => tokenFrom(text));
    adminEmails.delete(approved);
    assert.equal((await complete(token)).status, 410);
    assert.equal(await users.countDocuments(), 0);
    adminEmails.add(approved);
    assert.equal(
      (await call('/workspace/access/setup/verify', { token })).status,
      204,
    );
    const results = await Promise.all([complete(token), complete(competing)]);
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 410]);
    const setupResponse = results.find(({ status }) => status === 200)!;
    assert.equal(await users.countDocuments(), 1);
    assert.equal(await users.countDocuments({ role: 'owner' }), 1);
    assert.equal(await setupLinks.countDocuments({ purpose: 'bootstrap' }), 0);
    assert.equal((await complete(token)).status, 410);
    assert.equal((await complete(competing)).status, 410);
    assert.deepEqual(await (await status()).json(), { setupRequired: false });
    assert.equal((await requestSetup(approved)).status, 409);
    assert.equal(verifyCalls, 3);
    assert.equal(sendCalls, 3);
    assert.equal(sent.length, 2);
    const stopped = once(server!, 'close');
    server!.close();
    await stopped;
    base = await start();
    assert.deepEqual(await (await status()).json(), { setupRequired: false });
    let ownerCookie = setupResponse.headers.get('set-cookie')?.split(';')[0];
    assert.ok(ownerCookie);
    const ownerSession = await call(
      '/workspace/session',
      undefined,
      ownerCookie,
      studioOrigin,
      'GET',
    );
    assert.equal(ownerSession.status, 200);
    assert.equal((await ownerSession.json()).role, 'owner');
    const ownerLogin = await call('/workspace/login', {
      email: 'gajerajenil08@gmail.com',
      password: 'Owner-password-184!',
    });
    assert.equal(ownerLogin.status, 200);
    ownerCookie = ownerLogin.headers.get('set-cookie')?.split(';')[0];
    assert.ok(ownerCookie);

    assert.equal(
      (
        await call(
          '/workspace/team/invitations',
          {
            email: 'ops.manager@example.test',
            name: 'Operations Manager',
            role: 'manager',
            currentPassword: 'Owner-password-184!',
          },
          ownerCookie,
        )
      ).status,
      201,
    );
    const inviteMail = await waitFor(() =>
      sent.find((item) => item.email === 'ops.manager@example.test'),
    );
    const inviteToken = tokenFrom(inviteMail.text);
    const inviteCheck = await call('/workspace/access/invite/verify', {
      token: inviteToken,
    });
    assert.equal(inviteCheck.status, 200);
    assert.equal((await inviteCheck.json()).role, 'manager');
    const invited = await call(
      '/workspace/access/invite/accept',
      {
        token: inviteToken,
        password: 'Manager-password-184!',
        confirmation: 'Manager-password-184!',
      },
      ownerCookie,
    );
    assert.equal(invited.status, 201);
    assert.equal(invited.headers.get('set-cookie'), null);
    const signIn = await call(
      '/workspace/login',
      { email: 'ops.manager@example.test', password: 'Manager-password-184!' },
      ownerCookie,
    );
    const invitedCookie = signIn.headers.get('set-cookie')?.split(';')[0];
    assert.ok(invitedCookie);
    const invitedIdentity = await signIn.json();
    assert.equal(invitedIdentity.email, 'ops.manager@example.test');
    assert.equal(invitedIdentity.role, 'manager');
    assert.equal(
      (
        await call(
          '/workspace/team/members',
          undefined,
          invitedCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          ownerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      401,
    );
    const otherDevice = await call('/workspace/login', {
      email: approved,
      password: 'Owner-password-184!',
    });
    assert.equal(otherDevice.status, 200);
    ownerCookie = otherDevice.headers.get('set-cookie')?.split(';')[0];
    assert.ok(ownerCookie);
    const switchingOwner = await call(
      '/studio/login',
      {
        email: approved,
        password: 'Owner-password-184!',
      },
      invitedCookie,
      siteOrigin,
    );
    assert.equal(switchingOwner.status, 200);
    const switchCookie = switchingOwner.headers
      .get('set-cookie')
      ?.split(';')[0];
    assert.ok(switchCookie);
    const listed = await call(
      '/workspace/team/sessions',
      undefined,
      switchCookie,
      studioOrigin,
      'GET',
    );
    assert.equal(
      (await listed.json()).filter(
        (entry: { current: boolean }) => entry.current,
      ).length,
      1,
    );
    const switchAccount = () =>
      call(
        '/workspace/login',
        {
          email: 'ops.manager@example.test',
          password: 'Manager-password-184!',
        },
        switchCookie + '; studio=' + randomBytes(32).toString('base64url'),
      );
    const switchAttempts = await Promise.all([
      switchAccount(),
      switchAccount(),
    ]);
    assert.deepEqual(
      switchAttempts.map(({ status }) => status).sort(),
      [200, 409],
    );
    const switched = switchAttempts.find(({ status }) => status === 200)!;
    const staleLogout = await call('/workspace/logout', {}, switchCookie);
    assert.equal(staleLogout.status, 409);
    assert.equal(staleLogout.headers.has('set-cookie'), false);
    assert.match(
      switched.headers.getSetCookie().join('\n'),
      /studio=; Path=\//,
    );
    const switchedCookie = switched.headers
      .getSetCookie()
      .find((value) => value.startsWith('workspace='))
      ?.split(';')[0];
    assert.ok(switchedCookie);
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          switchCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await call(
          '/workspace/team/members',
          undefined,
          switchedCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          '/studio/session',
          undefined,
          switchedCookie,
          siteOrigin,
          'GET',
        )
      ).status,
      403,
    );
    assert.equal(
      (await call('/studio/logout', {}, switchedCookie, siteOrigin)).status,
      204,
    );
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          switchedCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          ownerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await call('/workspace/access/invite/accept', {
          token: inviteToken,
          password: 'Manager-password-184!',
          confirmation: 'Manager-password-184!',
        })
      ).status,
      410,
      'accepted tokens cannot be reused',
    );

    const managerLogin = await call('/workspace/login', {
      email: 'ops.manager@example.test',
      password: 'Manager-password-184!',
    });
    assert.equal(managerLogin.status, 200);
    const managerCookie = managerLogin.headers.get('set-cookie')?.split(';')[0];
    assert.ok(managerCookie);
    assert.equal(
      (
        await call(
          '/workspace/audit?page=1',
          undefined,
          managerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      403,
    );

    assert.equal(
      (
        await call(
          '/workspace/records',
          undefined,
          managerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await call(
          '/workspace/team/members',
          undefined,
          managerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      403,
    );
    const { blankWorkspace } = await import('../server/workspaceCommands.js');
    assert.equal(
      (
        await call(
          '/photos/not-a-placement',
          undefined,
          managerCookie,
          siteOrigin,
          'PUT',
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          '/photos/not-a-placement',
          undefined,
          ownerCookie,
          siteOrigin,
          'PUT',
        )
      ).status,
      404,
    );
    const forbiddenSave = await call(
      '/workspace/commands',
      {
        requestId: randomUUID(),
        revision: 0,
        command: { type: 'settings.save', settings: blankWorkspace().settings },
      },
      managerCookie,
    );
    assert.equal(forbiddenSave.status, 403);

    assert.equal(
      (
        await call(
          '/workspace/team/members/ops.manager%40example.test/status',
          { status: 'suspended', currentPassword: 'Owner-password-184!' },
          ownerCookie,
          studioOrigin,
          'PATCH',
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await call(
          '/workspace/records',
          undefined,
          managerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      401,
      'suspension must revoke existing sessions',
    );
    assert.equal(
      (
        await call('/workspace/login', {
          email: 'ops.manager@example.test',
          password: 'Manager-password-184!',
        })
      ).status,
      401,
      'suspended accounts cannot start new sessions',
    );
    assert.equal(
      (
        await call(
          '/workspace/team/members/ops.manager%40example.test/status',
          { status: 'active', currentPassword: 'Owner-password-184!' },
          ownerCookie,
          studioOrigin,
          'PATCH',
        )
      ).status,
      204,
    );
    const reactivatedManager = await call('/workspace/login', {
      email: 'ops.manager@example.test',
      password: 'Manager-password-184!',
    });
    assert.equal(reactivatedManager.status, 200);
    await client
      .db(dbName)
      .collection('workspaceSessions')
      .updateMany(
        { email: 'ops.manager@example.test' },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      );
    const expiredManagerCookie = reactivatedManager.headers
      .get('set-cookie')
      ?.split(';')[0];
    assert.ok(expiredManagerCookie);
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          expiredManagerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      401,
    );

    const expiredToken = randomBytes(32).toString('base64url');
    const expiredInvitationId = randomUUID();
    await client
      .db(dbName)
      .collection('workspaceInvitations')
      .insertOne({
        _id: expiredInvitationId,
        tokenHash: createHash('sha256').update(expiredToken).digest('hex'),
        email: 'expired.member@example.test',
        name: 'Expired Member',
        role: 'manager',
        invitedBy: 'gajerajenil08@gmail.com',
        createdAt: new Date(Date.now() - 10 * 86400000),
        expiresAt: new Date(Date.now() - 1000),
        status: 'pending',
      });
    assert.equal(
      (await call('/workspace/access/invite/verify', { token: expiredToken }))
        .status,
      410,
    );

    assert.equal(
      (
        await call('/workspace/access/reset/request', {
          email: 'gajerajenil08@gmail.com',
        })
      ).status,
      202,
    );
    const resetMail = await waitFor(() =>
      sent.find((item) => item.subject.includes('Reset')),
    );
    const resetToken = tokenFrom(resetMail.text);
    assert.equal(
      (await call('/workspace/access/reset/verify', { token: resetToken }))
        .status,
      204,
    );
    const resetResponse = await call('/workspace/access/reset/complete', {
      token: resetToken,
      password: 'Owner-password-285!',
      confirmation: 'Owner-password-285!',
    });
    assert.equal(resetResponse.status, 200);
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          ownerCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      401,
      'password reset must invalidate prior sessions',
    );
    assert.equal(
      (
        await call('/workspace/login', {
          email: 'gajerajenil08@gmail.com',
          password: 'Owner-password-184!',
        })
      ).status,
      401,
    );
    const resetLogin = await call('/workspace/login', {
      email: 'gajerajenil08@gmail.com',
      password: 'Owner-password-285!',
    });
    assert.equal(resetLogin.status, 200);
    ownerCookie = resetLogin.headers.get('set-cookie')?.split(';')[0];
    assert.ok(ownerCookie);

    const portfolioInviteResponse = await call(
      '/workspace/team/invitations',
      {
        email: 'portfolio.editor@example.test',
        name: 'Portfolio Editor',
        role: 'portfolio-editor',
        currentPassword: 'Owner-password-285!',
      },
      ownerCookie,
    );
    assert.equal(portfolioInviteResponse.status, 201);
    const portfolioMail = await waitFor(() =>
      sent.find((item) => item.email === 'portfolio.editor@example.test'),
    );
    const portfolioToken = tokenFrom(portfolioMail.text);
    assert.equal(
      (
        await call('/workspace/access/invite/accept', {
          token: portfolioToken,
          password: 'Portfolio-password-184!',
          confirmation: 'Portfolio-password-184!',
        })
      ).status,
      201,
    );
    const portfolioLogin = await call(
      '/studio/login',
      {
        email: 'portfolio.editor@example.test',
        password: 'Portfolio-password-184!',
      },
      undefined,
      siteOrigin,
    );
    assert.equal(portfolioLogin.status, 200);
    const portfolioCookie = portfolioLogin.headers
      .get('set-cookie')
      ?.split(';')[0];
    assert.ok(portfolioCookie);
    const portfolioSession = await call(
      '/studio/session',
      undefined,
      portfolioCookie,
      siteOrigin,
      'GET',
    );
    assert.equal((await portfolioSession.json()).role, 'portfolio-editor');
    assert.equal(
      (
        await call(
          '/workspace/session',
          undefined,
          portfolioCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await call(
          '/workspace/documents/private',
          undefined,
          portfolioCookie,
          studioOrigin,
          'GET',
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          '/studio/sessions/revoke-all',
          { currentPassword: 'Portfolio-password-184!' },
          portfolioCookie,
          siteOrigin,
        )
      ).status,
      204,
    );
    assert.equal(
      (
        await call(
          '/studio/session',
          undefined,
          portfolioCookie,
          siteOrigin,
          'GET',
        )
      ).status,
      401,
    );

    assert.equal(
      (
        await call(
          '/workspace/login',
          {
            email: 'ops.manager@example.test',
            password: 'Manager-password-184!',
          },
          undefined,
          'https://untrusted.example',
        )
      ).status,
      403,
      'unconfigured browser origins must be rejected',
    );

    const readLog = (query: string) =>
      call(
        '/workspace/audit?' + query,
        undefined,
        ownerCookie,
        studioOrigin,
        'GET',
      );
    assert.equal((await readLog('page=0&size=500')).status, 400);
    const auditResponse = await call(
      '/workspace/audit',
      undefined,
      ownerCookie,
      studioOrigin,
      'GET',
    );
    const audit = (await auditResponse.json()) as { action: string }[];
    assert.ok(audit.some((event) => event.action === 'auth.owner-setup'));
    assert.ok(audit.some((event) => event.action === 'auth.password-reset'));
    assert.ok(audit.some((event) => event.action === 'invitation.accept'));
    assert.ok(audit.some((event) => event.action === 'member.suspend'));

    const history = db.collection('workspaceAudit');
    await history.insertMany(
      Array.from({ length: 31 }, (_, i) => ({
        actor: 'test' + i + '@example.test',
        result: i % 2 ? 'success' : 'failure',
        action: 'auth.login',
        timestamp: new Date('2020-05-15T00:00:00Z'),
        secret: randomUUID(),
      })),
    );
    await history.insertOne({
      category: 'business',
      action: 'billing.collect',
      result: 'success',
      timestamp: new Date('2020-05-15T00:00:00Z'),
    });
    const range = 'from=2020-05-15T00:00:00Z&until=2020-05-16T00:00:00Z';
    const log = await (await readLog(range + '&page=2&size=10')).json();
    assert.deepEqual(
      [log.total, log.success, log.failure, log.items.length],
      [31, 15, 16, 10],
    );
    assert.equal(log.items[0].actor, 'test20@example.test');
    assert.equal(log.items[0].label, 'Failed login attempt');
    assert.ok(!('secret' in log.items[0]));
    assert.equal(
      (
        await (
          await readLog(
            range + '&q=failed%20login&status=failure&action=auth.login',
          )
        ).json()
      ).total,
      16,
    );
    assert.equal((await (await readLog(range + '&q=.*')).json()).total, 0);
    assert.equal(
      (await (await readLog(range + '&q=test1%40')).json()).total,
      1,
    );
    const used = await client
      .db(dbName)
      .collection('workspaceInvitations')
      .findOne({ email: 'ops.manager@example.test' });
    assert.equal(used?.status, 'accepted');
    assert.equal(typeof used?.tokenHash, 'string');
    assert.notEqual(used?.tokenHash, inviteToken);
  } finally {
    if (server?.listening)
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
    await client
      .db(dbName)
      .dropDatabase()
      .catch(() => undefined);
    await client.close();
  }
});

it('migrates a legacy password account and preserves its ID and credentials on restart', async () => {
  const client = new MongoClient(mongoUri!, { serverSelectionTimeoutMS: 4000 });
  const db = client.db(`iam_migration_${randomUUID().replaceAll('-', '')}`);
  const account = {
    _id: 'Existing.Owner@example.test',
    role: 'owner',
    revision: 4,
    createdAt: new Date(),
    passwordHash: await hashPassword('Existing-password-123'),
  };
  const options = {
    db,
    auth: {
      origin: siteOrigin,
      studioOrigin,
      secure: false,
      sameSite: 'lax' as const,
    },
    workspaceAccess: { adminEmails: new Set(['gajerajenil08@gmail.com']) },
  };
  try {
    await db.collection<typeof account>('workspaceAccounts').insertOne(account);
    await createApp(options);
    const app = await createApp(options);
    const users = db.collection<typeof account & { emailNormalized: string }>(
      'users',
    );
    assert.equal(await users.countDocuments(), 1);
    assert.deepEqual(await users.findOne(), {
      ...account,
      emailNormalized: 'existing.owner@example.test',
    });
    assert.deepEqual(
      await db.collection<typeof account>('workspaceAccounts').findOne(),
      account,
    );
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const base = `http://127.0.0.1:${address.port}/api`;
      const status = await fetch(base + '/workspace/access/bootstrap-status');
      assert.deepEqual(await status.json(), { setupRequired: false });
      for (const [path, origin] of [
        ['workspace', studioOrigin],
        ['studio', siteOrigin],
      ]) {
        const login = await fetch(base + '/' + path + '/login', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: 'existing.owner@example.test',
            password: 'Existing-password-123',
          }),
        });
        assert.equal(login.status, 200);
        assert.equal((await login.json()).role, 'owner');
      }
    } finally {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  } finally {
    await db.dropDatabase();
    await client.close();
  }
});

import { fixture } from './crewFixture.js';

it('protected draft checkpoints follow session revocation, suspension and role changes', async (t) => {
  process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
  const f = await fixture(t);
  const { draftOwner } = await (
    await f.call('session', undefined, 'manager')
  ).json();
  const scope = 'new:_:_';
  const marker = {
    owner: draftOwner,
    scope,
    previous: null,
    revision: randomUUID(),
    snapshot: null,
  };
  const route =
    '/api/workspace/structured-estimates/catalog?' +
    new URLSearchParams({
      authoring: '1',
      draftScope: scope,
      draftOwner,
    });
  const login = async () => {
    const response = await fetch(f.origin + '/api/workspace/login', {
      method: 'POST',
      headers: { Origin: f.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'manager@example.test',
        password: f.password,
      }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  };
  const access = (cookie: string, path = route, options: RequestInit = {}) =>
    fetch(f.origin + path, {
      ...options,
      headers: {
        Origin: f.origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
    });
  const change = async (suffix: string, fields: object) => {
    // This flow exercises the production route using disposable fixture accounts.
    const ownerLogin = await fetch(f.origin + '/api/workspace/login', {
      method: 'POST',
      headers: { Origin: f.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'owner@example.test',
        password: f.password,
      }),
    });
    const cookie = ownerLogin.headers.get('set-cookie')!.split(';')[0];
    const response = await access(
      cookie,
      '/api/workspace/team/members/manager%40example.test/' + suffix,
      {
        method: 'PATCH',
        body: JSON.stringify({ ...fields, currentPassword: f.password }),
      },
    );
    assert.equal(response.status, 204, await response.text());
  };
  assert.equal(
    (await f.call('structured-estimates/draft', marker, 'manager')).status,
    200,
  );
  const first = await login();
  assert.equal(
    (await (await access(first)).json()).recovery.revision,
    marker.revision,
  );
  assert.equal(
    (await access(first, '/api/workspace/logout', { method: 'POST' })).status,
    204,
  );
  assert.equal((await access(first)).status, 401);
  const second = await login();
  await change('status', { status: 'suspended' });
  assert.equal((await access(second)).status, 401);
  await change('status', { status: 'active' });
  const third = await login();
  assert.equal((await access(third)).status, 200);
  await change('role', { role: 'portfolio-editor' });
  assert.equal((await access(third)).status, 401);
  const reduced = await login();
  assert.equal((await access(reduced)).status, 403);
  assert.equal(
    (await f.c.estimateDrafts.findOne({ revision: marker.revision }))?.revision,
    marker.revision,
  );
});
