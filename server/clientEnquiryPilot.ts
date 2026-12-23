// Invoked explicitly by the isolated synthetic harness. No route reads this store.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BSON, type ClientSession, type Collection, type Db } from 'mongodb';
import type { WorkspaceDocument } from './workspaceRecords.js';
import {
  applyCommand,
  blankWorkspace,
  WorkspaceError,
  type Actor,
  type WorkspaceCommand,
  type CommandResult,
} from './workspaceCommands.js';
import { hasPermission } from './permissions.js';
import type { Client, Lead } from './workspaceModel.js';

type Kind = 'clients' | 'enquiries';
type Row = {
  _id: string;
  workspaceId: 'studio';
  kind: Kind;
  position: number;
  value: Client | Lead;
};
type Change = Pick<Row, '_id' | 'kind'> & { row?: Row; keepPosition?: true };
type Journal = {
  _id: number;
  revision: number;
  capturedAt: Date;
  changes: Change[];
  fingerprint: string;
};
type Manifest = {
  _id: 'studio';
  transform: 2;
  source: string;
  revision: number;
  fingerprint: string;
  sealedCount: number;
  positions: Record<Kind, number>;
  captured: number;
  applied: number;
  copied: number;
  appliedRevision?: number;
  cursor?: string;
  authority?: {
    epoch: number;
    writer: 'legacy' | 'collections';
    legacyRevision?: number;
    sourceFingerprint?: string;
    revision?: number;
  };
  writes?: number;
};
type ShadowRow = Change & { sequence: number };
const workspaceId = 'studio' as const;
const kinds = ['clients', 'enquiries'] as const;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (
    value &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  )
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value;
}
const digest = (value: unknown) =>
  createHash('sha256')
    .update(BSON.serialize({ value: canonical(value) }))
    .digest('hex');

function project(source?: WorkspaceDocument | null): Row[] {
  const data = source?.data;
  const clients = data?.clients ?? [];
  const leads = data?.leads ?? [];
  const ids = new Set(clients.map((item) => item.id));
  const quotes = new Set(data?.quotes.map((item) => item.id));
  if (
    leads.some(
      (lead) =>
        !ids.has(lead.clientId) ||
        (lead.estimateId && !quotes.has(lead.estimateId)),
    )
  )
    throw new Error('Pilot source contains an unresolved enquiry reference.');
  return kinds.flatMap((kind) => {
    const rows = (kind === 'clients' ? clients : leads).map(
      (value, position) => ({
        _id: value.id,
        workspaceId,
        kind,
        position,
        value,
      }),
    );
    if (
      new Set(rows.map((row) => row._id)).size !== rows.length ||
      rows.some((row) => !row._id)
    )
      throw new Error('Pilot source contains missing or duplicate IDs.');
    return rows;
  });
}
const key = (row: Pick<Row, 'kind' | '_id'>) => row.kind + ':' + row._id;

