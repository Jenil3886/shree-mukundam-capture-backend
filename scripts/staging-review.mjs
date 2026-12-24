import { isProduction } from '../server/environment.ts';
import process from 'node:process';
import console from 'node:console';
import { MongoClient } from 'mongodb';
import { readiness, addReviewIndex } from '../build/server/readiness.js';
const uri = process.env.IAM_TEST_MONGODB_URI || '';
const name = process.env.STAGING_REVIEW_DB || '';
if (
  !/^mongodb:\/\/127\.0\.0\.1:37\d{3}\/\?replicaSet=\w+$/.test(uri) ||
  !/^(crew_test_|staging_test_)\w+$/.test(name) ||
  isProduction()
)
  throw Error('Isolated test database only');
const client = new MongoClient(uri);
try {
  const db = client.db(name);
  if (process.argv[2] === '--add-review-index') await addReviewIndex(db);
  console.log(JSON.stringify(await readiness(db)));
} finally {
  await client.close();
}
