import { execFile } from 'node:child_process';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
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
      await writeFile(html, makeHtml(logo, fonts), { mode: 0o600 });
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
        { timeout: 35000, maxBuffer: 1024 * 1024 },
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
export function localQuotationRuntime(): QuotationRuntime | undefined {
  if (
    process.env.STUDIO_QUOTATIONS_LOCAL !== 'true' ||
    process.env.NODE_ENV === 'production'
  )
    return;
  const {
    QUOTATION_ORIGIN,
    QUOTATION_STORAGE_DIR,
    QUOTATION_CHROME,
    QUOTATION_RENDERER_VERSION,
    QUOTATION_LOGO,
    QUOTATION_SERIF,
    QUOTATION_SANS,
    QUOTATION_GUJARATI,
  } = process.env;
  if (
    !QUOTATION_ORIGIN ||
    !QUOTATION_STORAGE_DIR ||
    !QUOTATION_CHROME ||
    !QUOTATION_RENDERER_VERSION ||
    !QUOTATION_LOGO ||
    !QUOTATION_SERIF ||
    !QUOTATION_SANS
  )
    return;
  const url = new URL(QUOTATION_ORIGIN);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !['http:', 'https:'].includes(url.protocol)
  )
    throw new Error('The local quotation adapter requires a loopback origin.');
  return {
    origin: url.origin,
    logoPath: QUOTATION_LOGO,
    fonts: {
      serif: QUOTATION_SERIF,
      sans: QUOTATION_SANS,
      gujarati: QUOTATION_GUJARATI,
    },
    storage: privateLocalStorage(QUOTATION_STORAGE_DIR),
    renderer: chromeQuotationRenderer(
      QUOTATION_CHROME,
      QUOTATION_RENDERER_VERSION,
      {
        logo: QUOTATION_LOGO,
        serif: QUOTATION_SERIF,
        sans: QUOTATION_SANS,
        gujarati: QUOTATION_GUJARATI,
      },
    ),
  };
}
