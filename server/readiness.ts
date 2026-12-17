import { BSON, type Db } from 'mongodb';
const indexes = [
  ['quoteIssues', { quoteId: 1, version: -1 }, true],
  ['estimateVersions', { quoteId: 1, version: -1 }, true],
  ['editingJobs', { bookingId: 1 }, true],
  ['workAssignments', { crewPositionKey: 1 }, true],
  ['bookingOperations', { bookingId: 1 }, true],
  ['equipmentInventory', { serial: 1 }, true],
  ['historicalReviews', { key: 1, timestamp: -1 }, false],
] as const;
export async function readiness(db: Db) {
  const names = new Set(
    (await db.listCollections({}, { nameOnly: true }).toArray()).map(
      (x) => x.name,
    ),
  );
  const missing: string[] = [];
  for (const [name, key, unique] of indexes) {
    if (
      !names.has(name) ||
      !(await db.collection(name).indexes()).some(
        (i) =>
          JSON.stringify(i.key) === JSON.stringify(key) &&
          !!i.unique === unique,
      )
    )
      missing.push(name);
  }
  const workspace = await db
    .collection<{ _id: string }>('workspaceData')
    .findOne({ _id: 'studio' });
  const draftStats = await db
    .collection('estimateDrafts')
    .aggregate<{
      _id: 'active' | 'completed' | 'discarded';
      count: number;
      bytes: number;
    }>([
      {
        $group: {
          _id: {
            $cond: [
              { $ne: [{ $ifNull: ['$snapshot', null] }, null] },
              'active',
              {
                $cond: [
                  { $ne: [{ $ifNull: ['$completed', null] }, null] },
                  'completed',
                  'discarded',
                ],
              },
            ],
          },
          count: { $sum: 1 },
          bytes: { $sum: { $bsonSize: '$$ROOT' } },
        },
      },
      { $sort: { _id: 1 } },
    ])
    .toArray();
  return {
    missing,
    draftStats,
    bytes: workspace ? BSON.calculateObjectSize(workspace) : 0,
    unbound: await db
      .collection('quoteIssues')
      .countDocuments({ sourceHash: { $exists: false } }),
  };
}
export async function addReviewIndex(db: Db) {
  return db
    .collection('historicalReviews')
    .createIndex({ key: 1, timestamp: -1 });
}
