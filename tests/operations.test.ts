import { sampleDefaults } from './estimateDefaultsFixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, event, draft } from './crewFixture.js';
import { randomUUID } from 'node:crypto';
import { overview } from '../server/operations.js';
import { blankWorkspace } from '../server/workspaceCommands.js';
import { outstanding } from '../server/workspaceModel.js';

test('Operational reads isolate roles, scheduled months, assignment choices and dashboard fields', async (t) => {
  const { c, call, origin, send, current } = await fixture(t);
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
  const w = await current();
  const project = w.data.bookings.find((b) => b.id === booking)!;
  const shoots = Array.from({ length: 30 }, (_, i) => ({
    ...event,
    name: 'સગાઈ ' + i,
    id: randomUUID(),
    clientId: project.clientId,
    start: '',
    end: '',
    crew: [] as string[],
    date: '2027-02-01',
  }));
  shoots.push({
    ...shoots[0],
    name: 'Midnight',
    start: '23:30',
    end: '00:15',
    date: '2027-01-31',
    id: randomUUID(),
    ...{ endDate: '2027-02-01' },
  });
  await c.workspaceData.updateOne(
    { _id: 'studio' },
    { $set: { 'data.shoots': shoots } },
  );
  for (const path of [
    'operations/dashboard',
    'dashboard?view=summary',
    'operations/calendar?month=2027-02',
    'operations/assignments',
    'operations/delivery',
    'operations/projects',
    'operations/inventory',
    'reports?view=overview',
    'reports?view=summary&kind=Photography&period=year',
  ]) {
    assert.equal((await fetch(origin + '/api/workspace/' + path)).status, 401);
    for (const role of ['editor', 'portfolio-editor'])
      assert.equal((await call(path, undefined, role)).status, 403, path);
    assert.equal(
      (await call(path, undefined, 'manager')).status,
      path.includes('inventory') || path.startsWith('reports') ? 403 : 200,
      path,
    );
    const r = await call(path);
    assert.equal(r.status, 200, path);
    assert.doesNotMatch(
      await r.text(),
      /privateNotes|passwordHash|replays|estimateCost|internalCost/,
    );
  }
  assert.equal((await call('operations/calendar?month=2027-13')).status, 400);
  assert.equal((await call('operations/projects?page=0')).status, 400);
  const delivery = await (
    await call(
      'operations/delivery?id=' + project.clientId + '&booking=' + project.id,
    )
  ).json();
  assert.deepEqual(delivery.data.clients, [
    { id: project.clientId, name: draft.client.name },
  ]);
  assert.deepEqual(delivery.data.bookings, [
    { id: project.id, events: [{ name: event.name }] },
  ]);
  const nonSelected = await (await call('operations/assignments')).json();
  assert.deepEqual(nonSelected.data.bookings, []);
  assert.deepEqual(nonSelected.data.shoots, []);
  const summary = await (await call('dashboard?view=summary')).json();
  assert.deepEqual(summary.backlog, []);
  assert.equal(summary.counts.backlog, 1);
  assert.equal(
    (await (await call('dashboard?view=summary&backlog=1')).json()).backlog
      .length,
    1,
  );
  const owner = await (await call('reports?view=overview')).json();
  assert.equal(owner.balances.due, project.total * 100);
  assert.ok(!('projects' in owner));
  const detailed = await (await call('reports?view=summary')).json();
  assert.deepEqual(detailed.summary.totals, owner.totals);
  assert.equal(detailed.summary.balances.due, project.total * 100);
  const filtered = await (
    await call('reports?view=summary&kind=Editing&period=year')
  ).json();
  assert.equal(filtered.summary.portfolio.length, 0);
  assert.equal(filtered.summary.balances.due, 0);
  assert.equal(
    (await call('reports?view=summary&start=2027-02-30')).status,
    400,
  );

  const calendar = await (
    await call('operations/calendar?month=2027-02')
  ).json();
  assert.equal(calendar.data.shoots.length, 31);
  assert.equal(calendar.data.clients.length, 0);
  assert.equal(calendar.data.shoots[0].start, '');
  const jan = await (await call('operations/calendar?month=2027-01')).json();
  assert.equal(jan.data.shoots.length, 1);
  assert.equal(jan.data.bookings[0].status, 'Confirmed');
  const projects = await (
    await call('operations/projects?q=' + encodeURIComponent('સગાઈ'))
  ).json();
  assert.equal(projects.items.length, 25);
  assert.equal(projects.more, true);
  assert.equal(
    (await (await call('operations/projects?active=1&id=' + booking)).json())
      .selected.events.length,
    1,
  );
  assert.deepEqual(
    (await (await call('editing', undefined, 'editor')).json()).items,
    [],
  );
  assert.equal(
    (await (await call('operations/dashboard')).json()).data.metrics.balances,
    outstanding(w.data, project),
  );
  assert.equal((await current()).revision, w.revision);
});
test('Empty dashboard contains no private detail or synthetic totals', () => {
  assert.deepEqual(overview(blankWorkspace(), '2027-01-01').metrics, {
    received: 0,
    balances: 0,
    shoots: 0,
    due: 0,
  });
});
