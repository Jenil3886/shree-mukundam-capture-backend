/* global AbortSignal, console, fetch, process, setTimeout, URL */
import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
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

  try {
    await Promise.all([
      checkPort(3001, '127.0.0.1'),
      checkPort(5181, 'localhost'),
      checkPort(5175, 'localhost'),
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
      PORT: '3001',
      SITE_ORIGIN: 'http://localhost:5175',
      STUDIO_ORIGIN: 'http://localhost:5181',
      HOSTED_FRONTENDS_DIR: '',
      SESSION_COOKIE_SAME_SITE: 'lax',
      TRUST_PROXY_HOPS: '0',
    },
  );
  await waitFor('http://127.0.0.1:3001/healthz');
  if (!stopping) {
    start('Studio', studio, ['node_modules/vite/bin/vite.js'], {
      VITE_API_BASE_URL: '/api',
      VITE_STUDIO_CANONICAL_URL: '',
      VITE_PORTFOLIO_URL: 'http://localhost:5175',
      VITE_PORTFOLIO_EDITOR_URL: '',
    });
    start('Public portfolio', portfolio, ['node_modules/vite/bin/vite.js'], {
      VITE_API_BASE_URL: '/api',
      VITE_STUDIO_URL: 'http://localhost:5181',
      VITE_PORTFOLIO_EDITOR_URL: '',
      VITE_PUBLIC_SITE_URL: '',
    });
    await Promise.all([
      waitFor('http://localhost:5181/api/workspace/access/bootstrap-status'),
      waitFor('http://localhost:5175/api/photos'),
    ]);
    if (!stopping)
      console.log(
        'Studio http://localhost:5181/studio/login · Portfolio http://localhost:5175/',
      );
  }
} catch (error) {
  stop(1, error.message);
}
