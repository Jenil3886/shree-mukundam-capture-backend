import { environmentMode, isLoopbackMongoUri } from '../server/environment.js';

if (environmentMode() !== 'test')
  throw new Error('Run backend tests with NODE_ENV=test.');

const uri = process.env.IAM_TEST_MONGODB_URI;
if (uri && !isLoopbackMongoUri(uri))
  throw new Error(
    'IAM_TEST_MONGODB_URI must target a loopback test replica set.',
  );
