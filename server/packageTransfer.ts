import { createHash, randomUUID } from 'node:crypto';
import { Router, type ErrorRequestHandler } from 'express';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { studioCollections } from './database.js';
import { estimationCollections } from './structuredEstimateRoutes.js';
import {
  catalogSchema,
  id,
  name,
  sampleEstimateScope,
  validateScope,
  type Catalog,
} from './structuredEstimate.js';
import {
  packageCost,
  packageInput,
  sampleCollections,
  type PackageHead,
  type PackageInput,
} from './samplePackageModel.js';
import { WorkspaceError } from './workspaceCommands.js';

export const transferLimit = 8 * 1024 * 1024;
const maxPackages = 200;
const refSchema = z.strictObject({ id, revision: z.int().positive() });
type Ref = z.infer<typeof refSchema>;
const refKey = (ref: Ref) => ref.id + ':' + ref.revision;
const key = (value: string) =>
  value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
function uuid(value: string) {
  const h = hash(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function fail(message: string, status = 422): never {
  throw new WorkspaceError(status, message);
}
function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success)
    fail(
      'Invalid package file or request: ' +
        result.error.issues[0].path.join('.') +
        ' · ' +
        result.error.issues[0].message,
    );
  return result.data;
}
const categorySchema = z.strictObject({
  key: id,
  name,
  order: z.int().min(0).max(100000),
});
const entrySchema = z.strictObject({
  key: id,
  archived: z.boolean(),
  data: packageInput,
  costPaise: packageCost.optional(),
});
const dependencySchema = z.strictObject({
  source: refSchema,
  value: catalogSchema,
});
export const packageBundleSchema = z.strictObject({
  format: z.literal('shree-photography-packages'),
  version: z.literal(1),
  exportedAt: z.iso.datetime(),
  categories: z.array(categorySchema).max(200),
  catalogue: z.array(dependencySchema).max(1000),
  packages: z.array(entrySchema).min(1).max(maxPackages),
});
type Bundle = z.infer<typeof packageBundleSchema>;
function objects(
  value: unknown,
  visit: (value: Record<string, unknown>) => void,
) {
  if (Array.isArray(value)) {
    for (const entry of value) objects(entry, visit);
  } else if (value && typeof value === 'object') {
    visit(value as Record<string, unknown>);
    for (const entry of Object.values(value)) objects(entry, visit);
  }
}
function references(value: unknown) {
  const result: Ref[] = [];
  objects(value, (row) => {
    if (refSchema.safeParse(row).success) result.push(row as Ref);
  });
  return result;
}
const localIdFields = new Set([
  'id',
  'eventId',
  'eventIds',
  'requirementId',
  'sourceId',
  'variantId',
  'confirmedDeliveryIds',
]);
// Row IDs are local to their document. Canonical comparison also rewrites references
// to those row IDs, but keeps already-resolved catalogue revisions distinct.
function canonical(value: unknown) {
  const rows = new Map<string, string>();
  objects(value, (row) => {
    if (typeof row.id === 'string' && !refSchema.safeParse(row).success)
      rows.set(row.id, '$row' + rows.size);
  });
  function walk(v: unknown, field = ''): unknown {
    if (typeof v === 'string')
      return localIdFields.has(field) ? (rows.get(v) ?? v) : v;
    if (Array.isArray(v)) return v.map((entry) => walk(entry, field));
    if (refSchema.safeParse(v).success) return v;
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v)
          .filter(([k]) => k !== 'approvedStandard' && k !== 'includeByDefault')
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, entry]) => [k, walk(entry, k)]),
      );
    return v;
  }
  return walk(value);
}
type Resolved = { ref: Ref; variants: Map<string, string> };
function remap<T>(
  value: T,
  refs: Map<string, Resolved>,
  seed: string,
  resolved = false,
): T {
  const local = new Map<string, string>();
  objects(value, (row) => {
    if (typeof row.id === 'string' && !refSchema.safeParse(row).success)
      local.set(row.id, uuid(seed + ':' + row.id));
  });
  function walk(v: unknown, field = ''): unknown {
    if (typeof v === 'string')
      return localIdFields.has(field) ? (local.get(v) ?? v) : v;
    if (Array.isArray(v)) return v.map((entry) => walk(entry, field));
    if (!v || typeof v !== 'object') return v;
    const row = v as Record<string, unknown>;
    if (refSchema.safeParse(row).success) {
      if (resolved) return row;
      const found = refs.get(refKey(row as Ref));
      if (!found) fail('A required catalogue dependency is missing.');
      return found.ref;
    }
    const result = Object.fromEntries(
      Object.entries(row).map(([k, entry]) => [k, walk(entry, k)]),
    );
    if (!resolved && typeof row.variantId === 'string' && row.master) {
      const variant = refs
        .get(refKey(row.master as Ref))
        ?.variants.get(row.variantId);
      if (!variant) fail('A catalogue service variant is missing.');
      result.variantId = variant;
    }
    return result;
  }
  return walk(value) as T;
}
function assertScopeReferences(
  scope: PackageInput['scope'] | Extract<Catalog, { kind: 'package' }>['scope'],
  catalogue: Map<string, Catalog>,
) {
  const check = (ref: Ref | undefined, kind: Catalog['kind']) => {
    if (ref && catalogue.get(refKey(ref))?.kind !== kind)
      fail('Missing or incompatible ' + kind + ' dependency.');
  };
  check(scope.termsTemplate, 'terms');
  check(scope.paymentTemplate, 'payment');
  if ('package' in scope) check(scope.package, 'package');
  for (const event of scope.events)
    for (const row of event.requirements) check(row.master, row.kind);
  for (const row of scope.deliverables) check(row.master, 'deliverable');
  for (const row of scope.lines) {
    check(row.master, 'service');
    if (row.variantId && row.master) {
      const item = catalogue.get(refKey(row.master));
      if (
        item?.kind !== 'service' ||
        !item.variants.some(({ id }) => id === row.variantId)
      )
        fail('A service variant reference is invalid.');
    }
  }
}
function validateBundle(value: unknown): Bundle {
  if (Buffer.byteLength(JSON.stringify(value)) > transferLimit)
    fail('Use a package file smaller than 8 MiB.', 413);
  const bundle = parse(packageBundleSchema, value);
  for (const [values, label] of [
    [bundle.packages.map((x) => x.key), 'package keys'],
    [bundle.categories.map((x) => x.key), 'category keys'],
    [bundle.catalogue.map((x) => refKey(x.source)), 'catalogue keys'],
  ] as const)
    if (new Set(values).size !== values.length)
      fail('Duplicate ' + label + ' in package file.');
  const categories = new Set(bundle.categories.map((x) => x.key));
  const catalogue = new Map(
    bundle.catalogue.map((x) => [refKey(x.source), x.value]),
  );
  for (const { value } of bundle.catalogue) {
    const rowIds: string[] = [];
    objects(value, (row) => {
      if (typeof row.id === 'string' && !refSchema.safeParse(row).success)
        rowIds.push(row.id);
    });
    if (new Set(rowIds).size !== rowIds.length)
      fail('Duplicate row IDs in a catalogue dependency.');
  }
  const used = new Set<string>();
  function check(ref: Ref, pending = new Set<string>()) {
    const k = refKey(ref);
    if (pending.has(k))
      fail('Cyclic catalogue dependencies are not supported.');
    if (used.has(k)) return;
    if (pending.size > 40) fail('Catalogue dependency nesting is too deep.');
    const value = catalogue.get(k);
    if (!value) fail('Missing catalogue dependency: ' + k);
    pending.add(k);
    if (value.kind === 'package') {
      validateScope(value.scope);
      assertScopeReferences(value.scope, catalogue);
    }
    for (const dep of references(value)) check(dep, pending);
    pending.delete(k);
    used.add(k);
  }
  for (const entry of bundle.packages) {
    if (!categories.has(entry.data.categoryId))
      fail('A package category is missing.');
    validateScope(sampleEstimateScope(entry.data.scope));
    if (entry.data.exclusions && entry.data.scope.clauses.length >= 40)
      fail('Use at most 39 terms with separate exclusions.');
    assertScopeReferences(entry.data.scope, catalogue);
    for (const dep of references(entry.data)) check(dep);
  }
  if (used.size !== catalogue.size)
    fail('The file contains unrelated catalogue entries.');
  const usedCategories = new Set(bundle.packages.map((x) => x.data.categoryId));
  if (usedCategories.size !== bundle.categories.length)
    fail('The file contains unrelated categories.');
  return bundle;
}

