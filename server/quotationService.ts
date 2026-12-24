import { isProduction } from './environment.js';
import { deliveryRules } from './packageDelivery.js';
import { errorDetails, serviceLog } from './serviceLog.js';
import {
  claimNumber,
  nextSeriesNumber,
  prepareDocumentSequences,
} from './documentNumbers.js';
import { documentDay, documentFilename } from './documentNames.js';
import { readFile } from 'node:fs/promises';
import { requireDefaults } from './estimateDefaults.js';
import { commercialReview, checkContacts } from './commercialReview.js';
import {
  createHmac,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  MongoServerError,
  type ClientSession,
  type Db,
  type MongoClient,
} from 'mongodb';
import type { StudioCollections } from './database.js';
import {
  acknowledgement,
  businessConfigurationReview,
  canonical,
  checksum,
  defaultConfiguration,
  prepareQuotation,
  templateVersion,
  type IssueInput,
  type IssuedContent,
  type QuoteConfiguration,
} from './quotationContent.js';
import { validatePdf, type QuotationRuntime } from './quotationArtifacts.js';
import { WorkspaceError } from './workspaceCommands.js';

export type Actor = { email: string; role: 'owner' | 'manager' };
type State =
  | 'open'
  | 'revision-requested'
  | 'declined'
  | 'accepted'
  | 'revoked'
  | 'superseded';
type Issue = {
  _id: string;
  quoteId: string;
  version: number;
  content: IssuedContent;
  checksum: string;
  state: State;
  issuedBy: string;
  configurationRevision?: number;
  sourceHash?: string;
  review?: { reason: string; checks: ReturnType<typeof commercialReview> };
  viewedAt?: Date;
  sentAt?: Date;
};
type Control = {
  _id: string;
  revision: number;
  active?: string;
  accepted?: string;
};
type Artifact = {
  _id: string;
  state: 'pending' | 'processing' | 'failed' | 'ready' | 'damaged';
  key: string;
  attempts: number;
  lease?: string;
  leaseUntil?: Date;
  objectVersion?: string;
  expectedChecksum?: string;
  checksum?: string;
  byteCount?: number;
  createdAt?: Date;
  mime?: 'application/pdf';
  rendererVersion: string;
  templateVersion: string;
};
type Grant = {
  _id: string;
  issue: string;
  quoteId: string;
  version: number;
  scope: 'read' | 'decision';
  createdAt: Date;
  expiresAt: Date;
  revokedAt?: Date;
};
type Evidence = {
  _id: string;
  issue: string;
  version: number;
  checksum: string;
  pdfChecksum: string;
  identity: string;
  method: string;
  acceptedAt: Date;
  recordedAt: Date;
  terms: string;
  reference: string;
  actor: string;
  operationId: string;
  reason?: string;
};
type Activity = {
  issue: string;
  quoteId: string;
  type: string;
  timestamp: Date;
  actor: string;
  message?: string;
  operationId?: string;
};

export function quotationCollections(db: Db) {
  return {
    quoteConfiguration: db.collection<{
      _id: 'studio';
      revision: number;
      value: QuoteConfiguration;
    }>('quoteConfiguration'),
    quotePolicyVersions: db.collection<{
      _id: string;
      revision: number;
      value: QuoteConfiguration;
      savedAt: Date;
      savedBy: string;
    }>('quotePolicyVersions'),
    quoteControls: db.collection<Control>('quoteControls'),
    quoteIssues: db.collection<Issue>('quoteIssues'),
    quoteArtifacts: db.collection<Artifact>('quoteArtifacts'),
    quoteGrants: db.collection<Grant>('quoteGrants'),
    quoteVerification: db.collection<{
      _id: string;
      issue: string;
      address: string;
      name: string;
      salt: string;
      method?: string;
      grant?: string;
      digest?: string;
      expiresAt?: Date;
      resendAfter?: Date;
      latest?: string;
      attempts?: number;
      usedAt?: Date;
    }>('quoteVerification'),
    quoteEvidence: db.collection<Evidence>('quoteEvidence'),
    quoteActivity: db.collection<Activity>('quoteActivity'),
  };
}
export async function ensureQuotationIndexes(c: StudioCollections) {
  await Promise.all([
    c.quoteIssues.createIndex({ quoteId: 1, version: -1 }, { unique: true }),
    c.quoteArtifacts.createIndex({ state: 1, leaseUntil: 1 }),
    c.quoteGrants.createIndex({ issue: 1, scope: 1, revokedAt: 1 }),
    c.quoteVerification.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0 },
    ),
    c.quoteActivity.createIndex({ quoteId: 1, timestamp: -1 }),
  ]);
}
const error = (status: number, message: string): never => {
  throw new WorkspaceError(status, message);
};
const denied = () =>
  error(403, 'This action is restricted to authorized studio staff.');
const conflict = (message: string) => error(409, message);
const invalidLink = () => error(404, 'This quotation link is invalid.');
const issueKey = (quoteId: string, version: number) => quoteId + ':' + version;
const codeDigest = (secret: string, salt: string, code: string) =>
  createHmac('sha256', secret)
    .update(salt + ':' + code)
    .digest('hex');

