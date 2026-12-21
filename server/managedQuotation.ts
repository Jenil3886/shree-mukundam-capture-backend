import { canonical, checksum } from './quotationContent.js';
import {
  validatePdf,
  type QuotationRenderer,
  type QuotationRuntime,
} from './quotationArtifacts.js';
import { preparePrivateStore, stagingEmail } from './stagingAdapters.js';

type Bucket = { Bucket: string; ExpectedBucketOwner: string };
type ObjectKey = Bucket & { Key: string; VersionId?: string };
type Operation<Input, Output> = (
  input: Input,
  signal: AbortSignal,
) => Promise<Output>;

// These are the AWS SDK v3 command fields this integration relies on.
// The environment adapter binds each operation to its signed SDK client.
export type S3QuotationCommands = {
  publicAccess: Operation<
    Bucket,
    {
      PublicAccessBlockConfiguration?: {
        BlockPublicAcls?: boolean;
        IgnorePublicAcls?: boolean;
        BlockPublicPolicy?: boolean;
        RestrictPublicBuckets?: boolean;
      };
    }
  >;
  versioning: Operation<Bucket, { Status?: string }>;
  encryption: Operation<
    Bucket,
    {
      ServerSideEncryptionConfiguration?: {
        Rules?: {
          ApplyServerSideEncryptionByDefault?: { SSEAlgorithm?: string };
        }[];
      };
    }
  >;
  lock: Operation<
    Bucket,
    {
      ObjectLockConfiguration?: {
        ObjectLockEnabled?: string;
        Rule?: {
          DefaultRetention?: { Mode?: string; Days?: number; Years?: number };
        };
      };
    }
  >;
  get: Operation<
    ObjectKey & { ChecksumMode: 'ENABLED' },
    {
      VersionId?: string;
      Body?: AsyncIterable<Uint8Array>;
      ContentLength?: number;
      ContentType?: string;
      ChecksumSHA256?: string;
      ObjectLockMode?: string;
      ObjectLockRetainUntilDate?: Date;
      ServerSideEncryption?: string;
      SSEKMSKeyId?: string;
    }
  >;
  put: Operation<
    ObjectKey & {
      ContentType: 'application/pdf';
      Body: Buffer;
      ChecksumSHA256: string;
      ChecksumAlgorithm: 'SHA256';
      IfNoneMatch: '*';
      ServerSideEncryption: 'aws:kms';
      SSEKMSKeyId: string;
    },
    { VersionId?: string }
  >;
};

const maxPdfBytes = 20 * 1024 * 1024;
const timeout = <T>(ms: number, run: (signal: AbortSignal) => Promise<T>) => {
  const controller = new AbortController();
  let handle: ReturnType<typeof setTimeout>;
  const expiry = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      reject(new Error('Quotation provider timed out.'));
      controller.abort();
    }, ms);
  });
  return Promise.race([
    Promise.resolve().then(() => run(controller.signal)),
    expiry,
  ]).finally(() => clearTimeout(handle));
};
const aesKms = (algorithm?: string) =>
  algorithm === 'aws:kms' || algorithm === 'aws:kms:dsse';
const providerCode = (cause: unknown) =>
  cause instanceof Error ? cause.name : '';

