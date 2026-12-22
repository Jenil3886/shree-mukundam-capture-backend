import { deliveryRules, isGallery } from './packageDelivery.js';
import {
  requiresIndividualReview,
  sameCapability,
  type CapabilityApproval,
} from './catalogueCapability.js';
import {
  packageSource,
  sampleCollections,
  type PackageSource,
} from './samplePackageModel.js';
import { validDefaultPaymentTerms } from './estimatePayments.js';
import { approvedRateCard, previousStarterLabel } from './approvedRateCard.js';
import {
  estimateDefaults,
  standardServiceRates,
  standardTopics,
} from './estimateDefaults.js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Router, type RequestHandler } from 'express';
import { MongoServerError, type Db, type MongoClient } from 'mongodb';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { blankWorkspace, WorkspaceError } from './workspaceCommands.js';
import type { Client, Quote } from './workspaceModel.js';
import {
  catalogSchema,
  costsSchema,
  estimateSchema,
  estimateDraftSchema,
  id,
  invalid,
  maxPaise,
  name,
  scopeSchema,
  sampleEstimateScope,
  unique,
  validateScope,
  type Catalog,
  type Estimate,
  type Scope,
} from './structuredEstimate.js';

type Author = { role: 'owner' | 'manager'; email: string; accountId: string };
export type StructuredVersion = {
  _id: string;
  quoteId: string;
  version: number;
  number: string;
  schemaVersion: 1;
  basedOn?: number;
  sourcePackage?: PackageSource;
  savedAt: Date;
  savedBy: string;
  client: Client;
  estimate: Estimate;
  totals: ReturnType<typeof validateScope>;
};
type CatalogRevision = {
  _id: string;
  id: string;
  revision: number;
  head: boolean;
  value: Catalog;
  serviceKey?: string;
  capability?: CapabilityApproval;
  timelineApproval?: CapabilityApproval;
  privacyApproval?: CapabilityApproval & { reference: string };
};
type Receipt = {
  _id: string;
  actor: string;
  digest: string;
  result: { id: string; version: number };
};

function scopeReferences(scope?: Scope) {
  if (!scope) return [];
  return [
    scope.package,
    scope.termsTemplate,
    scope.paymentTemplate,
    ...scope.events.flatMap((event) =>
      event.requirements.map((row) => row.master),
    ),
    ...scope.deliverables.map((row) => row.master),
    ...scope.lines.map((row) => row.master),
  ].flatMap((ref) => (ref ? [ref.id + ':' + ref.revision] : []));
}
export const structuredEnabled = () =>
  process.env.STUDIO_STRUCTURED_ESTIMATES === 'true';
export function estimationCollections(db: Db) {
  return {
    estimateVersions: db.collection<StructuredVersion>('estimateVersions'),
    estimateDrafts: db.collection<DraftRecord>('estimateDrafts'),
    estimateCatalog: db.collection<CatalogRevision>('estimateCatalog'),
    estimateWriteReceipts: db.collection<Receipt>('estimateWriteReceipts'),
    estimateCostPlans: db.collection<{
      _id: string;
      revision: number;
      rows?: z.infer<typeof costsSchema>;
      reference?: string;
    }>('estimateCostPlans'),
  };
}
function serviceKey(value: Pick<Catalog, 'name' | 'category'>) {
  return JSON.stringify(
    [value.category || 'Other services', value.name].map((text) =>
      text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase(),
    ),
  );
}
export async function ensureEstimationIndexes(c: StudioCollections) {
  await c.estimateCatalog.createIndex(
    { serviceKey: 1 },
    {
      unique: true,
      partialFilterExpression: { head: true, serviceKey: { $type: 'string' } },
    },
  );

  if (!structuredEnabled()) return;
  await Promise.all([
    c.estimateVersions.createIndex(
      { quoteId: 1, version: -1 },
      { unique: true },
    ),
    c.estimateCatalog.createIndex({ id: 1, revision: 1 }, { unique: true }),
    c.estimateCatalog.createIndex(
      { id: 1, head: 1 },
      { unique: true, partialFilterExpression: { head: true } },
    ),
  ]);
}
const request = z.strictObject({
  requestId: id,
  id: id.optional(),
  revision: z.int().nonnegative(),
});
const clientSchema = z.strictObject({
  name,
  phone: z.string().trim().max(160),
  couple: z.string().trim().max(160),
  address: z.string().trim().max(4000),
});
const recoveryScope = z
  .string()
  .max(136)
  .refine((value) => {
    const [kind, first, second, sample, ...rest] = value.split(':');
    const optionalId = (part: string | undefined) =>
      part === '_' || id.safeParse(part).success;
    return (
      !rest.length &&
      (kind === 'quote'
        ? id.safeParse(first).success &&
          second === undefined &&
          sample === undefined
        : kind === 'new' &&
          optionalId(first) &&
          optionalId(second) &&
          (sample === undefined ||
            (/^.+\.[1-9]\d*$/.test(sample) &&
              id.safeParse(sample.split('.')[0]).success)))
    );
  });
