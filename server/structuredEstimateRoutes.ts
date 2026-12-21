import { createHash, randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import { MongoServerError, type Db, type MongoClient } from 'mongodb';
import { z } from 'zod';
import type { StudioCollections } from './database.js';
import { blankWorkspace, WorkspaceError } from './workspaceCommands.js';
import { nextDocumentNumber } from './workspaceActions.js';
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
export async function ensureEstimationIndexes(c: StudioCollections) {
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
  .max(80)
  .refine((value) => {
    const [kind, first, second, ...rest] = value.split(':');
    const optionalId = (part: string | undefined) =>
      part === '_' || id.safeParse(part).success;
    return (
      !rest.length &&
      (kind === 'quote'
        ? id.safeParse(first).success && second === undefined
        : kind === 'new' && optionalId(first) && optionalId(second))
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
  clientId: id.optional(),
  leadId: id.optional(),
  client: clientSchema,
  estimate: estimateSchema,
  draft: finalDraft.optional(),
});
const catalogWrite = request.extend({
  value: catalogSchema,
  costReference: z.string().trim().max(500).optional(),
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
  router.get('/status', (_req, res) =>
    res.json({ enabled: structuredEnabled() }),
  );
  router.use((req, _res, next) => {
    if (req.method !== 'GET' && !structuredEnabled())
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
        conflict('Another change was saved. Refresh before retrying.');
      }
      throw error;
    }
  }

  const actor: RequestHandler = (_req, res, next) => {
    owner(res.locals.workspaceActor);
    next();
  };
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
      items,
      ...(authoring && { enabled: true }),
      ...(recovery && { recovery: draftView(record) }),
    });
  });
  router.get('/catalog/:id/cost-reference', actor, async (req, res) => {
    const cost = await estimateCostPlans.findOne({
      _id: 'catalog:' + parse(id, req.params.id),
    });
    res.json({ reference: cost?.reference ?? '' });
  });
  router.post('/catalog', actor, async (req, res) => {
    const body = parse(catalogWrite, req.body);
    const author: Author = res.locals.workspaceActor;
    const item = body.value;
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
        if (body.id && !current) notFound('Catalogue record not found.');
        if (current && current.value.kind !== item.kind)
          invalid('Catalogue type cannot change.');
        if ((current?.revision ?? 0) !== body.revision)
          conflict('This catalogue record has changed.');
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
          },
          { session },
        );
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
            action: 'structuredEstimate.catalogSaved',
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
    if (body.draft) draftKey(author, body.draft.owner, body.draft.scope);
    const key = body.id ?? randomUUID();
    const estimate = body.estimate;
    if (!estimate.events.length) invalid('Add at least one event.');
    if (body.revision && !estimate.change)
      invalid('Explain what changed in this revision.');
    const totals = validateScope(estimate);
    res.json(
      await write('version', body, author, async (session) => {
        if (body.draft) {
          const recoveryKey = draftKey(
            author,
            body.draft.owner,
            body.draft.scope,
          );
          const allowed = body.id
            ? body.draft.scope === 'quote:' + body.id
            : body.draft.scope.startsWith('new:') &&
              body.draft.scope.split(':')[1] === (body.leadId ?? '_');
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
        const references = new Map<string, Catalog>();
        const retainedReferences = new Set([
          ...scopeReferences(prior?.estimate),
          ...scopeReferences(basedOn?.estimate),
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
          const existing = basedOn?.estimate.lines.find(
            (item) => item.id === line.id,
          );
          const retained =
            existing?.master?.id === line.master.id &&
            existing?.master?.revision === line.master.revision &&
            existing?.variantId === line.variantId &&
            existing?.unitPaise === line.unitPaise &&
            existing?.unit === line.unit &&
            existing?.overrideReason === line.overrideReason;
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
        const number =
          quote?.number ?? nextDocumentNumber(data, 'Estimate / Quotation');
        const summary: Quote = {
          id: key,
          clientId,
          versions: [],
          format: 'structured',
          structuredVersion: version,
          number,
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
