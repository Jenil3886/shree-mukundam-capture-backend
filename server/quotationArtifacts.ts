import { execFile } from 'node:child_process';
import {
  access,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { checksum, type IssuedContent } from './quotationContent.js';
import { documentHtml, quotationCss } from './quotationView.js';

export interface PrivateQuotationStorage {
  read(key: string, version: string): Promise<Buffer>;
  find(key: string): Promise<{ bytes: Buffer; version: string } | undefined>;
  // Must atomically create, or return the bytes and immutable version already present.
  putOnce(
    key: string,
    bytes: Buffer,
  ): Promise<{ bytes: Buffer; version: string }>;
}
export interface QuotationRenderer {
  version: string;
  render(content: IssuedContent): Promise<Buffer>;
  renderDocument?(
    html: (logo: string, fonts: string) => string,
  ): Promise<Buffer>;
}
export interface QuotationVerifier {
  method: string;
  secret: string;
  send(address: string, code: string): Promise<void>;
}
export interface QuotationRuntime {
  origin: string;
  storageDirectory?: string;
  storage: PrivateQuotationStorage;
  renderer: QuotationRenderer;
  verifier?: QuotationVerifier;
  logoPath?: string;
  fonts?: { serif: string; sans: string; gujarati?: string };
  historicalManifest?: ReadonlyMap<string, string>;
  now?: () => Date;
  // Optional isolated-test instrumentation. Production runtime supplies no hook.
  beforeConversionCommit?: () => Promise<void>;
  beforeArtifactCommit?: () => Promise<void>;
}

export function privateLocalStorage(
  directory: string,
): PrivateQuotationStorage {
  if (!isAbsolute(directory))
    throw new Error('Quotation storage needs an absolute private directory.');
  const path = (key: string) => {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid object key.');
    return join(directory, key + '.pdf');
  };
  return {
    async read(key, version) {
      if (version !== key) throw new Error('Object version unavailable.');
      return readFile(path(key));
    },
    async find(key) {
      try {
        return { bytes: await readFile(path(key)), version: key };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
    },
    async putOnce(key, bytes) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = await mkdtemp(join(directory, '.write-'));
      try {
        const draft = join(temporary, 'artifact');
        await writeFile(draft, bytes, { mode: 0o600 });
        try {
          await link(draft, path(key));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        return { bytes: await readFile(path(key)), version: key };
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    },
  };
}

const run = promisify(execFile);
type BrandAssets = {
  logo: string;
  serif: string;
  sans: string;
  gujarati?: string;
};
const assetPath = (name: string) =>
  fileURLToPath(new URL('../assets/documents/' + name, import.meta.url));

export const documentAssets = {
  logo: assetPath('shree-capture-dark.png'),
  serif: assetPath('cormorant-garamond-latin-600-normal.woff2'),
  sans: assetPath('dm-sans-latin-400-normal.woff2'),
  gujarati: assetPath('noto-sans-gujarati-gujarati-400-normal.woff2'),
} satisfies BrandAssets;

// Bump when the packaged renderer or branding intentionally changes. Stored
// PDF metadata continues to identify the renderer that produced those bytes.
export const documentRendererVersion = 'shree-chromium-1';

const embed = async (path: string, type: string) =>
  'data:' + type + ';base64,' + (await readFile(path)).toString('base64');
export async function quotationFontCss(paths: Omit<BrandAssets, 'logo'>) {
  return [
    ['Editorial', await embed(paths.serif, 'font/woff2')],
    ['Studio', await embed(paths.sans, 'font/woff2')],
    ...(paths.gujarati
      ? [['Gujarati', await embed(paths.gujarati, 'font/woff2')]]
      : []),
  ]
    .map(
      ([family, url]) =>
        '@font-face{font-family:' +
        family +
        ';src:url(' +
        url +
        ') format("woff2");font-display:block}',
    )
    .join('');
}
export function chromeQuotationRenderer(
  executable: string,
  version: string,
  paths: BrandAssets,
): QuotationRenderer {
  // Both document types share this renderer and the same Chrome slot.
  let active = Promise.resolve();
  function enqueue(makeHtml: (logo: string, fonts: string) => string) {
    const job = active.then(() => renderDocument(makeHtml));
    active = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  async function renderDocument(
    makeHtml: (logo: string, fonts: string) => string,
  ) {
    const work = await mkdtemp(join(tmpdir(), 'shree-quotation-'));
    try {
      const logo = await embed(paths.logo, 'image/png');
      const fonts = await quotationFontCss(paths);
      const html = join(work, 'quote.html');
      const pdf = join(work, 'quote.pdf');
      const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">`;
      const markup = makeHtml(logo, fonts).replace(
        /<html[^>]*>(?:<head>)?/i,
        (opening) => opening + policy,
      );
      await writeFile(html, markup, { mode: 0o600 });
      await run(
        executable,
        [
          '--headless',
          '--disable-background-networking',
          '--disable-component-update',
          '--no-first-run',
          '--disable-sync',
          '--no-pdf-header-footer',
          '--user-data-dir=' + join(work, 'profile'),
          '--print-to-pdf=' + pdf,
          pathToFileURL(html).href,
        ],
        {
          timeout: 35000,
          maxBuffer: 1024 * 1024,
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: tmpdir(),
            XDG_CONFIG_HOME: work,
            XDG_CACHE_HOME: work,
            LANG: process.env.LANG || 'en_US.UTF-8',
          },
        },
      );
      const bytes = await readFile(pdf);
      validatePdf(bytes);
      return bytes;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return {
    version,
    render: (content) =>
      enqueue((logo, fonts) =>
        documentHtml(content, logo, fonts + quotationCss),
      ),
    renderDocument: enqueue,
  };
}
export function validatePdf(bytes: Buffer, digest?: string) {
  if (
    bytes.length < 1000 ||
    bytes.length > 20 * 1024 * 1024 ||
    bytes.subarray(0, 5).toString() !== '%PDF-' ||
    (digest && checksum(bytes) !== digest)
  )
    throw new Error('Quotation artifact integrity check failed.');
}
export async function findQuotationBrowser(override?: string) {
  if (override) {
    if (!isAbsolute(override))
      throw new Error('QUOTATION_CHROME must be an absolute executable path.');
    try {
      await access(override, constants.X_OK);
      return override;
    } catch {
      throw new Error('QUOTATION_CHROME is not executable.');
    }
  }
  const installed =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [];
  const commands = [
    'chromium',
    'chromium-browser',
    'google-chrome-stable',
    'google-chrome',
  ];
  const binDirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
  for (const candidate of [
    ...installed,
    ...binDirs.flatMap((directory) =>
      commands.map((command) => join(directory, command)),
    ),
  ]) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue to the next installed browser.
    }
  }
}

function within(directory: string, target: string) {
  const path = relative(directory, target);
  return (
    path === '' ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
  );
}

export async function prepareQuotationRuntime({
  origin,
  production,
  storageDirectory,
  browserOverride,
  publicDirectories = [],
}: {
  origin: string;
  production: boolean;
  storageDirectory?: string;
  browserOverride?: string;
  publicDirectories?: string[];
}): Promise<QuotationRuntime | undefined> {
  // Existing API deployments can leave the PDF runtime unconfigured. Production
  // that enables it must deliberately supply a persistent disk path.
  if (production && !storageDirectory) return;
  const executable = await findQuotationBrowser(browserOverride);
  if (!executable) {
    if (production || storageDirectory)
      throw new Error(
        'Install Chromium or set QUOTATION_CHROME before enabling the quotation runtime.',
      );
    return;
  }

  const directory =
    storageDirectory ??
    fileURLToPath(new URL('../.local/quotation-artifacts/', import.meta.url));
  if (!isAbsolute(directory))
    throw new Error(
      'QUOTATION_STORAGE_DIR must be an absolute private directory.',
    );
  if (!production) await mkdir(directory, { recursive: true, mode: 0o700 });
  const resolvedDirectory = await realpath(directory);
  for (const publicDirectory of publicDirectories) {
    const resolvedPublic = await realpath(publicDirectory);
    if (
      within(resolvedPublic, resolvedDirectory) ||
      within(resolvedDirectory, resolvedPublic)
    )
      throw new Error(
        'QUOTATION_STORAGE_DIR must be separate from hosted public assets.',
      );
  }
  // Verify the same filesystem operation used for immutable writes. Keep the
  // probe outside the archive namespace so it cannot match a stored artifact.
  const probe = await mkdtemp(join(resolvedDirectory, '.readiness-'));
  try {
    const input = join(probe, 'probe');
    await writeFile(input, 'ok', { mode: 0o600 });
    await link(input, join(probe, 'linked'));
  } finally {
    await rm(probe, { recursive: true, force: true });
  }

  const renderer = chromeQuotationRenderer(
    executable,
    documentRendererVersion,
    documentAssets,
  );
  await renderer.renderDocument!(
    (logo, fonts) =>
      `<!doctype html><html><meta charset="utf-8"><style>${fonts}body{font-family:Studio,Gujarati}</style><body><img width="160" src="${logo}" alt="Shree Capture"><p>Document readiness · ગુજરાતી</p></body></html>`,
  );
  return {
    origin,
    logoPath: documentAssets.logo,
    fonts: documentAssets,
    storageDirectory: resolvedDirectory,
    storage: privateLocalStorage(resolvedDirectory),
    renderer,
  };
}