const checkpoint = z.strictObject({
  clientId: z.union([id, z.literal('')]),
  client: z.strictObject({
    name: z.string().max(160),
    phone: z.string().max(160),
    couple: z.string().max(160),
    address: z.string().max(4000),
  }),
  estimate: estimateDraftSchema,
  expectedRevision: z.int().nonnegative(),
  sourceVersion: z.int().positive().optional(),
  submitId: id.optional(),
});
const draftWrite = z.strictObject({
  owner: z.string().max(200),
  scope: recoveryScope,
  previous: id.nullable(),
  revision: id,
  snapshot: checkpoint.nullable(),
});
type DraftRecord = {
  _id: string;
  revision: string;
  snapshot: z.infer<typeof checkpoint> | null;
  completed?: { id: string; version: number };
  updatedAt: Date;
};
const finalDraft = z.strictObject({
  owner: z.string().max(200),
  scope: recoveryScope,
  revision: id,
});
function draftKey(author: Author, owner: string, scope: string) {
  if (!author.accountId || author.accountId !== owner)
    throw new WorkspaceError(
      403,
      'This draft belongs to a different Studio session.',
    );
  return createHash('sha256')
    .update(JSON.stringify([author.accountId, scope]))
    .digest('hex');
}
function draftView(record: DraftRecord | null) {
  return {
    revision: record?.revision ?? null,
    snapshot: record?.snapshot ?? null,
    completed: record?.completed,
  };
}
const saveSchema = request.extend({
  basedOn: z.int().positive().optional(),
  sourcePackage: packageSource.optional(),
  clientId: id.optional(),
  leadId: id.optional(),
  client: clientSchema,
  estimate: estimateSchema,
  draft: finalDraft.optional(),
});
const catalogWrite = request.extend({
  value: catalogSchema,
  costReference: z.string().trim().max(500).optional(),
  approveCapability: z.literal(true).optional(),
  approveTimeline: z.literal(true).optional(),
  confirmOperation: z.literal(true).optional(),
  privacyReference: z.string().trim().min(1).max(400).optional(),
});
const costWrite = request.extend({ rows: costsSchema });
const notFound = (message: string): never => {
  throw new WorkspaceError(404, message);
};
const conflict = (message: string): never => {
  throw new WorkspaceError(409, message);
};

function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    invalid(issue.path.join('.') + ' · ' + issue.message);
  }
  return result.data;
}
function owner(author: Author) {
  if (author.role !== 'owner')
    throw new WorkspaceError(403, 'Studio Owner access is required.');
}

