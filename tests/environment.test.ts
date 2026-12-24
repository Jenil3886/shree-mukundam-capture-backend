import assert from 'node:assert/strict';
import { test } from 'node:test';
import { environmentMode, isLoopbackMongoUri } from '../server/environment.js';

test('backend mode requires one of the three exact supported values', () => {
  for (const mode of ['development', 'production', 'test'])
    assert.equal(environmentMode(mode), mode);
  for (const mode of ['', 'Production', 'staging', 'test '])
    assert.throws(() => environmentMode(mode), /Set NODE_ENV/);
});

test('local MongoDB validation rejects remote hosts and replica seed lists', () => {
  for (const uri of ['mongodb://localhost:27017', 'mongodb://127.0.0.1:27018/?directConnection=true', 'mongodb://[::1]:27017/'])
    assert.ok(isLoopbackMongoUri(uri));
  for (const uri of ['mongodb://db.example.test/', 'mongodb+srv://localhost/', 'mongodb://127.0.0.1:27017,db.example.test/', 'mongodb://localhost@remote.example.test/'])
    assert.equal(isLoopbackMongoUri(uri), false);
});