export function createClientEnquiryPilot(source: Db, shadow: Db) {
  const run = /^sc3b_([a-f0-9]{32})_source$/.exec(source.databaseName);
  const options = source.client.options;
  if (
    !run ||
    shadow.databaseName !== `sc3b_${run[1]}_shadow` ||
    shadow.client !== source.client ||
    options.hosts.length !== 1 ||
    options.hosts[0].toString() !== '127.0.0.1:37976' ||
    options.replicaSet !== 'shree3b' ||
    !options.directConnection ||
    options.credentials ||
    options.tls
  )
    throw new Error(
      'Phase 3B requires its dedicated loopback replica set and paired synthetic namespaces.',
    );

  const records = source.collection<WorkspaceDocument>('workspaceData');
  const manifests = shadow.collection<Manifest>('manifests');
  const sealed = shadow.collection<{ _id: string; row: Row }>('sealedRows');
  const authorityReceipts = shadow.collection<{
    _id: string;
    epoch: number;
    actor: string;
    digest: string;
    revision: number;
    result: CommandResult;
    changes: Row[];
  }>('authorityReceipts');
  const journal = shadow.collection<Journal>('journal');
  const stores = {
    clients: shadow.collection<ShadowRow>('clients'),
    enquiries: shadow.collection<ShadowRow>('enquiries'),
  };
  const transaction = <T>(work: (session: ClientSession) => Promise<T>) =>
    source.client.withSession((session) =>
      session.withTransaction(() => work(session), {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
      }),
    );
  async function state(session?: ClientSession) {
    const manifest = await manifests.findOne({ _id: workspaceId }, { session });
    if (
      !manifest ||
      manifest.source !== source.databaseName ||
      manifest.transform !== 2
    )
      throw new Error('Missing or incompatible pilot seal.');
    return manifest;
  }
  async function buildReadIndexes() {
    await stores.clients.createIndex({
      'row.workspaceId': 1,
      'row.value.name': 1,
      _id: 1,
    });
    await stores.enquiries.createIndex({
      'row.workspaceId': 1,
      'row.position': -1,
      _id: 1,
    });
    await stores.enquiries.createIndex({
      'row.workspaceId': 1,
      'row.value.followup': 1,
      'row.position': -1,
      _id: 1,
    });
  }

  // These selectors are available to the verification harness only.
  const clientFields = (couple = false) => ({
    'row.value.id': 1,
    'row.value.name': 1,
    'row.value.phone': 1,
    'row.value.address': 1,
    ...(couple && { 'row.value.couple': 1 }),
  });
  async function selectClients(
    { q = '', after = '', limit = 25, picker = false } = {},
    session?: ClientSession,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || q.length > 300)
      throw new Error('Invalid pilot directory request.');
    const filter = {
      'row.workspaceId': workspaceId,
      ...(q && {
        $expr: {
          $regexMatch: {
            input: {
              $concat: [
                '$row.value.name',
                ...(picker
                  ? [' ', { $ifNull: ['$row.value.couple', ''] }]
                  : []),
                ' ',
                { $ifNull: ['$row.value.phone', ''] },
                ' ',
                { $ifNull: ['$row.value.address', ''] },
              ],
            },
            regex: { $literal: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') },
            options: 'i',
          },
        },
      }),
    };
    const boundary = after
      ? await stores.clients.findOne(
          { ...filter, _id: after },
          { session, projection: { 'row.value.name': 1 } },
        )
      : undefined;
    if (after && !boundary?.row)
      throw new WorkspaceError(
        409,
        'Directory changed. Return to the first page.',
      );
    const boundaryValue = boundary?.row?.value;
    const name =
      boundaryValue && 'name' in boundaryValue ? boundaryValue.name : undefined;
    const rows = await stores.clients
      .find(
        {
          ...filter,
          ...(name !== undefined && {
            $or: [
              { 'row.value.name': { $gt: name } },
              { 'row.value.name': name, _id: { $gt: after } },
            ],
          }),
        },
        { session, projection: clientFields(picker) },
      )
      .sort({ 'row.value.name': 1, _id: 1 })
      .limit(limit + 1)
      .toArray();
    return {
      id: rows.slice(0, limit).map((row) => row._id),
      clients: rows.slice(0, limit).map((row) => row.row!.value as Client),
      more: rows.length > limit,
    };
  }
  async function selectEnquiries({
    followup,
    page = 1,
  }: { followup?: string; page?: number } = {}) {
    if (!Number.isInteger(page) || page < 1 || page > 100000)
      throw new Error('Invalid pilot enquiry page.');
    const filter = {
      'row.workspaceId': workspaceId,
      ...(followup && { 'row.value.followup': followup }),
    };
    const [rows, total] = await Promise.all([
      stores.enquiries
        .find(filter, { projection: { _id: 1 } })
        .sort({ 'row.position': -1, _id: 1 })
        .skip((page - 1) * 25)
        .limit(25)
        .toArray(),
      stores.enquiries.countDocuments(filter),
    ]);
    return { id: rows.map((row) => row._id), total };
  }

  async function requireCaughtUp(session: ClientSession) {
    const manifest = await state(session);
    if (
      manifest.applied !== manifest.captured ||
      manifest.copied !== manifest.sealedCount
    )
      throw new WorkspaceError(503, 'Candidate snapshot is still catching up.');
  }
  async function authoritativeRevision(
    session: ClientSession,
    fallback: number,
  ) {
    const { authority } = await state(session);
    return authority?.writer === 'collections' ? authority.revision! : fallback;
  }
  const native = {
    transaction,
    requireCaughtUp,
    authoritativeRevision,
    selectClients,
    async client(id: string, session: ClientSession) {
      const row = await stores.clients.findOne(
        { _id: id, 'row.workspaceId': workspaceId },
        { session, projection: clientFields(true) },
      );
      return row?.row?.value as Client | undefined;
    },
    async clientPhones(session: ClientSession) {
      const rows = await stores.clients
        .find(
          { 'row.workspaceId': workspaceId },
          { session, projection: { 'row.value.id': 1, 'row.value.phone': 1 } },
        )
        .toArray();
      return rows.map((row) => row.row!.value as Pick<Client, 'id' | 'phone'>);
    },
    async enquiryInputs(
      filter: {
        lead?: string;
        source?: string;
        followup?: string;
        page?: number;
      },
      session: ClientSession,
    ) {
      const query = {
        'row.workspaceId': workspaceId,
        ...(filter.lead
          ? { _id: filter.lead }
          : {
              ...(filter.source && { 'row.value.source': filter.source }),
              ...(filter.followup && { 'row.value.followup': filter.followup }),
            }),
      };
      const cursor = stores.enquiries.find(query, {
        session,
        projection: {
          'row.value.id': 1,
          'row.value.clientId': 1,
          'row.value.source': 1,
          'row.value.request': 1,
          'row.value.followup': 1,
          'row.value.followupNote': 1,
          'row.value.estimateId': 1,
        },
      });
      const total = filter.page
        ? await stores.enquiries.countDocuments(query, { session })
        : undefined;
      const rows = filter.page
        ? (
            await cursor
              .sort({ 'row.position': -1, _id: 1 })
              .skip((filter.page - 1) * 25)
              .limit(25)
              .toArray()
          ).reverse()
        : await cursor.sort({ 'row.position': 1 }).toArray();
      const leads = rows.map((row) => row.row!.value as Lead);
      const linked = await stores.clients
        .find(
          {
            'row.workspaceId': workspaceId,
            _id: { $in: [...new Set(leads.map((l) => l.clientId))] },
          },
          {
            session,
            projection: {
              'row.value.id': 1,
              'row.value.name': 1,
              'row.value.phone': 1,
            },
          },
        )
        .sort({ 'row.position': 1 })
        .toArray();
      return {
        leads,
        total,
        clients: linked.map((row) => row.row!.value as Client),
      };
    },
  };
  async function seal() {
    // The harness calls this before accepting HTTP connections.
    await transaction(async (session) => {
      if (await manifests.findOne({ _id: workspaceId }, { session })) {
        await state(session);
        return;
      }
      const checkpoint = await records.findOne(
        { _id: workspaceId },
        { session },
      );
      if (!checkpoint)
        throw new Error('Seed and verify a synthetic source before sealing.');
      const rows = project(checkpoint);
      if (rows.length)
        await sealed.insertMany(
          rows.map((row) => ({ _id: key(row), row })),
          { session },
        );
      await manifests.insertOne(
        {
          _id: workspaceId,
          transform: 2,
          source: source.databaseName,
          revision: checkpoint.revision,
          fingerprint: digest(rows),
          sealedCount: rows.length,
          positions: {
            clients: checkpoint.data.clients.length,
            enquiries: checkpoint.data.leads.length,
          },
          captured: 0,
          applied: 0,
          copied: 0,
        },
        { session },
      );
    });
  }
  async function capture(
    before: WorkspaceDocument | null,
    after: WorkspaceDocument | null,
    session: ClientSession,
  ) {
    const manifest = await state(session);
    const positions = { ...manifest.positions };
    const beforeRows = project(before),
      afterRows = project(after);
    const changes: Change[] = [];
    for (const kind of kinds) {
      const previous = new Map(
        beforeRows
          .filter((row) => row.kind === kind)
          .map((row) => [row._id, row]),
      );
      let retainedThrough = -1;
      let appending = false;
      for (const row of afterRows.filter((row) => row.kind === kind)) {
        const old = previous.get(row._id);
        // Preserve the longest prefix that still follows the previous order.
        // Legacy quote saves move a client to the end without moving its peers.
        if (!old || old.position <= retainedThrough) appending = true;
        if (appending) {
          const position = positions[kind]++;
          if (!Number.isSafeInteger(position))
            throw new Error('Pilot order exhausted.');
          changes.push({ _id: row._id, kind, row: { ...row, position } });
        } else if (old) {
          retainedThrough = old.position;
          if (!isDeepStrictEqual(old.value, row.value))
            changes.push({ _id: row._id, kind, row, keepPosition: true });
        }
        previous.delete(row._id);
      }
      for (const row of previous.values()) changes.push({ _id: row._id, kind });
    }
    if (!changes.length) return;
    const revision = after?.revision;
    if (revision === undefined || revision <= (before?.revision ?? -1))
      throw new Error(
        'Pilot business mutation requires a newer workspace revision.',
      );
    const entry = {
      _id: manifest.captured + 1,
      revision,
      capturedAt: new Date(),
      changes,
      fingerprint: digest(changes),
    };
    if (BSON.calculateObjectSize(entry) > 4 * 1024 * 1024)
      throw new Error('Pilot journal entry exceeds its byte limit.');
    await journal.insertOne(entry, { session });
    await manifests.updateOne(
      { _id: workspaceId },
      { $inc: { captured: 1 }, $set: { positions } },
      { session },
    );
  }
  const tracked = new Set(['updateOne', 'findOneAndUpdate', 'insertOne']);
  const reads = new Set([
    'findOne',
    'find',
    'aggregate',
    'countDocuments',
    'distinct',
  ]);
  const guarded = new Proxy(records, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      if (reads.has(String(property))) return method.bind(target);
      if (!tracked.has(String(property)))
        return () => {
          throw new Error('Unreviewed workspace method in the Phase 3B pilot.');
        };
      return async (...args: unknown[]) => {
        const optionsIndex = property === 'insertOne' ? 1 : 2;
        const opts = (args[optionsIndex] ?? {}) as { session?: ClientSession };
        const write = async (session: ClientSession) => {
          const manifest = await state(session);
          if (manifest.authority?.writer === 'collections')
            throw new WorkspaceError(
              409,
              'Legacy writes are fenced during the isolated authority rehearsal.',
            );
          // Touch the same manifest as the epoch transition, including writes
          // outside the pilot domain, so a stale transaction cannot commit.
          await manifests.updateOne(
            { _id: workspaceId },
            { $inc: { writes: 1 } },
            { session },
          );
          const before = await target.findOne(
            { _id: workspaceId },
            { session },
          );
          args[optionsIndex] = { ...opts, session };
          const result = await Reflect.apply(method, target, args);
          const after = await target.findOne({ _id: workspaceId }, { session });
          await capture(before, after, session);
          return result;
        };
        if (opts.session?.inTransaction()) return write(opts.session);
        if (opts.session)
          throw new Error('Pilot workspace session must use a transaction.');
        return transaction(write);
      };
    },
  }) as Collection<WorkspaceDocument>;

  async function apply(
    change: Change,
    sequence: number,
    session: ClientSession,
  ) {
    const collection = stores[change.kind];
    const current = await collection.findOne({ _id: change._id }, { session });
    if (current && current.sequence >= sequence) return;
    const { keepPosition, ...record } = change;
    if (keepPosition && record.row) {
      const existing =
        current?.row ??
        (await sealed.findOne({ _id: key(change) }, { session }))?.row;
      if (!existing)
        throw new Error('Missing order baseline for journal update.');
      record.row = { ...record.row, position: existing.position };
    }
    await collection.replaceOne(
      { _id: change._id },
      { ...record, sequence },
      { upsert: true, session },
    );
  }

  async function copyBatch(
    hook?: (
      stage: 'beforeCommit' | 'afterCommit',
      session?: ClientSession,
    ) => void,
  ) {
    const copied = await transaction(async (session) => {
      const manifest = await state(session);
      if (manifest.copied === manifest.sealedCount) return 0;
      const startingAfter = manifest.cursor
        ? { _id: { $gt: manifest.cursor } }
        : {};
      const rows = await sealed
        .find(startingAfter, { session })
        .sort({ _id: 1 })
        .limit(128)
        .toArray();
      let bytes = 0,
        count = 0,
        cursor = manifest.cursor;
      for (const item of rows) {
        bytes += BSON.calculateObjectSize(item);
        if (bytes > 512 * 1024) break;
        await apply(
          { _id: item.row._id, kind: item.row.kind, row: item.row },
          0,
          session,
        );
        cursor = item._id;
        count++;
      }
      if (!count)
        throw new Error(
          'Pilot sealed batch is missing or exceeds its byte limit.',
        );
      await manifests.updateOne(
        { _id: workspaceId },
        { $inc: { copied: count }, $set: { cursor } },
        { session },
      );
      hook?.('beforeCommit', session);
      return count;
    });
    hook?.('afterCommit');
    return copied;
  }

  async function replayNext(beforeCheckpoint?: () => void) {
    return transaction(async (session) => {
      const manifest = await state(session);
      if (manifest.applied === manifest.captured) return false;
      const entry = await journal.findOne(
        { _id: manifest.applied + 1 },
        { session },
      );
      if (!entry) throw new Error('Pilot journal sequence gap.');
      if (
        entry.revision <= (manifest.appliedRevision ?? manifest.revision) ||
        entry.fingerprint !== digest(entry.changes)
      )
        throw new Error('Pilot journal integrity or revision check failed.');
      for (const change of entry.changes)
        await apply(change, entry._id, session);
      beforeCheckpoint?.();
      await manifests.updateOne(
        { _id: workspaceId },
        { $set: { applied: entry._id, appliedRevision: entry.revision } },
        { session },
      );
      return true;
    });
  }

  async function reconcile(session?: ClientSession) {
    const verify = async (session: ClientSession) => {
      const manifest = await state(session);
      if (
        manifest.applied !== manifest.captured ||
        manifest.copied !== manifest.sealedCount
      )
        throw new Error(
          'Reconciliation requires a complete copy and an applied journal.',
        );
      const sourceRow = await records.findOne(
        { _id: workspaceId },
        { session },
      );
      const expected = project(sourceRow);
      const sealedRows = await sealed.find({}, { session }).toArray();
      const restoredOrder = sealedRows
        .map((item) => item.row)
        .sort(
          (a, b) =>
            kinds.indexOf(a.kind) - kinds.indexOf(b.kind) ||
            a.position - b.position,
        );
      if (
        sealedRows.length !== manifest.sealedCount ||
        digest(restoredOrder) !== manifest.fingerprint
      )
        throw new Error('Pilot seal verification failed.');
      const differences: {
        kind: Kind;
        id: string;
        issue: 'missing' | 'changed' | 'extra';
      }[] = [];
      const counts = { clients: 0, enquiries: 0 };
      for (const kind of kinds) {
        const actual = new Map(
          (
            await stores[kind]
              .find({ row: { $exists: true } }, { session })
              .sort({ 'row.position': 1, _id: 1 })
              .toArray()
          ).map((item, position) => [item._id, { ...item.row!, position }]),
        );
        counts[kind] = actual.size;
        for (const row of expected.filter((item) => item.kind === kind)) {
          const found = actual.get(row._id);
          if (!found || digest(found) !== digest(row))
            differences.push({
              kind,
              id: row._id,
              issue: found ? 'changed' : 'missing',
            });
          actual.delete(row._id);
        }
        for (const id of actual.keys())
          differences.push({ kind, id, issue: 'extra' });
      }
      return {
        revision: sourceRow?.revision,
        counts,
        differences,
        captured: manifest.captured,
        applied: manifest.applied,
      };
    };
    return session ? verify(session) : transaction(verify);
  }

  async function nativeWrite(
    input: {
      epoch: number;
      revision?: number;
      requestId: string;
      actor: string;
      digest: string;
    },
    plan: (session: ClientSession) => Promise<{
      result: CommandResult;
      clients: Client[];
      enquiries: Lead[];
    }>,
  ) {
    return transaction(async (session) => {
      const manifest = await state(session);
      const current = manifest.authority;
      if (current?.writer !== 'collections' || current.epoch !== input.epoch)
        throw new WorkspaceError(409, 'Authority epoch changed.');
      const source = await records.findOne({ _id: workspaceId }, { session });
      if (!source || digest(source) !== current.sourceFingerprint)
        throw new WorkspaceError(
          409,
          'Source changed outside the authority fence.',
        );
      const prior =
        (await authorityReceipts.findOne(
          { _id: input.requestId },
          { session },
        )) ?? source.replays.find((row) => row.requestId === input.requestId);
      if (prior) {
        if (prior.actor !== input.actor || prior.digest !== input.digest)
          throw new WorkspaceError(
            409,
            'This request ID was already used for a different action.',
          );
        return {
          revision: current.revision!,
          result: prior.result,
          replayed: true,
        };
      }
      if (input.revision !== undefined && current.revision !== input.revision)
        throw new WorkspaceError(409, 'Another change was saved.');
      const planResult = await plan(session);
      const revision = current.revision! + 1;
      const positions = { ...manifest.positions };
      const changes: Row[] = [];
      for (const kind of kinds)
        for (const value of planResult[kind]) {
          const existing = await stores[kind].findOne(
            { _id: value.id },
            { session },
          );
          const position = existing?.row?.position ?? positions[kind]++;
          const row = { _id: value.id, workspaceId, kind, position, value };
          changes.push(row);
          await stores[kind].replaceOne(
            { _id: value.id },
            { kind, row, sequence: manifest.applied },
            { upsert: true, session },
          );
        }
      const receipt = {
        _id: input.requestId,
        epoch: current.epoch,
        actor: input.actor,
        digest: input.digest,
        revision,
        result: planResult.result,
        changes,
      };
      if (BSON.calculateObjectSize(receipt) > 4 * 1024 * 1024)
        throw new Error('Authority receipt exceeds its byte limit.');
      await authorityReceipts.insertOne(receipt, { session });
      await manifests.updateOne(
        { _id: workspaceId },
        { $set: { 'authority.revision': revision, positions } },
        { session },
      );
      return { revision, result: planResult.result, replayed: false };
    });
  }

  const authority = {
    async promote(expectedEpoch: number) {
      return transaction(async (session) => {
        const manifest = await state(session);
        if (
          (manifest.authority?.epoch ?? 0) !== expectedEpoch ||
          manifest.authority?.writer === 'collections'
        )
          throw new WorkspaceError(409, 'Authority epoch changed.');
        if ((await reconcile(session)).differences.length)
          throw new WorkspaceError(409, 'Source and candidate are different.');
        const checkpoint = await records.findOne(
          { _id: workspaceId },
          { session },
        );
        if (!checkpoint) throw new Error('Source checkpoint missing.');
        const epoch = expectedEpoch + 1;
        await manifests.updateOne(
          { _id: workspaceId },
          {
            $set: {
              authority: {
                epoch,
                writer: 'collections',
                legacyRevision: checkpoint.revision,
                revision: checkpoint.revision,
                sourceFingerprint: digest(checkpoint),
              },
            },
          },
          { session },
        );
        return { epoch, revision: checkpoint.revision };
      });
    },
    async command(
      input: {
        epoch: number;
        revision: number;
        requestId: string;
        command: WorkspaceCommand;
      },
      actor: Actor & { email: string },
    ) {
      const command = input.command;
      const permission =
        command.type === 'client.create'
          ? 'clients.write'
          : command.type === 'lead.create' || command.type === 'lead.followup'
            ? 'enquiries.write'
            : undefined;
      if (!permission || !hasPermission(actor.role, permission))
        throw new WorkspaceError(
          403,
          'Action unavailable in the isolated authority rehearsal.',
        );
      const digest = createHash('sha256')
        .update(JSON.stringify(command))
        .digest('hex');
      return nativeWrite(
        { ...input, actor: actor.email, digest },
        async (session) => {
          const before = blankWorkspace();
          if (command.type === 'lead.create' && command.clientId) {
            const client = await native.client(command.clientId, session);
            if (client) before.clients.push(client);
          }
          if (command.type === 'lead.followup') {
            const entry = await stores.enquiries.findOne(
              { _id: command.id, 'row.workspaceId': workspaceId },
              { session },
            );
            if (entry?.row) before.leads.push(entry.row.value as Lead);
          }
          const { data, result } = applyCommand(before, command, actor);
          return {
            result,
            clients: data.clients.filter(
              (value) =>
                !before.clients.some((item) => isDeepStrictEqual(item, value)),
            ),
            enquiries: data.leads.filter(
              (value) =>
                !before.leads.some((item) => isDeepStrictEqual(item, value)),
            ),
          };
        },
      );
    },
    async intake(
      epoch: number,
      requestId: string,
      digest: string,
      client: Client,
      enquiry: Lead,
    ) {
      if (client.id !== enquiry.clientId)
        throw new Error('Enquiry/client mismatch.');
      const { replayed } = await nativeWrite(
        { epoch, requestId, digest, actor: 'website' },
        async () => ({
          result: { id: enquiry.id, clientId: client.id },
          clients: [client],
          enquiries: [enquiry],
        }),
      );
      return { replayed };
    },
    async reverse(expectedEpoch: number) {
      return transaction(async (session) => {
        const manifest = await state(session),
          current = manifest.authority;
        if (
          current?.writer !== 'collections' ||
          current.epoch !== expectedEpoch
        )
          throw new WorkspaceError(409, 'Authority epoch changed.');
        const checkpoint = await records.findOne(
          { _id: workspaceId },
          { session },
        );
        if (!checkpoint || current.sourceFingerprint !== digest(checkpoint))
          throw new WorkspaceError(
            409,
            'Source changed outside the authority fence.',
          );
        async function collect(kind: Kind) {
          return (
            await stores[kind]
              .find({ 'row.workspaceId': workspaceId }, { session })
              .sort({ 'row.position': 1, _id: 1 })
              .toArray()
          ).map((item) => item.row!.value);
        }
        const clients = (await collect('clients')) as Client[];
        const leads = (await collect('enquiries')) as Lead[];
        const receipts = await authorityReceipts
          .find({ epoch: current.epoch }, { session })
          .sort({ revision: 1 })
          .toArray();
        if (
          receipts.length !== current.revision! - checkpoint.revision ||
          receipts.some(
            (receipt, index) =>
              receipt.revision !== checkpoint.revision + index + 1,
          )
        )
          throw new WorkspaceError(
            409,
            'Authority receipt sequence has a gap.',
          );
        const expectedClients = new Map(
          checkpoint.data.clients.map((client) => [client.id, client]),
        );
        const expectedLeads = new Map(
          checkpoint.data.leads.map((lead) => [lead.id, lead]),
        );
        for (const receipt of receipts)
          for (const change of receipt.changes) {
            if (change.kind === 'clients')
              expectedClients.set(change._id, change.value as Client);
            else expectedLeads.set(change._id, change.value as Lead);
          }
        if (
          !isDeepStrictEqual(clients, [...expectedClients.values()]) ||
          !isDeepStrictEqual(leads, [...expectedLeads.values()])
        )
          throw new WorkspaceError(
            409,
            'Authority rollback reconciliation failed.',
          );
        const restored = {
          ...checkpoint,
          revision: current.revision!,
          data: { ...checkpoint.data, clients, leads },
          replays: [
            ...checkpoint.replays,
            ...receipts.map(({ _id, actor, digest, result }) => ({
              requestId: _id,
              actor,
              digest,
              result,
            })),
          ],
        };
        project(restored);
        if (BSON.calculateObjectSize(restored) >= 16 * 1024 * 1024)
          throw new WorkspaceError(
            409,
            'Legacy restore exceeds BSON capacity. Keep the collection writer fenced from legacy.',
          );
        await records.replaceOne({ _id: workspaceId }, restored, { session });
        await manifests.updateOne(
          { _id: workspaceId },
          {
            $set: { authority: { epoch: expectedEpoch + 1, writer: 'legacy' } },
          },
          { session },
        );
        return { epoch: expectedEpoch + 1, revision: restored.revision };
      });
    },
  };

  return {
    source,
    guarded,
    authority,
    native,
    seal,
    copyBatch,
    replayNext,
    reconcile,
    buildReadIndexes,
    selectClients,
    selectEnquiries,
  };
}
