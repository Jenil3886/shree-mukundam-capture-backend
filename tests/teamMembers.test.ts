import { sampleDefaults } from './estimateDefaultsFixture.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import sharp from 'sharp';
import { createApp } from '../server/app.js';
import { studioCollections } from '../server/database.js';
import { hashPassword } from '../server/password.js';
import { migrationPlan } from '../server/teamMembers.js';
import { blankWorkspace, applyCommand } from '../server/workspaceCommands.js';

test('legacy member migration skips ambiguous names and existing IDs', () => {
  const team = ['Jo', ' jo ', 'Asha', 'Sam'].map((name) => ({
    id: randomUUID(),
    name,
    role: 'Editor',
  }));
  const plan = migrationPlan(team, [team[3].id]);
  assert.deepEqual(plan.review, [team[0].id, team[1].id]);
  assert.deepEqual(
    plan.pending.map((p) => p._id),
    [team[2].id],
  );
  assert.deepEqual(plan.pending[0].roles, []);
});
test('inactive members stay on past work and cannot receive new crew assignments', () => {
  const data = blankWorkspace();
  data.settings.team = [
    { id: randomUUID(), name: 'Pat', role: 'Freelancer', inactive: true },
  ];
  const shoot = {
    id: randomUUID(),
    name: 'Event',
    crew: [],
    clientId: '',
    date: '',
    start: '',
    end: '',
    venue: '',
    coverage: [],
  };
  data.shoots = [shoot];
  assert.throws(
    () =>
      applyCommand(
        data,
        { type: 'shoot.crew', id: shoot.id, crew: ['Pat'] },
        { role: 'owner' },
      ),
    /active crew/,
  );
});
test(
  'isolated directory, permissions, profile lifecycle, photos and unique account links',
  { skip: !process.env.IAM_TEST_MONGODB_URI },
  async (t) => {
    const client = await MongoClient.connect(process.env.IAM_TEST_MONGODB_URI!);
    const db = client.db('iam_test_' + randomUUID().replaceAll('-', ''));
    t.after(async () => {
      await db.dropDatabase();
      await client.close();
    });
    const { users, workspaceData, teamMembers } = studioCollections(db);
    const data = blankWorkspace();
    const id = randomUUID();
    data.settings.team = [{ id, name: 'Legacy', role: 'Editor' }];
    data.shoots = [
      {
        id: randomUUID(),
        name: 'Event',
        crew: ['Legacy'],
        clientId: '',
        date: '2026-12-14',
        endDate: '2026-12-15',
        start: '23:00',
        end: '02:00',
        venue: '',
        coverage: [],
      },
    ];
    await workspaceData.insertOne({
      _id: 'studio',
      data,
      replays: [],
      revision: 1,
    });
    const plan = async () =>
      migrationPlan(data.settings.team, await teamMembers.distinct('_id'));
    assert.deepEqual(await plan(), await plan());
    assert.equal(await teamMembers.countDocuments(), 0);
    await teamMembers.insertMany((await plan()).pending);
    assert.equal((await plan()).pending.length, 0);
    const password = randomUUID() + 'Aa1!',
      passwordHash = await hashPassword(password);
    const origin = 'http://localhost:5181';
    for (const role of [
      'owner',
      'manager',
      'editor',
      'portfolio-editor',
    ] as const) {
      const email = role + '@example.test';
      await users.insertOne({
        _id: email,
        emailNormalized: email,
        passwordHash,
        role,
        revision: 1,
        createdAt: new Date(),
        ...(role === 'editor' ? { memberId: id } : {}),
      });
    }
    const app = await createApp({
      db,
      auth: {
        origin: 'http://localhost:5175',
        studioOrigin: origin,
        secure: false,
        sameSite: 'lax',
      },
      workspaceAccess: { adminEmails: new Set() },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port + '/api/workspace/';
    async function call(
      path: string,
      cookie = '',
      body?: object,
      method = body ? 'POST' : 'GET',
    ) {
      return fetch(base + path, {
        method,
        headers: {
          Origin: origin,
          Cookie: cookie,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
    }
    async function login(role: string) {
      const r = await call('login', '', {
        email: role + '@example.test',
        password,
      });
      assert.equal(r.status, 200);
      return r.headers.get('set-cookie')!.split(';')[0];
    }
    const owner = await login('owner'),
      manager = await login('manager'),
      editor = await login('editor');
    const portfolio = await login('portfolio-editor');
    assert.equal((await call('members', portfolio)).status, 403);
    assert.equal((await call('members')).status, 401);
    assert.equal((await call('members/' + id, editor)).status, 403);
    assert.equal((await call('members', manager, {})).status, 403);
    assert.equal((await call('members/' + id, manager, {}, 'PUT')).status, 403);
    assert.equal(
      (await call('members/' + id + '/account', manager, {})).status,
      403,
    );

    await t.test(
      'private self-service profile uses the linked ID and cannot change access',
      async () => {
        const linked = await call('session', editor);
        assert.equal(linked.headers.get('cache-control'), 'no-store');
        assert.equal((await linked.json()).name, 'Legacy');
        await users.updateOne(
          { _id: 'editor@example.test' },
          { $set: { name: 'editor' } },
        );
        assert.equal(
          (await (await call('session', editor)).json()).name,
          'Legacy',
        );
        await users.updateOne(
          { _id: 'editor@example.test' },
          { $unset: { name: '' } },
        );
        assert.equal((await call('profile', '', { name: 'Name' })).status, 401);
        for (const patch of [
          { role: 'owner' },
          { permissions: ['admin'] },
          { firstName: '' },
          { about: 'x'.repeat(301) },
          { mobile: '+000012345678' },
          { email: 'owner@example.test' },
          { memberId: id },
          { photo: 'bad' },
        ])
          assert.equal(
            (
              await call('profile', portfolio, {
                name: 'Test',
                firstName: 'Test',
                ...patch,
              })
            ).status,
            422,
          );
        const details = {
          name: 'Test Person',
          firstName: 'Test',
          lastName: 'Person',
          designation: 'Editor',
          about: 'Editing',
          mobile: '+44 7700 900123',
        };
        const png = await sharp({
          create: { width: 80, height: 100, channels: 3, background: 'blue' },
        })
          .png()
          .withMetadata()
          .toBuffer();
        const photo = 'data:image/png;base64,' + png.toString('base64');
        const oversized = await sharp({
          create: { width: 2001, height: 2000, channels: 3, background: 'red' },
        })
          .png()
          .toBuffer();
        for (const bad of [
          photo.replace('png', 'jpeg'),
          'data:image/png;base64,' + oversized.toString('base64'),
          'x'.repeat(400001),
        ]) {
          assert.equal(
            (await call('profile', portfolio, { ...details, photo: bad }))
              .status,
            422,
          );
        }
        assert.equal(
          (await call('profile', portfolio, { ...details, photo })).status,
          200,
        );
        const saved = await (
          await call('session', await login('portfolio-editor'))
        ).json();
        assert.deepEqual(saved.profile, {
          firstName: 'Test',
          lastName: 'Person',
          designation: 'Editor',
          about: 'Editing',
          mobile: '+447700900123',
        });
        const meta = await sharp(
          Buffer.from(saved.photo.split(',')[1], 'base64'),
        ).metadata();
        assert.equal(meta.format, 'webp');
        assert.equal(meta.width, 144);
        assert.equal(meta.exif, undefined);
        assert.equal(
          (await (await call('session', editor)).json()).profile,
          undefined,
        );
        assert.equal(
          (
            await call('profile', await login('portfolio-editor'), {
              ...details,
              photo: '',
            })
          ).status,
          200,
        );
        assert.equal(
          (
            await (
              await call('session', await login('portfolio-editor'))
            ).json()
          ).photo,
          '',
        );
        assert.equal(saved.name, 'Test Person');
        assert.equal(saved.role, 'portfolio-editor');
        assert.equal((await teamMembers.findOne({ _id: id }))?.name, 'Legacy');
      },
    );

    const ledger = async () => {
      const r = await call('team-payments', owner);
      assert.equal(r.status, 200);
      return r.json();
    };
    const cost = async (key: string) =>
      (await ledger()).rows.find((r: { id: string }) => r.id === key);
    const postTeam = async (
      member: string,
      operation: object,
      status = 200,
      requestId = randomUUID(),
      version?: string,
    ) => {
      const r = await call('team-payments', owner, {
        operation,
        member,
        version: version ?? (await ledger()).version,
        requestId,
      });
      const j = await r.json();
      assert.equal(r.status, status, JSON.stringify(j));
      return j.id as string;
    };
    const terms = (
      assignment: string,
      unit = 'Assignment',
      quantity = 1,
      rate = 10000,
    ) => ({
      type: 'terms',
      assignment,
      unit,
      quantity,
      rate,
      reason: 'Accepted offer',
    });
    const approve = (assignment: string) => ({ type: 'approve', assignment });
    const pay = (
      amount: number,
      lines: object[],
      reference = '',
      advance = false,
    ) => ({
      type: 'pay',
      amount,
      lines,
      reference,
      advance,
      date: '2026-01-01',
      mode: 'UPI',
    });
    await t.test(
      'private ledger starts empty and denies non-owner access',
      async () => {
        for (const user of [manager, editor, portfolio]) {
          for (const endpoint of [
            'team-payments',
            'team-payments/' + randomUUID(),
          ])
            assert.equal((await call(endpoint, user)).status, 403);
          assert.equal((await call('team-payments', user, {})).status, 403);
        }
        const before = await workspaceData.findOne({ _id: 'studio' });
        assert.deepEqual((await ledger()).events, []);
        await ledger();
        assert.deepEqual(
          await workspaceData.findOne({ _id: 'studio' }),
          before,
        );
      },
    );
    const legacy = await (await call('members/' + id, owner)).json();
    assert.equal(legacy.account.role, 'editor');
    assert.equal(legacy.work[0].title, 'Event');
    const booked = await (
      await call('members?availability=Booked&date=2026-12-15', manager)
    ).json();
    assert.equal(booked.total, 1);
    const photo = await sharp({
      create: { width: 32, height: 32, channels: 3, background: 'blue' },
    })
      .png()
      .toBuffer();
    const item = {
      name: 'Legacy',
      phone: '',
      email: '',
      type: 'Freelancer',
      active: true,
      roles: ['Video Editor', 'Custom'],
      skills: ['Video'],
      joined: '',
      notes: 'Private note',
      revision: 0,
      unavailable: [{ from: '2026-12-16', to: '2026-12-18' }],
    };
    const created = await call('members', owner, {
      ...item,
      photo: 'data:image/png;base64,' + photo.toString('base64'),
    });
    assert.equal(created.status, 201);
    const path = 'members/' + (await created.json()).id;
    assert.equal(await users.countDocuments(), 4);
    const profile = await (await call(path, manager)).json();
    assert.equal(profile.work.length, 0);
    assert.equal(profile.notes, undefined);
    assert.equal(profile.account, undefined);
    assert.ok(profile.photo.startsWith('data:image/webp;'));
    assert.equal(
      (
        await (
          await call(
            'members?date=2026-12-18&availability=Unavailable&type=Freelancer&q=video&role=Custom',
            owner,
          )
        ).json()
      ).total,
      1,
    );
    const edit = { ...item, name: 'Renamed', revision: 1, active: false };
    assert.equal((await call(path, owner, edit, 'PUT')).status, 200);
    assert.equal((await call(path, owner, edit, 'PUT')).status, 409);
    assert.equal(
      (await (await call('members?status=inactive', manager)).json()).total,
      1,
    );
    assert.equal((await call('members?size=500', owner)).status, 422);
    const link = {
      email: 'manager@example.test',
      link: true,
      currentPassword: password,
    };
    assert.equal(
      (
        await call(path + '/account', owner, {
          ...link,
          currentPassword: randomUUID(),
        })
      ).status,
      403,
    );
    assert.equal((await call(path + '/account', owner, link)).status, 204);
    assert.equal(
      (
        await call(path + '/account', owner, {
          ...link,
          email: 'owner@example.test',
        })
      ).status,
      409,
    );
    assert.equal(
      (await call(path + '/account', owner, { ...link, link: false })).status,
      204,
    );
    assert.equal((await call('session', editor)).status, 200);
    assert.equal(
      (await users.findOne({ _id: 'editor@example.test' }))?.memberId,
      id,
    );
    assert.deepEqual(
      (await workspaceData.findOne({ _id: 'studio' }))?.data.shoots,
      data.shoots,
    );

    await t.test(
      'crew reservations, competing confirmations, access, booking rollback and history',
      async () => {
        const write = async (
          operation: object,
          status = 200,
          cookie = manager,
          requestId = randomUUID(),
        ) => {
          const response = await call('assignments', cookie, {
            requestId,
            operation,
          });
          const json = await response.json();
          assert.equal(response.status, status, JSON.stringify(json));
          return json.id as string;
        };
        const get = async (key: string) =>
          (await call('assignments/' + key, owner)).json();
        for (const cookie of [editor, portfolio]) {
          assert.equal(
            (await call('assignments/schedule?month=2026-12', cookie)).status,
            403,
          );
          assert.equal((await call('assignments', cookie, {})).status, 403);
        }
        const event = (start: string, end: string) => ({
          ...data.shoots[0],
          date: '2026-12-15',
          endDate: '',
          id: randomUUID(),
          crew: [],
          start,
          end,
        });
        const first = event('02:00', '05:00'),
          second = { ...event('23:00', '02:00'), endDate: '2026-12-16' },
          other = { ...event('23:30', '03:00'), endDate: '2026-12-16' };
        const booking = {
          id: randomUUID(),
          status: 'Confirmed' as const,
          activity: [],
          events: [first, second],
          clientId: randomUUID(),
          date: first.date,
          estimateId: randomUUID(),
          version: 1,
          total: 0,
          orderId: randomUUID(),
          milestones: [],
          deliverables: [],
        };
        const extra = { id: randomUUID(), name: 'Another', role: 'Freelancer' };
        await workspaceData.updateOne(
          { _id: 'studio' },
          {
            $push: {
              'data.bookings': booking,
              'data.shoots': other,
              'data.settings.team': extra,
            },
          },
        );
        const plan = {
          type: 'create',
          role: 'Assistant',
          memberId: id,
          scope: { kind: 'booking', projectId: booking.id },
        };
        const advance = (id: string, revision = 1, status = 'Confirmed') => ({
          type: 'advance',
          id,
          revision,
          status,
        });
        const early = await write({ ...plan, leadMinutes: 1 });
        const filters = new URLSearchParams({
          memberId: id,
          projectId: booking.id,
          role: plan.role,
          status: 'Planned',
          kind: 'booking',
          from: first.date,
          to: first.date,
          q: 'assistant',
          page: '1',
          size: '10',
        });
        const filtered = () => 'assignments?' + filters;
        for (const cookie of [owner, manager]) {
          const response = await call(filtered(), cookie);
          assert.equal(response.status, 200);
          const result = await response.json();
          assert.equal(result.total, 1);
          assert.equal(result.items[0]._id, early);
        }
        for (const cookie of [editor, portfolio])
          assert.equal((await call(filtered(), cookie)).status, 403);
        filters.set('page', '2');
        assert.equal(
          (await (await call(filtered(), manager)).json()).items.length,
          0,
        );
        filters.set('from', '2026-12-16');
        assert.equal((await call(filtered(), owner)).status, 422);
        await write(advance(early), 422);
        await write({ ...plan, memberId: profile.id }, 422);
        assert.equal(
          (
            await call(
              path,
              owner,
              { ...edit, active: true, revision: 2 },
              'PUT',
            )
          ).status,
          200,
        );
        const absent = await write({ ...plan, memberId: profile.id });
        await write(advance(absent), 422);
        const disallowed = await call('commands', manager, {
          requestId: randomUUID(),
          revision: (await workspaceData.findOne({ _id: 'studio' }))!.revision,
          command: { type: 'shoot.crew', id: other.id, crew: ['Legacy'] },
        });
        assert.equal(disallowed.status, 422);
        const token = randomUUID();
        const whole = await write(plan, 200, manager, token);
        assert.equal(await write(plan, 200, manager, token), whole);
        assert.equal((await get(whole)).intervals.length, 2);
        const overnight = await write({
          ...plan,
          scope: { kind: 'booking', projectId: booking.id, eventId: second.id },
          leadMinutes: 1440,
        });
        assert.equal(
          (await get(overnight)).intervals[0].report,
          '2026-12-14T23:00',
        );
        await write(advance(overnight), 422);
        const conflictPreview = await (
          await call(
            'assignments/availability?' +
              new URLSearchParams({
                ...plan.scope,
                role: plan.role,
                memberId: id,
                lead: '1',
              }),
            manager,
          )
        ).json();
        assert.match(conflictPreview.warning, /Existing crew/);
        const clash = await write({
          ...plan,
          scope: { kind: 'shoot', projectId: other.id },
        });
        await postTeam(id, terms(clash, 'Shift', 2));
        const race = await Promise.all(
          [whole, clash].map((key) =>
            call('assignments', manager, {
              requestId: randomUUID(),
              operation: advance(key),
            }),
          ),
        );
        assert.deepEqual(race.map((r) => r.status).sort(), [200, 422]);
        await write({
          type: 'cancel',
          id: clash,
          revision: race[1].ok ? 2 : 1,
          reason: 'Changed plan',
        });
        assert.equal((await cost(clash)).committed, 20000);
        await postTeam(id, {
          type: 'close',
          assignment: clash,
          fee: 1200,
          reason: 'Travel before cancellation',
        });
        assert.equal((await cost(clash)).due, 1200);
        await postTeam(
          id,
          {
            type: 'close',
            assignment: clash,
            fee: 1200,
            reason: 'Travel before cancellation',
          },
          422,
        );
        if (!race[0].ok) await write(advance(whole));
        await write(advance(whole), 409);
        const vacancy = await write({
          ...plan,
          scope: { ...plan.scope, eventId: first.id },
          role: 'Drone Operator',
          memberId: undefined,
        });
        assert.equal((await get(vacancy)).status, 'Vacant');
        await write({ type: 'assign', id: vacancy, memberId: id, revision: 1 });
        await write(advance(vacancy, 2), 422);
        await write({ ...advance(vacancy, 2), compatible: true });
        const duplicate = await write({
          ...plan,
          scope: { ...plan.scope, eventId: first.id },
        });
        await write({ ...advance(duplicate), compatible: true }, 422);
        const replacement = await write({
          type: 'replace',
          id: vacancy,
          revision: 3,
          memberId: extra.id,
          reason: 'Staff change',
        });
        assert.equal((await get(replacement)).previousId, vacancy);
        assert.equal((await get(vacancy)).nextId, replacement);
        const command = async (change: object) => {
          const { revision } = (await workspaceData.findOne({
            _id: 'studio',
          }))!;
          return call('commands', owner, {
            requestId: randomUUID(),
            revision,
            command: {
              type: 'booking.change',
              id: booking.id,
              change,
              reason: 'Client update',
            },
          });
        };
        const reschedule = {
          kind: 'schedule',
          eventId: first.id,
          date: first.date,
          start: '01:30',
          end: '04:30',
          venue: 'Venue',
        };
        assert.equal((await command(reschedule)).status, 422);
        assert.equal((await get(whole)).revision, 2);
        assert.equal(
          (await workspaceData.findOne({ _id: 'studio' }))!.data.bookings[0]
            .events[0].start,
          '02:00',
        );
        const moved = await command({ ...reschedule, start: '02:30' });
        assert.equal(moved.status, 200, await moved.text());
        assert.equal(
          (await get(whole)).history.at(-1).before[0].start,
          '2026-12-15T02:00',
        );
        assert.ok(
          (await (await call('members/' + id, manager)).json()).work.some(
            (w: { assignmentId: string }) => w.assignmentId === whole,
          ),
        );
        await write(advance(whole, 3, 'Completed'), 422);
        await write(advance(whole, 3, 'In progress'));
        await write(advance(whole, 4, 'Submitted'));

        const card = {
          type: 'rate',
          role: 'Assistant',
          unit: 'Booking',
          rate: 12000,
          effective: '2026-01-01',
        };
        await postTeam(id, card);
        await postTeam(id, { ...terms(whole, 'Booking'), propose: true });
        assert.equal((await cost(whole)).committed, 0);
        await postTeam(id, terms(whole, 'Booking'));
        await postTeam(id, { ...card, rate: 25000 });
        assert.equal((await cost(whole)).committed, 10000);
        await postTeam(id, terms(overnight, 'Function'), 422);
        await postTeam(id, approve(whole), 422);
        await write(advance(whole, 5, 'Completed'));
        assert.equal((await cost(whole)).earned, 10000);
        assert.equal((await cost(whole)).approved, 0);
        await postTeam(id, approve(whole));
        await postTeam(id, approve(whole), 422);

        const packageId = await write({
          ...plan,
          memberId: extra.id,
          role: 'Photographer',
        });
        await write({ ...advance(packageId), compatible: true });
        await write(advance(packageId, 2, 'In progress'));
        await write(advance(packageId, 3, 'Submitted'));
        await postTeam(extra.id, terms(packageId, 'Function', 2));
        const remaining = await write({
          type: 'replace',
          id: packageId,
          revision: 4,
          accepted: [first.id],
          memberId: id,
          reason: 'Handoff',
        });
        assert.equal((await cost(packageId)).earned, 10000);
        await postTeam(extra.id, {
          type: 'close',
          assignment: packageId,
          reason: 'Accepted first event',
          fee: 1000,
        });
        assert.equal((await cost(packageId)).approved, 11000);
        assert.equal((await cost(remaining)).committed, 0);
        assert.deepEqual((await get(packageId)).accepted, [first.id]);
        assert.deepEqual(
          (await get(remaining)).intervals.map(
            (i: { eventId: string }) => i.eventId,
          ),
          [second.id],
        );
        assert.equal((await command({ kind: 'cancel' })).status, 200);
        assert.equal((await get(whole)).status, 'Completed');
        assert.equal((await get(replacement)).status, 'Cancelled');
        assert.equal((await get(early)).status, 'Cancelled');
      },
    );
    await t.test(
      'Editing jobs, scoped access, quantity locking, handoff and versioned dispatch',
      async () => {
        const get = async (key = '', who = manager) => {
          const r = await call('editing' + key, who);
          assert.equal(r.status, 200);
          return r.json();
        };
        const write = async (
          operation: object,
          status = 200,
          who = manager,
          requestId = randomUUID(),
        ) => {
          const r = await call('editing', who, { requestId, operation });
          const json = await r.json();
          assert.equal(r.status, status, JSON.stringify(json));
          return json.id;
        };
        const spec = {
          name: 'Photos',
          service: 'Photo editing',
          quantity: 100,
          unit: 'photos',
          source: 'https://example.test/private',
        };
        const create = {
          type: 'create',
          client: 'QA Studio',
          name: 'Photo set',
          outputs: [
            spec,
            {
              name: 'Film',
              service: 'Full wedding film',
              quantity: 1,
              unit: 'film',
              duration: '8 minutes',
              source: 'https://example.test/film',
            },
          ],
          due: '2020-02-03',
          amount: 1500,
        };
        assert.equal((await call('editing', portfolio)).status, 403);
        await write(create, 403, editor);
        await write(
          { ...create, outputs: [{ ...spec, source: 'http://example.test' }] },
          422,
        );
        const before = await workspaceData.findOne({ _id: 'studio' });
        const token = randomUUID(),
          key = await write(create, 200, owner, token);
        assert.equal(await write(create, 200, owner, token), key);
        assert.equal(
          await db
            .collection('workspaceAudit')
            .countDocuments({ operationId: token, projectId: key }),
          1,
        );
        assert.equal((await call('audit', editor)).status, 403);
        assert.equal((await call('audit', manager)).status, 403);
        assert.equal((await call('editing', owner)).status, 200);
        assert.equal((await get('?view=Overdue')).total, 1);
        assert.equal((await call('editing/' + key, editor)).status, 404);
        const load = () => get('/' + key);
        let j = await load();
        const first = j.outputs[0].id,
          film = j.outputs[1].id;
        const act = async (
          type: string,
          args: object = {},
          status = 200,
          who = manager,
        ) => {
          await write(
            { id: key, revision: j.revision, output: first, type, ...args },
            status,
            who,
          );
          j = await load();
        };
        const due = '2027-01-01';
        const race = await Promise.all(
          [1, 2].map(() =>
            call('editing', manager, {
              requestId: randomUUID(),
              operation: {
                type: 'assign',
                id: key,
                revision: j.revision,
                output: first,
                member: id,
                quantity: 60,
                due,
              },
            }),
          ),
        );
        assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
        j = await load();
        const task = j.tasks[0]._id;
        const second = j.clientId;
        const other = (await workspaceData.findOne({
          _id: 'studio',
        }))!.data.settings.team.find((m) => m.name === 'Another')!.id;
        await act('assign', { quantity: 41, member: other, due }, 422);
        await act('assign', { quantity: 40, member: other, due });
        await act('assign', { output: film, quantity: 1, member: other, due });
        const splitTask = j.tasks.find(
          (a: { memberId: string; scope: { eventId: string } }) =>
            a.memberId === other && a.scope.eventId === first,
        )._id;
        await postTeam(id, terms(task, 'Edited photo', 61, 123), 422);
        await postTeam(id, terms(task, 'Edited photo', 60, 123));
        await postTeam(other, terms(splitTask, 'Edited photo', 40, 150));
        const visible = await get('/' + key, editor);
        assert.equal(visible.outputs.length, 1);
        assert.equal(visible.tasks.length, 1);
        assert.equal(visible.amount, undefined);
        assert.equal(
          JSON.stringify(visible).includes('example.test/film'),
          false,
        );
        await act(
          'submit',
          {
            task: j.tasks.find(
              (a: { memberId: string }) => a.memberId === other,
            )._id,
            quantity: 1,
          },
          403,
          editor,
        );
        await act(
          'submit',
          { task, quantity: 30, preview: 'https://example.test/one' },
          200,
          editor,
        );
        await act('accept', { task, quantity: 31 }, 422);
        await act('accept', { task, quantity: 30 }, 403, editor);
        await act('accept', { task, quantity: 30 });
        assert.equal((await cost(task)).earned, 3690);
        assert.equal((await cost(task)).approved, 0);
        await act('replace', { task, member: other, due, reason: 'Handoff' });
        assert.equal(
          j.tasks.find((a: { previousId: string }) => a.previousId === task)
            .editing.quantity,
          30,
        );
        assert.equal((await call('editing/' + key, editor)).status, 404);
        const batch = j.outputs[0].batches[0].id;
        const proof = {
          approver: 'Test client',
          method: 'Call',
          approvedOn: '2026-01-01',
        };
        const send = {
          recipient: 'Studio',
          batch,
          delivered: '2026-01-01',
          final: 'https://example.test/final',
        };
        await act('deliver', send, 422);
        await act('review', { batch, reason: 'Preview sent' });
        await act('approve', { batch, ...proof });
        await act('revise', {
          batch,
          member: id,
          due,
          reason: 'Colour',
          charge: 50,
          agreement: 'Proposed',
        });
        const revision = j.tasks.find(
          (a: { editing: { batch?: string } }) => a.editing.batch === batch,
        )._id;
        await act('submit', { task: revision, quantity: 30 }, 200, editor);
        await act('accept', { task: revision, quantity: 30 }, 200, owner);
        assert.equal(j.completed, 30);
        await act('deliver', send, 422);
        await act('deliver', { ...send, approval: proof });
        await act('deliver', { ...send, approval: proof }, 422);
        assert.equal(j.outputs[0].delivered, 30);
        assert.notEqual(j.stage, 'Delivered');
        for (const a of j.tasks.filter(
          (a: { status: string }) => a.status === 'Confirmed',
        )) {
          const output = a.scope.eventId,
            quantity = a.editing.quantity;
          await act('submit', { output, task: a._id, quantity });
          await act('accept', { output, task: a._id, quantity });
          await act('deliver', {
            ...send,
            output,
            batch: j.outputs
              .find((o: { id: string }) => o.id === output)
              .batches.at(-1).id,
            approval: proof,
          });
        }
        assert.equal(j.stage, 'Delivered');
        const again = await write({
          type: 'create',
          name: 'Repeat film',
          clientId: second,
          repeat: key,
          outputs: [
            {
              name: 'Film',
              service: 'Full wedding film',
              quantity: 1,
              unit: 'films',
            },
          ],
        });
        const copy = await get('/' + again);
        assert.equal(copy.tasks.length, 0);
        assert.equal(copy.completed, 0);
        assert.equal(copy.amount, undefined);
        assert.equal(copy.outputs[0].files.length, 0);
        assert.equal((await get('?clientId=' + second)).total, 2);
        const calendar = await get('/calendar');
        assert.ok(
          !calendar.deadlines.some((d: { job: string }) => d.job === key),
        );
        const moveJob = (state: string, revision: number) =>
          write({
            type: 'state',
            state,
            id: again,
            revision,
            reason: 'Client request',
          });
        await moveJob('On hold', 1);
        await write(
          {
            type: 'assign',
            member: id,
            quantity: 1,
            output: copy.outputs[0].id,
            id: again,
            revision: 2,
            due,
          },
          422,
        );
        await moveJob('Active', 2);
        await moveJob('Cancelled', 3);
        assert.equal((await get('/' + again)).stage, 'Cancelled');
        assert.ok(
          (await (await call('members/' + id, owner)).json()).work.some(
            (w: { assignmentId: string }) => w.assignmentId === task,
          ),
        );
        assert.equal((await cost(task)).earned, 3690);
        assert.equal((await cost(splitTask)).earned, 6000);
        await postTeam(id, {
          type: 'close',
          assignment: task,
          fee: 0,
          reason: 'Accepted 30 photos',
        });
        assert.equal((await cost(task)).committed, 3690);
        const after = await workspaceData.findOne({ _id: 'studio' });
        for (const k of [
          'bookings',
          'payments',
          'expenses',
          'documents',
        ] as const)
          assert.deepEqual(before!.data[k], after!.data[k]);
      },
    );
    await t.test(
      'Legacy editing projection is stable, read-only until adopted and preserves selections',
      async () => {
        const bookingId = randomUUID(),
          output = randomUUID();
        const d = {
          id: output,
          name: 'Reels',
          selected: 27,
          stage: 'Design sent' as const,
          owner: 'Legacy',
          due: '2027-01-10',
        };
        const booking = {
          id: bookingId,
          clientId: randomUUID(),
          status: 'Confirmed' as const,
          events: [],
          version: 1,
          date: '2026-12-01',
          total: 3000,
          milestones: [],
          activity: ['Legacy note'],
          orderId: randomUUID(),
          estimateId: randomUUID(),
          deliverables: [d],
        };
        await workspaceData.updateOne(
          { _id: 'studio' },
          { $push: { 'data.bookings': booking } },
        );
        const query = async () =>
          await (await call('editing?bookingId=' + bookingId, manager)).json();
        const key = (await query()).items[0].id;
        assert.equal((await query()).items[0].id, key);
        assert.equal(
          await db.collection('editingJobs').countDocuments({ bookingId }),
          0,
        );
        assert.equal((await call('editing/' + key, editor)).status, 404);
        const op = {
          requestId: randomUUID(),
          operation: {
            type: 'update',
            id: key,
            revision: 0,
            output,
            spec: {
              name: d.name,
              service: 'Reels',
              quantity: 3,
              unit: 'reels',
              due: d.due,
            },
          },
        };
        for (let n = 0; n < 2; n++)
          assert.equal((await call('editing', manager, op)).status, 200);
        assert.equal(
          await db.collection('editingJobs').countDocuments({ bookingId }),
          1,
        );
        assert.equal((await query()).total, 1);
        assert.deepEqual(
          (await workspaceData.findOne({ _id: 'studio' }))!.data.bookings.at(
            -1,
          ),
          booking,
        );
        const linked = async () =>
          await (await call('editing/' + key, owner)).json();
        assert.deepEqual((await linked()).outputs[0].legacy, d);
        const action = async (type: string, fields: object) => {
          const j = await linked();
          const r = await call('editing', owner, {
            requestId: randomUUID(),
            operation: {
              type,
              id: key,
              revision: j.revision,
              output,
              ...fields,
            },
          });
          assert.equal(r.status, 200, await r.text());
        };
        await action('assign', { member: id, due: d.due, quantity: 3 });
        assert.ok(
          (
            await (await call('editing/calendar', manager)).json()
          ).deadlines.some(
            (v: { job: string; memberId: string }) =>
              v.job === key && v.memberId === id,
          ),
        );
        const task = (await linked()).tasks[0]._id;
        await postTeam(id, terms(task));
        await action('submit', { task, quantity: 3 });
        await action('accept', { task, quantity: 3 });
        assert.equal((await cost(task)).bookingId, bookingId);
        assert.equal((await cost(task)).earned, 10000);
        await action('deliver', {
          batch: (await linked()).outputs[0].batches[0].id,
          recipient: 'Studio',
          delivered: '2026-01-03',
          approval: {
            approver: 'Client',
            approvedOn: '2026-01-02',
            method: 'Call',
          },
          offline: 'Collected in studio',
        });
        const current = (await workspaceData.findOne({ _id: 'studio' }))!;
        assert.deepEqual(current.data.bookings.at(-1)?.deliverables, [
          { ...d, stage: 'Delivered' },
        ]);
        assert.equal(current.data.bookings.at(-1)?.total, 3000);
        const complete = await call('commands', owner, {
          requestId: randomUUID(),
          revision: current.revision,
          command: { type: 'booking.complete', id: bookingId },
        });
        assert.equal(complete.status, 200, await complete.text());
        await postTeam(id, approve(task));
        await postTeam(
          id,
          pay(10000, [{ assignment: task, amount: 10000 }], 'linked-job'),
        );
        const report = await (await call('reports', owner)).json();
        const result = report.projects.find(
          (p: { id: string }) => p.id === bookingId,
        );
        assert.equal(result.profit, 290000);
        assert.equal(result.cash, -10000);
        assert.equal(result.teamDue, 0);
        assert.ok(!report.projects.some((p: { id: string }) => p.id === key));
      },
    );
    await t.test(
      'billing ledger reconciles advances, mixed projects, snapshots, concurrency and corrections',
      async () => {
        const list = async () => {
          const r = await call('billing', manager);
          assert.equal(r.status, 200);
          return r.json();
        };
        const standalone = await (
          await call('editing?view=Standalone', manager)
        ).json();
        const project = standalone.items.find(
          (j: { name: string }) => j.name === 'Photo set',
        ).id;
        const j = await (await call('editing/' + project, manager)).json();
        const client = j.clientId;
        const second = (
          await (
            await call('editing', manager, {
              requestId: randomUUID(),
              operation: {
                type: 'create',
                clientId: client,
                name: 'Second',
                outputs: [
                  {
                    name: 'Reels',
                    quantity: 3,
                    unit: 'reels',
                    service: 'Reels',
                  },
                ],
              },
            })
          ).json()
        ).id;
        const booking = randomUUID(),
          milestone = randomUUID();
        const old = (await workspaceData.findOne({ _id: 'studio' }))!.data;
        await workspaceData.updateOne(
          { _id: 'studio' },
          {
            $push: {
              'data.bookings': {
                ...old.bookings.at(-1)!,
                clientId: client,
                id: booking,
                total: 900,
                status: 'Confirmed',
                milestones: [{ id: milestone, label: 'Final', amount: 900 }],
              },
            },
          },
        );
        const start = await list();
        const write = async (
          operation: object,
          status = 200,
          who = manager,
          revision?: number,
          requestId = randomUUID(),
        ) => {
          const r = await call('billing', who, {
            operation,
            requestId,
            client,
            revision: revision ?? (await list()).revision,
          });
          const json = await r.json();
          assert.equal(r.status, status, JSON.stringify(json));
          return json.id;
        };
        const state = async (key = project) =>
          (await list()).projects.find((p: { id: string }) => p.id === key);
        for (const who of [editor, portfolio]) {
          assert.equal((await call('billing', who)).status, 403);
          assert.equal((await call('billing', who, {})).status, 403);
        }
        assert.equal((await state()).agreed, 150000);
        const terms = {
          type: 'agreement',
          project: second,
          pricing: 'Items',
          lines: [
            { label: 'Reels', units: 3, unit: 'reel', rate: 12345 },
            { label: 'Album', units: 1, unit: 'album', rate: 20000 },
          ],
          reason: 'Agreed',
        };
        await write(terms);
        await write(terms, 403);
        await write({
          type: 'adjust',
          project: second,
          paise: 5000,
          discount: false,
          reason: 'Revision',
        });
        await write({
          type: 'adjust',
          project: second,
          paise: 2035,
          discount: true,
          reason: 'Discount',
        });
        assert.equal((await state(second)).agreed, 60000);
        const payment = {
          type: 'collect',
          date: '2026-01-01',
          paise: 100000,
          mode: 'UPI',
          note: 'Advance',
          reference: 'test-ref',
          splits: [
            { project, paise: 50000 },
            { project: second, paise: 20000 },
            { project: booking, milestone, paise: 10000 },
          ],
        };
        await write({ ...payment, paise: -1 }, 422);
        await write({ ...payment, paise: 50000 }, 422);
        await write(
          { ...payment, splits: [{ project: old.bookings[0].id, paise: 1 }] },
          404,
        );
        const token = randomUUID(),
          receipt = await write(payment, 200, manager, undefined, token);
        assert.equal(
          await write(payment, 200, manager, start.revision, token),
          receipt,
        );
        await write(payment, 409);
        const p = (await list()).payments.find(
          (x: { receiptId: string }) => x.receiptId === receipt,
        );
        assert.equal(p.available, 20000);
        assert.equal((await state()).receivable, 0);
        assert.equal((await state(booking)).paid, 10000);
        await write({
          type: 'allocate',
          payment: p.id,
          splits: [{ project: second, paise: 20000 }],
        });
        await write(
          { type: 'allocate', payment: p.id, splits: [{ project, paise: 1 }] },
          422,
        );
        for (const key of [project, second]) {
          await write({ type: 'draft', project: key, reason: 'As agreed' });
          await write({ type: 'issue', project: key });
          await write({ type: 'issue', project: key }, 422);
        }
        const invoice = (await state(second)).invoice;
        const snap = await (await call('documents/' + invoice, owner)).json();
        assert.equal(snap.total, 600);
        assert.equal(snap.received, 400);
        assert.equal((await state(second)).receivable, 20000);
        const revision = (await list()).revision;
        const race = await Promise.all(
          ['a', 'b'].map((reference) =>
            call('billing', manager, {
              revision,
              client,
              requestId: randomUUID(),
              operation: {
                ...payment,
                reference,
                paise: 20000,
                splits: [{ project: second, paise: 20000, invoice }],
              },
            }),
          ),
        );
        assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
        assert.equal((await state(second)).receivable, 0);
        const correction = {
          type: 'reverse',
          kind: 'Correction',
          payment: p.id,
          paise: 3000,
          project: second,
          reason: 'Wrong amount',
        };
        await write(correction, 403);
        await write(correction, 200, owner);
        await write({ ...correction, paise: 38000 }, 422, owner);
        assert.equal((await state(second)).receivable, 3000);
        const voidBill = {
          type: 'void',
          project: second,
          doc: invoice,
          reason: 'Reissue',
        };
        await write(voidBill, 403);
        await write(voidBill, 200, owner);
        assert.deepEqual(
          await (await call('documents/' + invoice, owner)).json(),
          snap,
        );
        assert.equal((await state(second)).billed, 0);
        await call('editing', owner, {
          requestId: randomUUID(),
          operation: {
            type: 'state',
            id: second,
            revision: (await (await call('editing/' + second, owner)).json())
              .revision,
            state: 'Cancelled',
            reason: 'Cancelled',
          },
        });
        const settlement = {
          type: 'settle',
          project: second,
          paise: 50000,
          reason: 'Approved settlement',
        };
        await write(settlement, 403);
        await write(settlement, 422, owner);
        await write(
          {
            type: 'release',
            payment: p.id,
            project: second,
            paise: 7000,
            reason: 'Client credit',
          },
          200,
          owner,
        );
        await write(settlement, 200, owner);
        const final = await list();
        const cash = final.payments.reduce(
          (s: number, x: { amount: number }) => s + Math.round(x.amount * 100),
          0,
        );
        const applied = final.projects.reduce(
          (s: number, x: { paid: number }) => s + x.paid,
          0,
        );
        assert.deepEqual(
          [
            cash,
            applied,
            final.payments.find((x: { id: string }) => x.id === p.id).available,
          ],
          [117000, 110000, 7000],
        );
        const statement = await write({ type: 'statement' });
        assert.equal(
          (await (await call('documents/' + statement, owner)).json()).advance,
          70,
        );
        assert.equal(
          (await call('documents/' + statement, editor)).status,
          403,
        );
        assert.equal(
          (await (await call('records', editor)).json()).data.finance,
          undefined,
        );
        assert.equal(
          (await workspaceData.findOne({ _id: 'studio' }))!.data.bookings
            .length,
          old.bookings.length + 1,
        );

        // Reading a pre-allocation booking payment must never backfill records.
        const prior = {
          id: randomUUID(),
          bookingId: booking,
          milestoneId: milestone,
          amount: 0.01,
          date: '2026-01-01',
          kind: 'Payment' as const,
          mode: 'Cash',
          note: 'legacy',
          receiptId: randomUUID(),
        };
        await workspaceData.updateOne(
          { _id: 'studio' },
          { $push: { 'data.payments': prior }, $inc: { revision: 1 } },
        );
        const beforeRead = await workspaceData.findOne({ _id: 'studio' });
        assert.equal((await state(booking)).paid, 10001);
        await list();
        assert.deepEqual(
          await workspaceData.findOne({ _id: 'studio' }),
          beforeRead,
        );
        const similar = {
          type: 'collect',
          mode: 'Cash',
          date: prior.date,
          paise: 1,
          reference: '',
          note: '',
          splits: [],
        };
        await write(similar, 409);
        await write({ ...similar, confirmDuplicate: true });
        await write(
          {
            type: 'reverse',
            payment: prior.id,
            project: booking,
            milestone,
            paise: 1,
            kind: 'Refund',
            reason: 'correct',
          },
          200,
          owner,
        );
        assert.equal((await state(booking)).paid, 10000);
        const job = await (await call('editing/' + project, owner)).json();
        const split = job.tasks.find(
          (a: { _id: string }) => a._id && a.editing.accepted === 40,
        );
        await postTeam(split.memberId, approve(split._id));
        await postTeam(
          split.memberId,
          pay(6000, [{ assignment: split._id, amount: 6000 }], 'standalone'),
        );
        const w = (await workspaceData.findOne({ _id: 'studio' }))!;
        const expense = await call('commands', owner, {
          requestId: randomUUID(),
          revision: w.revision,
          command: {
            type: 'expense.create',
            vendor: 'Print',
            category: 'Printing',
            bookingId: '',
            jobId: project,
            date: '2026-01-01',
            total: 20,
            reference: 'print-01',
          },
        });
        assert.equal(expense.status, 200, await expense.text());
        const report = await (await call('reports', owner)).json();
        const result = report.projects.find(
          (p: { id: string }) => p.id === project,
        );
        assert.equal(result.vendor, 2000);
        assert.equal(result.billed, 150000);
        assert.equal(result.cash, result.paid - 6000);
        assert.equal(result.profit, 150000 - result.incurred);
      },
    );
    await t.test(
      'advance, salary, day and fixed rates, combined payments, claims, concurrent posting, corrections and private snapshots',
      async () => {
        const { workAssignments } = studioCollections(db);
        const member = randomUUID();
        await workspaceData.updateOne(
          { _id: 'studio' },
          {
            $push: {
              'data.settings.team': {
                id: member,
                name: 'Crew member',
                role: 'Freelancer',
              },
            },
          },
        );
        const send = (op: object, status = 200) => postTeam(member, op, status);
        const advance = await send(pay(8000, [], 'early', true));
        assert.equal(
          (await ledger()).payments.find(
            (p: { id: string }) => p.id === advance,
          ).available,
          8000,
        );
        const original = await workAssignments.findOne({
          status: 'Completed',
          'scope.kind': 'booking',
        });
        assert.ok(original);
        const activeBooking = (await workspaceData.findOne({
          _id: 'studio',
        }))!.data.bookings.find((b) => b.status === 'Confirmed')!;
        const make = async (role: string) => {
          const key = randomUUID();
          await workAssignments.insertOne({
            ...original,
            _id: key,
            memberId: member,
            memberName: 'Crew member',
            role,
            intervals: original.intervals.slice(0, 1),
            scope: {
              kind: 'booking',
              projectId: activeBooking.id,
              eventId: original.intervals[0].eventId,
            },
            accepted: [original.intervals[0].eventId],
          });
          return key;
        };
        const photo = await make('Photographer'),
          video = await make('Videographer'),
          other = await make('Assistant');
        await send({
          type: 'basis',
          basis: 'Fixed salary',
          reason: 'Internal',
        });
        assert.equal((await cost(photo)).committed, 0);
        await send(terms(photo), 422);
        await send({ ...terms(photo), extra: true });
        await send({ type: 'basis', basis: 'Core partner', reason: 'Change' });
        await send(terms(video), 422);
        await send({ type: 'basis', basis: 'Freelancer', reason: 'Contract' });
        await send(terms(video, 'Day', 1.25), 422);
        await send(terms(video, 'Day', 1.5));
        await send(terms(other, 'Hour', 1.25, 101), 422);
        await send(terms(other, 'Hour', 1.25, 100));
        assert.equal((await cost(other)).earned, 125);
        assert.equal((await cost(video)).earned, 15000);
        const l = (assignment: string, amount: number) => ({
          assignment,
          amount,
        });
        await send(pay(10, [l(video, 10)]), 422);
        await send(approve(photo));
        await send(approve(video));
        const charge = {
          type: 'adjust',
          assignment: photo,
          amount: 2000,
          category: 'Travel',
          kind: 'Reimbursement',
          proof: 'TR-1',
          checked: true,
          reason: 'Rail',
        };
        const expenses = (await workspaceData.findOne({ _id: 'studio' }))!.data
          .expenses;
        await send(charge);
        await send(charge, 409);
        const expense = async (reference: string) => {
          const w = (await workspaceData.findOne({ _id: 'studio' }))!;
          return call('commands', owner, {
            requestId: randomUUID(),
            revision: w.revision,
            command: {
              type: 'expense.create',
              vendor: 'Taxi',
              category: 'Travel',
              bookingId: '',
              date: '2026-01-01',
              total: 20,
              reference,
            },
          });
        };
        assert.equal((await expense('tr-1')).status, 409);

        assert.deepEqual(
          (await workspaceData.findOne({ _id: 'studio' }))!.data.expenses,
          expenses,
        );
        await send({
          type: 'adjust',
          assignment: photo,
          amount: 3000,
          category: 'Extra hours',
          kind: 'Extra',
          reason: 'Approved',
        });
        await send({ type: 'apply', source: advance, lines: [l(photo, 5000)] });
        await send(
          { type: 'apply', source: advance, lines: [l(photo, 3001)] },
          422,
        );
        assert.equal((await expense('TR-2')).status, 200);
        await send({ ...charge, proof: 'tr-2' }, 422);
        const version = (await ledger()).version;
        const race = await Promise.all(
          [1, 2].map(() =>
            call('team-payments', owner, {
              member,
              operation: pay(5000, [l(video, 5000)]),
              requestId: randomUUID(),
              version,
            }),
          ),
        );
        assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
        await send(pay(5000, [l(video, 5000)]), 409);
        await send(pay(-1, []), 422);
        await send(pay(100, [l(original._id, 100)]), 404);
        await send(pay(2, [l(photo, 1), l(photo, 1)]), 422);
        const both = pay(
          20000,
          [l(photo, 10000), l(video, 10000)],
          'team-combined',
        );
        const token = randomUUID();
        const voucher = await postTeam(member, both, 200, token);
        assert.equal(
          await postTeam(member, both, 200, token, version),
          voucher,
        );
        assert.equal((await cost(video)).due, 0);
        await send(pay(10, [], 'team-combined', true), 409);
        const paper = async (key: string) =>
          (await call('team-payments/' + key, owner)).json();
        const snap = await paper(voucher);
        assert.equal(snap.rows.length, 2);
        assert.equal(
          (await call('team-payments/' + voucher, manager)).status,
          403,
        );
        const rev = {
          type: 'reverse',
          source: voucher,
          assignment: photo,
          amount: 2500,
          kind: 'Correction',
          reason: 'Wrong amount',
        };
        const rt = randomUUID();
        await postTeam(member, rev, 200, rt);
        await postTeam(member, rev, 200, rt);
        await send({ ...rev, amount: 7501 }, 422);
        await send({
          ...rev,
          assignment: video,
          amount: 500,
          kind: 'Release to advance',
        });
        assert.deepEqual(await paper(voucher), snap);
        const statement = await paper(
          await send({ type: 'issue', kind: 'Member statement' }),
        );
        assert.deepEqual(
          [
            statement.approved,
            statement.paid,
            statement.outstanding,
            statement.credit,
          ],
          [30000, 30500, 3000, 3500],
        );
        assert.equal(
          statement.paid - statement.credit,
          statement.approved - statement.outstanding,
        );
        assert.equal(JSON.stringify(statement).includes('Legacy'), false);
        for (const kind of ['Payment acknowledgement', 'Settlement summary'])
          assert.equal(
            (
              await paper(
                await send({
                  type: 'issue',
                  kind,
                  source: kind === 'Settlement summary' ? undefined : voucher,
                }),
              )
            ).title,
            kind,
          );
        for (const role of [manager, editor])
          assert.ok(
            !JSON.stringify(
              await (await call('records', role)).json(),
            ).includes('team-combined'),
          );
      },
    );
    await t.test(
      'fixed job scope across outputs, per-page earning and independent acceptance',
      async () => {
        const write = async (operation: object) => {
          const res = await call('editing', manager, {
            operation,
            requestId: randomUUID(),
          });
          const result = await res.json();
          assert.equal(res.status, 200, JSON.stringify(result));
          return result.id;
        };
        const outputs = ['Album', 'Reel', 'Photo'].map((name) => ({
          name,
          unit: name === 'Album' ? 'albums' : 'items',
          service: name,
          quantity: 2,
          source: 'https://example.test/input',
        }));
        const key = await write({
          type: 'create',
          name: 'Mixed',
          client: 'Test',
          outputs,
        });
        const load = async () =>
          await (await call('editing/' + key, manager)).json();
        const other = (await workspaceData.findOne({
          _id: 'studio',
        }))!.data.settings.team.find((m) => m.name === 'Another')!.id;
        const step = async (index: number, op: object) => {
          const j = await load();
          await write({
            id: key,
            revision: j.revision,
            output: j.outputs[index].id,
            ...op,
          });
        };
        for (const index of [0, 1, 2])
          await step(index, {
            type: 'assign',
            member: index === 0 ? other : id,
            due: '2027-01-02',
            quantity: 2,
          });
        const job = await load();
        const task = (n: number) =>
          job.tasks.find(
            (a: { scope: { eventId: string } }) =>
              a.scope.eventId === job.outputs[n].id,
          )._id;
        await postTeam(other, terms(task(0), 'Album page', 41, 100), 422);
        await postTeam(other, terms(task(0), 'Album page', 40, 100));
        await postTeam(id, { ...terms(task(1), 'Editing job'), propose: true });
        await postTeam(id, terms(task(1), 'Editing job'));
        await postTeam(id, terms(task(2)), 422);
        for (const n of [0, 1, 2]) {
          const args = { task: task(n), quantity: n === 0 ? 1 : 2 };
          await step(n, {
            type: 'submit',
            ...args,
            preview: 'https://example.test/output',
          });
          await step(n, { type: 'accept', ...args });
          assert.equal((await cost(task(0))).earned, 2000);
          assert.equal((await cost(task(1))).earned, n === 2 ? 10000 : 0);
          assert.equal((await cost(task(2))).earned, 0);
        }
      },
    );
    await t.test(
      'Phone enquiry to accepted photography quote, crew, delivery, payments and margin',
      async () => {
        const current = async () =>
          (await workspaceData.findOne({ _id: 'studio' }))!;
        const send = async (path: string, body: object) => {
          const r = await call(path, owner, {
            requestId: randomUUID(),
            ...body,
          });
          const result = await r.json();
          assert.equal(r.status, 200, JSON.stringify(result));
          return result;
        };
        const command = async (command: object) =>
          (
            await send('commands', {
              command,
              revision: (await current()).revision,
            })
          ).result.id as string;
        const client = {
          name: 'Flow test',
          phone: '',
          address: 'Surat',
          couple: '',
        };
        const leadId = await command({
          type: 'lead.create',
          client,
          source: 'Phone',
          request: 'Photos',
          followup: '2026-01-01',
        });
        const depositId = randomUUID();
        const quote = await command({
          type: 'quote.save',
          client,
          leadId,
          version: {
            events: [
              {
                name: 'Portrait',
                date: '2026-01-05',
                start: '09:00',
                end: '11:00',
                venue: 'Studio',
                coverage: ['Photography'],
              },
            ],
            deliverables: ['Reels'],
            price: 3100,
            paymentTerms: [
              { id: depositId, name: 'Reservation deposit', paymentTrigger: 'booking', mode: 'percentage', value: 5000 },
              { id: randomUUID(), name: 'On delivery', paymentTrigger: 'delivery', mode: 'remaining', value: 0 },
            ],
            discount: 100,
            extras: 0,
            terms: 'Terms',
            change: '',
          },
        });
        await sampleDefaults(studioCollections(db));
        await command({ type: 'quote.issue', id: quote, version: 1 });
        const booking = await command({
          type: 'quote.accept',
          clientAccepted: true,
          id: quote,
          version: 1,
        });
        const photo = (
          await send('assignments', {
            operation: {
              type: 'create',
              role: 'Photographer',
              memberId: id,
              scope: { kind: 'booking', projectId: booking },
            },
          })
        ).id;
        await postTeam(id, terms(photo));
        for (const [n, status] of [
          'Confirmed',
          'In progress',
          'Submitted',
          'Completed',
        ].entries())
          await send('assignments', {
            operation: { type: 'advance', id: photo, status, revision: n + 1 },
          });
        const key = (
          await (await call('editing?bookingId=' + booking, owner)).json()
        ).items[0].id;
        const job = async () =>
          await (await call('editing/' + key, owner)).json();
        const output = (await job()).outputs[0].id;
        const edit = async (op: object) =>
          send('editing', {
            operation: {
              id: key,
              output,
              revision: (await job()).revision,
              ...op,
            },
          });
        await edit({
          type: 'update',
          spec: {
            name: 'Reels',
            service: 'Reels',
            unit: 'reels',
            quantity: 1,
            due: '2026-01-09',
          },
        });
        await edit({
          type: 'assign',
          member: id,
          quantity: 1,
          due: '2026-01-09',
        });
        const task = (await job()).tasks[0]._id;
        await postTeam(id, terms(task));
        await edit({ type: 'submit', task, quantity: 1 });
        await edit({ type: 'accept', task, quantity: 1 });
        await edit({
          type: 'deliver',
          batch: (await job()).outputs[0].batches[0].id,
          recipient: 'Client',
          delivered: '2026-01-09',
          approval: {
            approver: 'Client',
            approvedOn: '2026-01-09',
            method: 'Call',
          },
          offline: 'Collected',
        });
        // Exercise the same billing route as the Studio booking dialog.
        const state = await current();
        const booked = state.data.bookings.find((b) => b.id === booking)!;
        const collect = {
          type: 'collect',
          paise: 30000,
          date: '2026-01-03',
          mode: 'UPI',
          note: '',
          reference: 'studio-advance',
          splits: [{ project: booking, milestone: depositId, paise: 30000 }],
        };
        await send('billing', {
          client: booked.clientId,
          revision: state.revision,
          operation: collect,
        });
        await command({ type: 'booking.complete', id: booking });
        for (const k of [photo, task]) await postTeam(id, approve(k));
        await postTeam(
          id,
          pay(
            20000,
            [photo, task].map((assignment) => ({ assignment, amount: 10000 })),
            'combined-flow',
          ),
        );
        const project = (
          await (await call('reports', owner)).json()
        ).projects.find((p: { id: string }) => p.id === booking);
        assert.deepEqual(
          [
            project.value,
            project.discount,
            project.profit,
            project.cash,
            project.due,
            project.teamDue,
          ],
          [300000, 10000, 280000, 10000, 270000, 0],
        );
      },
    );
    await t.test(
      'Phase 6 reconciles actual postings across every project and protects costs',
      async () => {
        for (const user of [manager, editor, portfolio]) {
          for (const path of ['reports', 'business-activity'])
            assert.equal((await call(path, user)).status, 403);
        }
        for (const user of [editor, portfolio])
          assert.equal((await call('dashboard', user)).status, 403);
        const ops = await call('dashboard', manager);
        assert.equal(ops.status, 200);
        assert.doesNotMatch(
          await ops.text(),
          /earned|approved|committed|salary|amount|rate"/,
        );
        const feed = await (await call('business-activity', owner)).json();
        assert.ok(feed.items.length);
        const res = await call('reports', owner);
        assert.equal(res.status, 200);
        const report: ReturnType<
          typeof import('../server/reporting.js').economics
        > = await res.json();
        const billing = await (await call('billing', owner)).json();
        const team = await ledger();
        const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
        assert.equal(report.projects.length, billing.projects.length);
        assert.ok(
          report.projects.some(
            (p) => p.cancelled && p.date && p.value !== null,
          ),
        );
        assert.ok(report.projects.some((p) => p.kind === 'Photography'));
        for (const p of report.projects) {
          const src = billing.projects.find(
            (x: { id: string }) => x.id === p.id,
          );
          assert.equal(p.billed, src.billed);
          assert.equal(p.paid, src.paid);
          assert.equal(
            p.profit,
            p.date && p.value !== null ? p.value - p.incurred : null,
          );
          assert.equal(
            sum(
              report.cash
                .filter((c) => c.type === 'Client' && c.project === p.id)
                .map((c) => c.amount),
            ),
            p.paid,
          );
        }
        const collected = sum(
          report.cash.filter((c) => c.type === 'Client').map((c) => c.amount),
        );
        const out = -sum(
          report.cash.filter((c) => c.type === 'Team').map((c) => c.amount),
        );
        assert.equal(
          collected,
          sum(
            billing.payments.map((p: { amount: number }) =>
              Math.round(p.amount * 100),
            ),
          ),
        );
        assert.equal(
          out,
          sum(team.payments.map((p: { net: number }) => p.net)),
        );
        assert.equal(
          sum(report.costs.map((c) => c.earned)),
          sum(team.rows.map((r: { earned: number }) => r.earned)),
        );
        console.log('Reconciliation in paise', {
          collected,
          out,
          earned: sum(report.costs.map((c) => c.earned)),
          due: sum(report.costs.map((c) => c.due)),
        });
      },
    );

    await t.test(
      'member catalogue isolates designations, preserves legacy capabilities and safely archives',
      async () => {
        const endpoint = 'members/catalogue';
        const role = { kind: 'role', label: '  Floor   Manager ' };
        const skill = { kind: 'skill', label: 'Sound Design' };
        assert.equal((await call(endpoint, manager, role)).status, 403);
        assert.equal((await call(endpoint, editor)).status, 403);
        for (const label of ['Video Editing', 'video   EDITOR', 'Custom'])
          assert.equal(
            (await call(endpoint, owner, { ...skill, label })).status,
            409,
          );
        const responses = await Promise.all([
          call(endpoint, owner, role),
          call(endpoint, owner, role),
        ]);
        assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
        assert.equal((await call(endpoint, owner, skill)).status, 201);
        assert.equal(
          (await call(endpoint, owner, { ...skill, label: 'sound   DESIGN' }))
            .status,
          409,
        );
        const list = await (await call(endpoint, owner)).json();
        assert.ok(
          list.some((o: { label: string }) => o.label === 'Floor Manager'),
        );
        const before = await users
          .find({}, { projection: { role: 1, memberId: 1 } })
          .toArray();
        const body = {
          ...item,
          name: 'Catalogue review',
          studioRole: 'Owner',
          skills: ['Video', skill.label],
        };
        const result = await call('members', owner, body);
        assert.equal(result.status, 201);
        const memberId = (await result.json()).id;
        const route = 'members/' + memberId;
        assert.equal(
          (
            await workspaceData.findOne({ _id: 'studio' })
          )?.data.settings.team.find((m) => m.id === memberId)?.role,
          'Freelancer',
        );
        assert.equal(
          (await call(endpoint, manager, { ...skill, archived: true }, 'PUT'))
            .status,
          403,
        );
        assert.equal(
          (await call(endpoint, owner, { ...skill, archived: true }, 'PUT'))
            .status,
          204,
        );
        assert.equal((await call('members', owner, body)).status, 422);
        const { studioRole, ...legacy } = body;
        assert.equal(
          (await call(route, owner, { ...legacy, revision: 1 }, 'PUT')).status,
          200,
        );
        const saved = await (await call(route, owner)).json();
        assert.equal(saved.studioRole, studioRole);
        assert.deepEqual(saved.roles, item.roles);
        assert.deepEqual(saved.skills, body.skills);
        const schedule = await (
          await call('assignments/schedule?month=2026-12', manager)
        ).json();
        const candidate = schedule.members.find(
          (m: { _id: string }) => m._id === memberId,
        );
        assert.deepEqual(candidate.roles, item.roles);
        assert.deepEqual(candidate.skills, body.skills);
        assert.equal(candidate.studioRole, undefined);
        assert.deepEqual(
          (await ledger()).members.find(
            (m: { id: string }) => m.id === memberId,
          ).skills,
          body.skills,
        );
        assert.ok(
          (
            await (
              await call('members?q=owner&role=Sound%20Design', owner)
            ).json()
          ).items.some((m: { id: string }) => m.id === memberId),
        );
        assert.equal(
          (await call(endpoint, owner, { ...skill, archived: false }, 'PUT'))
            .status,
          204,
        );
        assert.equal(
          (
            await call(
              route,
              owner,
              { ...body, studioRole: 'Floor Manager', revision: 2 },
              'PUT',
            )
          ).status,
          200,
        );
        assert.deepEqual(
          await users
            .find({}, { projection: { role: 1, memberId: 1 } })
            .toArray(),
          before,
        );
      },
    );
    await t.test(
      'revoke all checks the password and invalidates independent sessions only for this account',
      async () => {
        const second = await login('owner');
        assert.notEqual(owner, second);
        const revoke = (currentPassword: string) =>
          call('sessions/revoke-all', owner, { currentPassword });
        assert.equal((await revoke('incorrect')).status, 403);
        for (const cookie of [owner, second])
          assert.equal((await call('session', cookie)).status, 200);
        assert.equal((await revoke(password)).status, 204);
        // Replay the original cookies independently of the browser's cookie clearing.
        for (const cookie of [owner, second])
          assert.equal((await call('session', cookie)).status, 401);
        assert.equal((await call('session', manager)).status, 200);
      },
    );
  },
);
