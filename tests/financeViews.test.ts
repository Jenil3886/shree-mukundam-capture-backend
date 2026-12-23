import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, draft } from './crewFixture.js';
import { sampleDefaults } from './estimateDefaultsFixture.js';
test('Scoped history, expenses and account directory retain permission boundaries and exact totals', async (t) => {
  const { c, send, call, current, origin } = await fixture(t);
  await sampleDefaults(c);
  const id = await send(draft);
  await send({ type: 'quote.issue', id, version: 1 });
  const booking = await send({
    type: 'quote.accept',
    id,
    version: 1,
    clientAccepted: true,
    advanceException: 'Deferred payment agreed',
  });
  const date = '2027-01-16';
  await send({
    type: 'payment.record',
    bookingId: booking,
    milestoneId: 'delivery',
    amount: 100.25,
    date,
    mode: 'UPI',
    note: 'Synthetic payment',
    kind: 'Payment',
  });
  const expense = await send({
    type: 'expense.create',
    vendor: 'Studio Vendor',
    category: 'Travel',
    total: 103.75,
    date,
    bookingId: booking,
  });
  const command = {
    requestId: randomUUID(),
    revision: (await current()).revision,
    command: { type: 'expense.pay', id: expense, date, amount: 45.25 },
  };
  const receipt = await (
    await call('commands?response=receipt', command)
  ).json();
  assert.ok(receipt.result.id);
  assert.equal(receipt.data, undefined);
  assert.deepEqual(
    await (await call('commands?response=receipt', command)).json(),
    receipt,
  );
  const w = await current();
  for (const path of [
    'billing?view=history',
    'billing?view=legacy',
    'billing?view=expenses',
    'billing?view=options',
    'billing?view=allocation&who=' + w.data.clients[0].id,
    'team/directory',
    'team/roster',
  ]) {
    assert.equal((await fetch(origin + '/api/workspace/' + path)).status, 401);
    for (const role of ['editor', 'portfolio-editor'])
      assert.equal((await call(path, undefined, role)).status, 403);
    const result = await call(path, undefined, 'manager');
    assert.equal(result.status, path === 'team/roster' ? 403 : 200);
    const body = await result.text();
    assert.doesNotMatch(
      body,
      /passwordHash|privateNotes|internalCost|replays|credentials/,
    );
    if (path === 'team/directory') assert.doesNotMatch(body, /owner@example/);
  }
  const ledger = 'team-payments?view=list';
  assert.equal((await fetch(origin + '/api/workspace/' + ledger)).status, 401);
  for (const role of ['manager', 'editor', 'portfolio-editor'])
    assert.equal((await call(ledger, undefined, role)).status, 403);
  assert.equal((await call(ledger + '&page=-1')).status, 400);
  const first = await (await call(ledger)).json();
  assert.equal(first.pageInfo.current, 0);
  assert.deepEqual(first.rates, []);
  assert.ok(first.rows.length <= 12);
  const get = async (path: string) =>
    (await call('billing?view=' + path)).json();
  assert.equal((await get('history')).totals.paid, 10025);
  assert.equal((await get('history&q=notfound')).totals.visible, 0);
  assert.equal((await get('history&q=synthetic')).count, 1);
  assert.equal((await get('legacy')).vendor, 58.5);
  assert.equal(
    (await get('expenses&tab=Vendor+Payables')).data.totals.due,
    5850,
  );
  assert.equal((await get('expenses&q=missing')).total, 0);
  assert.equal((await call('billing?view=history&page=0')).status, 400);
  assert.equal((await current()).revision, w.revision);
});