export async function packageTransferRoutes(db: Db) {
  const router = Router();
  const c = sampleCollections(db);
  const { estimateCatalog } = estimationCollections(db);
  const audit = studioCollections(db).workspaceAudit;
  const origins = db.collection<{ _id: string; packageId: string }>(
    'packageTransferOrigins',
  );
  type Result = {
    created: number;
    updated: number;
    skipped: number;
    catalogueCreated: number;
    catalogueReused: number;
  };
  const receipts = db.collection<{
    _id: string;
    actor: string;
    digest: string;
    result: Result;
  }>('packageTransferReceipts');
  const lock = db.collection<{ _id: string; revision: number }>(
    'packageTransferLocks',
  );
  // Fixed, non-business coordination row; no source package or customer data is stored here.
  await lock.updateOne(
    { _id: 'library' },
    { $setOnInsert: { revision: 0 } },
    { upsert: true },
  );
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (res.locals.workspaceActor?.role !== 'owner')
      fail('Studio Owner access is required.', 403);
    next();
  });
  router.post('/export', async (req, res) => {
    const { ids } = parse(
      z.strictObject({ ids: z.array(id).min(1).max(maxPackages).optional() }),
      req.body,
    );
    const bundle = await db.client.withSession((session) =>
      session.withTransaction(
        async () => {
          const heads = await c.packageHeads
            .find(ids ? { _id: { $in: ids } } : {}, { session })
            .sort({ _id: 1 })
            .limit(maxPackages + 1)
            .toArray();
          if (!heads.length) fail('No packages selected for export.');
          if (heads.length > maxPackages)
            fail(
              'Export at most 200 packages at once. Select a smaller group.',
              413,
            );
          if (
            ids &&
            (new Set(ids).size !== ids.length || heads.length !== ids.length)
          )
            fail('One or more selected packages are unavailable.');
          const groups = await c.packageCategories
            .find({ _id: { $in: heads.map((h) => h.categoryId) } }, { session })
            .toArray();
          const dependencies = new Map<
            string,
            z.infer<typeof dependencySchema>
          >();
          async function collect(ref: Ref, pending = new Set<string>()) {
            const k = refKey(ref);
            if (pending.has(k) || pending.size > 40)
              fail('Cyclic or deeply nested catalogue dependencies.');
            if (dependencies.has(k)) return;
            if (dependencies.size >= 1000)
              fail('Too many catalogue dependencies.');
            const entry = await estimateCatalog.findOne(
              { _id: k },
              { session },
            );
            if (!entry)
              fail(
                'A package has a missing catalogue dependency. Repair it before export.',
              );
            const value = structuredClone(entry.value);
            if (value.kind === 'proposal') delete value.approvedStandard;
            if (value.kind === 'service') value.includeByDefault = false;
            pending.add(k);
            for (const dep of references(value)) await collect(dep, pending);
            pending.delete(k);
            dependencies.set(k, { source: ref, value });
          }
          const packages: Bundle['packages'] = [];
          for (const head of heads) {
            const row = await c.packageVersions.findOne(
              { _id: head._id + ':' + head.version },
              { session },
            );
            if (!row) fail('A package draft is missing.');
            const cost = await c.packageCosts.findOne(
              { _id: row._id },
              { session },
            );
            for (const ref of references(row.data)) await collect(ref);
            packages.push({
              key: head._id,
              archived: head.archived,
              data: row.data,
              ...(cost && { costPaise: cost.paise }),
            });
          }
          const output = validateBundle({
            format: 'shree-photography-packages',
            version: 1,
            exportedAt: new Date().toISOString(),
            categories: groups.map((g) => ({
              key: g._id,
              name: g.name,
              order: g.order,
            })),
            catalogue: [...dependencies.values()],
            packages,
          });
          await audit.insertOne(
            {
              action: 'packages.export',
              actor: res.locals.workspaceActor.accountId,
              timestamp: new Date(),
              result: 'success',
              category: 'security',
            },
            { session },
          );
          return output;
        },
        { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
      ),
    );
    res
      .set(
        'Content-Disposition',
        'attachment; filename="Shree-Capture-Packages-v1.json"',
      )
      .json(bundle);
  });

  async function plan(bundle: Bundle, session?: ClientSession) {
    const groups = await c.packageCategories
      .find({}, { session })
      .limit(2001)
      .toArray();
    const heads = await c.packageHeads
      .find({}, { session })
      .limit(5001)
      .toArray();
    const catalogue = await estimateCatalog
      .find({ head: true }, { session })
      .limit(2001)
      .toArray();
    if (groups.length > 2000 || heads.length > 5000 || catalogue.length > 2000)
      fail('This library exceeds the supported transfer preview size.', 413);
    const groupMap = new Map<string, string>();
    const newGroups: typeof groups = [];
    for (const source of bundle.categories) {
      let target = groups.find((g) => g.key === key(source.name));
      if (!target) {
        target = {
          _id: uuid('category:' + key(source.name)),
          name: source.name,
          key: key(source.name),
          order: source.order,
        };
        groups.push(target);
        newGroups.push(target);
      }
      groupMap.set(source.key, target._id);
    }
    const refs = new Map<string, Resolved>();
    const sourceCatalogue = new Map(
      bundle.catalogue.map((row) => [refKey(row.source), row]),
    );
    const newCatalogue: typeof catalogue = [];
    const cataloguePreview: {
      name: string;
      action: 'create' | 'reuse' | 'separate';
      targetName: string;
    }[] = [];
    function resolve(k: string) {
      if (refs.has(k)) return;
      const source = sourceCatalogue.get(k)!;
      for (const dep of references(source.value)) resolve(refKey(dep));
      let value = remap(source.value, refs, 'preview:' + k);
      if (value.kind === 'proposal') delete value.approvedStandard;
      if (value.kind === 'service') value.includeByDefault = false;
      const identity = (v: Catalog) =>
        [v.kind, key(v.category), key(v.name)].join('|');
      const signature = (v: Catalog) => hash(canonical(v));
      const sameName = catalogue.filter(
        (row) => identity(row.value) === identity(value),
      );
      let target = sameName.find(
        (row) => signature(row.value) === signature(value),
      );
      let action: 'create' | 'reuse' | 'separate' = target ? 'reuse' : 'create';
      if (!target) {
        if (sameName.length) {
          action = 'separate';
          value = {
            ...value,
            name:
              value.name.slice(0, 125) +
              ' (import ' +
              signature(value).slice(0, 8) +
              ')',
          };
          target = catalogue.find(
            (row) =>
              identity(row.value) === identity(value) &&
              signature(row.value) === signature(value),
          );
          if (target) action = 'reuse';
        }
        if (!target) {
          const targetId = uuid('catalogue:' + signature(value));
          value = remap(value, new Map(), targetId, true);
          target = {
            _id: targetId + ':1',
            id: targetId,
            revision: 1,
            head: true,
            value,
          };
          if (value.kind === 'service')
            target.serviceKey = JSON.stringify(
              [value.category || 'Other services', value.name].map(key),
            );
          catalogue.push(target);
          newCatalogue.push(target);
        }
      }
      const variants = new Map<string, string>();
      if ('variants' in source.value && 'variants' in target.value)
        source.value.variants.forEach((variant, i) => {
          variants.set(
            variant.id,
            (
              target!.value as typeof source.value & {
                variants: { id: string }[];
              }
            ).variants[i].id,
          );
        });
      refs.set(k, {
        ref: { id: target.id, revision: target.revision },
        variants,
      });
      cataloguePreview.push({
        name: source.value.name,
        action,
        targetName: target.value.name,
      });
    }
    for (const k of sourceCatalogue.keys()) resolve(k);
    const mappings = await origins
      .find({ _id: { $in: bundle.packages.map((x) => x.key) } }, { session })
      .toArray();
    const seen = new Set<string>();
    const items = [];
    for (const entry of bundle.packages) {
      const categoryId = groupMap.get(entry.data.categoryId)!;
      const identity = categoryId + '|' + key(entry.data.name);
      const duplicate = seen.has(identity);
      seen.add(identity);
      const mapped = mappings.find((x) => x._id === entry.key);
      const exact = heads.filter(
        (h) =>
          h.categoryId === categoryId && key(h.name) === key(entry.data.name),
      );
      const target =
        (mapped && heads.find((h) => h._id === mapped.packageId)) ||
        (exact.length === 1 ? exact[0] : undefined);
      const targetId = target?._id ?? uuid('package:' + entry.key);
      const data = remap(entry.data, refs, targetId);
      data.categoryId = categoryId;
      // Commitments and privacy approvals belong to the destination studio.
      delete data.confirmedDeliveryIds;
      const current =
        target &&
        (await c.packageVersions.findOne(
          { _id: target._id + ':' + target.version },
          { session },
        ));
      const cost =
        current &&
        (await c.packageCosts.findOne({ _id: current._id }, { session }));
      const prior = current && structuredClone(current.data);
      if (prior) delete prior.confirmedDeliveryIds;
      const identical =
        current &&
        hash(canonical(prior)) === hash(canonical(data)) &&
        cost?.paise === entry.costPaise;
      const status = duplicate
        ? 'duplicate'
        : !target && exact.length > 1
          ? 'ambiguous'
          : target
            ? identical
              ? 'existing'
              : 'conflict'
            : 'new';
      items.push({
        key: entry.key,
        name: entry.data.name,
        category: bundle.categories.find(
          (g) => g.key === entry.data.categoryId,
        )!.name,
        status,
        targetId,
        targetRevision: target?.revision,
        targetVersion: target?.version,
        target,
        archived: entry.archived,
        data,
        costPaise: entry.costPaise,
        events: data.scope.events.length,
        deliverables: data.scope.deliverables.length,
        totalPaise: validateScope(sampleEstimateScope(data.scope)).totalPaise,
      });
    }
    const previewHash = hash({
      items: items.map(({ target, ...item }) => ({
        ...item,
        target: target && { ...target },
      })),
      catalogue: catalogue.map((row) => ({
        _id: row._id,
        head: row.head,
        value: row.value,
      })),
      groups,
    });
    return { items, previewHash, newGroups, newCatalogue, cataloguePreview };
  }
  const previewInput = z.strictObject({ bundle: packageBundleSchema });
  router.post('/preview', async (req, res) => {
    const { bundle: raw } = parse(previewInput, req.body);
    const bundle = validateBundle(raw);
    const result = await db.client.withSession((session) =>
      session.withTransaction(() => plan(bundle, session), {
        readConcern: { level: 'snapshot' },
      }),
    );
    res.json({
      previewHash: result.previewHash,
      packages: result.items.map(
        ({
          key,
          name,
          category,
          status,
          targetRevision,
          target,
          archived,
          data,
          events,
          deliverables,
          totalPaise,
        }) => ({
          key,
          name,
          category,
          status,
          targetRevision,
          existing: target
            ? { name: target.name, revision: target.revision }
            : undefined,
          archived,
          visibility: data.visibility,
          events,
          deliverables,
          totalPaise,
        }),
      ),
      catalogue: result.cataloguePreview,
      warnings: [
        'Imported packages are saved as drafts. Website publication and existing issued versions are unchanged.',
        'Operational, privacy and delivery confirmations require destination Owner review. Studio-wide defaults are not replaced. Archived packages appear under the Archived filter.',
      ],
    });
  });
  const importInput = z.strictObject({
    bundle: packageBundleSchema,
    previewHash: z.string().regex(/^[a-f0-9]{64}$/),
    requestId: id,
    confirmUpdates: z.boolean(),
    choices: z
      .array(
        z.strictObject({
          key: id,
          action: z.enum(['import', 'skip', 'update']),
        }),
      )
      .min(1)
      .max(maxPackages),
  });
  router.post('/import', async (req, res) => {
    const body = parse(importInput, req.body);
    const bundle = validateBundle(body.bundle);
    const actor = res.locals.workspaceActor.accountId as string;
    const digest = hash(body);
    const result = await db.client.withSession((session) =>
      session.withTransaction(
        async () => {
          const replay = await receipts.findOne(
            { _id: body.requestId },
            { session },
          );
          if (replay) {
            if (replay.actor !== actor || replay.digest !== digest)
              fail('Request ID already used for a different import.', 409);
            return replay.result;
          }
          await lock.updateOne(
            { _id: 'library' },
            { $inc: { revision: 1 } },
            { session },
          );
          const current = await plan(bundle, session);
          if (current.previewHash !== body.previewHash)
            fail(
              'The package library changed. Validate the file again before importing.',
              409,
            );
          const choices = new Map(body.choices.map((x) => [x.key, x.action]));
          if (
            choices.size !== bundle.packages.length ||
            body.choices.length !== choices.size ||
            bundle.packages.some((x) => !choices.has(x.key))
          )
            fail('Choose an action for every package.');
          const selected = current.items.filter(
            (x) => choices.get(x.key) !== 'skip',
          );
          if (!selected.length) fail('Select at least one package to import.');
          for (const row of selected) {
            const action = choices.get(row.key);
            if (row.status === 'duplicate' || row.status === 'ambiguous')
              fail('Skip duplicate or ambiguous packages before importing.');
            if (row.target && (action !== 'update' || !body.confirmUpdates))
              fail('Explicitly confirm updates to existing packages.');
            if (!row.target && action !== 'import')
              fail('Choose Import for a new package.');
          }
          // Only dependencies reachable from the selected packages are inserted.
          const needed = new Set<string>();
          const planned = new Map(current.newCatalogue.map((x) => [x._id, x]));
          function requireDeps(value: unknown) {
            for (const ref of references(value)) {
              const k = refKey(ref);
              if (needed.has(k)) continue;
              needed.add(k);
              const row = planned.get(k);
              if (row) requireDeps(row.value);
            }
          }
          selected.forEach((x) => requireDeps(x.data));
          const categories = new Set(selected.map((x) => x.data.categoryId));
          for (const group of current.newGroups)
            if (categories.has(group._id))
              await c.packageCategories.insertOne(group, { session });
          let catalogueCreated = 0;
          for (const row of current.newCatalogue)
            if (needed.has(row._id)) {
              await estimateCatalog.insertOne(row, { session });
              catalogueCreated++;
            }
          let created = 0,
            updated = 0;
          for (const row of selected) {
            const version = row.target ? row.target.version + 1 : 1;
            if (row.target) {
              const changed = await c.packageHeads.updateOne(
                { _id: row.targetId, revision: row.target.revision },
                {
                  $set: {
                    name: row.data.name,
                    categoryId: row.data.categoryId,
                    order: row.data.order,
                  },
                  $inc: { version: 1, revision: 1 },
                },
                { session },
              );
              if (changed.modifiedCount !== 1)
                fail('A package changed. Validate again.', 409);
              updated++;
            } else {
              const head: PackageHead = {
                _id: row.targetId,
                token: randomUUID(),
                version: 1,
                revision: 1,
                name: row.data.name,
                categoryId: row.data.categoryId,
                order: row.data.order,
                archived: row.archived,
                websiteVersion: null,
              };
              await c.packageHeads.insertOne(head, { session });
              created++;
            }
            const versionId = row.targetId + ':' + version;
            await c.packageVersions.insertOne(
              {
                _id: versionId,
                packageId: row.targetId,
                version,
                token: randomUUID(),
                savedAt: new Date(),
                data: row.data,
              },
              { session },
            );
            if (row.costPaise !== undefined)
              await c.packageCosts.insertOne(
                { _id: versionId, paise: row.costPaise },
                { session },
              );
            await origins.updateOne(
              { _id: row.key },
              { $set: { packageId: row.targetId } },
              { upsert: true, session },
            );
          }
          const result = {
            created,
            updated,
            skipped: bundle.packages.length - selected.length,
            catalogueCreated,
            catalogueReused: needed.size - catalogueCreated,
          };
          await audit.insertOne(
            {
              action: 'packages.import',
              actor,
              category: 'security',
              operationId: body.requestId,
              timestamp: new Date(),
              result: 'success',
            },
            { session },
          );
          await receipts.insertOne(
            { _id: body.requestId, actor, digest, result },
            { session },
          );
          return result;
        },
        { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } },
      ),
    );
    res.json(result);
  });
  const errors: ErrorRequestHandler = async (error, req, res, next) => {
    if (
      res.locals.workspaceActor?.role === 'owner' &&
      ['/export', '/import'].includes(req.path)
    ) {
      try {
        await audit.insertOne({
          action:
            req.path === '/export' ? 'packages.export' : 'packages.import',
          actor: res.locals.workspaceActor.accountId,
          category: 'security',
          timestamp: new Date(),
          result: 'failure',
        });
      } catch {
        /* Preserve the original error without logging imported contents. */
      }
    }
    next(error);
  };
  router.use(errors);
  return router;
}
