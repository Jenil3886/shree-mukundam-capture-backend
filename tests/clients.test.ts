import { sampleDefaults } from './estimateDefaultsFixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { draft, fixture } from './crewFixture.js';
import { netReceived, outstanding, toPaise } from '../server/workspaceModel.js';
import { report } from '../server/billing.js';
const enabled = { skip: !process.env.IAM_TEST_MONGODB_URI };
test(
  'Client scope, literal search, deterministic cursors and least privilege',
  enabled,
  async (t) => {
    const { origin, c, call } = await fixture(t);
    const clients = Array.from({ length: 52 }, (_, i) => ({
      ...draft.client,
      name: i === 0 ? 'અનિતા પટેલ' : i === 1 ? 'A.b [Test]' : 'Mira',
      id: randomUUID(),
      couple: 'profile-only',
      internal: 'private-canary',
    }));
    await c.workspaceData.updateOne(
      { _id: 'studio' },
      { $set: { 'data.clients': clients } },
    );
    assert.equal((await fetch(origin + '/api/workspace/clients')).status, 401);
    for (const role of ['portfolio-editor', 'editor']) {
      for (const path of ['clients', 'clients/' + clients[0].id]) {
        assert.equal((await call(path, undefined, role)).status, 403);
      }
    }
    for (const role of ['owner', 'manager']) {
      const res = await call(
        'clients?q=' + encodeURIComponent('પટેલ'),
        undefined,
        role,
      );
      assert.equal(res.status, 200);
      assert.match(res.headers.get('cache-control')!, /no-store/);
      const result = await res.json();
      assert.equal(result.items.length, 1);
      assert.equal(result.items[0].id, clients[0].id);
      assert.doesNotMatch(
        JSON.stringify(result),
        /profile-only|private-canary/,
      );
      const detail = await call('clients/' + clients[0].id, undefined, role);
      assert.equal(detail.status, 200);
      assert.doesNotMatch(await detail.text(), /Mira|private-canary/);
    }
    for (const query of ['limit=51', 'q=a&q=b', 'role=owner', 'after=%24x'])
      assert.equal((await call('clients?' + query)).status, 400);
    assert.equal((await call('clients?after=' + randomUUID())).status, 409);
    assert.equal((await call('clients/' + randomUUID())).status, 404);
    assert.equal((await (await call('clients?q=.')).json()).items.length, 1);
    let next = null;
    const ids: string[] = [];
    do {
      const res = await (
        await call('clients?q=mIrA&limit=13' + (next ? '&after=' + next : ''))
      ).json();
      assert.ok(res.items.length <= 13);
      ids.push(...res.items.map((r: { id: string }) => r.id));
      next = res.next;
    } while (next);
    assert.deepEqual(
      ids,
      clients
        .slice(2)
        .map((x) => x.id)
        .sort(),
    );
  },
);
test(
  'Client creation returns only an atomic receipt, retries are idempotent and concurrent writers conflict',
  enabled,
  async (t) => {
    const { call, current } = await fixture(t);
    const make = () => ({
      requestId: randomUUID(),
      revision: 1,
      command: { type: 'client.create', client: draft.client },
    });
    const path = 'commands?response=receipt';
    const inputs = [make(), make()];
    const writes = await Promise.all(inputs.map((body) => call(path, body)));
    assert.deepEqual(writes.map((w) => w.status).sort(), [200, 409]);
    const i = writes.findIndex((w) => w.ok);
    const expected = {
      revision: 2,
      result: { id: (await current()).data.clients[0].id },
    };
    assert.deepEqual(await writes[i].json(), expected);
    assert.deepEqual(await (await call(path, inputs[i])).json(), expected);
    assert.equal((await current()).data.clients.length, 1);
  },
);
test(
  'Directory and profile match booking, ledger and reversal rules without changing issued history',
  enabled,
  async (t) => {
    const { call, c, current, send } = await fixture(t);
    await sampleDefaults(c);
    const id = await send(draft);
    await send({ type: 'quote.issue', id, version: 1 });
    const booking = await send({
      type: 'quote.accept',
      id,
      version: 1,
      clientAccepted: true,
    });
    const { data } = await current();
    const clientId = data.clients[0].id;
    const base = {
      bookingId: booking,
      milestoneId: 'delivery',
      date: '2026-12-23',
      mode: 'UPI',
      note: '',
      kind: 'Payment' as const,
    };
    const first = randomUUID();
    data.payments = Array.from({ length: 26 }, (_, i) => ({
      ...base,
      amount: 110.25,
      receiptId: randomUUID(),
      id: i === 0 ? first : randomUUID(),
    }));
    data.payments.push({
      ...base,
      id: randomUUID(),
      receiptId: randomUUID(),
      amount: -10.01,
      kind: 'Refund',
      reverses: first,
      clientId,
      splits: [{ project: booking, milestone: 'delivery', paise: -1001 }],
    });
    await c.workspaceData.updateOne({ _id: 'studio' }, { $set: { data } });
    const original = await current();
    const paid = toPaise(netReceived(data, booking)),
      due = toPaise(outstanding(data, data.bookings[0]));
    const row = (await (await call('clients')).json()).items[0];
    assert.equal(row.receivedPaise, paid);
    assert.equal(row.outstandingPaise, due);
    const path = 'clients/' + clientId;
    const view = await (await call(path)).json();
    assert.equal(view.bookings[0].balancePaise, due);
    assert.equal(view.estimates[0].totalPaise, 3500000);
    assert.equal(view.account.totals.paid, paid);
    assert.equal(
      view.account.projects[0].remaining,
      report(data, []).projects[0].remaining,
    );
    assert.equal(view.account.payments.length, 25);
    const more = await (await call(path + '?payments=2')).json();
    assert.equal(more.account.payments.length, 2);
    assert.equal(more.account.payments[1].remainingSplits[0].paise, 10024);
    assert.deepEqual(
      (await (await call(path + '?mode=Cash')).json()).account.payments,
      [],
    );
    assert.deepEqual(await current(), original);
    await c.workspaceData.updateOne(
      { _id: 'studio' },
      { $set: { 'data.bookings.0.status': 'Cancelled' } },
    );
    const cancelled = (await (await call('clients')).json()).items[0];
    assert.equal(cancelled.receivedPaise, paid);
    assert.equal(cancelled.outstandingPaise, 0);
    const csv = await (await call(path + '?exportPage=2')).json();
    assert.equal(csv.total, 27);
    assert.equal(csv.items.length, 2);
    assert.doesNotMatch(
      JSON.stringify(csv),
      /receiptId|clientId|remainingSplits|reference/,
    );
    const bookings = Array.from({ length: 26 }, () => ({
      ...data.bookings[0],
      id: randomUUID(),
    }));
    await c.workspaceData.updateOne(
      { _id: 'studio' },
      { $set: { 'data.bookings': bookings } },
    );
    const many = await (await call(path)).json();
    assert.equal(many.account.projects.length, 25);
    assert.equal(many.jobs.items.length, 25);
    assert.equal(many.bookings.length, 25);
    const last = await (await call(path + '?bookings=2&jobs=2')).json();
    assert.equal(last.jobs.items.length, 1);
    assert.equal(last.bookings[0].id, bookings[25].id);
    const targets = await (await call(path + '?projectPage=2')).json();
    assert.equal(targets.total, 26);
    assert.equal(targets.items[0].id, bookings[25].id);
  },
);