export function prepareS3QuotationArchive(input: {
  endpoint: string;
  bucket: string;
  account: string;
  kmsKeyArn: string;
  minimumRetentionDays: number;
  commands: S3QuotationCommands;
}) {
  const {
    endpoint,
    bucket,
    account,
    kmsKeyArn,
    minimumRetentionDays,
    commands,
  } = input;
  const host = new URL(endpoint);
  if (
    host.protocol !== 'https:' ||
    host.username ||
    host.password ||
    !/^s3\.[a-z0-9-]+\.amazonaws\.com$/.test(host.hostname) ||
    host.port ||
    host.pathname !== '/' ||
    host.search ||
    host.hash ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !/^\d{12}$/.test(account) ||
    !kmsKeyArn.startsWith(
      'arn:aws:kms:' + host.hostname.split('.')[1] + ':' + account + ':key/',
    ) ||
    !Number.isSafeInteger(minimumRetentionDays) ||
    minimumRetentionDays < 1
  )
    throw new Error('Invalid staging archive configuration.');
  const scope = { Bucket: bucket, ExpectedBucketOwner: account };

  return preparePrivateStore({
    endpoint,
    async inspect() {
      const [publicAccess, versioning, encryption, lock] = await timeout(
        8000,
        (signal) =>
          Promise.all([
            commands.publicAccess(scope, signal),
            commands.versioning(scope, signal),
            commands.encryption(scope, signal),
            commands.lock(scope, signal),
          ]),
      );
      const block = publicAccess.PublicAccessBlockConfiguration;
      const objectLock = lock.ObjectLockConfiguration;
      const retention = objectLock?.Rule?.DefaultRetention;
      return {
        publicAccessBlocked: !!(
          block?.BlockPublicAcls &&
          block.IgnorePublicAcls &&
          block.BlockPublicPolicy &&
          block.RestrictPublicBuckets
        ),
        versioned: versioning.Status === 'Enabled',
        encrypted: !!encryption.ServerSideEncryptionConfiguration?.Rules?.some(
          (rule) =>
            aesKms(rule.ApplyServerSideEncryptionByDefault?.SSEAlgorithm),
        ),
        immutable:
          objectLock?.ObjectLockEnabled === 'Enabled' &&
          retention?.Mode === 'COMPLIANCE' &&
          (retention.Days ?? (retention.Years ?? 0) * 365) >=
            minimumRetentionDays,
      };
    },
    async fetch(key, version) {
      return timeout(10000, async (signal) => {
        let object;
        try {
          object = await commands.get(
            {
              ...scope,
              Key: key,
              ...(version && { VersionId: version }),
              ChecksumMode: 'ENABLED',
            },
            signal,
          );
        } catch (cause) {
          if (['NoSuchKey', 'NoSuchVersion'].includes(providerCode(cause)))
            return;
          throw new Error('Private quotation lookup failed.', { cause });
        }
        const { Body, ContentLength, ChecksumSHA256, VersionId } = object;
        if (
          !Body ||
          !ContentLength ||
          !Number.isInteger(ContentLength) ||
          ContentLength > maxPdfBytes ||
          ContentLength < 1000 ||
          object.ContentType !== 'application/pdf' ||
          !VersionId ||
          (version && version !== VersionId) ||
          !aesKms(object.ServerSideEncryption) ||
          object.SSEKMSKeyId !== kmsKeyArn ||
          object.ObjectLockMode !== 'COMPLIANCE' ||
          !(Number(object.ObjectLockRetainUntilDate) > Date.now()) ||
          !ChecksumSHA256 ||
          !/^[A-Za-z0-9+/]{43}=$/.test(ChecksumSHA256)
        ) {
          // Closing an unread SDK stream releases its connection.
          const stream = Body?.[Symbol.asyncIterator]();
          await stream?.return?.();
          throw new Error('Unverifiable private quotation metadata.');
        }
        const pieces: Buffer[] = [];
        let size = 0;
        for await (const bytes of Body) {
          size += bytes.byteLength;
          if (signal.aborted || size > ContentLength)
            throw new Error('Incomplete private quotation stream.');
          pieces.push(Buffer.from(bytes));
        }
        if (size !== ContentLength)
          throw new Error('Incomplete private quotation stream.');
        return {
          bytes: Buffer.concat(pieces),
          version: VersionId,
          sha256: Buffer.from(ChecksumSHA256, 'base64').toString('hex'),
        };
      });
    },
    async create(object) {
      try {
        const result = await timeout(10000, (signal) =>
          commands.put(
            {
              ...scope,
              Key: object.key,
              ContentType: 'application/pdf',
              Body: object.bytes,
              ChecksumSHA256: Buffer.from(object.sha256, 'hex').toString(
                'base64',
              ),
              ChecksumAlgorithm: 'SHA256',
              IfNoneMatch: object.ifNoneMatch,
              ServerSideEncryption: 'aws:kms',
              SSEKMSKeyId: kmsKeyArn,
            },
            signal,
          ),
        );
        if (!result.VersionId || result.VersionId === 'null')
          throw new Error('Missing provider version.');
        return { version: result.VersionId };
      } catch (cause) {
        if (providerCode(cause) === 'PreconditionFailed') return null;
        // Unknown outcome. The worker probes and verifies the object before any new render.
        throw new Error('Private quotation write could not be confirmed.', {
          cause,
        });
      }
    },
  });
}

