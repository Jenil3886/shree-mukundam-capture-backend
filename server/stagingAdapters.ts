import { isProduction } from './environment.js';
import { checksum } from './quotationContent.js';
import {
  validatePdf,
  type PrivateQuotationStorage,
  type QuotationVerifier,
} from './quotationArtifacts.js';

// A provider SDK must enforce these preconditions atomically and expose no public URLs.
export interface PrivateStoreClient {
  endpoint: string;
  inspect(): Promise<{
    publicAccessBlocked: boolean;
    versioned: boolean;
    encrypted: boolean;
    immutable: boolean;
  }>;
  fetch(
    key: string,
    version?: string,
  ): Promise<{ version: string; bytes: Buffer; sha256: string } | undefined>;
  create(input: {
    key: string;
    bytes: Buffer;
    sha256: string;
    ifNoneMatch: '*';
    encrypted: true;
  }): Promise<{ version: string } | null>;
}
export async function preparePrivateStore(
  client: PrivateStoreClient,
): Promise<PrivateQuotationStorage> {
  const endpoint = new URL(client.endpoint);
  const p = await client.inspect();
  if (
    endpoint.protocol !== 'https:' ||
    endpoint.username ||
    endpoint.password ||
    !p.publicAccessBlocked ||
    !p.versioned ||
    !p.encrypted ||
    !p.immutable
  )
    throw Error('Private storage requirements unmet.');
  const path = (key: string) => {
    if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid object identifier.');
    return 'commercial/quotations/' + key + '.pdf';
  };
  async function get(key: string, version?: string) {
    const object = await client.fetch(path(key), version);
    if (!object) return;
    if (
      !object.version ||
      object.version === 'null' ||
      (version && object.version !== version) ||
      !object.sha256
    )
      throw Error('Unverifiable version.');
    validatePdf(object.bytes, object.sha256);
    return object;
  }
  return {
    find: get,
    async read(key, version) {
      if (!version) throw Error('Object version required.');
      const result = await get(key, version);
      if (!result) throw Error('Missing archived version.');
      return result.bytes;
    },
    async putOnce(key, bytes) {
      validatePdf(bytes);
      const sha256 = checksum(bytes);
      const created = await client.create({
        key: path(key),
        bytes,
        sha256,
        ifNoneMatch: '*',
        encrypted: true,
      });
      if (created && !created.version) throw Error('Missing provider version.');
      const stored = await get(key, created?.version);
      if (!stored || stored.sha256 !== sha256)
        throw Error('Conflicting archived version.');
      return stored;
    },
  };
}
// The injected transport is a local sink. No delivery to real recipients.
export function stagingEmail(
  secret: string,
  sink: (address: string, code: string) => Promise<void>,
): QuotationVerifier {
  if (isProduction() || Buffer.byteLength(secret) < 32)
    throw Error('Staging verifier disabled.');
  return {
    method: 'isolated-email-otp',
    secret,
    async send(address, code) {
      if (
        !/^[a-z0-9._+-]+@example\.test$/i.test(address) ||
        !/^\d{6}$/.test(code)
      )
        throw Error('Synthetic recipients only.');
      await sink(address, code);
    },
  };
}
