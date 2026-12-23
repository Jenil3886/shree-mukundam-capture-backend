/* global AbortSignal, console, fetch, process, setTimeout, URL */
import { spawn } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { MongoClient } from 'mongodb';
import { createServer } from 'node:net';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const backend = fileURLToPath(new URL('..', import.meta.url));
const studio = resolve(backend, '../shree-mukundam-studio');
const portfolio = resolve(backend, '../shree-mukundam-capture');
const children = new Set();
let apiReady = false;
const restarts = new Map();
let stopping = false;

async function checkPort(port, host) {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, host, resolve);
  });
  await new Promise((resolve) => probe.close(resolve));
}

function start(label, cwd, args, env, executable = process.execPath, restart) {
  if (stopping) return;
  const child = spawn(executable, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  children.add(child);
  if (child.pid) console.log(label + ' started (PID ' + child.pid + ').');
  child.once('error', (error) => {
    children.delete(child);
    stop(1, label + ' could not start (' + error.code + ').');
  });
  child.once('exit', (code, signal) => {
    children.delete(child);
    if (stopping) return;
    const attempts = restarts.get(label) ?? 0;
    if (restart && apiReady && attempts < 3) {
      const wait = 1000 * 2 ** attempts;
      restarts.set(label, attempts + 1);
      console.warn(
        label +
          ' stopped (' +
          (signal ?? code) +
          '). Retrying in ' +
          wait / 1000 +
          's.',
      );
      setTimeout(restart, wait);
      return;
    }
    stop(
      1,
      label + ' exited (' + (signal ?? code) + '). See the startup log above.',
    );
  });
}

async function prepareMongo(port, isolated) {
  const directory = isolated
    ? await mkdtemp(resolve(tmpdir(), 'shree-dev-'))
    : resolve(backend, '.local/development-mongo');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const member = '127.0.0.1:' + port;
  const replica = 'shreeDevelopment';
  function startMongo() {
    start(
      'Local MongoDB',
      backend,
      [
        '--dbpath',
        directory,
        '--bind_ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--replSet',
        replica,
        '--logpath',
        resolve(directory, 'mongod.log'),
        '--logappend',
      ],
      {},
      process.env.SHREE_DEV_MONGOD || 'mongod',
      startMongo,
    );
  }
  startMongo();
  const client = new MongoClient('mongodb://' + member, {
    directConnection: true,
    serverSelectionTimeoutMS: 1000,
  });
  try {
    for (let attempt = 0; attempt < 25 && !stopping; attempt++) {
      try {
        await client.connect();
        const hello = await client.db('admin').command({ hello: 1 });
        if (hello.setName && hello.setName !== replica)
          throw new Error(
            'The local database directory belongs to a different replica set.',
          );
        if (hello.isWritablePrimary && hello.setName === replica)
          return directory;
        if (!hello.setName && hello.isreplicaset)
          await client
            .db('admin')
            .command({
              replSetInitiate: {
                _id: replica,
                members: [{ _id: 0, host: member }],
              },
            })
            .catch((error) => {
              if (error.codeName !== 'AlreadyInitialized') throw error;
            });
      } catch (error) {
        if (
          !['MongoServerSelectionError', 'MongoTopologyClosedError'].includes(
            error.name,
          )
        )
          throw error;
      }
      await delay(400);
    }
    if (!stopping)
      throw new Error(
        'Local MongoDB did not become writable. See ' +
          resolve(directory, 'mongod.log'),
      );
  } finally {
    await client.close();
  }
}

function stop(code, message) {
  if (stopping) return;
  stopping = true;
  if (message) console.error(message);
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
  const deadline = setTimeout(() => {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
  }, 22_000);
  deadline.unref();
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 70 && !stopping; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // The child process may still be starting.
    }
    await delay(400);
  }
  if (!stopping)
    throw new Error(
      'Readiness check failed for ' + url + '. See the service output above.',
    );
}

process.once('SIGINT', () => stop(0));
process.once('SIGTERM', () => stop(0));

