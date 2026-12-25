import { packageTransferRoutes } from './packageTransfer.js';
import { isProduction } from './environment.js';
import { isDeepStrictEqual } from 'node:util';
import { deliveryRules, migratedHandoff } from './packageDelivery.js';
import { matchesCapability } from './catalogueCapability.js';
import { estimateDefaults } from './estimateDefaults.js';
import { studioCollections } from './database.js';
import { randomUUID } from 'node:crypto';
import { Router, type ErrorRequestHandler, type Response } from 'express';
import {
  MongoServerError,
  type ClientSession,
  type Db,
  type Filter,
} from 'mongodb';
import { z } from 'zod';
import { type QuotationRuntime, validatePdf } from './quotationArtifacts.js';
import { checksum, defaultConfiguration } from './quotationContent.js';
import { quotationCollections } from './quotationService.js';
import {
  id,
  invalid,
  name,
  sampleEstimateScope,
  validateScope,
} from './structuredEstimate.js';
import {
  estimationCollections,
  structuredEnabled,
} from './structuredEstimateRoutes.js';
import {
  categories,
  ensureSampleIndexes,
  packageCost,
  packageInput,
  packageInheritsTax,
  hasImportedDeliveryWindow,
  sampleCollections,
  websiteVersion,
  type Contact,
  type PackageVersion,
  type PackageHead,
  type PackageQuotationDefaults,
} from './samplePackageModel.js';
import {
  quotationPackage,
  publicPackagePage,
  publicPackageTitle,
  faceRecognition,
  packageEstimateScope,
  packageQuotationReview,
  publicUrl,
  legacySampleTemplate,
  sampleDocument,
  sampleTemplate,
} from './samplePackageView.js';
import { WorkspaceError } from './workspaceCommands.js';

const missing = (): never => {
  throw new WorkspaceError(404, 'Package or category unavailable.');
};
const conflict = (message: string): never => {
  throw new WorkspaceError(409, message);
};
const categoryKey = (value: string) =>
  value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const parse = <T extends z.ZodType>(schema: T, input: unknown): z.output<T> => {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    invalid([issue.path.join('.'), issue.message].filter(Boolean).join(' · '));
  }
  return result.data;
};
const save = z.strictObject({
  requestId: id,
  id: id.optional(),
  revision: z.int().positive().optional(),
  data: packageInput,
  costPaise: packageCost.optional(),
  confirmDeliveryIds: z.array(id).max(60).optional(),
  confirmService: z
    .strictObject({
      outputId: id,
      operational: z.literal(true),
      permissions: z.literal(true),
      reference: z.string().trim().max(400),
    })
    .optional(),
});
const transition = z.strictObject({
  requestId: id,
  revision: z.int().positive(),
  action: z.enum([
    'publish',
    'unpublish',
    'archive',
    'withdraw',
    'duplicate',
    'hide-website',
  ]),
  channel: z.enum(['share', 'website']).optional(),
  version: z.int().positive().optional(),
});
const categoryWrite = z.strictObject({
  requestId: id,
  id: id.optional(),
  name,
  order: z.int().min(0).max(100000),
});
const filename = (title: string) =>
  'Shree-Capture-' +
  (title
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 120) || 'Sample-Quotation') +
  '.pdf';

