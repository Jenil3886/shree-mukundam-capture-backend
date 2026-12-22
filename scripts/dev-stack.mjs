/* global AbortSignal, console, fetch, process, setTimeout, URL */
import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const backend = fileURLToPath(new URL('..', import.meta.url));
const studio = resolve(backend, '../shree-mukundam-studio');
const portfolio = resolve(backend, '../shree-mukundam-capture');
const children = [];
let stopping = false;

async function checkPort(port, host) {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, host, resolve);
  });
  await new Promise((resolve) => probe.close(resolve));
}

function start(label, cwd, args, env) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  children.push(child);
  child.once('error', () => stop(1, label + ' could not start.'));
  child.once('exit', (code) => {
    if (!stopping) stop(1, label + ' exited (' + code + ').');
  });
}

function stop(code, message) {
  if (stopping) return;
  stopping = true;
  if (message) console.error(message);
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
  const deadline = setTimeout(() => {
    for (const child of children)
      if (child.exitCode === null) child.kill('SIGKILL');
  }, 8_000);
  deadline.unref();
}

async function waitFor(url) {
  for (let attempt = 0; attempt < 25 && !stopping; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // The child process may still be starting.
    }
    await delay(400);
  }
  throw new Error('Readiness check failed for ' + url);
}

process.once('SIGINT', () => stop(0));
process.once('SIGTERM', () => stop(0));

try {
  await Promise.all([
    access(resolve(backend, '.env')),
    access(resolve(studio, 'node_modules/vite/bin/vite.js')),
    access(resolve(portfolio, 'node_modules/vite/bin/vite.js')),
  ]).catch(() => {
    throw new Error(
      'Set up the backend .env and run npm ci in each repository first.',
    );
  });
  const localEnv = parseEnv(await readFile(resolve(backend, '.env'), 'utf8'));
  if (
    process.env.NODE_ENV === 'production' ||
    localEnv.NODE_ENV === 'production'
  )
    throw new Error(
      'The development launcher needs a development backend environment.',
    );

  const packageMode = process.argv.includes('--packages');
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
    const port = packageMode ? Number(process.env[key] ?? fallback) : fallback;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(key + ' must be a valid TCP port.');
    }
    return port;
  }
  const apiPort = localPort('SHREE_PACKAGE_API_PORT', 3001);
  const studioPort = localPort('SHREE_PACKAGE_STUDIO_PORT', 5181);
  const sitePort = localPort('SHREE_PACKAGE_SITE_PORT', 5175);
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
      '--port',
      String(port),
      ...(packageMode ? ['--bypass-lock'] : []),
    ];
  }
  function packageCache(app, port) {
    return packageMode
      ? {
          SHREE_DEV_VITE_CACHE: resolve(storageDir, 'vite-' + app + '-' + port),
        }
      : {};
  }

  try {
    await Promise.all([
      checkPort(apiPort, '127.0.0.1'),
      checkPort(studioPort, 'localhost'),
      checkPort(sitePort, 'localhost'),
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

  start(
    'API',
    backend,
    ['--env-file=.env', '--watch', '--import', 'tsx', 'server/index.ts'],
    {
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(apiPort),
      SITE_ORIGIN: siteOrigin,
      STUDIO_ORIGIN: studioOrigin,
      HOSTED_FRONTENDS_DIR: '',
      SESSION_COOKIE_SAME_SITE: 'lax',
      TRUST_PROXY_HOPS: '0',
      ...packagesEnvironment,
    },
  );
  await waitFor(apiOrigin + '/healthz');
  if (!stopping) {
    start('Studio', studio, viteArgs(studioPort), {
      VITE_API_BASE_URL: '/api',
      SHREE_DEV_API_TARGET: apiOrigin,
      ...packageCache('studio', studioPort),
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