type RenderJob = {
  content: Parameters<QuotationRenderer['render']>[0];
  contentHash: string;
  rendererVersion: string;
};
type RenderResult = {
  bytes: Buffer;
  sha256: string;
  rendererVersion: string;
  contentHash: string;
};

export function stagedQuotationRenderer(
  version: string,
  worker: Operation<RenderJob, RenderResult>,
): QuotationRenderer {
  if (!version || process.env.NODE_ENV === 'production')
    throw new Error('Staging renderer disabled.');
  return {
    version,
    async render(content) {
      if (content.rendererVersion !== version)
        throw new Error('The pinned renderer is unavailable.');
      const contentHash = checksum(canonical(content));
      const result = await timeout(40000, (signal) =>
        worker({ content, contentHash, rendererVersion: version }, signal),
      );
      if (
        result.rendererVersion !== version ||
        result.contentHash !== contentHash ||
        !/^[a-f0-9]{64}$/.test(result.sha256)
      )
        throw new Error('Renderer returned a different quotation revision.');
      validatePdf(result.bytes, result.sha256);
      return result.bytes;
    },
  };
}

export type SesQuotationCommand = Operation<
  {
    FromEmailAddress: string;
    Destination: { ToAddresses: [string] };
    Content: {
      Simple: {
        Subject: { Data: string; Charset: 'UTF-8' };
        Body: { Text: { Data: string; Charset: 'UTF-8' } };
      };
    };
  },
  { MessageId?: string }
>;

export async function prepareIsolatedQuotationRuntime(input: {
  origin: string;
  archive: Parameters<typeof prepareS3QuotationArchive>[0];
  rendererVersion: string;
  worker: Operation<RenderJob, RenderResult>;
  verification?: { from: string; secret: string; send: SesQuotationCommand };
}): Promise<QuotationRuntime> {
  const origin = new URL(input.origin);
  if (
    process.env.NODE_ENV === 'production' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname) ||
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    input.origin !== origin.origin
  )
    throw new Error(
      'Managed provider candidate requires an isolated loopback runtime.',
    );
  const renderer = stagedQuotationRenderer(input.rendererVersion, input.worker);
  const config = input.verification;
  if (config && !/^[a-z0-9._+-]+@example\.test$/i.test(config.from))
    throw new Error('Synthetic sender required.');
  const verifier =
    config &&
    stagingEmail(config.secret, async (address, code) => {
      const receipt = await timeout(8000, (signal) =>
        config.send(
          {
            FromEmailAddress: config.from,
            Destination: { ToAddresses: [address] },
            Content: {
              Simple: {
                Subject: {
                  Data: 'Shree Capture verification code',
                  Charset: 'UTF-8',
                },
                Body: {
                  Text: {
                    Data:
                      'Your code is ' +
                      code +
                      '. It expires in 10 minutes. Do not share it.',
                    Charset: 'UTF-8',
                  },
                },
              },
            },
          },
          signal,
        ),
      );
      if (!receipt.MessageId)
        throw new Error('Verification delivery could not be confirmed.');
    });
  return {
    origin: origin.origin,
    storage: await prepareS3QuotationArchive(input.archive),
    renderer,
    verifier,
  };
}
