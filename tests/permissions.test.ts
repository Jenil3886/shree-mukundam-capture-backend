import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasPermission,
  normalizeRole,
  rolePermissions,
} from '../server/permissions.js';

test('role permissions match the intended least-privilege matrix', () => {
  assert.equal(hasPermission('owner', 'team.manage'), true);
  assert.equal(hasPermission('manager', 'clients.write'), true);
  assert.equal(hasPermission('manager', 'finance.write'), true);
  assert.equal(hasPermission('manager', 'settings.write'), false);
  assert.equal(hasPermission('manager', 'team.manage'), false);
  assert.equal(hasPermission('editor', 'delivery.write'), true);
  assert.equal(hasPermission('editor', 'clients.read'), false);
  assert.equal(hasPermission('portfolio-editor', 'portfolio.write'), true);
  assert.equal(hasPermission('portfolio-editor', 'bookings.read'), false);
});

test('existing roles stay compatible and unknown role values fail closed', () => {
  assert.equal(normalizeRole('owner'), 'owner');
  assert.equal(normalizeRole('editor'), 'editor');
  assert.equal(normalizeRole('manager'), 'manager');
  assert.equal(normalizeRole('administrator'), undefined);
  assert.deepEqual(rolePermissions.editor, [
    'studio.read',
    'delivery.read',
    'delivery.write',
  ]);
});