function lifecycle(issue: Issue, artifact: Artifact | null, now: Date) {
  if (
    issue.state === 'accepted' ||
    issue.state === 'revoked' ||
    issue.state === 'superseded' ||
    issue.state === 'declined'
  )
    return issue.state;
  if (now >= new Date(issue.content.expiresAt)) return 'expired';
  if (issue.state === 'revision-requested') return issue.state;
  if (artifact?.state === 'damaged') return 'unavailable';
  if (artifact?.state !== 'ready') return 'pending';
  return 'issued';
}

export function quotationService(
  c: StudioCollections,
  mongo: MongoClient,
  runtime: QuotationRuntime,
) {
  const snapshotLogo = async () =>
    runtime.logoPath
      ? 'data:image/png;base64,' +
        (await readFile(runtime.logoPath)).toString('base64')
      : undefined;
  const now = () => runtime.now?.() ?? new Date();
  const transaction = <T>(fn: (session: ClientSession) => Promise<T>) =>
    mongo.withSession((session) => session.withTransaction(() => fn(session)));
  async function settings() {
    const config = await c.quoteConfiguration.findOne({ _id: 'studio' });
    const value = config?.value ?? defaultConfiguration;
    return {
      revision: config?.revision ?? 0,
      value,
      pending: businessConfigurationReview(value),
    };
  }
  async function saveSettings(
    actor: Actor,
    revision: number,
    value: QuoteConfiguration,
  ) {
    if (actor.role !== 'owner') denied();
    checkContacts(value);
    if (new Set(value.requiredTopics).size !== value.requiredTopics.length)
      error(422, 'Choose each required policy once.');
    const next = revision + 1;
    try {
      await transaction(async (session) => {
        const result = await c.quoteConfiguration.updateOne(
          { _id: 'studio', revision },
          { $set: { value }, $inc: { revision: 1 } },
          { upsert: revision === 0, session },
        );
        if (!result.matchedCount && !result.upsertedCount)
          conflict('Quotation settings changed. Reload and retry.');
        const timestamp = now();
        await c.quotePolicyVersions.insertOne(
          {
            _id: 'studio:' + next,
            revision: next,
            value,
            savedAt: timestamp,
            savedBy: actor.email,
          },
          { session },
        );
        await c.workspaceAudit.insertOne(
          {
            actor: actor.email,
            category: 'business',
            action: 'quotation.configurationSaved',
            target: 'studio:' + next,
            timestamp,
            result: 'success',
          },
          { session },
        );
      });
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000)
        conflict('Quotation settings changed. Reload and retry.');
      throw err;
    }
    return {
      revision: next,
      value,
      pending: businessConfigurationReview(value),
    };
  }
  async function allowed(actor: Actor) {
    if (actor.role === 'owner') return;
    if (!(await settings()).value.managerIssue) denied();
  }
  async function record(
    issue: Pick<Issue, '_id' | 'quoteId'> & Partial<Pick<Issue, 'content'>>,
    type: string,
    actor: string,
    session: ClientSession,
    operationId?: string,
    message?: string,
  ) {
    const timestamp = now();
    await c.quoteActivity.insertOne(
      {
        issue: issue._id,
        quoteId: issue.quoteId,
        type,
        actor,
        timestamp,
        operationId,
        message,
      },
      { session },
    );
    await c.workspaceAudit.insertOne(
      {
        actor,
        category: 'business',
        action: 'quotation.' + type,
        documentNumber: issue.content?.number,
        target: issue.quoteId,
        operationId,
        timestamp,
        result: 'success',
      },
      { session },
    );
  }
  async function receipt(
    requestId: string,
    actor: string,
    digest: string,
    session: ClientSession,
  ) {
    const stored = await c.estimateWriteReceipts.findOne(
      { _id: requestId },
      { session },
    );
    if (stored && (stored.actor !== actor || stored.digest !== digest))
      conflict('This request ID was used for another action.');
    return stored?.result;
  }
  async function storeReceipt(
    requestId: string,
    actor: string,
    digest: string,
    issue: Pick<Issue, 'quoteId' | 'version'>,
    session: ClientSession,
  ) {
    const result = { id: issue.quoteId, version: issue.version };
    await c.estimateWriteReceipts.insertOne(
      { _id: requestId, actor, digest, result },
      { session },
    );
    return result;
  }
  async function lock(quoteId: string, session: ClientSession, create = false) {
    const control = await c.quoteControls.findOneAndUpdate(
      { _id: quoteId },
      { $inc: { revision: 1 } },
      { session, upsert: create, returnDocument: 'after' },
    );
    if (!control) return invalidLink();
    return control;
  }
  async function processArtifact(key: string) {
    const lease = randomUUID();
    const started = now();
    const artifact = await c.quoteArtifacts.findOneAndUpdate(
      {
        _id: key,
        $or: [
          { state: 'pending' },
          { state: 'processing', leaseUntil: { $lte: started } },
        ],
      },
      {
        $set: {
          state: 'processing',
          lease,
          leaseUntil: new Date(+started + 120000),
        },
        $inc: { attempts: 1 },
      },
      { returnDocument: 'after' },
    );
    if (!artifact) return;
    try {
      const issue = await c.quoteIssues.findOne({ _id: key });
      if (!issue || checksum(canonical(issue.content)) !== issue.checksum)
        throw new Error('Invalid issued content.');
      // Recover the already uploaded object before considering a new render.
      let stored = await runtime.storage.find(artifact.key);
      let expected = artifact.expectedChecksum;
      if (!stored) {
        if (
          (artifact.templateVersion !== templateVersion &&
            artifact.templateVersion !== 'shree-editorial-5' &&
            artifact.templateVersion !== 'shree-editorial-6' &&
            artifact.templateVersion !== 'shree-editorial-7' &&
            artifact.templateVersion !== 'shree-editorial-8') ||
          artifact.templateVersion !== issue.content.templateVersion ||
          runtime.renderer.version !== artifact.rendererVersion
        )
          throw new Error('The pinned renderer is unavailable.');
        const bytes = await runtime.renderer.render(issue.content);
        validatePdf(bytes);
        expected = checksum(bytes);
        const reserved = await c.quoteArtifacts.updateOne(
          { _id: key, lease, state: 'processing' },
          { $set: { expectedChecksum: expected } },
        );
        if (!reserved.matchedCount) return;
        stored = await runtime.storage.putOnce(artifact.key, bytes);
      }
      if (!expected) throw new Error('Archived object provenance is missing.');
      validatePdf(stored.bytes, expected);
      const digest = expected;
      const readback = await runtime.storage.read(artifact.key, stored.version);
      validatePdf(readback, digest);
      await runtime.beforeArtifactCommit?.();
      await transaction(async (session) => {
        const completed = await c.quoteArtifacts.updateOne(
          { _id: key, lease, state: 'processing' },
          {
            $set: {
              state: 'ready',
              objectVersion: stored.version,
              checksum: digest,
              byteCount: readback.length,
              mime: 'application/pdf',
              createdAt: now(),
            },
            $unset: { lease: '', leaseUntil: '' },
          },
          { session },
        );
        if (completed.modifiedCount)
          await record(issue, 'pdf-ready', 'renderer', session);
      });
    } catch (error) {
      serviceLog('warn', 'artifact.processing.failure', {
        operationId: lease,
        ...errorDetails(error),
      });
      await c.quoteArtifacts.updateOne(
        { _id: key, lease },
        {
          $set: { state: 'failed' },
          $unset: { lease: '', leaseUntil: '' },
        },
      );
    }
  }
  // Keep queued work in MongoDB and claim it only when this process is free.
  // The existing lease still prevents two processes from publishing one artifact.
  let draining: Promise<void> | undefined;
  let requested = false;
  let stopped = false;
  async function recoverPending() {
    if (stopped) return;
    requested = true;
    draining ??= (async () => {
      try {
        while (requested && !stopped) {
          requested = false;
          const job = await c.quoteArtifacts.findOne(
            {
              $or: [
                { state: 'pending' },
                { state: 'processing', leaseUntil: { $lte: now() } },
              ],
            },
            { projection: { _id: 1 } },
          );
          if (job && !stopped) {
            await processArtifact(job._id);
            requested = true;
          }
        }
      } finally {
        draining = undefined;
      }
    })();
    await draining;
  }

  function kickArtifacts() {
    void recoverPending().catch((error: unknown) =>
      serviceLog('warn', 'artifact.recovery.failure', errorDetails(error)),
    );
  }

  function stopArtifacts() {
    stopped = true;
  }

  async function preview(actor: Actor, input: IssueInput) {
    await allowed(actor);
    const key = issueKey(input.quoteId, input.version);
    const source = await c.estimateVersions.findOne({ _id: key });
    if (!source) return error(404, 'Structured revision not found.');
    const unavailable = (await deliveryRules(c)).checkEstimate(source.estimate);
    if (unavailable)
      return error(
        422,
        'Remove the unavailable service from the estimate: ' + unavailable.name,
      );
    return {
      checks: commercialReview(source.estimate),
      ...prepareQuotation(
        { ...source, number: source.number || 'Draft' },
        input,
        (await settings()).value,
        runtime.origin,
        now(),
        runtime.renderer.version,
        await requireDefaults(c),
        await snapshotLogo(),
      ),
    };
  }

  async function issue(actor: Actor, input: IssueInput) {
    await allowed(actor);
    if (isProduction())
      return error(
        503,
        'Production issuance requires separate launch authorization.',
      );
    const digest = checksum(canonical(input));
    let result: { id: string; version: number };
    try {
      result = await transaction(async (session) => {
        const replay = await receipt(
          input.requestId,
          actor.email,
          digest,
          session,
        );
        if (replay) return replay;
        const control = await lock(input.quoteId, session, true);
        if (control.accepted)
          conflict('This quotation already has an accepted agreement.');
        const key = issueKey(input.quoteId, input.version);
        if (await c.quoteIssues.findOne({ _id: key }, { session }))
          conflict('This saved revision is already issued.');
        const workspace = await c.workspaceData.findOne(
          { _id: 'studio' },
          { session },
        );
        const quote = workspace?.data.quotes.find(
          (item) => item.id === input.quoteId,
        );
        if (
          !workspace ||
          quote?.format !== 'structured' ||
          quote.structuredVersion !== input.version
        )
          return conflict('Issue only the current saved structured revision.');
        const source = await c.estimateVersions.findOne(
          { _id: key },
          { session },
        );
        if (!source) return error(404, 'Structured revision not found.');
        const config = await c.quoteConfiguration.findOne(
          { _id: 'studio' },
          { session },
        );
        if (actor.role !== 'owner' && !config?.value.managerIssue) denied();
        checkContacts(config?.value ?? defaultConfiguration);
        const checks = commercialReview(source.estimate);
        const blockers = checks.filter(
          (x) =>
            x.severity === 'error' ||
            actor.role !== 'owner' ||
            !input.exceptionReason,
        );
        if (blockers.length)
          error(422, blockers.map((x) => x.field + ' ' + x.message).join(' '));
        const issuedOn = now();
        const existingNumber = quote.number || source.number;
        await prepareDocumentSequences(c, workspace.data, session);
        const number =
          existingNumber || nextSeriesNumber(workspace.data, 'estimate');
        if (!existingNumber)
          await claimNumber(
            c,
            session,
            'estimate',
            number,
            'estimate:' + quote.id,
            documentDay(issuedOn),
          );
        quote.number = number;
        if (!source.number)
          await c.estimateVersions.updateOne(
            { _id: key },
            { $set: { number } },
            { session },
          );
        const unavailable = (await deliveryRules(c, session)).checkEstimate(
          source.estimate,
        );
        if (unavailable)
          return error(
            422,
            'Remove the unavailable service from the estimate: ' +
              unavailable.name,
          );
        const content = prepareQuotation(
          { ...source, number },
          input,
          config?.value ?? defaultConfiguration,
          runtime.origin,
          issuedOn,
          runtime.renderer.version,
          await requireDefaults(c, session),
          await snapshotLogo(),
        );
        if (control.active) {
          if (!input.supersede)
            conflict('Confirm supersession of the previous revision.');
          const previous = await c.quoteIssues.findOne(
            { _id: control.active },
            { session },
          );
          if (previous) {
            await c.quoteIssues.updateOne(
              { _id: previous._id },
              { $set: { state: 'superseded' } },
              { session },
            );
            await record(
              previous,
              'superseded',
              actor.email,
              session,
              input.requestId,
            );
          }
        }
        await c.workspaceData.updateOne(
          { _id: 'studio', revision: workspace.revision },
          {
            $inc: { revision: 1 },
            $set: {
              'data.quotes': workspace.data.quotes,
              ...(workspace.data.documentSequences && {
                'data.documentSequences': workspace.data.documentSequences,
              }),
            },
          },
          { session },
        );
        const checksumValue = checksum(canonical(content));
        const doc: Issue = {
          sourceHash: checksum(
            canonical({
              estimate: source.estimate,
              client: source.client,
              totals: source.totals,
            }),
          ),
          ...(checks.length
            ? { review: { reason: input.exceptionReason!, checks } }
            : {}),
          _id: key,
          quoteId: input.quoteId,
          version: input.version,
          content,
          checksum: checksumValue,
          state: 'open',
          issuedBy: actor.email,
          ...(config && { configurationRevision: config.revision }),
        };
        await c.quoteIssues.insertOne(doc, { session });
        await c.quoteArtifacts.insertOne(
          {
            _id: key,
            state: 'pending',
            key: checksum(key + ':' + checksumValue),
            attempts: 0,
            rendererVersion: runtime.renderer.version,
            templateVersion,
          },
          { session },
        );
        await c.quoteVerification.insertOne(
          {
            _id: 'identity:' + key,
            issue: key,
            salt: '',
            name: input.issuedFor,
            address: input.verificationAddress.toLowerCase(),
          },
          { session },
        );
        await c.quoteControls.updateOne(
          { _id: input.quoteId },
          { $set: { active: key } },
          { session },
        );
        await record(
          doc,
          'issuance-pending',
          actor.email,
          session,
          input.requestId,
        );
        return storeReceipt(input.requestId, actor.email, digest, doc, session);
      });
    } catch (err) {
      if (!(err instanceof MongoServerError) || err.code !== 11000) throw err;
      const replay = await transaction((session) =>
        receipt(input.requestId, actor.email, digest, session),
      );
      if (!replay)
        return conflict(
          'Another issue request saved first. Reload the quotation.',
        );
      result = replay;
    }
    kickArtifacts();
    return result;
  }

  async function pdf(key: string) {
    const artifact = await c.quoteArtifacts.findOne({ _id: key });
    if (
      artifact?.state !== 'ready' ||
      !artifact.checksum ||
      !artifact.objectVersion
    )
      return error(503, 'The authoritative PDF is unavailable.');
    try {
      const bytes = await runtime.storage.read(
        artifact.key,
        artifact.objectVersion,
      );
      validatePdf(bytes, artifact.checksum);
      if (bytes.length !== artifact.byteCount)
        throw new Error('Object length mismatch.');
      return { bytes, checksum: artifact.checksum };
    } catch (cause) {
      serviceLog('warn', 'documents.archive.read.failure', errorDetails(cause));
      await c.quoteArtifacts.updateOne(
        { _id: key, checksum: artifact.checksum },
        { $set: { state: 'damaged' } },
      );
      return error(
        503,
        'The archived PDF is temporarily unavailable. Contact the studio.',
      );
    }
  }
  async function issueFor(key: string, session?: ClientSession) {
    return (
      (await c.quoteIssues.findOne({ _id: key }, { session })) ??
      error(404, 'Issued quotation not found.')
    );
  }
  function filename(content: Issue['content']) {
    return documentFilename({
      type: 'Quotation',
      number: content.number,
      revision: content.revision,
      date: documentDay(new Date(content.issuedAt)),
      name: content.client.name,
    });
  }
  async function archive(actor: Actor, quoteId: string, version: number) {
    await allowed(actor);
    const doc = await issueFor(issueKey(quoteId, version));
    return {
      ...(await pdf(doc._id)),
      number: doc.content.number,
      version,
      filename: filename(doc.content),
    };
  }
  async function states() {
    return Object.fromEntries(await activeStates(c, now));
  }
  async function detail(actor: Actor, quoteId: string) {
    const config = await settings();
    const control = await c.quoteControls.findOne({ _id: quoteId });
    const issues = await c.quoteIssues
      .find({ quoteId })
      .sort({ version: -1 })
      .toArray();
    const artifacts = await c.quoteArtifacts
      .find({ _id: { $in: issues.map((i) => i._id) } })
      .toArray();
    const activity = await c.quoteActivity
      .find({ quoteId })
      .sort({ timestamp: -1 })
      .limit(60)
      .toArray();
    const evidence =
      actor.role === 'owner'
        ? await c.quoteEvidence.findOne({ _id: quoteId })
        : null;
    return {
      enabled: true,
      authorized: actor.role === 'owner' || config.value.managerIssue,
      approved: config.value.approved,
      validityDays: config.value.validityDays,
      offlineEnabled: actor.role === 'owner' && config.value.offlineAcceptance,
      accepted: !!control?.accepted,
      issues: issues.map((doc) => {
        const artifact = artifacts.find((row) => row._id === doc._id) ?? null;
        return {
          version: doc.version,
          number: doc.content.number,
          checksum: doc.checksum,
          state: lifecycle(doc, artifact, now()),
          artifact: artifact?.state,
          pdfChecksum: artifact?.checksum,
          expiry: doc.content.expiresAt,
          sentAt: doc.sentAt,
          viewedAt: doc.viewedAt,
          active: control?.active === doc._id,
          milestones: doc.content.milestones,
        };
      }),
      activity: activity.map(({ issue, type, timestamp, message }) => ({
        version: Number(issue.split(':').at(-1)),
        type,
        timestamp,
        message,
      })),
      ...(evidence && {
        acceptance: {
          version: evidence.version,
          acceptedAt: evidence.acceptedAt,
          method: evidence.method,
          actor: evidence.actor,
          contentChecksum: evidence.checksum,
          pdfChecksum: evidence.pdfChecksum,
        },
      }),
    };
  }

  async function share(
    actor: Actor,
    quoteId: string,
    version: number,
    readOnly: boolean,
  ) {
    await allowed(actor);
    const key = issueKey(quoteId, version);
    await pdf(key);
    const token = randomBytes(32).toString('base64url');
    const timestamps = await transaction(async (session) => {
      const control = await lock(quoteId, session);
      const doc = await issueFor(key, session);
      const issued =
        control.active === key &&
        doc.state === 'open' &&
        now() < new Date(doc.content.expiresAt);
      const accepted =
        control.accepted === key && doc.state === 'accepted' && readOnly;
      if (!issued && !accepted)
        return conflict(
          'Only a current offer or an accepted agreement can be shared.',
        );
      const createdAt = now();
      const expiresAt = accepted
        ? new Date(+createdAt + 24 * 3600000)
        : new Date(doc.content.expiresAt);
      await c.quoteGrants.updateMany(
        { issue: key, revokedAt: { $exists: false } },
        { $set: { revokedAt: createdAt } },
        { session },
      );
      await c.quoteGrants.insertOne(
        {
          _id: checksum(token),
          issue: key,
          quoteId,
          version,
          scope: readOnly ? 'read' : 'decision',
          createdAt,
          expiresAt,
        },
        { session },
      );
      await record(doc, 'link-created', actor.email, session);
      return { expiresAt };
    });
    return {
      url: new URL('/quotation#' + token, runtime.origin).href,
      ...timestamps,
    };
  }
  async function staffAction(
    actor: Actor,
    quoteId: string,
    version: number,
    action: 'retry' | 'revoke' | 'sent' | 'repair',
  ) {
    await allowed(actor);
    const key = issueKey(quoteId, version);
    if (action === 'retry') {
      await issueFor(key);
      await c.quoteArtifacts.updateOne(
        { _id: key, state: 'failed' },
        { $set: { state: 'pending' } },
      );
      kickArtifacts();
      return;
    }
    if (action === 'repair') {
      const artifact = await c.quoteArtifacts.findOne({
        _id: key,
        state: 'damaged',
      });
      if (!artifact?.checksum || !artifact.objectVersion)
        return conflict('This archive does not need reconciliation.');
      try {
        const bytes = await runtime.storage.read(
          artifact.key,
          artifact.objectVersion,
        );
        validatePdf(bytes, artifact.checksum);
        if (bytes.length !== artifact.byteCount)
          throw new Error('Object length mismatch.');
      } catch {
        return error(
          503,
          'Restore the original archived bytes before reconciling.',
        );
      }
      await c.quoteArtifacts.updateOne(
        { _id: key, state: 'damaged', checksum: artifact.checksum },
        { $set: { state: 'ready' } },
      );
      return;
    }
    await transaction(async (session) => {
      await lock(quoteId, session);
      const doc = await issueFor(key, session);
      if (action === 'revoke') {
        if (
          doc.state !== 'accepted' &&
          doc.state !== 'superseded' &&
          doc.state !== 'declined'
        )
          await c.quoteIssues.updateOne(
            { _id: key },
            { $set: { state: 'revoked' } },
            { session },
          );
        await c.quoteGrants.updateMany(
          { issue: key, revokedAt: { $exists: false } },
          { $set: { revokedAt: now() } },
          { session },
        );
      } else {
        if (doc.state !== 'open' || now() >= new Date(doc.content.expiresAt))
          conflict('Only an open offer can be marked sent.');
        await c.quoteIssues.updateOne(
          { _id: key },
          { $set: { sentAt: now() } },
          { session },
        );
      }
      await record(
        doc,
        action === 'revoke' ? 'access-revoked' : 'sent',
        actor.email,
        session,
      );
    });
  }

  async function grant(digest: string, session?: ClientSession) {
    const value = await c.quoteGrants.findOne({ _id: digest }, { session });
    if (!value) return invalidLink();
    const doc = await issueFor(value.issue, session);
    const artifact = await c.quoteArtifacts.findOne(
      { _id: value.issue },
      { session },
    );
    let state = lifecycle(doc, artifact, now());
    if (state !== 'superseded' && (value.revokedAt || doc.state === 'revoked'))
      state = 'revoked';
    else if (state !== 'superseded' && value.expiresAt <= now())
      state = 'expired';
    const download =
      !['revoked', 'expired', 'superseded', 'pending', 'unavailable'].includes(
        state,
      ) && artifact?.state === 'ready';
    const decide = state === 'issued' && download && value.scope === 'decision';
    return { value, doc, artifact, state, download, decide };
  }
  async function view(digest: string) {
    const result = await grant(digest);
    if (result.download && !result.doc.viewedAt) {
      const changed = await c.quoteIssues.updateOne(
        { _id: result.doc._id, viewedAt: { $exists: false } },
        { $set: { viewedAt: now() } },
      );
      if (changed.modifiedCount)
        await c.quoteActivity.insertOne({
          issue: result.doc._id,
          quoteId: result.doc.quoteId,
          type: 'viewed',
          timestamp: now(),
          actor: 'client',
        });
    }
    // Only an active grant for the accepted revision can see booking status.
    let bookingStatus:
      'pending' | 'confirmed' | 'cancelled' | 'completed' | undefined;
    if (result.download && result.state === 'accepted') {
      const booking = await c.workspaceData
        .aggregate<{ status?: string }>([
          { $match: { _id: 'studio' } },
          {
            $project: {
              _id: 0,
              status: {
                $first: {
                  $map: {
                    input: {
                      $filter: {
                        input: { $ifNull: ['$data.bookings', []] },
                        as: 'booking',
                        cond: {
                          $and: [
                            {
                              $eq: [
                                '$$booking.estimateId',
                                { $literal: result.doc.quoteId },
                              ],
                            },
                            { $eq: ['$$booking.version', result.doc.version] },
                          ],
                        },
                        limit: 1,
                      },
                    },
                    as: 'booking',
                    in: '$$booking.status',
                  },
                },
              },
            },
          },
        ])
        .next();
      switch (booking?.status) {
        case 'Confirmed':
          bookingStatus = 'confirmed';
          break;
        case 'Cancelled':
          bookingStatus = 'cancelled';
          break;
        case 'Completed':
          bookingStatus = 'completed';
          break;
        default:
          bookingStatus = 'pending';
      }
    }
    return {
      state: result.state,
      download: result.download,
      decide: result.decide,
      ...(bookingStatus && { bookingStatus }),
      ...(result.download && {
        content: result.doc.content,
        filename: filename(result.doc.content),
        checksum: result.doc.checksum,
      }),
    };
  }
  async function publicPdf(digest: string) {
    const result = await grant(digest);
    if (!result.download)
      return error(403, 'This link cannot download the quotation.');
    const artifact = await pdf(result.doc._id);
    if (!(await grant(digest)).download)
      return error(403, 'This link cannot download the quotation.');
    return {
      ...artifact,
      filename: filename(result.doc.content),
      number: result.doc.content.number,
      version: result.doc.version,
    };
  }
  async function challenge(digest: string) {
    const current = await grant(digest);
    if (!current.decide || !runtime.verifier)
      return error(
        409,
        'Verified acceptance is unavailable. Contact the studio.',
      );
    const identity = await c.quoteVerification.findOne({
      _id: 'identity:' + current.doc._id,
    });
    if (!identity) return error(409, 'Verification is unavailable.');
    const challenge = randomUUID();
    if (Buffer.byteLength(runtime.verifier.secret) < 32)
      return error(503, 'Verification is unavailable.');
    const reserved = await c.quoteVerification.updateOne(
      {
        _id: identity._id,
        $or: [
          { resendAfter: { $exists: false } },
          { resendAfter: { $lte: now() } },
        ],
      },
      { $set: { latest: challenge, resendAfter: new Date(+now() + 60000) } },
    );
    if (!reserved.modifiedCount)
      return error(
        429,
        'Please wait one minute before requesting another code.',
      );
    const code = randomInt(0, 1000000).toString().padStart(6, '0');
    const salt = randomBytes(32).toString('hex');
    await c.quoteVerification.insertOne({
      _id: challenge,
      issue: identity.issue,
      address: identity.address,
      name: identity.name,
      salt,
      method: runtime.verifier.method,
      grant: digest,
      digest: codeDigest(runtime.verifier.secret, salt, code),
      expiresAt: new Date(+now() + 600000),
      attempts: 0,
    });
    try {
      await runtime.verifier.send(identity.address, code);
    } catch (cause) {
      serviceLog('warn', 'verification.delivery.failure', errorDetails(cause));
      await c.quoteVerification.deleteOne({ _id: challenge });
      return error(
        503,
        'Could not deliver the verification code. Contact the studio.',
      );
    }
    await transaction((session) =>
      record(
        current.doc,
        'verification-sent',
        'verification-service',
        session,
        randomUUID(),
      ),
    );
    return { challenge };
  }
  async function commitAcceptance(
    doc: Issue,
    proof: Omit<
      Evidence,
      '_id' | 'issue' | 'version' | 'checksum' | 'terms' | 'recordedAt'
    >,
    session: ClientSession,
  ) {
    await c.quoteEvidence.insertOne(
      {
        ...proof,
        _id: doc.quoteId,
        issue: doc._id,
        version: doc.version,
        checksum: doc.checksum,
        terms: acknowledgement,
        recordedAt: now(),
      },
      { session },
    );
    await c.quoteControls.updateOne(
      { _id: doc.quoteId },
      { $set: { accepted: doc._id } },
      { session },
    );
    await c.quoteIssues.updateOne(
      { _id: doc._id },
      { $set: { state: 'accepted' } },
      { session },
    );
    await record(doc, 'accepted', proof.actor, session, proof.operationId);
  }
  async function accept(
    digest: string,
    input: {
      requestId: string;
      challenge: string;
      code: string;
      checksum: string;
      acknowledge: true;
    },
  ) {
    const current = await grant(digest);
    if (
      !runtime.verifier ||
      current.value.scope !== 'decision' ||
      current.value.revokedAt ||
      current.value.expiresAt <= now()
    )
      return error(403, 'This link cannot accept the quotation.');
    const actor = 'client:' + digest;
    const digestOfAction = checksum(
      canonical(['accept', input.challenge, input.checksum, input.acknowledge]),
    );
    const replay = await transaction((session) =>
      receipt(input.requestId, actor, digestOfAction, session),
    );
    if (replay) return replay;
    if (!current.decide || input.checksum !== current.doc.checksum)
      return conflict('This offer is no longer available for acceptance.');
    const verified = await c.quoteVerification.findOneAndUpdate(
      {
        _id: input.challenge,
        issue: current.doc._id,
        grant: digest,
        expiresAt: { $gt: now() },
        attempts: { $lt: 5 },
        usedAt: { $exists: false },
      },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after' },
    );
    if (
      !verified?.digest ||
      !timingSafeEqual(
        Buffer.from(verified.digest, 'hex'),
        Buffer.from(
          codeDigest(runtime.verifier.secret, verified.salt, input.code),
          'hex',
        ),
      )
    ) {
      const repeated = await transaction((session) =>
        receipt(input.requestId, actor, digestOfAction, session),
      );
      if (repeated) return repeated;
      if (!(await grant(digest)).decide)
        return conflict('This offer is no longer available for acceptance.');
      return error(422, 'The verification code is invalid or expired.');
    }
    const archived = await pdf(current.doc._id);
    return transaction(async (session) => {
      await lock(current.doc.quoteId, session);
      const repeated = await receipt(
        input.requestId,
        actor,
        digestOfAction,
        session,
      );
      if (repeated) return repeated;
      const live = await grant(digest, session);
      if (!live.decide || live.artifact?.checksum !== archived.checksum)
        return conflict('This offer is no longer available for acceptance.');
      if (
        !(
          await c.quoteVerification.updateOne(
            { _id: 'identity:' + live.doc._id, latest: verified._id },
            { $unset: { latest: '' } },
            { session },
          )
        ).modifiedCount
      )
        return conflict('Request a fresh verification code.');
      const consumed = await c.quoteVerification.updateOne(
        {
          _id: verified._id,
          usedAt: { $exists: false },
          expiresAt: { $gt: now() },
        },
        { $set: { usedAt: now() } },
        { session },
      );
      if (!consumed.modifiedCount)
        return conflict('This verification code is no longer available.');
      await commitAcceptance(
        live.doc,
        {
          pdfChecksum: archived.checksum,
          identity: verified.address,
          method: verified.method!,
          acceptedAt: now(),
          reference: verified._id,
          actor: 'verified-client',
          operationId: input.requestId,
        },
        session,
      );
      return storeReceipt(
        input.requestId,
        actor,
        digestOfAction,
        live.doc,
        session,
      );
    });
  }
  async function feedback(
    digest: string,
    input: { requestId: string; message: string },
    decision: 'revision-requested' | 'declined',
  ) {
    const current = await grant(digest);
    if (
      current.value.scope !== 'decision' ||
      current.value.revokedAt ||
      current.value.expiresAt <= now()
    )
      return error(403, 'This link cannot change the quotation.');
    const actor = 'client:' + digest;
    const action = checksum(canonical([decision, input]));
    return transaction(async (session) => {
      await lock(current.doc.quoteId, session);
      const replay = await receipt(input.requestId, actor, action, session);
      if (replay) return replay;
      const live = await grant(digest, session);
      if (!live.decide)
        return conflict('This offer is no longer open for a response.');
      await c.quoteIssues.updateOne(
        { _id: live.doc._id },
        { $set: { state: decision } },
        { session },
      );
      await record(
        live.doc,
        decision,
        'client',
        session,
        input.requestId,
        input.message,
      );
      return storeReceipt(input.requestId, actor, action, live.doc, session);
    });
  }
  async function offline(
    actor: Actor,
    input: {
      quoteId: string;
      version: number;
      requestId: string;
      identity: string;
      method: string;
      acceptedAt: string;
      reference: string;
      reason: string;
      checksum: string;
    },
  ) {
    if (actor.role !== 'owner' || !(await settings()).value.offlineAcceptance)
      denied();
    const key = issueKey(input.quoteId, input.version);
    const archived = await pdf(key);
    const action = checksum(canonical(['offline', input]));
    return transaction(async (session) => {
      const control = await lock(input.quoteId, session);
      const repeated = await receipt(
        input.requestId,
        actor.email,
        action,
        session,
      );
      if (repeated) return repeated;
      const doc = await issueFor(key, session);
      const art = await c.quoteArtifacts.findOne({ _id: key }, { session });
      const acceptedAt = new Date(input.acceptedAt);
      if (
        doc.checksum !== input.checksum ||
        control.active !== key ||
        control.accepted ||
        lifecycle(doc, art, now()) !== 'issued' ||
        art?.checksum !== archived.checksum
      )
        return conflict('This offer is no longer available for acceptance.');
      if (
        acceptedAt < new Date(doc.content.issuedAt) ||
        acceptedAt > now() ||
        acceptedAt >= new Date(doc.content.expiresAt)
      )
        return error(422, 'Acceptance date must be within the offer period.');
      await commitAcceptance(
        doc,
        {
          pdfChecksum: archived.checksum,
          identity: input.identity,
          method: input.method,
          acceptedAt,
          reference: input.reference,
          reason: input.reason,
          actor: actor.email,
          operationId: input.requestId,
        },
        session,
      );
      return storeReceipt(input.requestId, actor.email, action, doc, session);
    });
  }

  return {
    settings,
    states,
    saveSettings,
    preview,
    issue,
    archive,
    detail,
    share,
    staffAction,
    view,
    publicPdf,
    challenge,
    accept,
    feedback,
    offline,
    kickArtifacts,
    stopArtifacts,
    processArtifact,
  };
}
export type QuotationService = ReturnType<typeof quotationService>;

export async function activeStates(
  c: StudioCollections,
  now: () => Date,
  ids?: string[],
) {
  if (ids?.length === 0) return new Map<string, string>();
  const controls = await c.quoteControls
    .find(
      { ...(ids ? { _id: { $in: ids } } : {}), active: { $exists: true } },
      { projection: { active: 1 } },
    )
    .toArray();
  const keys = controls.flatMap((control) =>
    control.active ? [control.active] : [],
  );
  const issues = await c.quoteIssues
    .find(
      { _id: { $in: keys } },
      { projection: { quoteId: 1, state: 1, 'content.expiresAt': 1 } },
    )
    .toArray();
  const artifacts = new Map(
    (
      await c.quoteArtifacts
        .find({ _id: { $in: keys } }, { projection: { state: 1 } })
        .toArray()
    ).map((artifact) => [artifact._id, artifact]),
  );
  return new Map<string, string>(
    issues.map((issue) => [
      issue.quoteId,
      lifecycle(issue, artifacts.get(issue._id) ?? null, now()),
    ]),
  );
}
