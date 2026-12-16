import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { crewRoles, crewRequirements } from '../server/crew.js';
import { commandSchema } from '../server/workspaceCommands.js';
import { draft, event, fixture } from './crewFixture.js';

const enabled = { skip: !process.env.IAM_TEST_MONGODB_URI };
const custom = { code: 'custom', label: 'Lighting Assistant', quantity: 1 };
const candid = { code: 'candidPhotographer', quantity: 2 };
const save = (...groups: object[][]) => ({
  ...draft,
  version: {
    ...draft.version,
    events: groups.map((crewRequirements) => ({ ...event, crewRequirements })),
  },
});

test('crew constraints and canonical labels are enforced across events', () => {
  const rows = Object.entries(crewRoles).map(([code]) => ({
    code,
    quantity: 1,
    label: 'ignored',
  }));
  assert.deepEqual(
    crewRequirements.parse(rows).map((r) => r.label),
    Object.values(crewRoles),
  );
  for (const quantity of [-1, 0, 1.5, 100, '2', null, NaN])
    assert.equal(
      crewRequirements.safeParse([{ ...custom, quantity }]).success,
      false,
    );
  for (const label of [
    ' ',
    'a'.repeat(65),
    'x\ny',
    ' CANDID    photographer ',
    'lighting assistant',
  ])
    assert.equal(
      crewRequirements.safeParse([custom, { ...custom, label }]).success,
      false,
    );
  for (const row of [
    { ...custom, memberId: 'x' },
    { ...custom, rate: 1 },
    { code: 'other', quantity: 3 },
  ])
    assert.equal(crewRequirements.safeParse([row]).success, false);
  assert.equal(crewRequirements.safeParse([candid, candid]).success, false);
  const full = { ...custom, quantity: 99 };
  assert.ok(
    commandSchema.safeParse(save([full], [full], [{ ...custom, quantity: 52 }]))
      .success,
  );
  assert.equal(
    commandSchema.safeParse(save([full], [full], [{ ...custom, quantity: 53 }]))
      .success,
    false,
  );
});

