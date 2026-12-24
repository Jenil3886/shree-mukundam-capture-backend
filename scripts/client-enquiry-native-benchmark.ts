import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { MongoClient } from 'mongodb';
import { createApp } from '../server/app.js';
import { hashPassword } from '../server/password.js';
import { createClientEnquiryPilot } from '../server/clientEnquiryPilot.js';
import { studioCollections } from '../server/database.js';
import { blankWorkspace } from '../server/workspaceCommands.js';

if (process.argv.length !== 2 || process.env.SHREE_PHASE3B_SYNTHETIC !== 'yes')
  throw new Error(
    'Run only as a dedicated synthetic benchmark with no database arguments.',
  );
const mongo = await MongoClient.connect(
  'mongodb://127.0.0.1:37976/?directConnection=true&replicaSet=shree3b',
  { serverSelectionTimeoutMS: 3000 },
);
const prefix = 'sc3b_' + randomUUID().replaceAll('-', '');
const server = createServer();
try {
  const db = mongo.db(prefix + '_source');
  const shadow = mongo.db(prefix + '_shadow');
  const pilot = createClientEnquiryPilot(db, shadow);
  const c = studioCollections(db);
  await c.workspaceData.insertOne({
    _id: 'studio',
    revision: 1,
    replays: [],
    data: blankWorkspace(),
  });
  const email = 'benchmark@example.test';
  const password = randomUUID() + 'Aa1!';
  await c.users.insertOne({
    _id: email,
    emailNormalized: email,
    name: 'Synthetic Owner',
    role: 'owner',
    revision: 1,
    passwordHash: await hashPassword(password),
    createdAt: new Date(),
  });
  await pilot.seal();
  await pilot.buildReadIndexes();

  // Synthetic capacity fixtures model independent storage. This harness seeds
  // only the candidate data. Its legacy financial and project scope is empty.
  // The integrity test separately verifies migration and parity with nonempty anchors.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = 'http://127.0.0.1:' + address.port;
  server.on(
    'request',
    await createApp({
      db,
      auth: { origin, studioOrigin: origin, secure: false, sameSite: 'lax' },
      workspaceAccess: {},
      clientEnquiryPilot: pilot,
      clientEnquiryCandidate: true,
    }),
  );
  const login = await fetch(origin + '/api/workspace/login', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200, await login.clone().text());
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const clients = shadow.collection<{
    _id: string;
    row: {
      workspaceId: string;
      value: {
        id: string;
        name: string;
        phone: string;
        address: string;
        couple: string;
      };
      position: number;
      kind: string;
    };
    sequence: number;
  }>('clients');
  const enquiries = shadow.collection<{
    _id: string;
    row: {
      workspaceId: string;
      value: {
        id: string;
        clientId: string;
        source: string;
        request: string;
        followup: string;
      };
      position: number;
      kind: string;
    };
    sequence: number;
  }>('enquiries');
  const id = (i: number) => 'c-' + String(i).padStart(6, '0');
  const stats = (values: number[]) => {
    values.sort((a, b) => a - b);
    return [0.5, 0.95, 1].map((p) =>
      Number(values[Math.ceil(p * values.length) - 1].toFixed(3)),
    );
  };
  async function measure(
    work: () => Promise<unknown>,
    repeat = 30,
    bursts = 8,
  ) {
    const sample = async () => {
      const start = performance.now();
      await work();
      return performance.now() - start;
    };
    const serial = [];
    const four = [];
    for (let i = 0; i < repeat; i++) serial.push(await sample());
    for (let i = 0; i < bursts; i++)
      four.push(...(await Promise.all(Array.from({ length: 4 }, sample))));
    return {
      serial: stats(serial),
      four: stats(four),
      n: [repeat, bursts * 4],
    };
  }
  function read(path: string) {
    return async () => {
      const response = await fetch(origin + '/api/workspace/' + path, {
        headers: { Cookie: cookie },
      });
      if (!response.ok) assert.fail(await response.text());
      return response.json();
    };
  }
  let offset = 0;
  for (const size of [100, 500, 1500, 5000, 10000, 25000]) {
    while (offset < size) {
      const batch = Array.from(
        { length: Math.min(250, size - offset) },
        () => offset++,
      );
      await clients.insertMany(
        batch.map((i) => ({
          _id: id(i),
          sequence: 0,
          row: {
            workspaceId: 'studio',
            kind: 'clients',
            position: i,
            value: {
              id: id(i),
              name:
                i % 23 === 0
                  ? 'અનિતા પટેલ'
                  : i % 11 === 0
                    ? 'Duplicate'
                    : 'Client ' + i,
              phone: '000000000',
              address: 'Surat',
              couple: '',
            },
          },
        })),
      );
      await enquiries.insertMany(
        batch.flatMap((i) =>
          [0, 1, 2].map((ordinal) => {
            const position = i * 3 + ordinal;
            const leadId = 'l-' + position;
            return {
              _id: leadId,
              sequence: 0,
              row: {
                workspaceId: 'studio',
                position,
                kind: 'enquiries',
                value: {
                  id: leadId,
                  clientId: ordinal === 0 && i % 7 === 0 ? id(0) : id(i),
                  source: ordinal === 0 ? 'Website' : 'Phone',
                  request: 'Synthetic wedding ' + i,
                  followup:
                    '2027-01-' + String(1 + (position % 28)).padStart(2, '0'),
                },
              },
            };
          }),
        ),
      );
    }
    const q = 'પટેલ';
    const localScope = { 'row.workspaceId': 'studio' };
    const search = {
      ...localScope,
      $expr: {
        $regexMatch: {
          input: {
            $concat: [
              '$row.value.name',
              ' ',
              { $ifNull: ['$row.value.phone', ''] },
              ' ',
              { $ifNull: ['$row.value.address', ''] },
            ],
          },
          regex: { $literal: q },
          options: 'i',
        },
      },
    };
    const dbReads = {
      directory: () =>
        clients
          .find(localScope, {
            projection: {
              'row.value.id': 1,
              'row.value.name': 1,
              'row.value.address': 1,
              'row.value.phone': 1,
            },
          })
          .sort({ 'row.value.name': 1, _id: 1 })
          .limit(26),
      contains: () =>
        clients
          .find(search, {
            projection: {
              'row.value.id': 1,
              'row.value.name': 1,
              'row.value.address': 1,
              'row.value.phone': 1,
            },
          })
          .sort({ 'row.value.name': 1, _id: 1 })
          .limit(26),
      followup: () =>
        enquiries
          .find(
            { ...localScope, 'row.value.followup': '2027-01-16' },
            { projection: { 'row.value': 1 } },
          )
          .sort({ 'row.position': -1, _id: 1 })
          .limit(25),
    };
    const database: Record<string, unknown> = {};
    for (const [name, query] of Object.entries(dbReads)) {
      const plan = await query().explain('executionStats');
      database[name] = {
        ...(await measure(() => query().toArray())),
        keys: plan.executionStats.totalKeysExamined,
        documents: plan.executionStats.totalDocsExamined,
        returned: plan.executionStats.nReturned,
        plan: plan.queryPlanner.winningPlan,
      };
    }
    const http: Record<string, unknown> = {};
    for (const [name, path] of Object.entries({
      directory: 'clients',
      profile: 'clients/' + id(size - 1),
      contains: 'clients?q=' + encodeURIComponent(q),
      enquiryDirectory: 'sales/enquiries',
      enquirySearch: 'sales/enquiries?q=Synthetic+wedding+42',
      followup: 'sales/enquiries?followup=2027-01-16',
      enquiryDetail: 'sales/enquiries?lead=l-' + (size * 3 - 1),
    }))
      http[name] = await measure(
        read(path),
        ...(name === 'enquirySearch' && size >= 10000
          ? ([8, 2] as const)
          : ([30, 8] as const)),
      );
    const growth = await shadow.command({ dbStats: 1 });
    console.log(
      JSON.stringify({
        size,
        database,
        http,
        rss: process.memoryUsage().rss,
        dataSize: growth.dataSize,
        indexSize: growth.indexSize,
      }),
    );
  }
} finally {
  server.close();
  server.closeAllConnections();
  await mongo.close();
}