export async function samplePackageRoutes(
  db: Db,
  siteOrigin: string,
  runtime?: QuotationRuntime,
) {
  const c = sampleCollections(db);
  await ensureSampleIndexes(c);
  const publicCatalogueEnabled = process.env.STUDIO_PUBLIC_PACKAGES !== 'false';
  const staff = Router();
  const publicRoutes = Router();
  const {
    packageCategories,
    packageHeads,
    packageVersions,
    packageCosts,
    packageReceipts,
  } = c;
  const pending = new Map<string, Promise<Buffer>>();
  let livePreviews = 0;
  const sharing = (token: string) =>
    new URL('/packages/shared/#' + token, siteOrigin).href;
  const categoryLink = (key: string) =>
    new URL('/packages/?category=' + key, siteOrigin).href;
  const render = runtime?.renderer.renderDocument;
  const config = quotationCollections(db).quoteConfiguration;
  const estimates = studioCollections(db);
  const { estimateCatalog } = estimationCollections(db);
  type ServiceReview = NonNullable<PackageVersion['serviceReviews']>[number];
  async function catalogueReviews(
    outputs: PackageVersion['data']['scope']['deliverables'],
    session?: ClientSession,
  ) {
    const reviews = new Map<string, ServiceReview>();
    const links = outputs.flatMap(({ master }) => (master ? [master] : []));
    if (!links.length) return reviews;
    // A former approval still identifies a service that needs review when its
    // current catalogue definition is changed or archived.
    const definitions = await estimateCatalog
      .find(
        {
          capability: { $exists: true },
          $or: [
            {
              _id: {
                $in: links.map(({ id, revision }) => id + ':' + revision),
              },
            },
            { id: { $in: links.map(({ id }) => id) }, head: true },
          ],
        },
        { session },
      )
      .toArray();
    const approvedRevisions = new Set(definitions.map(({ _id }) => _id));
    const current = new Map(
      definitions.filter(({ head }) => head).map((row) => [row.id, row]),
    );
    for (const output of outputs) {
      const master = output.master;
      if (!master) continue;
      const definition = current.get(master.id);
      if (
        !definition &&
        !approvedRevisions.has(master.id + ':' + master.revision)
      )
        continue;
      const sensitive = faceRecognition(output);
      reviews.set(output.id, {
        outputId: output.id,
        sensitive,
        confirmed:
          definition?.capability &&
          !sensitive &&
          matchesCapability(definition.value, output)
            ? {
                ...definition.capability,
                reference: '',
                catalogue: { id: definition.id, revision: definition.revision },
              }
            : undefined,
      });
    }
    return reviews;
  }

  async function refreshCapabilities(
    record: PackageVersion,
    session?: ClientSession,
  ) {
    if (!record.serviceReviews?.some(({ confirmed }) => confirmed?.catalogue))
      return record;
    const inherited = await catalogueReviews(
      record.data.scope.deliverables,
      session,
    );
    return {
      ...record,
      serviceReviews: record.serviceReviews.map((review) =>
        review.confirmed?.catalogue
          ? { ...review, confirmed: inherited.get(review.outputId)?.confirmed }
          : review,
      ),
    };
  }
  async function clientScope(record: PackageVersion, session?: ClientSession) {
    const rules = await deliveryRules(estimates, session);
    return rules.project(await refreshCapabilities(record, session));
  }
  async function quotationDefaults() {
    const defaults = await estimateDefaults(estimates);
    const issues = defaults.missing.map(
      (item) => 'Estimate Defaults: ' + item + '.',
    );
    const approved: PackageQuotationDefaults | undefined =
      !issues.length && defaults.approvedPaymentTerms
        ? {
            standard: defaults.standard,
            payments: defaults.approvedPaymentTerms,
          }
        : undefined;
    return { approved, issues };
  }
  async function contact(): Promise<Contact> {
    const value =
      (await config.findOne({ _id: 'studio' }))?.value ?? defaultConfiguration;
    return {
      name: value.approved ? value.studioName : defaultConfiguration.studioName,
      phone: value.approved ? value.phone : '',
      email: value.approved ? value.email : '',
      whatsapp: value.approved ? value.whatsapp : '',
      website: value.approved ? publicUrl(value.website) : '',
      taxStatement:
        value.approved && value.taxApproval ? (value.taxStatement ?? '') : '',
    };
  }
  function publishingBlockers(
    record: PackageVersion,
    studio: Contact,
    defaults: Awaited<ReturnType<typeof quotationDefaults>>,
  ) {
    const inheritTax = packageInheritsTax(record.data);
    const blockers: {
      message: string;
      target: 'package' | 'defaults' | 'policies' | 'runtime';
      kind?:
        | 'contact'
        | 'tax'
        | 'package-tax'
        | 'service'
        | 'timeline'
        | 'crew'
        | 'coverage'
        | 'price-line';
      label?: string;
      outputId?: string;
      eventId?: string;
      section?: 'details' | 'deliverables' | 'pricing';
    }[] = [];
    if (!render)
      blockers.push({
        message: 'Configure the quotation PDF runtime before publishing.',
        target: 'runtime',
      });
    if (!(studio.phone || studio.email || studio.whatsapp))
      blockers.push({
        message:
          'Approve the Studio quotation configuration and a public contact before publishing.',
        target: 'policies',
        kind: 'contact',
      });
    if (
      inheritTax
        ? !studio.taxStatement
        : record.data.scope.tax.treatment === 'pending' ||
          !(record.data.scope.tax.note || studio.taxStatement)
    ) {
      blockers.push({
        message: inheritTax
          ? 'Approve the Studio tax wording in Quotation Policies.'
          : 'Resolve package tax review or choose Studio tax wording in Advanced Settings.',
        target: inheritTax ? 'policies' : 'package',
        kind: inheritTax ? 'tax' : 'package-tax',
      });
    }
    if (!defaults.approved)
      blockers.push(
        ...(defaults.issues.length
          ? defaults.issues
          : ['Approve the Studio payment schedule.']
        ).map((message) => ({ message, target: 'defaults' as const })),
      );
    const review = packageQuotationReview({
      ...record,
      publishedAt: undefined,
    });
    const held = new Set(review.withheldOutputs);
    const pending = new Set(review.pendingDeliveryOutputs);
    for (const item of record.data.scope.deliverables) {
      if (held.has(item) || pending.has(item))
        blockers.push({
          message: held.has(item)
            ? 'Review ' + item.name + ' before offering it to the client.'
            : 'Confirm the delivery timeline for ' + item.name + '.',
          label: item.name,
          target: 'package',
          kind: held.has(item) ? 'service' : 'timeline',
          outputId: item.id,
        });
    }
    blockers.push(
      ...review.issues
        .filter(
          (message) =>
            ![...review.withheldOutputs, ...review.pendingDeliveryOutputs].some(
              ({ name }) => message === name + ' needs confirmation.',
            ) &&
            message !== 'Confirm the client-facing delivery timelines.' &&
            message !== 'Resolve the package tax review before publishing.' &&
            message !==
              'Confirm the proposed Traditional Videographer role for Kanku Pagla.',
        )
        .map((message) => {
          const priceLine = review.withheldServices.find(
            ({ name }) => message === name + ' needs confirmation.',
          );
          const event = record.data.scope.events.find((entry) =>
            message.startsWith('Confirm drone')
              ? entry.coverage.includes('Drone')
              : entry.requirements.some(
                  (requirement) =>
                    review.withheldRequirements.includes(requirement) &&
                    message === requirement.name + ' needs confirmation.',
                ),
          );
          return {
            message,
            label:
              priceLine?.name ||
              (message.startsWith('Confirm drone')
                ? 'Drone coverage'
                : message.replace(/ needs confirmation\.$/, '')),
            target: 'package' as const,
            kind: priceLine ? ('price-line' as const) : ('coverage' as const),
            section: priceLine ? ('pricing' as const) : ('details' as const),
            eventId: event?.id,
          };
        }),
    );
    if (review.inferredVideographer)
      blockers.push({
        message:
          'Confirm the proposed Traditional Videographer role for Kanku Pagla.',
        label: 'Traditional videographer for Kanku Pagla',
        kind: 'crew',
        section: 'details',
        target: 'package',
        eventId: record.data.scope.events.find(({ crewRequirements }) =>
          crewRequirements.some(({ label }) =>
            /traditional videographer/i.test(label),
          ),
        )?.id,
      });
    return blockers;
  }
  async function version(key: string, number: number, session?: ClientSession) {
    return (
      (await packageVersions.findOne(
        { _id: key + ':' + number },
        { session },
      )) ?? missing()
    );
  }
  async function head(key: string, session?: ClientSession) {
    return (await packageHeads.findOne({ _id: key }, { session })) ?? missing();
  }
  async function category(key: string, session?: ClientSession) {
    return (
      (await packageCategories.findOne({ _id: key }, { session })) ?? missing()
    );
  }
  async function archivePdf(
    key: string,
    title: string,
    options: Parameters<typeof sampleDocument>[1],
  ) {
    if (!runtime || !render)
      throw new WorkspaceError(503, 'Sample PDF rendering is unavailable.');
    const cached = await runtime.storage.find(key);
    if (cached) {
      validatePdf(cached.bytes);
      return cached.bytes;
    }
    const inflight = pending.get(key);
    if (inflight) return inflight;
    if (pending.size + livePreviews >= 2)
      throw new WorkspaceError(
        503,
        'PDF rendering is busy. Try again shortly.',
      );
    const job = (async () => {
      const bytes = await render((logo, fonts) =>
        sampleDocument(title, options, logo, fonts),
      );
      validatePdf(bytes);
      const stored = await runtime.storage.putOnce(key, bytes);
      validatePdf(stored.bytes);
      return stored.bytes;
    })().finally(() => pending.delete(key));
    pending.set(key, job);
    return job;
  }
  async function storedPdf(key: string) {
    const stored = await runtime?.storage.find(key);
    if (!stored)
      throw new WorkspaceError(
        503,
        'The archived package PDF is temporarily unavailable.',
      );
    validatePdf(stored.bytes);
    return stored.bytes;
  }
  function pdfResponse(
    res: Response,
    title: string,
    bytes: Buffer,
    download: boolean,
  ) {
    res
      .type('application/pdf')
      .set(
        'Content-Disposition',
        (download ? 'attachment' : 'inline') +
          '; filename="' +
          filename(title) +
          '"',
      )
      .send(bytes);
  }
  async function write<T extends { requestId: string }>(
    actor: string,
    body: T,
    action: string,
    work: (session: ClientSession) => Promise<string>,
  ) {
    const digest = checksum(JSON.stringify([action, body]));
    const replay = (receipt: { actor: string; digest: string; id: string }) => {
      if (receipt.actor !== actor || receipt.digest !== digest)
        conflict('This request ID was used for a different action.');
      return receipt.id;
    };
    try {
      return await db.client.withSession((session) =>
        session.withTransaction(async () => {
          const receipt = await packageReceipts.findOne(
            { _id: body.requestId },
            { session },
          );
          if (receipt) return replay(receipt);
          const key = await work(session);
          await packageReceipts.insertOne(
            { _id: body.requestId, actor, digest, id: key },
            { session },
          );
          return key;
        }),
      );
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) {
        const receipt = await packageReceipts.findOne({ _id: body.requestId });
        if (receipt) return replay(receipt);
        conflict('The package library changed. Reload it before saving.');
      }
      throw error;
    }
  }
  async function insertDraft(
    session: ClientSession,
    data: PackageVersion['data'],
    key: string,
    number: number,
    serviceReviews?: PackageVersion['serviceReviews'],
  ) {
    await packageVersions.insertOne(
      {
        _id: key + ':' + number,
        packageId: key,
        version: number,
        token: randomUUID(),
        savedAt: new Date(),
        data,
        ...(serviceReviews?.length && { serviceReviews }),
      },
      { session },
    );
  }
  function owner(res: Response) {
    if (res.locals.workspaceActor.role !== 'owner')
      throw new WorkspaceError(403, 'Studio Owner access is required.');
  }
  staff.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!['owner', 'manager'].includes(res.locals.workspaceActor?.role))
      throw new WorkspaceError(403, 'Estimate access is required.');
    next();
  });
  staff.use('/transfer', await packageTransferRoutes(db));
  staff.get('/', async (req, res) => {
    const categoryId =
      req.query.category === undefined
        ? undefined
        : parse(id, req.query.category);
    const status = parse(
      z.enum(['all', 'draft', 'published', 'archived']),
      req.query.status ?? (req.query.archived === '1' ? 'archived' : 'all'),
    );
    const q =
      typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 160) : '';
    const page = parse(
      z.coerce.number().int().min(1).max(10000),
      req.query.page ?? 1,
    );
    const filter: Filter<PackageHead> = {
      archived: status === 'archived',
      ...(status === 'draft' && {
        $or: [
          { current: { $exists: false } },
          { $expr: { $ne: ['$version', '$current'] } },
        ],
      }),
      ...(status === 'published' && { current: { $exists: true } }),
      ...(categoryId && { categoryId }),
      ...(q && {
        name: {
          $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          $options: 'i',
        },
      }),
    };
    const [groups, rows, studio, matchingRows] = await Promise.all([
      packageCategories.find().sort({ order: 1, name: 1 }).toArray(),
      packageHeads
        .find(filter)
        .sort({ order: 1, name: 1, _id: 1 })
        .skip((page - 1) * 40)
        .limit(41)
        .toArray(),
      contact(),
      res.locals.workspaceActor.role === 'owner'
        ? packageHeads.find(filter, { projection: { _id: 1 } }).toArray()
        : undefined,
    ]);
    const visibleRows = rows.slice(0, 40);
    const scopes = await packageVersions
      .find(
        { _id: { $in: visibleRows.map((row) => row._id + ':' + row.version) } },
        { projection: { _id: 1, 'data.scope': 1 } },
      )
      .toArray();
    const totals = new Map(
      scopes.map(({ _id, data }) => [
        _id,
        validateScope(sampleEstimateScope(data.scope)).totalPaise,
      ]),
    );
    res.json({
      categories: groups.map(({ _id, name, order }) => ({
        id: _id,
        name,
        order,
        link: categoryLink(_id),
      })),
      suggestedCategories: categories,
      ...(matchingRows && { matchingIds: matchingRows.map((row) => row._id) }),
      whatsapp: studio.whatsapp,
      pdf: !!render,
      conversionEnabled: structuredEnabled(),
      packages: visibleRows.map((row) => ({
        id: row._id,
        name: row.name,
        version: row.version,
        revision: row.revision,
        categoryId: row.categoryId,
        current: row.current,
        onWebsite: publicCatalogueEnabled && !!websiteVersion(row),
        totalPaise: totals.get(row._id + ':' + row.version),
      })),
      more: rows.length > 40,
    });
  });
  staff.post('/categories', async (req, res) => {
    owner(res);
    const body = parse(categoryWrite, req.body);
    const key = await write(
      res.locals.workspaceActor.accountId,
      body,
      'category',
      async (session) => {
        const fields = {
          name: body.name,
          key: categoryKey(body.name),
          order: body.order,
        };
        if (body.id) {
          const found = await packageCategories.updateOne(
            { _id: body.id },
            { $set: fields },
            { session },
          );
          if (!found.matchedCount) missing();
          return body.id;
        }
        await packageCategories.insertOne(
          { _id: body.requestId, ...fields },
          { session },
        );
        return body.requestId;
      },
    );
    res.json({ id: key });
  });
  staff.post('/', async (req, res) => {
    const body = parse(save, req.body);
    if (body.costPaise !== undefined || body.confirmService) owner(res);
    validateScope(sampleEstimateScope(body.data.scope));
    if (body.data.exclusions && body.data.scope.clauses.length >= 40)
      invalid('Use at most 39 terms when adding separate travel exclusions.');
    const key = await write(
      res.locals.workspaceActor.accountId,
      body,
      'save',
      async (session) => {
        await category(body.data.categoryId, session);
        const fields = {
          name: body.data.name,
          order: body.data.order,
          categoryId: body.data.categoryId,
        };
        const key = body.id ?? body.requestId;
        let number = 1;
        let serviceReviews: PackageVersion['serviceReviews'];
        const approvals = new Set(body.data.confirmedDeliveryIds);
        const explicitApprovals = new Set(body.confirmDeliveryIds);
        if (explicitApprovals.size) owner(res);
        if ([...explicitApprovals].some((id) => !approvals.has(id)))
          invalid('The delivery confirmation does not match this package.');
        function requireConfirmation(outputId: string) {
          owner(res);
          if (!explicitApprovals.has(outputId))
            invalid('Confirm the updated delivery timeline before sharing it.');
        }

        const outputs = body.data.scope.deliverables;
        const inherited = await catalogueReviews(outputs, session);
        const rules = await deliveryRules(estimates, session);
        if (
          body.confirmService &&
          outputs.some(
            (item) =>
              item.id === body.confirmService?.outputId &&
              rules.unavailable(item),
          )
        )
          invalid('Activate the service in the catalogue before reviewing it.');
        if (
          [...approvals].some(
            (id) =>
              !outputs.some(
                (item) =>
                  item.id === id &&
                  (item.deadline || hasImportedDeliveryWindow(item.notes)),
              ),
          )
        )
          invalid('Select a delivery timeline to confirm.');
        if (body.id) {
          const row = await head(key, session);
          if (row.archived)
            conflict('Duplicate an archived package to edit its content.');
          if (row.revision !== body.revision)
            conflict('The package changed. Reopen it before saving.');
          const priorVersion = await version(key, row.version, session);
          const previous = priorVersion.data;
          if (
            packageQuotationReview(priorVersion).inferredVideographer &&
            !packageQuotationReview({ data: body.data }).inferredVideographer
          )
            owner(res);
          const previousOutputs = new Map(
            previous.scope.deliverables.map((item) => [item.id, item]),
          );
          const previousApprovals = new Set(previous.confirmedDeliveryIds);
          const priorReviews = new Map(
            priorVersion.serviceReviews?.map((entry) => [
              entry.outputId,
              entry,
            ]),
          );
          const held = new Set([
            ...packageQuotationReview(priorVersion).withheldOutputs.map(
              ({ id }) => id,
            ),
            ...packageQuotationReview({ data: body.data }).withheldOutputs.map(
              ({ id }) => id,
            ),
          ]);
          serviceReviews = [];
          for (const output of outputs) {
            const prior = previousOutputs.get(output.id);
            const migrated =
              prior &&
              migratedHandoff(prior, output) &&
              !faceRecognition(output) &&
              !priorReviews.get(output.id)?.sensitive;
            const review = migrated ? undefined : priorReviews.get(output.id);
            const fromCatalogue = inherited.get(output.id);
            if (review || (!migrated && held.has(output.id)) || fromCatalogue) {
              const sensitive = Boolean(
                review?.sensitive ||
                faceRecognition(output) ||
                (prior && faceRecognition(prior)),
              );
              let confirmed =
                JSON.stringify(prior) === JSON.stringify(output) &&
                !review?.confirmed?.catalogue
                  ? review?.confirmed
                  : undefined;
              if (!sensitive) confirmed ??= fromCatalogue?.confirmed;
              if (body.confirmService?.outputId === output.id) {
                if (sensitive && !body.confirmService.reference)
                  invalid(
                    'Add a private reference for the face recognition privacy review.',
                  );
                confirmed = {
                  by: res.locals.workspaceActor.accountId,
                  at: new Date(),
                  reference: body.confirmService.reference,
                };
              }
              serviceReviews.push({
                outputId: output.id,
                sensitive,
                confirmed,
              });
            }
            if (
              prior &&
              hasImportedDeliveryWindow(prior.notes) &&
              !hasImportedDeliveryWindow(output.notes)
            )
              owner(res);
            if (
              approvals.has(output.id) &&
              (!previousApprovals.has(output.id) ||
                prior?.name !== output.name ||
                prior?.quantity !== output.quantity ||
                prior?.unit !== output.unit ||
                prior?.notes !== output.notes ||
                JSON.stringify(prior?.deadline) !==
                  JSON.stringify(output.deadline))
            )
              requireConfirmation(output.id);
          }
          if (
            body.confirmService &&
            !serviceReviews.some(
              ({ outputId, confirmed }) =>
                outputId === body.confirmService?.outputId && confirmed,
            )
          )
            invalid(
              'Choose a service that needs confirmation in this package.',
            );
          number = row.version + 1;
          await packageHeads.updateOne(
            { _id: key },
            { $set: fields, $inc: { version: 1, revision: 1 } },
            { session },
          );
        } else {
          if (body.confirmService)
            invalid('Save the package before confirming a service.');
          for (const id of approvals) requireConfirmation(id);
          serviceReviews = [...inherited.values()];
          await packageHeads.insertOne(
            {
              _id: key,
              token: randomUUID(),
              version: 1,
              revision: 1,
              archived: false,
              ...fields,
            },
            { session },
          );
        }
        await insertDraft(session, body.data, key, number, serviceReviews);
        const cost =
          body.costPaise === undefined && number > 1
            ? (
                await packageCosts.findOne(
                  { _id: key + ':' + (number - 1) },
                  { session },
                )
              )?.paise
            : body.costPaise;
        if (cost !== undefined)
          await packageCosts.insertOne(
            { _id: key + ':' + number, paise: cost },
            { session },
          );
        return key;
      },
    );
    res.json({ id: key });
  });
  staff.get('/:id', async (req, res) => {
    const row = await head(parse(id, req.params.id));
    const number = parse(
      z.coerce.number().int().positive(),
      req.query.version ?? row.version,
    );
    const [record, history, cost, defaults, studio] = await Promise.all([
      version(row._id, number),
      packageVersions
        .find(
          { packageId: row._id },
          {
            projection: {
              version: 1,
              savedAt: 1,
              publishedAt: 1,
              withdrawn: 1,
              token: 1,
              'data.visibility': 1,
            },
          },
        )
        .sort({ version: -1 })
        .toArray(),
      res.locals.workspaceActor.role === 'owner'
        ? packageCosts.findOne({ _id: row._id + ':' + number })
        : null,
      quotationDefaults(),
      contact(),
    ]);
    const totals = validateScope(sampleEstimateScope(record.data.scope));
    const {
      effective: readiness,
      excluded,
      inherited,
      editable,
    } = await clientScope(record);
    const review = packageQuotationReview(
      record.publishedAt ? record : readiness,
    );
    res.json({
      id: row._id,
      revision: row.revision,
      version: number,
      latest: row.version,
      websiteVersion: websiteVersion(row),
      current: row.current,
      archived: row.archived,
      data: record.publishedAt
        ? record.data
        : {
            ...record.data,
            scope: { ...record.data.scope, deliverables: editable },
          },
      editableDeliverables: record.publishedAt ? editable : undefined,
      excludedServices: excluded,
      inheritedTimelines: inherited,
      totalPaise: totals.totalPaise,
      clientDescription: quotationPackage(record, '').description,
      usesStudioTax: packageInheritsTax(record.data),
      publication: {
        blockers: publishingBlockers(readiness, studio, defaults),
        publicCatalogueEnabled,
      },
      heldDeliverableIds: review.withheldOutputs.map(({ id }) => id),
      confirmedServiceIds: readiness.serviceReviews
        ?.filter(({ confirmed }) => confirmed)
        .map(({ outputId }) => outputId),
      sensitiveDeliverableIds: record.data.scope.deliverables
        .filter(
          (item) =>
            faceRecognition(item) ||
            record.serviceReviews?.some(
              ({ outputId, sensitive }) => outputId === item.id && sensitive,
            ),
        )
        .map(({ id }) => id),
      pendingDeliveryIds: review.pendingDeliveryOutputs.map(({ id }) => id),
      quotationReview: [
        ...defaults.issues,
        ...review.issues,
        ...(!(studio.phone || studio.email || studio.whatsapp)
          ? ['Approve quotation contact details before publishing.']
          : []),
        ...(!studio.website
          ? ['Configure and approve the public website in quotation settings.']
          : []),
      ],
      ...(res.locals.workspaceActor.role === 'owner' && {
        costPaise: cost?.paise ?? null,
        estimatedProfitPaise:
          cost?.paise == null ? null : totals.totalPaise - cost.paise,
      }),
      history: history.map((entry) => ({
        version: entry.version,
        savedAt: entry.savedAt,
        publishedAt: entry.publishedAt,
        withdrawn: entry.withdrawn,
        link:
          entry.publishedAt &&
          !entry.withdrawn &&
          !row.archived &&
          (entry.data.visibility === 'link' ||
            (entry.data.visibility === 'public' && publicCatalogueEnabled))
            ? sharing(entry.token)
            : undefined,
      })),
    });
  });
  staff.post('/:id/actions', async (req, res) => {
    const key = parse(id, req.params.id);
    const body = parse(transition, req.body);
    if (body.action !== 'duplicate') owner(res);
    if (body.channel && body.action !== 'publish')
      invalid('Choose a publication action.');
    const actor = res.locals.workspaceActor.accountId;
    const action = 'transition:' + key;
    const previous = await packageReceipts.findOne({ _id: body.requestId });
    let reuseSnapshot = false;
    let reissue = false;
    let publication:
      | {
          categoryName: string;
          contact: Contact;
          pdfKey: string;
          visibility: PackageVersion['data']['visibility'];
          quotationDefaults: PackageQuotationDefaults;
          issuedScope: PackageVersion['data']['scope'];
          issuedDeliveryIds?: string[];
          issuedReviews?: PackageVersion['serviceReviews'];
          deliveryNote?: string;
        }
      | undefined;
    if (body.action === 'publish' && !previous) {
      const row = await head(key);
      if (row.archived || row.revision !== body.revision)
        conflict('The package changed. Reopen it before publishing.');
      const draft = await version(key, body.version ?? row.version);
      if (
        draft.version !== row.version ||
        (!body.channel && (draft.publishedAt || draft.withdrawn))
      )
        conflict('Save the latest package before sharing it.');
      if (body.channel === 'website' && !publicCatalogueEnabled)
        invalid('The website package catalogue is disabled.');
      reuseSnapshot = Boolean(
        body.channel &&
        draft.quotationDefaults &&
        draft.pdfKey &&
        draft.publishedAt &&
        !draft.withdrawn &&
        (draft.data.visibility === 'link' ||
          (draft.data.visibility === 'public' && publicCatalogueEnabled)),
      );
      reissue = Boolean(draft.publishedAt || draft.withdrawn) && !reuseSnapshot;
      const label = (await category(draft.data.categoryId)).name;
      const [studio, defaults] = await Promise.all([
        contact(),
        quotationDefaults(),
      ]);
      const { effective: readiness } = await clientScope(draft);
      // A new publication must never repurpose a snapshot with outdated inclusions.
      if (
        reuseSnapshot &&
        (!isDeepStrictEqual(
          draft.issuedScope ?? draft.data.scope,
          readiness.data.scope,
        ) ||
          (draft.deliveryNote ?? undefined) !== readiness.deliveryNote)
      ) {
        reuseSnapshot = false;
        reissue = true;
      }
      const blockers = publishingBlockers(readiness, studio, defaults);
      if (blockers.length) {
        const firstIssue = blockers[0];
        if (firstIssue.target === 'runtime')
          throw new WorkspaceError(503, firstIssue.message);
        return invalid(blockers.map(({ message }) => message).join(' '));
      }
      if (!defaults.approved)
        return invalid('Approve Estimate Defaults before publishing.');
      if (!reuseSnapshot) {
        const item = quotationPackage(readiness, label);
        const effectiveContact = {
          ...studio,
          taxStatement: packageInheritsTax(draft.data)
            ? studio.taxStatement
            : draft.data.scope.tax.note || studio.taxStatement,
        };
        const options = [
          { item, contact: effectiveContact, defaults: defaults.approved },
        ];
        const pdfKey = checksum(
          JSON.stringify([
            sampleTemplate,
            runtime?.renderer.version,
            draft._id,
            options,
          ]),
        );
        await archivePdf(pdfKey, draft.data.name, options);
        publication = {
          categoryName: label,
          contact: effectiveContact,
          pdfKey,
          visibility: body.channel ? 'link' : draft.data.visibility,
          quotationDefaults: defaults.approved,
          issuedScope: readiness.data.scope,
          issuedReviews: readiness.serviceReviews,
          issuedDeliveryIds: readiness.data.confirmedDeliveryIds,
          ...(readiness.deliveryNote && {
            deliveryNote: readiness.deliveryNote,
          }),
        };
      }
    }
    const result = await write(actor, body, action, async (session) => {
      const row = await head(key, session);
      const number = body.version ?? row.version;
      if (row.revision !== body.revision)
        conflict('The package changed. Reopen it before updating.');
      if (body.action === 'duplicate') {
        const source = await version(key, number, session);
        const data = {
          ...source.data,
          name: source.data.name.slice(0, 153) + ' (copy)',
          visibility: 'private' as const,
        };
        await packageHeads.insertOne(
          {
            _id: body.requestId,
            token: randomUUID(),
            version: 1,
            revision: 1,
            archived: false,
            name: data.name,
            order: data.order,
            categoryId: data.categoryId,
          },
          { session },
        );
        const confirmedSource = await refreshCapabilities(source, session);
        await insertDraft(
          session,
          data,
          body.requestId,
          1,
          confirmedSource.serviceReviews?.map(
            ({ outputId, sensitive, confirmed }) => ({
              outputId,
              sensitive,
              ...(!sensitive && confirmed?.catalogue && { confirmed }),
            }),
          ),
        );
        if (res.locals.workspaceActor.role === 'owner') {
          const cost = await packageCosts.findOne(
            { _id: source._id },
            { session },
          );
          if (cost)
            await packageCosts.insertOne(
              { _id: body.requestId + ':1', paise: cost.paise },
              { session },
            );
        }
        return body.requestId;
      }
      if (row.archived) conflict('This package is archived.');
      if (body.action === 'publish') {
        const source = await version(key, number, session);
        const { effective: reviewed } = await clientScope(source, session);
        if (
          publication &&
          (JSON.stringify(publication.issuedScope) !==
            JSON.stringify(reviewed.data.scope) ||
            JSON.stringify(publication.issuedDeliveryIds) !==
              JSON.stringify(reviewed.data.confirmedDeliveryIds) ||
            publishingBlockers(reviewed, publication.contact, {
              approved: publication.quotationDefaults,
              issues: [],
            }).length)
        )
          conflict(
            'The catalogue changed. Review the package before sharing it.',
          );
        let issuedNumber = number;
        let visibility = source.data.visibility;
        if (!reuseSnapshot) {
          if (!publication)
            return conflict('Publication preparation expired. Try again.');
          const { visibility: selectedVisibility, ...snapshot } = publication;
          visibility = selectedVisibility;
          const fields = { ...snapshot, publishedAt: new Date() };
          if (reissue) {
            issuedNumber = row.version + 1;
            await insertDraft(
              session,
              { ...source.data, visibility },
              key,
              issuedNumber,
              source.serviceReviews,
            );
            const cost = await packageCosts.findOne(
              { _id: source._id },
              { session },
            );
            if (cost)
              await packageCosts.insertOne(
                { _id: key + ':' + issuedNumber, paise: cost.paise },
                { session },
              );
          }
          const updated = await packageVersions.updateOne(
            { _id: key + ':' + issuedNumber, publishedAt: { $exists: false } },
            { $set: { ...fields, 'data.visibility': visibility } },
            { session },
          );
          if (!updated.modifiedCount)
            return conflict('This version is already issued.');
        }
        const selectedWebsite =
          body.channel === 'website'
            ? issuedNumber
            : body.channel === 'share'
              ? (websiteVersion(row) ?? null)
              : visibility === 'public'
                ? issuedNumber
                : null;
        await packageHeads.updateOne(
          { _id: key },
          {
            $set: {
              version: issuedNumber,
              current: issuedNumber,
              currentVisibility: visibility,
              websiteVersion: selectedWebsite,
            },
            $inc: { revision: 1 },
          },
          { session },
        );
        return key;
      }
      if (body.action === 'hide-website') {
        await packageHeads.updateOne(
          { _id: key },
          { $set: { websiteVersion: null }, $inc: { revision: 1 } },
          { session },
        );
        return key;
      }
      if (body.action === 'withdraw') {
        const selected = await version(key, number, session);
        if (!selected.publishedAt)
          conflict('Only a published version can be withdrawn.');
        await packageVersions.updateOne(
          { _id: selected._id },
          { $set: { withdrawn: true } },
          { session },
        );
      } else {
        await packageVersions.updateMany(
          { packageId: key, publishedAt: { $exists: true } },
          { $set: { withdrawn: true } },
          { session },
        );
      }
      await packageHeads.updateOne(
        { _id: key },
        {
          $inc: { revision: 1 },
          ...((body.action !== 'withdraw' ||
            websiteVersion(row) === number) && {
            $set: {
              websiteVersion: null,
              ...(body.action === 'archive' && { archived: true }),
            },
          }),
          ...((body.action !== 'withdraw' || row.current === number) && {
            $unset: { current: '', currentVisibility: '' },
          }),
        },
        { session },
      );
      return key;
    });
    res.json({ id: result });
  });
  async function draftPdfOptions(record: PackageVersion, label: string) {
    const item = quotationPackage(record, label);
    const [studio, defaults] = await Promise.all([
      contact(),
      quotationDefaults(),
    ]);
    return [
      {
        item,
        contact: {
          ...studio,
          taxStatement: packageInheritsTax(record.data)
            ? studio.taxStatement
            : record.data.scope.tax.note || studio.taxStatement,
        },
        defaults: defaults.approved,
      },
    ];
  }

  staff.post('/preview', async (req, res) => {
    const input = parse(
      z.strictObject({ id: id.optional(), data: packageInput }),
      req.body,
    );
    validateScope(sampleEstimateScope(input.data.scope));
    if (!render)
      throw new WorkspaceError(503, 'Quotation PDF rendering is unavailable.');
    const label = (await category(input.data.categoryId)).name;
    const row = input.id ? await head(input.id) : undefined;
    const prior = row ? await version(row._id, row.version) : undefined;
    const previousOutputs = new Map(
      prior?.data.scope.deliverables.map((item) => [item.id, item]),
    );
    const outputs = new Map(
      input.data.scope.deliverables.map((item) => [item.id, item]),
    );
    const inherited = await catalogueReviews(input.data.scope.deliverables);
    const serviceReviews = new Map(inherited);
    if (prior) {
      for (const output of packageQuotationReview(prior).withheldOutputs) {
        const current = outputs.get(output.id);
        if (
          current &&
          !migratedHandoff(output, current) &&
          !serviceReviews.has(output.id)
        ) {
          serviceReviews.set(output.id, {
            outputId: output.id,
            sensitive: faceRecognition(output) || faceRecognition(current),
          });
        }
      }
    }
    for (const review of prior?.serviceReviews ?? []) {
      const before = previousOutputs.get(review.outputId),
        after = outputs.get(review.outputId);
      if (
        before &&
        after &&
        !review.sensitive &&
        migratedHandoff(before, after)
      )
        continue;
      const unchanged =
        JSON.stringify(previousOutputs.get(review.outputId)) ===
        JSON.stringify(outputs.get(review.outputId));
      if (
        !serviceReviews.has(review.outputId) ||
        (unchanged && !review.confirmed?.catalogue)
      )
        serviceReviews.set(review.outputId, {
          ...review,
          confirmed:
            unchanged && !review.confirmed?.catalogue
              ? review.confirmed
              : undefined,
        });
    }
    const record: PackageVersion = {
      _id: '',
      packageId: row?._id ?? '',
      version: row?.version ?? 1,
      token: '',
      savedAt: new Date(),
      data: {
        ...input.data,
        confirmedDeliveryIds: (prior?.data.confirmedDeliveryIds ?? []).filter(
          (id) => {
            const before = previousOutputs.get(id);
            const after = outputs.get(id);
            return (
              before &&
              after &&
              before.name === after.name &&
              before.quantity === after.quantity &&
              before.unit === after.unit &&
              before.notes === after.notes &&
              JSON.stringify(before.deadline) === JSON.stringify(after.deadline)
            );
          },
        ),
      },
      serviceReviews: [...serviceReviews.values()],
    };
    const options = await draftPdfOptions(
      (await clientScope(record)).effective,
      label,
    );
    if (pending.size + livePreviews >= 2)
      throw new WorkspaceError(
        503,
        'PDF rendering is busy. Try again shortly.',
      );
    livePreviews += 1;
    try {
      const bytes = await render((logo, fonts) =>
        sampleDocument(
          'Photography Quotation Preview',
          options,
          logo,
          fonts,
          true,
        ),
      );
      validatePdf(bytes);
      res.set('Cache-Control', 'no-store');
      pdfResponse(res, input.data.name, bytes, false);
    } finally {
      livePreviews -= 1;
    }
  });
  staff.get('/:id/:version/pdf', async (req, res) => {
    const record = await version(
      parse(id, req.params.id),
      parse(z.coerce.number().int().positive(), req.params.version),
    );
    const label =
      record.categoryName ?? (await category(record.data.categoryId)).name;
    const title = label + '-' + record.data.name;
    if (record.pdfKey) {
      pdfResponse(
        res,
        title,
        await storedPdf(record.pdfKey),
        req.query.download === '1',
      );
      return;
    }
    const options = await draftPdfOptions(
      (await clientScope(record)).effective,
      label,
    );
    const key = checksum(
      JSON.stringify([
        sampleTemplate,
        runtime?.renderer.version,
        record._id,
        options,
        'staff',
      ]),
    );
    pdfResponse(
      res,
      title,
      await archivePdf(key, title, options),
      req.query.download === '1',
    );
  });
  staff.get('/:id/:version/source', async (req, res) => {
    const key = parse(id, req.params.id);
    const row = await head(key);
    if (row.archived) missing();
    const record = await version(
      key,
      parse(z.coerce.number().int().positive(), req.params.version),
    );
    const [{ approvedPaymentTerms }, studio] = await Promise.all([
      estimateDefaults(estimates),
      contact(),
    ]);
    const { effective } = await clientScope(record);
    const scope = packageEstimateScope({
      ...effective,
      publishedAt: undefined,
    });
    const clientNotes = quotationPackage(record, '').description;
    const notesSection = {
      heading: 'Package notes',
      text: clientNotes,
      enabled: true,
    };
    const proposal = scope.proposal ?? {
      sections: [],
      photos: [],
      portfolio: false,
      optionalServices: true,
      contacts: true,
    };
    const notesInProposal = clientNotes && proposal.sections.length < 20;
    res.json({
      estimate: {
        ...scope,
        ...(packageInheritsTax(record.data) && {
          tax: studio.taxStatement
            ? { treatment: 'inactive', note: studio.taxStatement }
            : { treatment: 'pending', note: '' },
        }),
        paymentTemplate: record.data.customPayment
          ? record.data.scope.paymentTemplate
          : undefined,
        milestones: record.data.customPayment
          ? scope.milestones
          : (approvedPaymentTerms ?? []).map((term) => ({
              id: randomUUID(),
              name: term.name,
              mode: 'percentage',
              value: term.value,
              due: { anchor: term.paymentTrigger },
            })),
        ...(notesInProposal && {
          proposal: {
            ...proposal,
            sections: [notesSection, ...proposal.sections],
          },
        }),
        clauses: [
          ...scope.clauses,
          ...(clientNotes &&
          !notesInProposal &&
          scope.clauses.length + Number(Boolean(record.data.exclusions)) < 40
            ? [{ id: randomUUID(), topic: 'Custom', text: clientNotes }]
            : []),
          ...(record.data.exclusions
            ? [
                {
                  id: randomUUID(),
                  topic: 'Travel and accommodation',
                  text: record.data.exclusions,
                },
              ]
            : []),
        ],
        title: record.data.name,
        change: '',
      },
    });
  });

  async function shared(token: string) {
    const packageHead = await packageHeads.findOne({ token });
    const entry = packageHead
      ? packageHead.current && !packageHead.archived
        ? await version(packageHead._id, packageHead.current)
        : null
      : await packageVersions.findOne({ token });
    if (
      !entry ||
      !entry.publishedAt ||
      entry.withdrawn ||
      entry.data.visibility === 'private' ||
      (entry.data.visibility === 'public' && !publicCatalogueEnabled)
    )
      return missing();
    if (!packageHead && (await head(entry.packageId)).archived)
      return missing();
    return entry;
  }
  async function listing(
    categoryId: string | undefined,
    skip: number,
    limit: number,
  ): Promise<PackageVersion[]> {
    return packageHeads
      .aggregate<PackageVersion>([
        { $match: { archived: false } },
        {
          $lookup: {
            from: packageVersions.collectionName,
            localField: '_id',
            foreignField: 'packageId',
            let: {
              current: {
                $cond: [
                  { $eq: [{ $type: '$websiteVersion' }, 'missing'] },
                  {
                    $cond: [
                      { $eq: ['$currentVisibility', 'public'] },
                      '$current',
                      null,
                    ],
                  },
                  '$websiteVersion',
                ],
              },
            },
            pipeline: [
              {
                $match: {
                  $expr: { $eq: ['$version', '$$current'] },
                  publishedAt: { $exists: true },
                  withdrawn: { $ne: true },
                  'data.visibility': { $in: ['public', 'link'] },
                  ...(categoryId && { 'data.categoryId': categoryId }),
                },
              },
            ],
            as: 'published',
          },
        },
        { $unwind: '$published' },
        { $replaceWith: '$published' },
        { $sort: { 'data.order': 1, 'data.name': 1, _id: 1 } },
        { $skip: skip },
        { $limit: limit },
      ])
      .toArray();
  }
  function summary(entry: PackageVersion, token: string) {
    const item = publicPackagePage(entry, entry.categoryName!);
    return {
      name: item.name,
      description: item.description,
      duration: item.duration,
      coverageDays: item.coverageDays,
      price: item.price,
      coverage: item.coverage.map(({ name, coverage }) => ({ name, coverage })),
      deliverables: item.deliverables.map(({ name, quantity, unit }) => ({
        name,
        quantity,
        unit,
      })),
      coverAlt: item.coverAlt,
      token,
      whatsapp: entry.contact?.whatsapp,
    };
  }
  publicRoutes.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    next();
  });
  publicRoutes.get('/', async (req, res) => {
    const categoryId =
      req.query.category === undefined
        ? undefined
        : parse(id, req.query.category);
    const page = parse(
      z.coerce.number().int().min(1).max(10000),
      req.query.page ?? 1,
    );
    if (!publicCatalogueEnabled) {
      res.json({ categories: [], more: false });
      return;
    }
    if (categoryId && !(await packageCategories.findOne({ _id: categoryId })))
      return missing();
    const rows = await listing(categoryId, (page - 1) * 24, 25);
    const visible = rows.slice(0, 24);
    const groups = await packageCategories
      .find({ _id: { $in: visible.map((row) => row.data.categoryId) } })
      .sort({ order: 1, name: 1 })
      .toArray();
    res.json({
      more: rows.length > 24,
      categories: groups.flatMap((group) => {
        const packages = visible.filter(
          (row) => row.data.categoryId === group._id,
        );
        return packages.length
          ? [
              {
                id: group._id,
                name: publicPackageTitle(group.name, 'Photography'),
                packages: packages.map((row) => summary(row, row.token)),
              },
            ]
          : [];
      }),
    });
  });
  publicRoutes.get('/category/:id/pdf', async (req, res) => {
    if (!publicCatalogueEnabled) return missing();
    const key = parse(id, req.params.id);
    const [group, rows] = await Promise.all([
      category(key),
      listing(key, 0, 41),
    ]);
    if (!rows.length) return missing();
    if (rows.length > 40)
      invalid(
        'This category exceeds the PDF limit. Download individual packages.',
      );
    const title = group.name + ' Packages';
    const options = rows.map((row) => ({
      item: quotationPackage(row, row.categoryName!),
      contact: row.contact!,
      defaults: row.quotationDefaults,
    }));
    const pdfKey = checksum(
      JSON.stringify([
        sampleTemplate,
        runtime?.renderer.version,
        title,
        rows.map((row) => row.pdfKey),
        options,
      ]),
    );
    // Existing combined PDFs remain available for the exact original published set.
    const legacyKey = checksum(
      JSON.stringify([
        legacySampleTemplate,
        runtime?.renderer.version,
        title,
        rows.map((row) => row.pdfKey),
      ]),
    );
    const legacy = rows.every((row) => !row.quotationDefaults)
      ? await runtime?.storage.find(legacyKey)
      : undefined;
    if (legacy) validatePdf(legacy.bytes);
    const bytes = legacy?.bytes ?? (await archivePdf(pdfKey, title, options));
    const latest = await listing(key, 0, 41);
    if (
      latest.length !== rows.length ||
      latest.some((row, index) => row._id !== rows[index]._id)
    )
      return missing();
    pdfResponse(res, title, bytes, req.query.download === '1');
  });
  publicRoutes.get('/shared/:token/cover', async (req, res) => {
    const record = await shared(parse(id, req.params.token));
    const photo = record.data.cover;
    if (!photo) return missing();
    res.type('jpeg').send(Buffer.from(photo.jpeg.split(',')[1], 'base64'));
  });
  publicRoutes.get('/shared/:token/pdf', async (req, res) => {
    const token = parse(id, req.params.token);
    const record = await shared(token);
    if (!record.pdfKey) return missing();
    const bytes = await storedPdf(record.pdfKey);
    if ((await shared(token))._id !== record._id) return missing();
    pdfResponse(
      res,
      publicPackageTitle(record.categoryName ?? '', 'Photography') +
        '-' +
        publicPackageTitle(record.data.name),
      bytes,
      req.query.download === '1',
    );
  });
  publicRoutes.get('/shared/:token', async (req, res) => {
    const token = parse(id, req.params.token);
    const [row, studio] = await Promise.all([shared(token), contact()]);
    res.json({
      category: publicPackageTitle(row.categoryName ?? '', 'Photography'),
      package: {
        ...publicPackagePage(row, row.categoryName!),
        token: row.token,
        quotationUrl:
          !isProduction() || publicUrl(siteOrigin)
            ? sharing(row.token)
            : undefined,
        whatsapp: studio.whatsapp || row.contact?.whatsapp,
      },
    });
  });
  const errors: ErrorRequestHandler = (error, _req, res, next) => {
    if (!(error instanceof WorkspaceError)) return next(error);
    if (error.status === 503) res.set('Retry-After', '2');
    res.status(error.status).json({ message: error.message });
  };
  publicRoutes.use(errors);
  staff.use(errors);
  return { staff, publicRoutes };
}
