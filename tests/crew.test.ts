import { sampleDefaults } from './estimateDefaultsFixture.js';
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
    await sampleDefaults(c);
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
    const command = {
      type: 'quote.accept',
      clientAccepted: true,
      id,
      version: 2,
    };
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
    await sampleDefaults(c);
    const id = await send(save([candid]));
    await send({ type: 'quote.issue', id, version: 1 });
    const before = await current();
    await db.command({
      collMod: 'workAssignments',
      validator: { 'crewSource.position': { $ne: 2 } },
    });
    const accept = {
      type: 'quote.accept',
      clientAccepted: true,
      id,
      version: 1,
    };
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
    await sampleDefaults(c);
    const old = await send(draft);
    await send({ type: 'quote.issue', id: old, version: 1 });
    await send({
      type: 'quote.accept',
      clientAccepted: true,
      id: old,
      version: 1,
    });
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
    await send({ type: 'quote.issue', id, version: 1 });
    await send({ type: 'quote.issue', id, version: 2 });
    const revision = (await current()).revision;
    const responses = await Promise.all(
      [1, 2].map((version) =>
        call('commands', {
          command: { type: 'quote.accept', clientAccepted: true, id, version },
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

test('approved defaults are inherited at draft creation and never backfill issued revisions', enabled, async (t) => {
  const { send, call, current, c } = await fixture(t);
  const create = {
    ...draft,
    version: { ...draft.version, paymentTerms: undefined, price: 100, extras: 0.08, discount: 0.07 },
  };
  await sampleDefaults(c);
  const proposal = await c.estimateCatalog.findOne({ 'value.preset': 'Studio default' });
  assert.ok(proposal?.value.kind === 'proposal');
  await c.estimateCatalog.updateOne({ _id: proposal._id }, { $set: { 'value.approvedStandard': false } });
  const legacyId = await send(create);
  assert.equal((await current()).data.quotes.find((q) => q.id === legacyId)?.versions[0].paymentTerms, undefined);
  const issue = (id: string, version = 1) => ({ type: 'quote.issue', id, version });
  await send(issue(legacyId), 'owner', 422);
  const writeDefaults = (value: object, revision: number, role = 'owner') =>
    call('structured-estimates/defaults', { requestId: randomUUID(), id: proposal.id, revision, value }, role);
  const invalidTerms = proposal.value.paymentTerms!.slice(0, 1);
  assert.equal((await writeDefaults({ ...proposal.value, paymentTerms: invalidTerms }, proposal.revision)).status, 422);
  assert.equal((await writeDefaults(proposal.value, proposal.revision, 'manager')).status, 403);
  assert.equal((await writeDefaults(proposal.value, proposal.revision)).status, 200);
  const id = await send(create);
  const inherited = (await current()).data.quotes.find((q) => q.id === id)!.versions[0].paymentTerms!;
  assert.deepEqual(inherited.map(({ mode, ...term }) => [mode, term]), proposal.value.paymentTerms!.map((term) => ['percentage', term]));
  await send(issue(legacyId), 'owner', 422);

  // New settings revisions affect later drafts, while the saved terms stay fixed.
  const updatedDefault = {
    ...proposal.value,
    paymentTerms: [{ ...proposal.value.paymentTerms![0], value: 10000, name: 'Updated default' }],
  };
  assert.equal((await writeDefaults(updatedDefault, proposal.revision + 1)).status, 200);
  const future = await send(create);
  assert.equal((await current()).data.quotes.find((q) => q.id === future)?.versions[0].paymentTerms?.[0].name, 'Updated default');

  const documentId = await send(issue(id));
  const snapshot = (await current()).data.documents.find((doc) => doc.id === documentId)!;
  assert.equal(snapshot.total, 100.01);
  assert.deepEqual(snapshot.paymentSchedule?.map((term) => term.amount), [33.33, 33.33, 33.35]);

  // Simulate a pre-snapshot issued revision in the isolated test database.
  const state = await current();
  const index = state.data.documents.findIndex((doc) => doc.id === documentId);
  await c.workspaceData.updateOne({ _id: 'studio' }, {
    $unset: { ['data.documents.' + index + '.paymentSchedule']: '' },
  });
  const historical = structuredClone((await current()).data.documents[index]);
  const accept = (version: number) => ({ type: 'quote.accept', id, version, clientAccepted: true });
  await send(accept(1), 'owner', 422);
  assert.equal((await current()).data.bookings.length, 0);

  await send({ ...create, id, version: {
    ...create.version,
    change: 'Reconciled payment terms with the client',
    paymentTerms: [{ id: randomUUID(), name: 'Client-approved handover', mode: 'percentage', value: 10000, paymentTrigger: 'delivery' }],
  } });
  const revisionId = await send(issue(id, 2));
  await send(accept(2));
  const final = (await current()).data;
  const revisedSchedule = final.documents.find((doc) => doc.id === revisionId)?.paymentSchedule;
  assert.deepEqual(final.documents[index], historical);
  assert.deepEqual(final.bookings[0].milestones, revisedSchedule);
  assert.equal(final.bookings[0].milestones[0].amount, 100.01);
  assert.equal(final.payments.length, 0);
});

test('ordinary estimates separate acceptance, credit allocation and confirmation', enabled, async (t) => {
  const { send, call, current, c } = await fixture(t);
  await sampleDefaults(c);
  const id = await send({
    ...draft,
    version: { ...draft.version, paymentTerms: [
      { id:randomUUID(), name:'Booking Advance', paymentTrigger:'booking', mode:'percentage', value:1000 },
      { id:randomUUID(), name:'Event Completion Payment', paymentTrigger:'event-end', mode:'percentage', value:5000 },
      { id:randomUUID(), name:'Final Delivery Payment', paymentTrigger:'delivery', mode:'percentage', value:4000 },
    ] },
  });
  await send({type:'quote.issue',id,version:1,separateBookingConfirmation:true});
  const accept = {type:'quote.accept', id, version:1, clientAccepted:true};
  await send(accept,'owner',422);
  await send({...accept,recordOnly:true});
  const accepted = await current();
  assert.equal(accepted.data.quotes[0].accepted,1);
  assert.equal(accepted.data.bookings.length,0);
  const clientId = accepted.data.quotes[0].clientId;
  const collection = await call('billing',{client:clientId, revision:accepted.revision, requestId:randomUUID(), operation:{
    type:'collect', paise:100000, date:'2026-12-17',mode:'Bank Transfer',reference:'partial advance',note:'',splits:[],
  }});
  assert.equal(collection.status,200,await collection.text());
  const payment = (await current()).data.payments[0];
  const confirm = {...accept, advancePayments:[payment.id]};
  await send(confirm,'owner',422);
  await send({...confirm,advanceException:'Approved shortfall'},'manager',422);
  const booked=await send({...confirm,advanceException:'Approved shortfall'});
  const final=await current();
  assert.equal(final.data.bookings[0].id,booked);
  assert.equal(final.data.payments.length,1);
  assert.equal(final.data.payments[0].splits?.[0].paise,100000);
  assert.equal(final.data.documents.find(d=>d.id===final.data.bookings[0].orderId)?.received,1000);
  assert.equal(await c.workspaceAudit.countDocuments({action:'quote.bookingConfirmed'}),1);
});