export function structuredEstimateRoutes(
  c: StudioCollections,
  mongo: MongoClient,
) {
  const router = Router();
  const {
    estimateVersions,
    estimateDrafts,
    estimateCatalog,
    estimateWriteReceipts,
    estimateCostPlans,
    workspaceData,
  } = c;
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['owner', 'manager'].includes(res.locals.workspaceActor?.role))
      throw new WorkspaceError(403, 'Estimate access is required.');
    next();
  });
  router.get('/defaults', async (_req, res) => {
    res.json({ topics: standardTopics, ...(await estimateDefaults(c)) });
  });
  router.get('/status', (_req, res) =>
    res.json({ enabled: structuredEnabled() }),
  );
  router.use((req, _res, next) => {
    if (
      req.method !== 'GET' &&
      req.path !== '/defaults' &&
      req.path !== '/defaults/rate-card' &&
      req.path !== '/defaults/rate-card/prices' &&
      !structuredEnabled()
    )
      notFound('Structured authoring is unavailable.');
    next();
  });

  async function write(
    action: string,
    body: z.infer<typeof request>,
    actor: Author,
    run: (
      session: import('mongodb').ClientSession,
    ) => Promise<Receipt['result']>,
  ) {
    const digest = createHash('sha256')
      .update(JSON.stringify([action, body]))
      .digest('hex');
    function replay(receipt: Receipt) {
      if (receipt.actor !== actor.email || receipt.digest !== digest)
        conflict('This request ID was used for a different action.');
      return receipt.result;
    }
    try {
      return await mongo.withSession((session) =>
        session.withTransaction(async () => {
          const found = await estimateWriteReceipts.findOne(
            { _id: body.requestId },
            { session },
          );
          if (found) return replay(found);
          const result = await run(session);
          await estimateWriteReceipts.insertOne(
            { _id: body.requestId, actor: actor.email, digest, result },
            { session },
          );
          return result;
        }),
      );
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        const found = await estimateWriteReceipts.findOne({
          _id: body.requestId,
        });
        if (found) return replay(found);
        if (error.keyPattern?.serviceKey)
          conflict('A service with this name and category already exists.');
        conflict('Another change was saved. Refresh before retrying.');
      }
      throw error;
    }
  }

  const actor: RequestHandler = (_req, res, next) => {
    owner(res.locals.workspaceActor);
    next();
  };
  async function requireRateReview(session: import('mongodb').ClientSession) {
    const standard = await estimateCatalog.findOne(
      {
        head: true,
        'value.kind': 'proposal',
        'value.preset': 'Studio default',
        'value.archived': false,
      },
      { session },
    );
    if (!standard || standard.value.kind !== 'proposal') return;
    // Advance the catalogue revision so an approval made in another tab cannot cover changed rates.
    await estimateCatalog.updateOne(
      { _id: standard._id },
      { $set: { head: false } },
      { session },
    );
    const revision = standard.revision + 1;
    await estimateCatalog.insertOne(
      {
        ...standard,
        _id: standard.id + ':' + revision,
        revision,
        value: { ...standard.value, approvedStandard: false },
      },
      { session },
    );
  }
  async function starterEntries(session?: import('mongodb').ClientSession) {
    const existing = await estimateCatalog
      .find({ head: true, 'value.kind': 'service' }, { session })
      .toArray();
    const keys = new Set(existing.map(({ value }) => serviceKey(value)));
    const ids = new Set(existing.map((row) => row.id));
    return approvedRateCard.filter(
      (row, index) =>
        !ids.has(row.id) &&
        !keys.has(serviceKey(row.value)) &&
        !keys.has(serviceKey(previousStarterLabel(index, row.value.name))),
    );
  }
  router.get('/defaults/rate-card', actor, async (req, res) => {
    res.json({
      items:
        req.query.reference === '1' ? approvedRateCard : await starterEntries(),
    });
  });
  router.post('/defaults/rate-card', actor, async (req, res) => {
    const body = parse(
      request.extend({
        publish: z.boolean().default(false),
        initialize: z.boolean().default(false),
      }),
      req.body,
    );
    const author: Author = res.locals.workspaceActor;
    res.json(
      await write('catalog.rateCard', body, author, async (session) => {
        if (
          body.initialize &&
          (await estimateCatalog.findOne(
            { 'value.kind': 'service' },
            { session, projection: { _id: 1 } },
          ))
        )
          return { id: 'standard-rate-card', version: 0 };
        const entries = (await starterEntries(session)).map((row) => ({
          ...row,
          serviceKey: serviceKey(row.value),
          value: {
            ...row.value,
            includeByDefault: body.initialize || body.publish,
          } as Catalog,
        }));
        if (entries.length) {
          await estimateCatalog.insertMany(entries, { session });
          if (body.initialize || body.publish) await requireRateReview(session);
          await c.workspaceAudit.insertOne(
            {
              actor: author.email,
              category: 'business',
              action: 'structuredEstimate.rateCardImported',
              operationId: body.requestId,
              target: 'standard-rate-card',
              timestamp: new Date(),
              result: 'success',
            },
            { session },
          );
        }
        return { id: 'standard-rate-card', version: entries.length };
      }),
    );
  });
  const ratePrice = z.strictObject({
    unitPaise: z.int().min(0).max(maxPaise),
    onRequest: z.boolean(),
  });
  router.post('/defaults/rate-card/prices', actor, async (req, res) => {
    const body = parse(
      request.extend({
        changes: z
          .array(
            z.strictObject({
              id,
              revision: z.int().positive(),
              included: z.boolean(),
              base: ratePrice,
              variants: z.array(ratePrice.extend({ id })).max(30),
            }),
          )
          .min(1)
          .max(200),
      }),
      req.body,
    );
    unique(
      body.changes.map((row) => row.id),
      'service IDs',
    );
    const author: Author = res.locals.workspaceActor;
    res.json(
      await write('catalog.ratePrices', body, author, async (session) => {
        let affectsStandard = false;
        for (const row of body.changes) {
          const current = await estimateCatalog.findOne(
            { head: true, id: row.id },
            { session },
          );
          if (
            !current ||
            current.value.kind !== 'service' ||
            current.value.archived ||
            current.revision !== row.revision
          )
            throw new WorkspaceError(
              409,
              'A service changed. Refresh the rate card and try again.',
            );
          const service = current.value;
          if (
            row.variants.length !== service.variants.length ||
            row.variants.some(
              (variant, index) => variant.id !== service.variants[index]?.id,
            )
          )
            invalid('The service options changed.');
          const prices = row.variants.length ? row.variants : [row.base];
          if (
            [row.base, ...row.variants].some(
              (price) => price.onRequest && price.unitPaise > 0,
            ) ||
            (row.included &&
              prices.some((price) => !price.onRequest && price.unitPaise <= 0))
          )
            invalid(
              'Enter a positive price or choose Price on request for every included service.',
            );
          const value = {
            ...service,
            ...row.base,
            includeByDefault: row.included,
            variants: service.variants.map((variant, index) => ({
              ...variant,
              ...row.variants[index],
            })),
          };
          const revision = current.revision + 1;
          await estimateCatalog.updateOne(
            { _id: current._id },
            { $set: { head: false } },
            { session },
          );
          await estimateCatalog.insertOne(
            { ...current, _id: current.id + ':' + revision, revision, value },
            { session },
          );
          affectsStandard ||= !isDeepStrictEqual(
            standardServiceRates(service),
            standardServiceRates(value),
          );
        }
        if (affectsStandard) await requireRateReview(session);
        await c.workspaceAudit.insertOne(
          {
            actor: author.email,
            category: 'business',
            action: 'structuredEstimate.rateCardUpdated',
            operationId: body.requestId,
            target: 'standard-rate-card',
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
        return { id: 'standard-rate-card', version: body.changes.length };
      }),
    );
  });
  router.post('/draft', async (req, res) => {
    const { owner, scope, previous, revision, snapshot } = parse(
      draftWrite,
      req.body,
    );
    if (previous === revision) invalid('Use a new checkpoint revision.');
    const key = draftKey(res.locals.workspaceActor, owner, scope);
    const content = { revision, snapshot, updatedAt: new Date() };
    // A client-generated checkpoint revision makes a retry safe after a lost response.
    const replay = async () => {
      const current = await estimateDrafts.findOne({ _id: key, revision });
      return (
        current &&
        JSON.stringify(current.snapshot) === JSON.stringify(snapshot) &&
        !current.completed
      );
    };
    if (!(await replay())) {
      try {
        if (previous === null) {
          await estimateDrafts.insertOne({ _id: key, ...content });
        } else {
          const result = await estimateDrafts.updateOne(
            { _id: key, revision: previous },
            { $set: content, $unset: { completed: '' } },
          );
          if (!result.matchedCount && !(await replay()))
            conflict(
              'The saved draft changed in another tab. Review the saved copy before continuing.',
            );
        }
      } catch (cause) {
        if (!(cause instanceof MongoServerError) || cause.code !== 11000)
          throw cause;
        if (!(await replay()))
          conflict(
            'The saved draft changed in another tab. Review the saved copy before continuing.',
          );
      }
    }
    res.json({ revision });
  });

  router.get('/catalog', async (req, res) => {
    const authoring = req.query.authoring === '1';
    if (authoring && !structuredEnabled()) {
      res.json({ enabled: false, items: [] });
      return;
    }
    const recovery =
      authoring && req.query.draftScope !== undefined
        ? draftKey(
            res.locals.workspaceActor,
            parse(z.string().max(200), req.query.draftOwner),
            parse(recoveryScope, req.query.draftScope),
          )
        : undefined;
    const itemsPromise = estimateCatalog
      .find(
        {
          head: true,
          ...(res.locals.workspaceActor.role === 'manager' && {
            'value.archived': false,
          }),
        },
        { projection: { _id: 0, head: 0 } },
      )
      .sort({ 'value.name': 1 })
      .toArray();
    const [items, record] = await Promise.all([
      itemsPromise,
      recovery ? estimateDrafts.findOne({ _id: recovery }) : null,
    ]);
    res.json({
      items: items.map(
        ({ capability, timelineApproval, privacyApproval, ...item }) => ({
          timelineApproved: !!timelineApproval,
          privacyApproved: !!privacyApproval,
          ...item,
          ...(capability && { capabilityApproved: true }),
        }),
      ),
      ...(authoring && { enabled: true, defaults: await estimateDefaults(c) }),
      ...(recovery && { recovery: draftView(record) }),
    });
  });
  router.get('/catalog/:id/cost-reference', actor, async (req, res) => {
    const cost = await estimateCostPlans.findOne({
      _id: 'catalog:' + parse(id, req.params.id),
    });
    res.json({ reference: cost?.reference ?? '' });
  });
  router.post(['/catalog', '/defaults'], actor, async (req, res) => {
    const body = parse(catalogWrite, req.body);
    const author: Author = res.locals.workspaceActor;
    const item = body.value;
    if (body.approveCapability) {
      owner(author);
      if (
        req.path !== '/catalog' ||
        item.kind !== 'deliverable' ||
        item.archived ||
        requiresIndividualReview(item) ||
        item.defaults.deadline?.sourceId
      )
        invalid(
          'This deliverable requires individual review and cannot be approved for reuse.',
        );
    }
    // Document defaults are available to owners even in a legacy-only workspace.
    if (
      req.path === '/defaults' &&
      (body.costReference !== undefined ||
        !(
          item.kind === 'service' ||
          (item.kind === 'proposal' && item.preset === 'Studio default')
        ))
    )
      invalid('Only document defaults can be saved here.');
    if (
      item.kind === 'proposal' &&
      item.paymentTerms?.length &&
      !validDefaultPaymentTerms(item.paymentTerms)
    )
      invalid(
        'Default payment milestones must total 100% and have unique IDs.',
      );
    if (item.kind === 'proposal' && item.approvedStandard) {
      if (!validDefaultPaymentTerms(item.paymentTerms))
        invalid(
          'Configure default payment milestones with triggers that total 100% before approval.',
        );
      if (
        item.preset !== 'Studio default' ||
        standardTopics.some(
          (heading) =>
            !item.proposal.sections.some(
              (s) => s.enabled && s.heading === heading && s.text.trim(),
            ),
        )
      )
        invalid('Complete all required standard sections before approval.');
    }
    if ('variants' in item) {
      unique(
        item.variants.map((v) => v.id),
        'variant IDs',
      );
      unique(
        item.variants.map((v) => v.name.toLowerCase()),
        'variant names',
      );
    }
    if (
      item.kind === 'service' &&
      [item, ...item.variants].some((v) => v.onRequest && v.unitPaise)
    )
      invalid('Request-only prices must be zero.');
    if (item.kind === 'package') validateScope(item.scope);
    if (item.kind === 'terms')
      unique(
        item.clauses.map((row) => row.id),
        'clause IDs',
      );
    if (item.kind === 'deliverable')
      unique(item.fields, 'deliverable specification fields');
    if (item.kind === 'payment') {
      unique(
        item.milestones.map((row) => row.id),
        'milestone IDs',
      );
      if (
        item.milestones.filter((row) => row.mode === 'remaining').length > 1 ||
        item.milestones
          .filter((row) => row.mode === 'percentage')
          .reduce((sum, row) => sum + row.value, 0) > 10000
      )
        invalid(
          'Check the payment template percentages and remaining balance.',
        );
    }
    const key = body.id ?? randomUUID();
    res.json(
      await write('catalog', body, author, async (session) => {
        const current = await estimateCatalog.findOne(
          { id: key, head: true },
          { session },
        );
        if (
          item.kind === 'proposal' &&
          !item.archived &&
          item.preset === 'Studio default' &&
          (await estimateCatalog.findOne(
            {
              head: true,
              'value.kind': 'proposal',
              'value.preset': 'Studio default',
              'value.archived': false,
              id: { $ne: key },
            },
            { session },
          ))
        )
          conflict('Edit or archive the existing studio default first.');
        if (
          item.kind === 'proposal' &&
          item.paymentTerms?.length &&
          !validDefaultPaymentTerms(item.paymentTerms)
        )
          invalid(
            'Default payment milestones must total 100% and have unique IDs.',
          );
        if (item.kind === 'proposal' && item.approvedStandard) {
          const readiness = await estimateDefaults(c, session);
          if (
            !readiness.requirements.find(
              (requirement) => requirement.id === 'rate-card',
            )?.complete
          )
            invalid('Review at least one included rate before approving.');
        }
        if (body.id && !current) notFound('Catalogue record not found.');
        if (current && current.value.kind !== item.kind)
          invalid('Catalogue type cannot change.');
        if ((current?.revision ?? 0) !== body.revision)
          conflict('This catalogue record has changed.');
        const uniqueService =
          item.kind === 'service' && !item.archived
            ? serviceKey(item)
            : undefined;
        if (
          uniqueService &&
          (!current ||
            current.value.archived ||
            serviceKey(current.value) !== uniqueService)
        ) {
          const others = await estimateCatalog
            .find(
              {
                head: true,
                id: { $ne: key },
                'value.kind': 'service',
                'value.archived': false,
              },
              { session },
            )
            .toArray();
          if (others.some((row) => serviceKey(row.value) === uniqueService))
            conflict('A service with this name and category already exists.');
        }
        const attestation = { by: author.accountId, at: new Date() };
        const unchanged = current && isDeepStrictEqual(current.value, item);
        const privacyApproval =
          body.confirmOperation &&
          body.privacyReference &&
          isGallery(item.name) &&
          item.availability === 'available' &&
          !item.archived
            ? { ...attestation, reference: body.privacyReference }
            : unchanged
              ? current.privacyApproval
              : undefined;
        if (
          isGallery(item.name) &&
          !item.archived &&
          item.availability === 'available' &&
          !privacyApproval
        )
          invalid(
            'Confirm gallery operation and provide a privacy review reference before activation.',
          );
        const deadline = item.kind === 'deliverable' && item.defaults.deadline;
        if (
          body.approveTimeline &&
          (!deadline ||
            !['event-end', 'selections', 'approval'].includes(
              deadline.anchor,
            ) ||
            deadline.date ||
            deadline.sourceId ||
            deadline.days === undefined ||
            deadline.days < 0 ||
            item.archived)
        )
          invalid(
            'Choose a reusable delivery timeline with a day count before approval.',
          );
        const timelineApproval = body.approveTimeline
          ? attestation
          : current?.value.kind === 'deliverable' &&
              current.value.name === item.name &&
              !item.archived &&
              isDeepStrictEqual(current.value.defaults.deadline, deadline)
            ? current.timelineApproval
            : undefined;
        const capability =
          !item.archived &&
          (body.approveCapability
            ? { by: author.accountId, at: new Date() }
            : current?.capability && sameCapability(current.value, item)
              ? current.capability
              : undefined);
        const revision = body.revision + 1;
        if (current)
          await estimateCatalog.updateOne(
            { _id: current._id, head: true },
            { $set: { head: false } },
            { session },
          );
        await estimateCatalog.insertOne(
          {
            _id: key + ':' + revision,
            id: key,
            revision,
            head: true,
            value: item,
            ...(uniqueService && { serviceKey: uniqueService }),
            ...(capability && { capability }),
            ...(privacyApproval && { privacyApproval }),
            ...(timelineApproval && { timelineApproval }),
          },
          { session },
        );
        if (item.kind === 'service') {
          const before = standardServiceRates(current?.value);
          const after = standardServiceRates(item);
          const previousOrder =
            current?.value.kind === 'service'
              ? (current.value.displayOrder ?? 0)
              : 0;
          if (
            (!isDeepStrictEqual(before, after) &&
              !(
                item.availability &&
                item.availability !== 'available' &&
                !item.archived
              )) ||
            (after.length && previousOrder !== (item.displayOrder ?? 0))
          )
            await requireRateReview(session);
        }
        if (body.costReference !== undefined && item.kind === 'service')
          await estimateCostPlans.updateOne(
            { _id: 'catalog:' + key },
            {
              $set: { reference: body.costReference, revision },
            },
            { session, upsert: true },
          );
        await c.workspaceAudit.insertOne(
          {
            actor: author.email,
            category: 'business',
            action: body.approveCapability
              ? 'structuredEstimate.capabilityApproved'
              : 'structuredEstimate.catalogSaved',
            operationId: body.requestId,
            target: key,
            timestamp: new Date(),
            result: 'success',
          },
          { session },
        );
        return { id: key, version: revision };
      }),
    );
  });

  const versionKey = z.coerce.number().int().positive().max(1_000_000);
  router.get('/versions/:id', async (req, res) => {
    const key = parse(id, req.params.id);
    const rows = await estimateVersions
      .find(
        { quoteId: key },
        { projection: { version: 1, savedAt: 1, 'totals.totalPaise': 1 } },
      )
      .sort({ version: -1 })
      .toArray();
    if (!rows.length) notFound('Structured estimate not found.');
    const selected =
      req.query.include === 'version'
        ? req.query.selected
          ? parse(versionKey, req.query.selected)
          : rows[0].version
        : undefined;
    const record =
      selected === undefined
        ? undefined
        : await estimateVersions.findOne({
            quoteId: key,
            version: selected,
          });
    if (selected !== undefined && !record)
      notFound('Structured estimate version not found.');
    res.json({
      ...(record && { record, enabled: structuredEnabled() }),
      items: rows.map(({ version, savedAt, totals }) => ({
        version,
        savedAt,
        totalPaise: totals.totalPaise,
      })),
    });
  });
  router.get('/versions/:id/:version', async (req, res) => {
    const key = parse(id, req.params.id);
    const revision = parse(versionKey, req.params.version);
    const record = await estimateVersions.findOne({
      quoteId: key,
      version: revision,
    });
    if (!record) notFound('Structured estimate version not found.');
    res.json(record);
  });
  router.post('/calculate', (req, res) => {
    res.json(validateScope(parse(scopeSchema, req.body)));
  });
  router.post('/versions', async (req, res) => {
    const body = parse(saveSchema, req.body);
    const author: Author = res.locals.workspaceActor;
    if (body.sourcePackage && body.id)
      invalid('Package provenance is set when creating a new estimate.');
    if (body.draft) draftKey(author, body.draft.owner, body.draft.scope);
    const key = body.id ?? randomUUID();
    const estimate = body.estimate;
    if (!estimate.events.length) invalid('Add at least one event.');
    if (body.revision && !estimate.change)
      invalid('Explain what changed in this revision.');
    res.json(
      await write('version', body, author, async (session) => {
        if (!body.id && !body.sourcePackage && !estimate.milestones.length) {
          const { approvedPaymentTerms } = await estimateDefaults(c, session);
          if (approvedPaymentTerms)
            estimate.milestones = approvedPaymentTerms.map((term) => ({
              id: randomUUID(),
              name: term.name,
              mode: 'percentage',
              value: term.value,
              due: { anchor: term.paymentTrigger },
            }));
        }
        const rules = await deliveryRules(c, session);
        const unavailable = rules.checkEstimate(estimate, true);
        for (const item of estimate.deliverables) {
          if (!item.timelineOverride && !item.deadline && item.master) {
            const approved = rules.approvedDeadline(item);
            if (approved) item.deadline = approved;
          }
        }
        if (unavailable)
          invalid(
            'Remove the unavailable service from this estimate: ' +
              unavailable.name,
          );
        const totals = validateScope(estimate);
        if (body.draft) {
          const recoveryKey = draftKey(
            author,
            body.draft.owner,
            body.draft.scope,
          );
          const allowed = body.id
            ? body.draft.scope === 'quote:' + body.id
            : body.draft.scope.startsWith('new:') &&
              body.draft.scope.split(':')[1] === (body.leadId ?? '_') &&
              body.draft.scope.split(':')[3] ===
                (body.sourcePackage
                  ? body.sourcePackage.id + '.' + body.sourcePackage.version
                  : undefined);
          if (!allowed) invalid('The draft does not match this estimate.');
          const consumed = await estimateDrafts.updateOne(
            {
              _id: recoveryKey,
              revision: body.draft.revision,
              'snapshot.submitId': body.requestId,
              'snapshot.expectedRevision': body.revision,
              ...(body.basedOn && { 'snapshot.sourceVersion': body.basedOn }),
            },
            {
              $set: {
                revision: randomUUID(),
                snapshot: null,
                updatedAt: new Date(),
                completed: { id: key, version: body.revision + 1 },
              },
            },
            { session },
          );
          if (!consumed.matchedCount)
            conflict(
              'The saved draft changed. Review the saved copy before creating a revision.',
            );
        }
        const workspace = await workspaceData.findOne(
          { _id: 'studio' },
          { session },
        );
        const data = workspace?.data ?? blankWorkspace();
        const quote = data.quotes.find((item) => item.id === key);
        if (body.id && quote?.format !== 'structured')
          notFound('Structured estimate not found.');
        if (quote) {
          const agreement = await c.quoteControls.findOneAndUpdate(
            { _id: key },
            { $inc: { revision: 1 } },
            { session, returnDocument: 'after' },
          );
          if (agreement?.accepted)
            conflict(
              'This quotation is accepted. Commercial changes require an amendment.',
            );
        }
        if ((quote?.structuredVersion ?? 0) !== body.revision)
          conflict('A newer estimate revision exists.');
        const prior = body.revision
          ? await estimateVersions.findOne(
              { quoteId: key, version: body.revision },
              { session },
            )
          : null;
        if (body.basedOn && (!quote || body.basedOn > body.revision))
          invalid('Select a saved source revision within this estimate.');
        const basedOn =
          body.basedOn && body.basedOn !== body.revision
            ? await estimateVersions.findOne(
                { quoteId: key, version: body.basedOn },
                { session },
              )
            : prior;
        if (body.basedOn && !basedOn)
          notFound('The source estimate revision is unavailable.');
        const sourcePackage = prior?.sourcePackage ?? body.sourcePackage;
        const sample =
          body.sourcePackage &&
          (await sampleCollections(
            mongo.db(estimateVersions.dbName),
          ).packageVersions.findOne(
            { _id: body.sourcePackage.id + ':' + body.sourcePackage.version },
            { session },
          ));
        if (body.sourcePackage && !sample)
          notFound('The source package version is unavailable.');
        const sourceScope = sample ? sample.data.scope : undefined;
        const approvedSample =
          sample && sample.publishedAt && !sample.withdrawn
            ? sample.data.scope
            : undefined;
        const references = new Map<string, Catalog>();
        const retainedReferences = new Set([
          ...scopeReferences(prior?.estimate),
          ...scopeReferences(basedOn?.estimate),
          ...scopeReferences(sourceScope && sampleEstimateScope(sourceScope)),
        ]);
        async function master(
          link: { id: string; revision: number },
          kind: Catalog['kind'],
        ) {
          const key = link.id + ':' + link.revision;
          const found = references.get(key);
          if (found?.kind === kind) return found;
          const record = await estimateCatalog.findOne(
            { _id: key },
            { session },
          );
          if (!record || record.value.kind !== kind || record.value.archived)
            return invalid('Check the selected ' + kind + ' reference.');
          if (!record.head && !retainedReferences.has(key))
            return conflict(
              'A selected ' +
                kind +
                ' changed or was archived. Refresh the catalogue.',
            );
          references.set(key, record.value);
          return record.value;
        }
        if (author.role !== 'owner') {
          const approved = new Set(
            [prior, basedOn].flatMap(
              (v) => v?.estimate.proposal?.photos.map((p) => p.jpeg) ?? [],
            ),
          );
          for (const photo of approvedSample?.proposal?.photos ?? [])
            approved.add(photo.jpeg);
          if (estimate.proposal?.photos.length) {
            const templates = await estimateCatalog
              .find(
                {
                  head: true,
                  'value.kind': 'proposal',
                  'value.archived': false,
                },
                { session },
              )
              .toArray();
            for (const t of templates)
              if (t.value.kind === 'proposal')
                for (const p of t.value.proposal.photos) approved.add(p.jpeg);
            if (estimate.proposal.photos.some((p) => !approved.has(p.jpeg)))
              invalid('Choose approved portfolio photographs.');
          }
          if (estimate.lines.some((l) => l.photo && !l.master))
            invalid('Choose a catalogue service for the image.');
        }
        if (estimate.package) {
          const pack = await master(estimate.package, 'package');
          if (pack.kind === 'package')
            for (const key of scopeReferences(pack.scope))
              retainedReferences.add(key);
        }
        if (estimate.termsTemplate)
          await master(estimate.termsTemplate, 'terms');
        if (estimate.paymentTemplate)
          await master(estimate.paymentTemplate, 'payment');
        for (const item of estimate.events.flatMap((e) => e.requirements)) {
          if (item.master) await master(item.master, item.kind);
        }
        for (const item of estimate.deliverables) {
          if (!item.master) continue;
          const definition = await master(item.master, 'deliverable');
          if (
            definition.kind === 'deliverable' &&
            Object.keys(item.specifications).some(
              (field) => !definition.fields.includes(field as never),
            )
          )
            invalid('Check specification fields for ' + item.name + '.');
        }
        for (const line of estimate.lines) {
          if (!line.master) continue;
          const catalog = await master(line.master, 'service');
          if (catalog.kind !== 'service') continue;
          const variant =
            line.variantId &&
            catalog.variants.find((item) => item.id === line.variantId);
          if (line.variantId && !variant)
            invalid('Select an available service variant.');
          const standard = variant || catalog;
          const existing =
            basedOn?.estimate.lines.find((item) => item.id === line.id) ??
            approvedSample?.lines.find((item) => item.id === line.id);
          const retained =
            existing?.master?.id === line.master.id &&
            existing?.master?.revision === line.master.revision &&
            existing?.variantId === line.variantId &&
            existing?.unitPaise === line.unitPaise &&
            existing?.unit === line.unit &&
            existing?.overrideReason === line.overrideReason;
          if (
            author.role !== 'owner' &&
            line.photo &&
            line.photo.jpeg !== catalog.photo?.jpeg
          )
            invalid('Use the approved service photo.');
          if (standard.onRequest && !line.onRequest)
            invalid(
              'Set an approved catalogue price before charging for ' +
                line.name +
                '.',
            );
          if (
            line.unit === standard.unit &&
            line.unitPaise === standard.unitPaise
          )
            continue;
          if (!retained) {
            owner(author);
            if (!line.overrideReason)
              invalid(
                'Give a reason for the price override on ' + line.name + '.',
              );
          }
        }
        const lead =
          body.leadId && data.leads.find((l) => l.id === body.leadId);
        if (body.leadId && !lead) notFound('Enquiry not found.');
        if (lead && lead.estimateId && lead.estimateId !== key)
          conflict('This enquiry already has an estimate.');
        const clientId =
          quote?.clientId ??
          (lead ? lead.clientId : undefined) ??
          body.clientId ??
          randomUUID();
        if (body.clientId && body.clientId !== clientId)
          invalid('Use the client linked to this estimate.');
        if (
          (quote || lead || body.clientId) &&
          !data.clients.some((item) => item.id === clientId)
        )
          notFound('Client not found.');
        const version = body.revision + 1;
        const client: Client = { id: clientId, ...body.client };
        const savedAt = new Date();
        const number = quote?.number ?? '';
        const summary: Quote = {
          id: key,
          clientId,
          versions: [],
          format: 'structured',
          structuredVersion: version,
          ...(number && { number }),
          structuredSummary: {
            title: estimate.title,
            clientName: client.name,
            totalPaise: totals.totalPaise,
            date: savedAt.toISOString().slice(0, 10),
          },
        };
        if (!data.clients.some((item) => item.id === clientId))
          data.clients.push(client);
        if (lead) lead.estimateId = key;
        data.quotes = [
          ...data.quotes.filter((item) => item.id !== key),
          summary,
        ];
        await estimateVersions.insertOne(
          {
            _id: key + ':' + version,
            quoteId: key,
            version,
            number,
            schemaVersion: 1,
            ...(body.basedOn && { basedOn: body.basedOn }),
            ...(sourcePackage && { sourcePackage }),
            client,
            estimate,
            totals,
            savedAt,
            savedBy: author.email,
          },
          { session },
        );
        const update = await workspaceData.updateOne(
          { _id: 'studio', revision: workspace?.revision ?? 0 },
          {
            $set: {
              'data.clients': data.clients,
              'data.leads': data.leads,
              'data.quotes': data.quotes,
            },
            $setOnInsert: {
              'data.settings': data.settings,
              'data.bookings': data.bookings,
              'data.shoots': data.shoots,
              'data.payments': data.payments,
              'data.documents': data.documents,
              'data.expenses': data.expenses,
              replays: [],
            },
            $inc: { revision: 1 },
          },
          { session, upsert: !workspace },
        );
        if (!update.matchedCount && !update.upsertedCount)
          conflict('Workspace changed while saving.');
        await c.workspaceAudit.insertOne(
          {
            actor: author.email,
            category: 'business',
            action: 'structuredEstimate.versionSaved',
            operationId: body.requestId,
            target: key,
            timestamp: savedAt,
            result: 'success',
          },
          { session },
        );
        return { id: key, version };
      }),
    );
  });

  router.get('/costs/:id/:version', actor, async (req, res) => {
    const key =
      parse(id, req.params.id) + ':' + parse(versionKey, req.params.version);
    if (
      !(await estimateVersions.findOne(
        { _id: key },
        { projection: { _id: 1 } },
      ))
    )
      notFound('Structured estimate version not found.');
    const cost = await estimateCostPlans.findOne({ _id: key });
    res.json({ revision: cost?.revision ?? 0, rows: cost?.rows ?? [] });
  });
  router.post('/costs/:id/:version', actor, async (req, res) => {
    const key = parse(id, req.params.id);
    const version = parse(versionKey, req.params.version);
    const body = parse(costWrite, req.body);
    unique(
      body.rows.map((item) => item.id),
      'cost identifiers',
    );
    if (
      body.rows.reduce((total, item) => total + (item.amountPaise ?? 0), 0) >
      maxPaise
    )
      invalid('Cost estimate exceeds the supported amount.');
    res.json(
      await write(
        'cost:' + key + ':' + version,
        body,
        res.locals.workspaceActor,
        async (session) => {
          const _id = key + ':' + version;
          if (
            !(await estimateVersions.findOne(
              { _id },
              { session, projection: { _id: 1 } },
            ))
          )
            notFound('Structured estimate version not found.');
          const current = await estimateCostPlans.findOne({ _id }, { session });
          if ((current?.revision ?? 0) !== body.revision)
            conflict('The cost plan has changed.');
          const revision = body.revision + 1;
          await estimateCostPlans.updateOne(
            { _id },
            { $set: { revision, rows: body.rows } },
            { session, upsert: true },
          );
          return { id: key, version: revision };
        },
      ),
    );
  });
  return router;
}
