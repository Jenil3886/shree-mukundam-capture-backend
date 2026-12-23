import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, draft } from './crewFixture.js';
const enabled = { skip: !process.env.IAM_TEST_MONGODB_URI };
test(
  'Client picker projects contacts, handles selected and cursor, enforces IAM',
  enabled,
  async (t) => {
    const { call, c } = await fixture(t);
    const clients = Array.from({ length: 61 }, (_, i) => ({
      ...draft.client,
      id: randomUUID(),
      name: 'Name ' + i,
      couple: i === 0 ? 'દીપ' : '',
      private: 'hidden',
    }));
    await c.workspaceData.updateOne(
      { _id: 'studio' },
      { $set: { 'data.clients': clients } },
    );
    for (const role of ['editor', 'portfolio-editor'])
      assert.equal(
        (await call('clients/options', undefined, role)).status,
        403,
      );
    const first = await (
      await call('clients/options', undefined, 'manager')
    ).json();
    assert.equal(first.items.length, 25);
    assert.doesNotMatch(JSON.stringify(first), /hidden|Paise|bookingCount/);
    const second = await (
      await call('clients/options?after=' + first.next)
    ).json();
    assert.equal(
      new Set([...first.items, ...second.items].map((x) => x.id)).size,
      50,
    );
    const found = await (
      await call(
        'clients/options?q=' +
          encodeURIComponent('દીપ') +
          '&selected=' +
          clients[60].id,
      )
    ).json();
    assert.equal(found.items.length, 1);
    assert.equal(found.selected.id, clients[60].id);
  },
);
test(
  'Enquiries filter before paging and return only matching contacts',
  enabled,
  async (t) => {
    const { call, c } = await fixture(t);
    const clients = Array.from({ length: 28 }, (_, i) => ({
      ...draft.client,
      id: randomUUID(),
      name: 'Lead ' + i,
      address: 'unrelated',
    }));
    const leads = clients.map((x, i) => ({
      id: randomUUID(),
      clientId: x.id,
      request: 'Test',
      followup: '2027-01-01',
      source: i ? 'Phone' : 'Website',
    }));
    await c.workspaceData.updateOne(
      { _id: 'studio' },
      { $set: { 'data.clients': clients, 'data.leads': leads } },
    );
    await c.workspaceData.updateOne(
      { _id: 'studio' },
      { $set: { 'data.clients.0.phone': '9000000001' } },
    );
    assert.deepEqual(
      await (await call('clients/options', { phone: '+91 9000000001' })).json(),
      { duplicate: true },
    );
    assert.deepEqual(
      await (
        await call('clients/options', {
          phone: '9000000001',
          draftId: clients[0].id,
        })
      ).json(),
      { duplicate: false, selected: clients[0].id },
    );
    assert.equal(
      (await call('clients/options', { phone: '9000000001' }, 'editor')).status,
      403,
    );
    const path = 'sales/enquiries';
    assert.equal((await call(path, undefined, 'editor')).status, 403);
    const result = await (
      await call(path + '?filter=Phone&page=2', undefined, 'manager')
    ).json();
    assert.equal(result.total, 27);
    assert.equal(result.data.clients.length, 2);
    assert.doesNotMatch(JSON.stringify(result), /unrelated/);
    assert.equal((await (await call(path + '?q=Lead%2027')).json()).total, 1);
    assert.equal(
      (await (await call(path + '?followup=2026-01-01')).json()).total,
      0,
    );
    assert.equal(
      (await (await call(path + '?status=Converted')).json()).total,
      0,
    );
    assert.equal(
      (await (await call(path + '?lead=' + leads[0].id)).json()).data.leads[0]
        .id,
      leads[0].id,
    );
  },
);
test(
  'Estimate rows show only authorized matching summaries',
  enabled,
  async (t) => {
    const { send, call } = await fixture(t);
    const id = await send(draft);
    const path = 'sales/estimates';
    for (const role of ['editor', 'portfolio-editor'])
      assert.equal((await call(path, undefined, role)).status, 403);
    const result = await (
      await call(path + '?filter=Drafts', undefined, 'manager')
    ).json();
    assert.equal(result.data.estimateRows[0].id, id);
    assert.doesNotMatch(
      JSON.stringify(result),
      /terms|versions|phone|address|crew/,
    );
    assert.equal(
      (await (await call(path + '?filter=Accepted')).json()).total,
      0,
    );
  },
);
import { sampleDefaults } from './estimateDefaultsFixture.js';
test(
  'Older issued revision survives edits, receipt replay and concurrent booking attempts',
  enabled,
  async (t) => {
    const { c, send, current, call } = await fixture(t);
    await sampleDefaults(c);
    const id = await send(draft);
    await send({ type: 'quote.issue', id, version: 1 });
    const original = (await current()).data.documents[0];
    await send({
      ...draft,
      id,
      baseVersion: 1,
      version: {
        ...draft.version,
        price: 50000,
        change: 'Increased scope',
        terms: 'Private later draft',
      },
    });
    const path = 'sales/estimate?id=' + id + '&version=1';
    assert.equal((await call(path, undefined, 'editor')).status, 403);
    const result = await (await call(path)).json();
    assert.equal(result.data.quotes[0].versions[0].price, 35000);
    assert.doesNotMatch(JSON.stringify(result), /Private later draft/);
    assert.equal(result.data.documents[0].id, original.id);
    const body = {
      requestId: randomUUID(),
      revision: result.revision,
      command: { type: 'quote.accept', id, version: 1, clientAccepted: true },
    };
    const post = (input: object) => call('commands?response=receipt', input);
    const other = { ...body, requestId: randomUUID() };
    const responses = await Promise.all([post(body), post(other)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 409]);
    const index = responses.findIndex((r) => r.ok);
    const saved = await responses[index].json();
    assert.equal(saved.data, undefined);
    assert.deepEqual(
      await (await post(index === 0 ? body : other)).json(),
      saved,
    );
    const w = await current();
    assert.equal(w.data.bookings.length, 1);
    assert.equal(w.data.bookings[0].total, 35000);
    assert.deepEqual(w.data.documents[0], original);
    const preview = 'documents/' + original.id + '?view=preview';
    assert.equal((await call(preview, undefined, 'editor')).status, 403);
    const issued = await (await call(preview)).json();
    assert.equal(issued.data.documents[0].number, original.number);
    assert.deepEqual(issued.data.documents[0].events, original.events);
    assert.equal(issued.data.documents[0].studio.team, undefined);
    assert.ok(
      issued.data.documents
        .slice(1)
        .every((item: object) => !('client' in item)),
    );
    assert.deepEqual((await current()).data.documents[0], original);
    const booking = 'sales/bookings/' + saved.result.id;
    for (const role of ['editor', 'portfolio-editor'])
      for (const route of ['sales/bookings', booking])
        assert.equal((await call(route, undefined, role)).status, 403);
    assert.equal(
      (await call(booking + '?tab=costs', undefined, 'manager')).status,
      403,
    );
    const rows = await (await call('sales/bookings?q=Sagai')).json();
    assert.equal(rows.data.bookingRows[0].duePaise, 3500000);
    const billing = await (
      await call('billing?booking=' + saved.result.id)
    ).json();
    assert.equal(billing.projects[0].remaining, 3500000);
    assert.equal(billing.projects[0].history, undefined);
    assert.deepEqual(
      (
        await (
          await call('clients/' + w.data.bookings[0].clientId + '?credits=1')
        ).json()
      ).payments,
      [],
    );
    for (const tab of [
      'overview',
      'payments',
      'delivery',
      'crew',
      'activity',
    ]) {
      const detail = await (
        await call(booking + '?tab=' + tab, undefined, 'manager')
      ).json();
      assert.equal(detail.data.bookings[0].version, 1);
      assert.equal(!!detail.data.bookings[0].milestones, tab === 'payments');
      assert.doesNotMatch(JSON.stringify(detail), /Private later draft|Surat/);
    }
  },
);