try {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major !== 24 || minor < 24)
    throw new Error(
      'Use Node.js 24.24.0 or newer in the Node 24 series (see .node-version).',
    );
  const packageMode = process.argv.includes('--packages');
  const isolated = process.argv.includes('--isolated');
  const apiOnly = process.argv.includes('--api-only');
  if (packageMode && isolated)
    throw new Error(
      '--isolated uses the managed database. Use it without --packages.',
    );
  await Promise.all([
    access(resolve(backend, 'node_modules/tsx/dist/loader.mjs')),
    access(resolve(studio, 'node_modules/vite/bin/vite.js')),
    access(resolve(portfolio, 'node_modules/vite/bin/vite.js')),
  ]).catch(() => {
    throw new Error('Run npm ci in each repository before starting the stack.');
  });
  const localEnv = parseEnv(
    await readFile(resolve(backend, '.env'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    }),
  );
  if (
    process.env.NODE_ENV === 'production' ||
    localEnv.NODE_ENV === 'production'
  )
    throw new Error(
      'The development launcher needs a development backend environment.',
    );

  const databaseUri =
    process.env.SHREE_PACKAGES_LOCAL_MONGO_URI ??
    localEnv.SHREE_PACKAGES_LOCAL_MONGO_URI;
  const databaseName =
    process.env.SHREE_PACKAGES_LOCAL_MONGO_DB ??
    localEnv.SHREE_PACKAGES_LOCAL_MONGO_DB;
  if (
    packageMode &&
    (!/^mongodb:\/\/(?:localhost|127\.0\.0\.1):\d+\/(?:\?[^#]*)?$/.test(
      databaseUri ?? '',
    ) ||
      !/^shree_packages_(?:local|test)(?:_[a-z0-9]+)?$/.test(
        databaseName ?? '',
      ))
  ) {
    throw new Error(
      'Package mode requires a single loopback replica-set URI and a dedicated shree_packages_local or shree_packages_test database.',
    );
  }
  function localPort(key, fallback) {
    const port = Number(process.env[key] ?? fallback);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(key + ' must be a valid TCP port.');
    }
    return port;
  }
  const apiPort = localPort(
    packageMode ? 'SHREE_PACKAGE_API_PORT' : 'SHREE_DEV_API_PORT',
    3001,
  );
  const studioPort = localPort(
    packageMode ? 'SHREE_PACKAGE_STUDIO_PORT' : 'SHREE_DEV_STUDIO_PORT',
    5181,
  );
  const sitePort = localPort(
    packageMode ? 'SHREE_PACKAGE_SITE_PORT' : 'SHREE_DEV_SITE_PORT',
    5175,
  );
  const mongoPort = localPort('SHREE_DEV_MONGO_PORT', 27018);
  const ports = packageMode
    ? [apiPort, studioPort, sitePort]
    : [apiPort, studioPort, sitePort, mongoPort];
  if (new Set(ports).size !== ports.length)
    throw new Error('Each local service needs a different port.');
  const apiOrigin = 'http://127.0.0.1:' + apiPort;
  const studioOrigin = 'http://localhost:' + studioPort;
  const siteOrigin = 'http://localhost:' + sitePort;
  const packagesEnvironment = packageMode
    ? {
        STUDIO_STRUCTURED_ESTIMATES: 'true',
        STUDIO_QUOTATIONS_LOCAL: 'true',
        QUOTATION_ORIGIN: studioOrigin,
        SHREE_PACKAGES_LOCAL_MONGO_URI: databaseUri,
        SHREE_PACKAGES_LOCAL_MONGO_DB: databaseName,
        QUOTATION_RENDERER_VERSION: 'local-chrome-1',
        QUOTATION_LOGO: resolve(studio, 'public/brand/shree-capture-dark.png'),
        QUOTATION_SERIF: resolve(
          studio,
          'node_modules/@fontsource/cormorant-garamond/files/cormorant-garamond-latin-600-normal.woff2',
        ),
        QUOTATION_SANS: resolve(
          studio,
          'node_modules/@fontsource/dm-sans/files/dm-sans-latin-400-normal.woff2',
        ),
      }
    : {};
  const storageDir =
    process.env.QUOTATION_STORAGE_DIR ?? localEnv.QUOTATION_STORAGE_DIR;
  if (
    packageMode &&
    (!(process.env.QUOTATION_CHROME || localEnv.QUOTATION_CHROME) ||
      !isAbsolute(storageDir ?? ''))
  ) {
    throw new Error(
      'Package mode requires QUOTATION_CHROME and an absolute private QUOTATION_STORAGE_DIR.',
    );
  }
  function viteArgs(port) {
    return [
      'node_modules/vite/bin/vite.js',
      '--host',
      'localhost',
      '--port',
      String(port),
      ...(packageMode || isolated ? ['--bypass-lock'] : []),
    ];
  }
  function packageCache(app, port) {
    if (isolated)
      return {
        SHREE_DEV_VITE_CACHE: resolve(
          tmpdir(),
          'shree-vite-' + process.pid + '-' + app,
        ),
      };
    return packageMode
      ? {
          SHREE_DEV_VITE_CACHE: resolve(storageDir, 'vite-' + app + '-' + port),
        }
      : {};
  }

  try {
    await Promise.all([
      checkPort(apiPort, '127.0.0.1'),
      ...(!apiOnly
        ? [studioPort, sitePort].flatMap((port) =>
            ['127.0.0.1', '::1'].map((host) =>
              checkPort(port, host).catch((error) => {
                if (
                  host !== '::1' ||
                  !['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)
                )
                  throw error;
              }),
            ),
          )
        : []),
      ...(!packageMode ? [checkPort(mongoPort, '127.0.0.1')] : []),
    ]);
  } catch (error) {
    if (error.code === 'EADDRINUSE')
      throw new Error(
        'A stack port is in use (' +
          error.port +
          '). Reuse or stop its existing service before starting another stack.',
        { cause: error },
      );
    throw error;
  }

  const managedDirectory = packageMode
    ? undefined
    : await prepareMongo(mongoPort, isolated);
  const mailbox =
    managedDirectory &&
    (isolated
      ? resolve(managedDirectory, 'access-mail')
      : resolve(backend, '.local/development-access-mail'));
  const localOwner = packageMode
    ? ''
    : (
        process.env.SHREE_DEV_OWNER_EMAIL ??
        localEnv.SHREE_DEV_OWNER_EMAIL ??
        ''
      ).trim();
  if (mailbox && !stopping) {
    console.log('Local Studio access mail is captured at ' + mailbox);
    if (!localOwner)
      console.log(
        'Set SHREE_DEV_OWNER_EMAIL to explicitly enable first-owner setup in this local database.',
      );
  }
  function startApi() {
    start(
      'API',
      backend,
      ['--env-file-if-exists=.env', '--import', 'tsx', 'server/index.ts'],
      {
        NODE_ENV: 'development',
        HOST: '127.0.0.1',
        PORT: String(apiPort),
        SITE_ORIGIN: siteOrigin,
        STUDIO_ORIGIN: studioOrigin,
        STUDIO_APP_URL: studioOrigin,
        HOSTED_FRONTENDS_DIR: '',
        SESSION_COOKIE_SAME_SITE: 'lax',
        TRUST_PROXY_HOPS: '0',
        SHREE_DEV_REQUEST_LOG: '1',
        SMTP_URL: '',
        SMTP_FROM: '',
        CLOUDINARY_CLOUD_NAME: '',
        CLOUDINARY_API_KEY: '',
        CLOUDINARY_API_SECRET: '',
        INITIAL_ADMIN_EMAIL: '',
        STUDIO_ADMIN_EMAILS: localOwner,
        SHREE_DEV_MAIL_DIR: mailbox ?? '',
        SHREE_DEV_MONGO_PORT: packageMode ? '' : String(mongoPort),
        ...(packageMode
          ? packagesEnvironment
          : {
              SHREE_PACKAGES_LOCAL_MONGO_URI: '',
              SHREE_PACKAGES_LOCAL_MONGO_DB: '',
              ...(isolated
                ? { STUDIO_QUOTATIONS_LOCAL: 'false' }
                : { QUOTATION_ORIGIN: studioOrigin }),
            }),
      },
      process.execPath,
      startApi,
    );
  }
  startApi();
  await waitFor(apiOrigin + '/readyz');
  apiReady = !stopping;
  if (!stopping && apiOnly) console.log('API ready at ' + apiOrigin);
  if (!stopping && !apiOnly) {
    start('Studio', studio, viteArgs(studioPort), {
      VITE_API_BASE_URL: '/api',
      SHREE_DEV_API_TARGET: apiOrigin,
      ...packageCache('studio', studioPort),
      VITE_STUDIO_DEMO: 'false',
      VITE_STUDIO_CANONICAL_URL: '',
      VITE_PORTFOLIO_URL: siteOrigin,
      VITE_PORTFOLIO_EDITOR_URL: '',
    });
    start('Public portfolio', portfolio, viteArgs(sitePort), {
      VITE_API_BASE_URL: '/api',
      SHREE_DEV_API_TARGET: apiOrigin,
      ...packageCache('site', sitePort),
      VITE_STUDIO_URL: studioOrigin,
      VITE_PORTFOLIO_EDITOR_URL: '',
      VITE_PUBLIC_SITE_URL: '',
    });
    await Promise.all([
      waitFor(studioOrigin + '/api/workspace/access/bootstrap-status'),
      waitFor(siteOrigin + '/api/photos'),
    ]);
    if (!stopping)
      console.log(
        'Studio ' +
          studioOrigin +
          '/studio/login · Portfolio ' +
          siteOrigin +
          '/',
      );
  }
} catch (error) {
  stop(1, error.message);
}
