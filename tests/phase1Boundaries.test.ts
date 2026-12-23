import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicPhoto } from '../server/database.js';
import { describe, type EditingJob } from '../server/editing.js';
import type { Assignment } from '../server/assignments.js';
import { blankWorkspace, viewFor } from '../server/workspaceCommands.js';
import { hasPermission, type WorkspaceRole } from '../server/permissions.js';

test('only the existing finance roles can read the financial aggregate', () => {
  const data = {
    ...blankWorkspace(),
    internalOnly: 'secret',
    clients: [{ id: 'client' }],
  } as ReturnType<typeof blankWorkspace>;
  for (const role of ['owner', 'manager'] as const) {
    assert(hasPermission(role, 'finance.read'));
    assert.equal(viewFor(data, { role }).clients.length, 1);
    assert(!JSON.stringify(viewFor(data, { role })).includes('secret'));
  }
  for (const role of [
    'editor',
    'portfolio-editor',
    'unknown',
    'constructor',
  ] as WorkspaceRole[])
    assert.equal(hasPermission(role, 'finance.read'), false);
  assert.deepEqual(viewFor(data, { role: 'portfolio-editor' }).clients, []);
  assert.deepEqual(
    viewFor(data, { role: 'editor', memberId: 'other' }).clients,
    [],
  );
});

test('team projection contains only active assigned output and safe file and task fields', () => {
  const file = {
    kind: 'Source',
    url: 'https://example.test/source',
    by: 'secret',
    internal: 'secret',
  };
  const output = {
    id: 'out',
    name: 'Album',
    quantity: 5,
    batches: [],
    files: [file, { kind: 'Delivery', url: 'secret' }],
    internal: 'secret',
  };
  const job = {
    _id: 'project',
    state: 'Active',
    amount: 120000,
    brief: 'secret',
    internal: 'secret',
    outputs: [output, { ...output, id: 'other', name: 'secret' }],
  } as unknown as EditingJob;
  const own = {
    _id: 'task',
    memberId: 'member',
    scope: { kind: 'editing', projectId: 'project', eventId: 'out' },
    status: 'Assigned',
    editing: { quantity: 2, accepted: 0, internal: 'secret' },
    internal: 'secret',
    notes: 'secret',
  } as unknown as Assignment;
  const tasks: Assignment[] = [
    own,
    { ...own, memberId: 'secret' },
    { ...own, _id: 'secret', status: 'Cancelled' },
  ];
  const result = describe(job, blankWorkspace(), tasks, 'member');
  assert.equal(result.tasks.length, 1);
  assert.equal(result.outputs.length, 1);
  assert.equal(result.outputs[0].files[0].url, file.url);
  assert.equal(result.quantity, 2);
  assert.equal(result.amount, undefined);
  assert(!JSON.stringify(result).includes('secret'));
  assert.equal(
    describe(job, blankWorkspace(), tasks, 'unassigned').outputs.length,
    0,
  );
  assert.equal(describe(job, blankWorkspace(), tasks).amount, 120000);
});

test('public photo and variants omit private storage fields', () => {
  const photo = {
    _id: 'cover',
    src: 'photo',
    internal: 'secret',
    variants: [{ src: 'small', width: 300, internal: 'secret' }],
  } as unknown as Parameters<typeof publicPhoto>[0];
  assert(!JSON.stringify(publicPhoto(photo)).includes('secret'));
  assert.equal(publicPhoto(photo).variants?.[0].src, 'small');
});
