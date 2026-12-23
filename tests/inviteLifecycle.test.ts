import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { createApp } from '../server/app.js';
import {
  migrateInvitationBindings,
  studioCollections,
} from '../server/database.js';

const uri = process.env.IAM_TEST_MONGODB_URI;
test(
  'Owner startup, invitation retries, delegated invitations, atomic redemption and suspension',
  { skip: !uri },
  async (t) => {
    const client = await MongoClient.connect(uri!);
    const db = client.db('iam_test_' + randomUUID());
    const c = studioCollections(db);
    const server = createServer();
    t.after(async () => {
      server.close();
      server.closeAllConnections();
      await db.dropDatabase();
      await client.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const origin = 'http://127.0.0.1:' + addr.port;
    let fail = true;
    const sent: { email: string; text: string }[] = [];
    const owner = 'first@example.test';
    const start = async (initialAdminEmail = owner) => {
      const app = await createApp({
        db,
        auth: { origin, studioOrigin: origin, secure: false, sameSite: 'lax' },
        workspaceAccess: {
          initialAdminEmail,
          mail: {
            verify: async () => {},
            send: async (email, subject, text) => {
              if (fail) throw new Error('Test rejection');
              sent.push({ email, text });
            },
          },
        },
        ...(process.env.IAM_UI_DIST && {
          hostedFrontends: {
            studio: process.env.IAM_UI_DIST,
            portfolio: process.env.IAM_UI_DIST + '/unused',
          },
        }),
      });
      t.after(() => {
        app.emit('shutdown');
      });
      return app;
    };
    const [app] = await Promise.all([start(), start(), start()]);
    assert.equal(
      await c.workspaceInvitations.countDocuments({ bootstrap: true }),
      1,
    );
    server.on('request', app);
    assert.equal(
      (await c.workspaceInvitations.findOne({ bootstrap: true }))?.delivery,
      'failed',
    );
    fail = false;
    await c.workspaceInvitations.updateOne(
      { bootstrap: true },
      { $set: { createdAt: new Date(Date.now() - 90000) } },
    );
    await Promise.all([start(), start(), start('changed@example.test')]);
    await start();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].email, owner);
    const token = (email: string) =>
      sent
        .filter((m) => m.email === email && m.text.includes('#token='))
        .at(-1)!
        .text.match(/#token=([\w-]+)/)![1];
    const call = (
      path: string,
      body: object = {},
      cookie = '',
      method = 'POST',
    ) =>
      fetch(origin + '/api/workspace/' + path, {
        method,
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          Cookie: cookie,
        },
        ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
      });
    const password = 'Example test password ' + randomUUID();
    const accept = (token: string) =>
      call('access/invite/accept', { password, confirmation: password, token });
    const login = async (email: string) => {
      const response = await call('login', { email, password });
      assert.equal(response.status, 200);
      return response.headers.get('set-cookie')!.split(';')[0];
    };
    const ownerToken = token(owner);
    assert.equal(
      (
        await call('access/invite/accept', {
          password: 'short',
          confirmation: 'short',
          token: ownerToken,
        })
      ).status,
      422,
    );
    assert.deepEqual(
      (await Promise.all([accept(ownerToken), accept(ownerToken)]))
        .map((r) => r.status)
        .sort(),
      [201, 410],
    );
    await start('other@example.test');
    assert.equal(await c.users.countDocuments(), 1);
    const cookie = await login(owner);
    const invite = (email: string, role: string, who = cookie) =>
      call('team/invitations', { email, role }, who);
    const manager = 'admin@example.test';
    assert.equal((await invite(manager, 'owner')).status, 422);
    const result = await invite(manager, 'manager');
    assert.equal(result.status, 201);
    const id = (await result.json()).id;
    assert.equal((await invite(manager, 'manager')).status, 409);
    const old = token(manager);
    assert.equal(
      (await call('team/invitations/' + id + '/resend', {}, cookie)).status,
      201,
    );
    assert.equal((await accept(old)).status, 410);
    assert.equal((await accept(token(manager))).status, 201);
    let admin = await login(manager);
    assert.equal(
      (await invite('second@example.test', 'manager', admin)).status,
      403,
    );
    const staff = 'crew@example.test';
    assert.equal((await invite(staff, 'editor', admin)).status, 201);
    const staffToken = token(staff);
    const memberPath = 'team/members/' + encodeURIComponent(manager);
    assert.equal(
      (
        await call(
          memberPath + '/role',
          { role: 'manager', inviteAdmins: true, currentPassword: password },
          cookie,
          'PATCH',
        )
      ).status,
      204,
    );
    assert.equal((await call('session', {}, admin, 'GET')).status, 401);
    admin = await login(manager);
    const pending = await invite('second@example.test', 'manager', admin);
    assert.equal(pending.status, 201);
    assert.equal(
      (
        await call(
          'team/invitations/' + (await pending.json()).id + '/revoke',
          { currentPassword: password },
          admin,
        )
      ).status,
      204,
    );
    assert.equal((await accept(token('second@example.test'))).status, 410);
    if (process.env.IAM_UI_DIST) {
      const { chromium } = await import(
        process.env.IAM_UI_DIST + '/../node_modules/playwright-core/index.mjs'
      );
      const browser = await chromium.launch({
        executablePath: process.env.STUDIO_TEST_CHROME,
      });
      t.after(() => browser.close());
      const page = await browser.newPage({
        viewport: { width: 1360, height: 820 },
      });
      await page.route(
        '**/*',
        (route: {
          request: () => { url: () => string };
          continue: () => Promise<void>;
          abort: () => Promise<void>;
        }) =>
          route.request().url().startsWith(origin)
            ? route.continue()
            : route.abort(),
      );
      await page.addInitScript(() =>
        localStorage.setItem('studio-appearance', 'dark'),
      );
      page.setDefaultTimeout(7000);
      await page.goto(
        origin + '/studio/invitations/accept#token=' + staffToken,
      );
      await page
        .getByText('Activate Account', { exact: true })
        .last()
        .waitFor();
      await page.screenshot({ path: '../output/iam/setup.png' });
      await page.locator('input[name=password]').fill(password);
      await page.locator('input[name=confirmation]').fill(password);
      await page.getByRole('button', { name: 'Activate Account' }).click();
      await page.getByText('Account activated.', { exact: false }).waitFor();
      await page.locator('input[type=email]').fill(owner);
      await page.locator('input[type=password]').fill(password);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await page.waitForURL(origin + '/dashboard');
      await page.goto(origin + '/team');
      await page.getByText(manager, { exact: true }).waitFor();
      for (const width of [1360, 390, 320]) {
        await page.setViewportSize({ width, height: 820 });
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        );
        await page.screenshot({ path: '../output/iam/team-' + width + '.png' });
        await page.getByRole('button', { name: 'Invite User' }).click();
        await page.getByRole('dialog').waitFor();
        await page.screenshot({
          path: '../output/iam/invite-' + width + '.png',
        });
        if (width === 390) {
          await page
            .getByRole('dialog')
            .locator('input[type=email]')
            .fill('pending@example.test');
          await page.getByRole('button', { name: 'Send Invitation' }).click();
          await page
            .getByText('pending@example.test', { exact: true })
            .waitFor();
        } else await page.keyboard.press('Escape');
      }
    } else assert.equal((await accept(staffToken)).status, 201);
    const legacy = 'legacy@example.test';
    await invite(legacy, 'editor');
    await c.workspaceInvitations.updateOne(
      { email: legacy },
      { $unset: { purpose: '', workspace: '' } },
    );
    assert.equal((await migrateInvitationBindings(c)).modifiedCount, 1);
    assert.equal((await migrateInvitationBindings(c)).modifiedCount, 0);
    assert.equal((await migrateInvitationBindings(c, 'down')).modifiedCount, 1);
    assert.equal((await accept(token(legacy))).status, 410);
    await migrateInvitationBindings(c);
    await c.workspaceInvitations.updateOne(
      { email: legacy },
      { $set: { expiresAt: new Date(0) } },
    );
    assert.equal((await accept(token(legacy))).status, 410);
    const member = await login(staff);
    assert.equal(
      (await invite('x@example.test', 'editor', member)).status,
      403,
    );
    assert.deepEqual(
      await (await call('my-shoots', {}, member, 'GET')).json(),
      [],
    );
    assert.equal(
      (
        await call(
          memberPath + '/status',
          { status: 'deactivated', currentPassword: password },
          cookie,
          'PATCH',
        )
      ).status,
      204,
    );
    assert.equal((await call('session', {}, admin, 'GET')).status, 401);
    assert.equal(
      (
        await call(
          'team/members/' + owner + '/status',
          { status: 'suspended', currentPassword: password },
          cookie,
          'PATCH',
        )
      ).status,
      403,
    );
    const photographer = 'photo@example.test';
    await db
      .collection<{ _id: string }>('workspaceData')
      .updateOne(
        { _id: 'studio' },
        {
          $set: {
            'data.settings.team': [
              { id: 'photo', name: 'Photo', role: 'Photographer' },
            ],
          },
        },
        { upsert: true },
      );
    await c.teamMembers.insertOne({
      _id: 'photo',
      name: 'Photo',
      email: photographer,
      active: true,
      revision: 1,
      phone: '',
      joined: '',
      type: 'Internal',
      roles: [],
      skills: [],
      notes: '',
      unavailable: [],
    });
    assert.equal((await invite(photographer, 'editor')).status, 201);
    assert.equal((await accept(token(photographer))).status, 201);
    assert.equal(await c.teamMembers.countDocuments(), 1);
    const linked = await login(photographer);
    await db
      .collection('workAssignments')
      .insertMany(
        ['photo', 'other'].map((memberId) => ({
          memberId,
          project: memberId,
          role: 'Photographer',
          intervals: [],
          status: 'Confirmed',
          notes: 'private',
          cost: 100,
        })),
      );
    assert.deepEqual(
      await (await call('my-shoots', {}, linked, 'GET')).json(),
      [
        {
          project: 'photo',
          role: 'Photographer',
          intervals: [],
          status: 'Confirmed',
        },
      ],
    );
    assert.equal((await call('team/members', {}, linked, 'GET')).status, 403);
    assert.equal((await call('documents', {}, linked, 'GET')).status, 403);
    const next = password + ' changed';
    assert.equal(
      (
        await call(
          'password/change',
          { currentPassword: password, password: next, confirmation: next },
          member,
        )
      ).status,
      204,
    );
    assert.equal((await call('session', {}, member, 'GET')).status, 401);
    await call(
      memberPath + '/status',
      { status: 'active', currentPassword: password },
      cookie,
      'PATCH',
    );
    assert.equal(
      (
        await call(
          'team/transfer',
          { email: manager, currentPassword: password },
          cookie,
        )
      ).status,
      204,
    );
    assert.equal((await call('session', {}, cookie, 'GET')).status, 401);
    assert.equal((await c.users.findOne({ _id: manager }))?.role, 'owner');
  },
);
