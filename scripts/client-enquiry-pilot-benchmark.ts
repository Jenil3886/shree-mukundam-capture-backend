import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BSON, MongoClient } from 'mongodb';

const uri =
  'mongodb://127.0.0.1:37976/?directConnection=true&replicaSet=shree3b';
if (process.argv.length !== 2 || process.env.SHREE_PHASE3B_SYNTHETIC !== 'yes')
  throw new Error(
    'Use the dedicated synthetic benchmark with no database arguments.',
  );

const connection = await MongoClient.connect(uri, {
  serverSelectionTimeoutMS: 3000,
});
try {
  const replica = await connection.db('admin').command({ hello: 1 });
  assert.equal(replica.setName, 'shree3b');
  assert.deepEqual(replica.hosts, ['127.0.0.1:37976']);
  const db = connection.db(
    'sc3b_' + randomUUID().replaceAll('-', '') + '_benchmark',
  );
  const clients = db.collection<{
    _id: string;
    workspaceId: string;
    name: string;
    phone: string;
    address: string;
  }>('clients');
  const enquiries = db.collection<{
    _id: string;
    workspaceId: string;
    clientId: string;
    position: number;
    followup: string;
    estimateId?: string;
  }>('enquiries');
  const scope = { workspaceId: 'studio' };
  const clientId = (i: number) => 'client-' + String(i).padStart(8, '0');
  const stats = (values: number[]) => {
    values.sort((a, b) => a - b);
    return [0.5, 0.95, 1].map((q) =>
      Number(values[Math.ceil(q * values.length) - 1].toFixed(3)),
    );
  };
  await clients.createIndex({ workspaceId: 1, name: 1, _id: 1 });
  await enquiries.createIndex({ workspaceId: 1, position: -1, _id: 1 });
  await enquiries.createIndex({
    workspaceId: 1,
    clientId: 1,
    position: -1,
    _id: 1,
  });
  await enquiries.createIndex({
    workspaceId: 1,
    followup: 1,
    position: -1,
    _id: 1,
  });
  const report: unknown[] = [];
  let cursor = 0;
  for (const size of [100, 500, 1500, 5000, 10000, 25000]) {
    for (; cursor < size;) {
      const batch = Array.from({ length: Math.min(250, size - cursor) }, () => {
        const i = cursor++;
        return {
          ...scope,
          _id: clientId(i),
          name:
            i % 7 === 0
              ? 'અનિતા પટેલ'
              : i % 11 === 0
                ? 'Duplicate'
                : 'Client ' + i,
          phone: '000000000',
          address: 'Surat',
        };
      });
      await clients.insertMany(batch);
      await enquiries.insertMany(
        batch.flatMap((item, i) =>
          [0, 1, 2].map((step) => {
            const position = (cursor - batch.length + i) * 3 + step;
            return {
              ...scope,
              _id: 'enquiry-' + position,
              position,
              clientId: step === 2 && i < 3 ? clientId(0) : item._id,
              followup:
                '2027-01-' + String(1 + (position % 28)).padStart(2, '0'),
              ...(step === 1 && { estimateId: 'fixture-estimate-' + position }),
            };
          }),
        ),
      );
    }
    const queries = {
      directory: () =>
        clients
          .find(scope, { projection: { name: 1 } })
          .sort({ name: 1, _id: 1 })
          .limit(25),
      detail: () =>
        clients
          .find(
            { ...scope, _id: clientId(size - 1) },
            { projection: { name: 1, phone: 1, address: 1 } },
          )
          .limit(1),
      search: () =>
        clients
          .find({ ...scope, name: /પટેલ/i }, { projection: { name: 1 } })
          .sort({ name: 1, _id: 1 })
          .limit(25),
      pageAfter: () =>
        clients
          .find(
            {
              ...scope,
              $or: [
                { name: { $gt: 'Duplicate' } },
                { name: 'Duplicate', _id: { $gt: clientId(50) } },
              ],
            },
            { projection: { name: 1 } },
          )
          .sort({ name: 1, _id: 1 })
          .limit(25),
      enquiries: () =>
        enquiries
          .find(scope, {
            projection: { clientId: 1, followup: 1, estimateId: 1 },
          })
          .sort({ position: -1, _id: 1 })
          .limit(25),
      followup: () =>
        enquiries
          .find(
            { ...scope, followup: '2027-01-16' },
            { projection: { clientId: 1, followup: 1 } },
          )
          .sort({ position: -1, _id: 1 })
          .limit(25),
      clientHistory: () =>
        enquiries
          .find(
            { ...scope, clientId: clientId(0) },
            { projection: { followup: 1 } },
          )
          .sort({ position: -1, _id: 1 })
          .limit(25),
    };
    const paths: Record<string, unknown> = {};
    for (const [name, query] of Object.entries(queries)) {
      const plan = await query().explain('executionStats');
      const timed = async () => {
        const started = performance.now();
        await query().toArray();
        return performance.now() - started;
      };
      const sequential = [];
      const parallel = [];
      for (let i = 0; i < 30; i++) sequential.push(await timed());
      for (let i = 0; i < 8; i++)
        parallel.push(...(await Promise.all(Array.from({ length: 4 }, timed))));
      paths[name] = {
        serial: stats(sequential),
        concurrent: stats(parallel),
        keysExamined: plan.executionStats.totalKeysExamined,
        docsExamined: plan.executionStats.totalDocsExamined,
        returned: plan.executionStats.nReturned,
        winningPlan: plan.queryPlanner.winningPlan,
      };
    }
    // Compare the same projected directory page against a small synthetic
    // embedded record. Larger independent-model sizes never create a legacy doc.
    let embeddedDirectory;
    if (size <= 1500) {
      const small = await clients.find(scope).toArray();
      const baseline = { size, rows: small };
      assert(BSON.calculateObjectSize(baseline) <= 4 * 1024 * 1024);
      const embedded = db.collection('embeddedBaseline');
      await embedded.insertOne(baseline);
      const query = () =>
        embedded.aggregate([
          { $match: { size } },
          {
            $project: {
              _id: 0,
              page: {
                $slice: [
                  {
                    $sortArray: { input: '$rows', sortBy: { name: 1, _id: 1 } },
                  },
                  25,
                ],
              },
            },
          },
          { $project: { 'page._id': 1, 'page.name': 1 } },
        ]);
      const timed = async () => {
        const start = performance.now();
        await query().toArray();
        return performance.now() - start;
      };
      const legacy = await query().next();
      assert.deepEqual(legacy?.page, await queries.directory().toArray());
      const serial = [],
        parallel = [];
      for (let i = 0; i < 30; i++) serial.push(await timed());
      for (let i = 0; i < 8; i++)
        parallel.push(...(await Promise.all(Array.from({ length: 4 }, timed))));
      embeddedDirectory = {
        serial: stats(serial),
        concurrent: stats(parallel),
        bytes: BSON.calculateObjectSize(baseline),
      };
    }
    const mixed = [];
    for (let i = 0; i < 8; i++)
      mixed.push(
        ...(await Promise.all(
          [0, 1, 2, 3].map(async (n) => {
            const start = performance.now();
            await Promise.all([
              clients.updateOne(
                { ...scope, _id: clientId(i * 4 + n) },
                { $set: { address: 'Synthetic updated address ' + i } },
              ),
              queries.directory().toArray(),
              queries.followup().toArray(),
            ]);
            return performance.now() - start;
          }),
        )),
      );
    const disk = await db.command({ dbStats: 1 });
    report.push({
      size,
      paths,
      embeddedDirectory,
      mixed: stats(mixed),
      logicalDataSize: disk.dataSize,
      storageSize: disk.storageSize,
      indexSize: disk.indexSize,
      processRss: process.memoryUsage().rss,
    });
  }
  console.log(
    JSON.stringify(
      { namespace: db.databaseName, units: 'ms p50/p95/max; bytes', report },
      null,
      2,
    ),
  );
} finally {
  await connection.close();
}