test(
  'accept an older revision once, staff vacancies, preserve history and enforce access',
  enabled,
  async (t) => {
    const { send, call, current, c, members } = await fixture(t);
    const id = await send(draft);
    await send({ type: 'quote.issue', id, version: 1 });
    const original = (await current()).data.documents[0];
    assert.equal(original.crewLayout, undefined);
    const next = save([candid, custom], [custom]);
    next.version.change = 'Staffing';
    await send({ ...next, id }, 'manager');
    await send({ type: 'quote.issue', id, version: 2 });
    await send(
      { ...draft, id, version: { ...draft.version, change: 'outdated' } },
      'owner',
      422,
    );
    await send({
      ...next,
      id,
      version: {
        ...next.version,
        events: [{ ...event, crewRequirements: [] }],
      },
    });
    const before = await current();
    const command = { type: 'quote.accept', id, version: 2 };
    for (const role of ['editor', 'portfolio-editor'])
      await send(command, role, 403);
    const body = {
      command,
      revision: before.revision,
      requestId: randomUUID(),
    };
    const replies = await Promise.all([
      call('commands', body),
      call('commands', body),
      call('commands', { ...body, requestId: randomUUID() }),
    ]);
    assert.ok(replies.every((r) => [200, 409].includes(r.status)));
    assert.ok(replies.some((r) => r.ok));
    const bookingId = await send(command);
    await send({ ...command, version: 3 }, 'owner', 422);
    const data = (await current()).data;
    assert.deepEqual(data.documents[0], original);
    assert.equal(data.documents[1].crewLayout, 1);
    assert.equal(data.documents.length, 3);
    assert.equal(data.bookings.length, 1);
    const booking = data.bookings[0];
    assert.equal(booking.total, 35000);
    assert.equal(
      booking.milestones.reduce((n, x) => n + x.amount, 0),
      35000,
    );
    assert.deepEqual(booking.events, data.quotes[0].versions[1].events);
    assert.equal(booking.events[0].crew.length, 0);
    const slots = await c.workAssignments.find().toArray();
    assert.equal(slots.length, 4);
    assert.equal(new Set(slots.map((a) => a.crewPositionKey)).size, 4);
    for (const a of slots) {
      assert.equal(a.status, 'Vacant');
      assert.equal(a.memberId, undefined);
      assert.equal(a.scope.projectId, bookingId);
      assert.equal(a.scope.eventId, a.intervals[0].eventId);
      assert.equal(a.history.length, 1);
    }
    assert.equal(
      await c.workspaceAudit.countDocuments({
        projectId: bookingId,
        'crew.positions': 4,
      }),
      1,
    );
    assert.equal(await c.teamLedger.countDocuments(), 0);
    assert.equal(
      (await call('assignments?view=Unassigned', undefined, 'editor')).status,
      403,
    );
    const [one, two] = slots.filter((a) => a.role === 'Candid Photographer');
    await assert.rejects(
      c.workAssignments.insertOne({ ...one, _id: randomUUID() }),
      /duplicate key/,
    );
    async function op(operation: object, status = 200) {
      const r = await call(
        'assignments',
        { requestId: randomUUID(), operation },
        'manager',
      );
      const json = await r.json();
      assert.equal(r.status, status, JSON.stringify(json));
      return json.id;
    }
    for (const slot of [one, two])
      await op({
        type: 'assign',
        id: slot._id,
        revision: 1,
        memberId: members[0].id,
      });
    await op(
      { type: 'edit', id: one._id, revision: 2, role: 'Different' },
      422,
    );
    await op({
      type: 'advance',
      id: one._id,
      revision: 2,
      status: 'Confirmed',
    });
    await op(
      { type: 'advance', id: two._id, revision: 2, status: 'Confirmed' },
      422,
    );
    const replacement = await op({
      type: 'replace',
      id: one._id,
      revision: 3,
      memberId: members[1].id,
      reason: 'Swap',
    });
    const successor = await c.workAssignments.findOne({ _id: replacement });
    assert.ok(successor?.crewSource);
    assert.equal(successor.crewPositionKey, undefined);
    await op({
      type: 'cancel',
      id: two._id,
      revision: 2,
      reason: 'Cancelled position',
    });
    await send(command);
    assert.equal(await c.workAssignments.countDocuments(), 5);
    await send({
      type: 'booking.change',
      id: bookingId,
      reason: 'overnight',
      change: {
        kind: 'schedule',
        eventId: one.scope.eventId,
        date: event.date,
        start: '23:00',
        end: '02:00',
        endDate: '2027-01-17',
        venue: 'New venue',
      },
    });
    assert.equal(
      (await c.workAssignments.findOne({ _id: replacement }))?.intervals[0].end,
      '2027-01-17T02:00',
    );
    await send({
      type: 'booking.change',
      id: bookingId,
      reason: 'Cancelled',
      change: { kind: 'cancel' },
    });
    assert.equal(
      await c.workAssignments.countDocuments({
        status: { $in: ['Confirmed', 'Vacant', 'Planned'] },
      }),
      0,
    );
    assert.deepEqual((await current()).data.documents, data.documents);
  },
);

test(
  'a rejected second vacancy rolls back the booking, order, receipt and all inserts',
  enabled,
  async (t) => {
    const { db, c, current, send } = await fixture(t);
    const id = await send(save([candid]));
    const before = await current();
    await db.command({
      collMod: 'workAssignments',
      validator: { 'crewSource.position': { $ne: 2 } },
    });
    const accept = { type: 'quote.accept', id, version: 1 };
    await send(accept, 'owner', 500);
    assert.deepEqual(await current(), before);
    assert.equal(await c.workAssignments.countDocuments(), 0);
    await db.command({ collMod: 'workAssignments', validator: {} });
    await send(accept);
    assert.equal(await c.workAssignments.countDocuments(), 2);
  },
);

test(
  'legacy conversion opens no positions and maximum-size concurrent versions have one winner',
  enabled,
  async (t) => {
    const { current, send, call, c } = await fixture(t);
    const old = await send(draft);
    await send({ type: 'quote.accept', id: old, version: 1 });
    assert.equal(await c.workAssignments.countDocuments(), 0);
    const full = save(
      ...[99, 99, 52].map((quantity) => [{ ...candid, quantity }]),
    );
    const id = await send(full);
    await send({
      ...full,
      id,
      version: { ...full.version, change: 'Updated' },
    });
    const revision = (await current()).revision;
    const responses = await Promise.all(
      [1, 2].map((version) =>
        call('commands', {
          command: { type: 'quote.accept', id, version },
          requestId: randomUUID(),
          revision,
        }),
      ),
    );
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    assert.equal(await c.workAssignments.countDocuments(), 250);
    assert.equal((await current()).data.bookings.length, 2);
  },
);
