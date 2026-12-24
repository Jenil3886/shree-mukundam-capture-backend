import { isProduction } from '../server/environment.js';
import process from 'node:process';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fixture } from '../tests/crewFixture.js';
import {
  chromeQuotationRenderer,
  privateLocalStorage,
} from '../server/quotationArtifacts.js';
import { defaultConfiguration } from '../server/quotationContent.js';
import { stagingEmail } from '../server/stagingAdapters.js';

const uri = process.env.IAM_TEST_MONGODB_URI ?? '';
if (
  isProduction() ||
  !/^mongodb:\/\/127\.0\.0\.1:37\d{3}\/\?replicaSet=\w+$/.test(uri)
)
  throw new Error('Staff acceptance requires a disposable loopback replica.');

const studio = resolve('../shree-mukundam-studio');
const portfolio = process.env.PHASE6_TEST_PORTFOLIO;
const chrome = process.env.STUDIO_TEST_CHROME;
if (!portfolio || !chrome)
  throw new Error('Set the local portfolio build and Chrome executable.');
await Promise.all([
  access(join(studio, 'dist/index.html')),
  access(join(portfolio, 'index.html')),
  access(chrome),
]);

const temp = await mkdtemp(join(tmpdir(), 'shree-staff-exercise-'));
const cleanup: (() => unknown)[] = [
  () => rm(temp, { recursive: true, force: true }),
];
const mailbox = new Map<string, { code: string; expiresAt: number }>();
const brand = {
  logo: join(studio, 'public/brand/shree-capture-dark.png'),
  serif: join(
    studio,
    'node_modules/@fontsource/cormorant-garamond/files/cormorant-garamond-latin-600-normal.woff2',
  ),
  sans: join(
    studio,
    'node_modules/@fontsource/dm-sans/files/dm-sans-latin-400-normal.woff2',
  ),
};
try {
  process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
  // The fixture creates a random database, local accounts and an ephemeral loopback listener.
  const local = await fixture(
    {
      after: (callback) => {
        cleanup.push(callback);
      },
    },
    join(studio, 'dist'),
    (origin) => ({
      origin,
      logoPath: brand.logo,
      fonts: brand,
      renderer: chromeQuotationRenderer(chrome, 'phase6-local-staff', brand),
      storage: privateLocalStorage(temp),
      verifier: stagingEmail(
        randomBytes(32).toString('hex'),
        async (address, code) => {
          mailbox.set(address, { code, expiresAt: Date.now() + 600000 });
        },
      ),
    }),
    resolve(portfolio),
  );
  const configured = await local.call('quotations/settings', {
    revision: 0,
    value: {
      ...defaultConfiguration,
      approved: true,
      email: 'studio@example.test',
      studioName: 'Shree Capture synthetic exercise',
    },
  });
  if (!configured.ok)
    throw new Error('Synthetic quotation settings failed to initialize.');
  console.log('Studio ' + local.origin + '/studio/login');
  console.log('Enquiry ' + local.origin + '/portfolio/enquiry');
  console.log(
    'Synthetic accounts: owner@example.test, manager@example.test, editor@example.test, portfolio-editor@example.test',
  );
  console.log('Local fixture password ' + local.password);
  console.log(
    'Use code <recipient@example.test> to retrieve a synthetic code once. Use quit to dispose of the session.',
  );
  const input = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: !!process.stdin.isTTY,
  });
  const close = () => input.close();
  process.once('SIGTERM', close);
  input.once('SIGINT', close);
  try {
    for await (const line of input) {
      if (line.trim() === 'quit') break;
      const recipient = /^code ([a-z0-9._+-]+@example\.test)$/i
        .exec(line.trim())?.[1]
        .toLowerCase();
      if (!recipient) continue;
      const delivery = mailbox.get(recipient);
      mailbox.delete(recipient);
      console.log(
        delivery && delivery.expiresAt > Date.now()
          ? delivery.code
          : 'No unexpired synthetic delivery.',
      );
    }
  } finally {
    input.close();
    process.off('SIGTERM', close);
  }
} finally {
  mailbox.clear();
  for (const release of cleanup.reverse()) await release();
}
