import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { BSON, MongoClient } from 'mongodb';
import { createApp } from '../server/app.js';
import { createClientEnquiryPilot } from '../server/clientEnquiryPilot.js';
import { studioCollections } from '../server/database.js';
import { hashPassword } from '../server/password.js';
import {
  applyCommand,
  blankWorkspace,
  commandSchema,
} from '../server/workspaceCommands.js';
import { claimNewDocuments } from '../server/documentNumbers.js';
import { report } from '../server/billing.js';
import type { Client, Lead } from '../server/workspaceModel.js';
import { draft, event } from './crewFixture.js';
import { sampleDefaults } from './estimateDefaultsFixture.js';
import {
  packageInput,
  sampleCollections,
} from '../server/samplePackageModel.js';

const uri =
  'mongodb://127.0.0.1:37976/?directConnection=true&replicaSet=shree3b';
const pilotOnly = process.env.SHREE_PHASE3B_SYNTHETIC === 'yes';
const clientInput = {
  name: 'અનિતા Patel',
  phone: '1234567890',
  couple: '',
  address: 'Surat',
};
const roles = ['owner', 'manager', 'editor', 'portfolio-editor'] as const;
const id = () => randomUUID();

test('Pilot rejects unrelated database targets before issuing any command', () => {
  const mongo = new MongoClient(uri);
  assert.throws(
    () => createClientEnquiryPilot(mongo.db('other'), mongo.db('other_shadow')),
    /dedicated loopback/,
  );
});

test(
  'Isolated copy, capture, rollback, replay and authorized API parity',
  { skip: !pilotOnly },
  async (t) => {
    const mongo = await MongoClient.connect(uri, {
      serverSelectionTimeoutMS: 3000,
      monitorCommands: true,
      appName: 'shree3b-pilot-writer',
    });
    t.after(() => mongo.close());
    const prefix = 'sc3b_' + id().replaceAll('-', '');
    const source = mongo.db(prefix + '_source');
    const shadow = mongo.db(prefix + '_shadow');
    const restored = mongo.db(prefix + '_restore');
    const c = studioCollections(source);
    let data = blankWorkspace();
    data.clients = Array.from({ length: 145 }, (_, i) => ({
      ...clientInput,
      id: id(),
      name: i % 3 ? 'Duplicate' : clientInput.name,
    }));
    data.leads = data.clients.slice(0, 70).map((item) => ({
      id: id(),
      clientId: item.id,
      source: 'Phone',
      request: 'Wedding',
      followup: '2027-01-16',
      ...(item.id === data.clients[0].id && { followupNote: 'ગુજરાતી' }),
    }));
    const baseline = structuredClone(data);
    const seed = (value: object) => {
      const result = applyCommand(data, commandSchema.parse(value), {
        role: 'owner',
      });
      data = result.data;
      return result.result.id;
    };
    const saved = seed({
      ...draft,
      clientId: data.clients[2].id,
      client: { ...clientInput, name: 'Duplicate' },
    });
    seed({ type: 'quote.issue', id: saved, version: 1 });
    const booking = seed({
      type: 'quote.accept',
      id: saved,
      version: 1,
      clientAccepted: true,
    });
    seed({
      type: 'payment.record',
      bookingId: booking,
      milestoneId: 'delivery',
      amount: 100.25,
      date: '2027-01-16',
      mode: 'UPI',
      note: 'Synthetic payment',
      kind: 'Payment',
    });
    await mongo.withSession((session) =>
      session.withTransaction(() =>
        claimNewDocuments(c, session, baseline, data),
      ),
    );
    await c.workspaceData.insertOne({
      _id: 'studio',
      data,
      revision: 1,
      replays: [
        {
          requestId: id(),
          digest: 'seeded-synthetic-receipt',
          actor: 'owner@example.test',
          result: { id: booking },
        },
      ],
    });
    const password = id() + 'Aa1!';
    const hash = await hashPassword(password);
    await c.users.insertMany(
      roles.map((role) => ({
        _id: role + '@example.test',
        emailNormalized: role + '@example.test',
        role,
        ...(role === 'editor' && { teamAccess: true }),
        revision: 1,
        passwordHash: hash,
        createdAt: new Date(),
      })),
    );

    // Fresh, paused synthetic fixture. Serialize and verify a recovery checkpoint
    // before activating the capture adapter or starting either HTTP listener.
    const backupStart = performance.now();
    const checkpoint = BSON.serialize({
      workspace: await c.workspaceData.findOne({ _id: 'studio' }),
      accounts: await c.users.find().sort({ _id: 1 }).toArray(),
      numberClaims: await c.documentNumbers.find().toArray(),
    });
    const fingerprint = createHash('sha256').update(checkpoint).digest('hex');
    const backupMs = performance.now() - backupStart;
    const restoreStart = performance.now();
    const recovery = BSON.deserialize(checkpoint);
    const recoveryCollections = studioCollections(restored);
    await recoveryCollections.workspaceData.insertOne(recovery.workspace);
    await recoveryCollections.users.insertMany(recovery.accounts);
    assert.deepEqual(
      await recoveryCollections.workspaceData.findOne({ _id: 'studio' }),
      recovery.workspace,
    );
    assert.deepEqual(
      await recoveryCollections.users.find().sort({ _id: 1 }).toArray(),
      recovery.accounts,
    );
    await recoveryCollections.documentNumbers.insertMany(recovery.numberClaims);
    assert.deepEqual(report(recovery.workspace.data, []), report(data, []));
    assert.ok(recovery.numberClaims.length > 0);
    assert.deepEqual(
      await recoveryCollections.documentNumbers.find().toArray(),
      recovery.numberClaims,
    );
    console.log(
      JSON.stringify({
        namespace: prefix,
        checkpointBytes: checkpoint.length,
        fingerprint,
        backupMs,
        restoreMs: performance.now() - restoreStart,
      }),
    );

    const pilot = createClientEnquiryPilot(source, shadow);
    await pilot.buildReadIndexes();
    await pilot.seal();
    await assert.rejects(
      pilot.copyBatch((stage) => {
        if (stage === 'beforeCommit') throw new Error('interrupted');
      }),
      /interrupted/,
    );
    assert.equal(await shadow.collection('clients').countDocuments(), 0);
    async function terminateWorker(stage: 'beforeCommit' | 'afterCommit') {
      const worker = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          [
            "import { MongoClient, BSON } from 'mongodb';",
            "import { writeSync } from 'node:fs';",
            "import { createClientEnquiryPilot } from './server/clientEnquiryPilot.ts';",
            'const mongo = await MongoClient.connect(process.env.SHREE_PILOT_URI);',
            'const prefix = process.env.SHREE_PILOT_PREFIX;',
            "const pilot = createClientEnquiryPilot(mongo.db(prefix + '_source'), mongo.db(prefix + '_shadow'));",
            'await pilot.copyBatch((stage,session) => {',
            '  if(stage !== process.env.SHREE_PILOT_STAGE) return;',
            '  if(session) writeSync(1, BSON.EJSON.stringify(session.id));',
            '  process.exit(75);',
            '});',
          ].join('\n'),
        ],
        {
          env: {
            ...process.env,
            SHREE_PILOT_URI: uri,
            SHREE_PILOT_PREFIX: prefix,
            SHREE_PILOT_STAGE: stage,
          },
          stdio: ['ignore', 'pipe', 'inherit'],
        },
      );
      let session = '';
      worker.stdout
        .setEncoding('utf8')
        .on('data', (chunk) => (session += chunk));
      const [exit] = await once(worker, 'close');
      assert.equal(exit, 75);
      if (stage === 'beforeCommit') {
        // Abort only the terminated fixture worker's exact server session.
        const lsid = BSON.EJSON.parse(session);
        await mongo.db('admin').command({ killSessions: [lsid] });
      }
    }
    await terminateWorker('beforeCommit');
    assert.equal(await shadow.collection('clients').countDocuments(), 0);
    assert.equal((await shadow.collection('manifests').findOne())?.copied, 0);
    await terminateWorker('afterCommit');
    const firstCheckpoint = await shadow.collection('manifests').findOne();
    assert.equal(firstCheckpoint?.copied, 128);

    async function start(
      db = source,
      enableCapture = true,
      clientEnquiryCandidate = false,
      clientEnquiryEpoch?: number,
    ) {
      const server = createServer();
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const origin = 'http://127.0.0.1:' + address.port;
      const app = await createApp({
        db,
        auth: { origin, studioOrigin: origin, secure: false, sameSite: 'lax' },
        workspaceAccess: {},
        ...(enableCapture && {
          clientEnquiryPilot: pilot,
          clientEnquiryCandidate,
          clientEnquiryEpoch,
        }),
      });
      server.on('request', app);
      const cookies = new Map<string, string>();
      async function call(
        path: string,
        role = 'owner',
        body?: object,
        signal?: AbortSignal,
      ) {
        const doFetch = (url: string, object?: object, cookie?: string) =>
          fetch(origin + url, {
            method: object ? 'POST' : 'GET',
            headers: {
              Origin: origin,
              'Content-Type': 'application/json',
              ...(cookie && { Cookie: cookie }),
            },
            ...(object && { body: JSON.stringify(object) }),
            ...(signal && { signal }),
          });
        if (role !== 'signed-out' && !cookies.has(role)) {
          const login = await doFetch('/api/workspace/login', {
            email: role + '@example.test',
            password,
          });
          assert.equal(login.status, 200, await login.clone().text());
          const cookie = login.headers.get('set-cookie');
          assert.ok(cookie);
          cookies.set(role, cookie.split(';')[0]);
        }
        return doFetch(path, body, cookies.get(role));
      }
      return { call };
    }
    const legacy = await start();
    await legacy.call('/api/workspace/clients');
    const post = (body: object) =>
      legacy.call('/api/workspace/commands?response=receipt', 'owner', body);
    async function command(commandValue: object, revision?: number) {
      const current = await c.workspaceData.findOne({ _id: 'studio' });
      return {
        requestId: id(),
        revision: revision ?? current!.revision,
        command: commandValue,
      };
    }
    const receipt = await command({
      type: 'client.create',
      client: clientInput,
    });
    const created = await post(receipt);
    assert.equal(created.status, 200, await created.clone().text());
    assert.deepEqual(await (await post(receipt)).json(), await created.json());
    const race = await Promise.all([
      post(await command({ type: 'client.create', client: clientInput })),
      post(await command({ type: 'client.create', client: clientInput })),
    ]);
    assert.deepEqual(race.map((res) => res.status).sort(), [200, 409]);

    const submit = (requestId: string) =>
      legacy.call('/api/enquiries', 'signed-out', {
        requestId,
        name: clientInput.name,
        phone: clientInput.phone,
        category: 'Wedding',
        city: 'Surat',
        date: '2027-01-16',
        requirements: 'Test only',
      });
    const admin = mongo.db('admin');
    const commandFailures: string[] = [];
    mongo.on('commandFailed', (failure) =>
      commandFailures.push(failure.commandName),
    );
    async function inject(
      commandName: string,
      errorCode: number,
      errorLabel: string,
      run: () => Promise<void>,
    ) {
      const from = commandFailures.length;
      await admin.command({
        configureFailPoint: 'failCommand',
        mode: { times: 1 },
        data: {
          appName: 'shree3b-pilot-writer',
          failCommands: [commandName],
          errorCode,
          errorLabels: [errorLabel],
        },
      });
      try {
        await run();
      } finally {
        await admin.command({ configureFailPoint: 'failCommand', mode: 'off' });
      }
      assert.deepEqual(commandFailures.slice(from), [commandName]);
    }
    for (const fault of [
      ['findAndModify', 112, 'TransientTransactionError'],
      ['commitTransaction', 251, 'UnknownTransactionCommitResult'],
    ] as const) {
      const input = await command({
        type: 'client.create',
        client: clientInput,
      });
      const beforeJournal = await shadow.collection('journal').countDocuments();
      await inject(...fault, async () => {
        const response = await post(input);
        assert.equal(response.status, 200, await response.clone().text());
        assert.deepEqual(
          await (await post(input)).json(),
          await response.json(),
        );
      });
      assert.equal(
        await shadow.collection('journal').countDocuments(),
        beforeJournal + 1,
      );
    }
    const lost = await command({
      type: 'client.create',
      client: { ...clientInput, name: 'Lost acknowledgement' },
    });
    const disconnect = new AbortController();
    const beforeLost = await shadow.collection('journal').countDocuments();
    const onCommit = (event: { commandName: string }) => {
      if (event.commandName === 'commitTransaction') disconnect.abort();
    };
    mongo.on('commandSucceeded', onCommit);
    try {
      await assert.rejects(
        legacy.call(
          '/api/workspace/commands?response=receipt',
          'owner',
          lost,
          disconnect.signal,
        ),
        { name: 'AbortError' },
      );
    } finally {
      mongo.off('commandSucceeded', onCommit);
    }
    const recovered = await post(lost);
    assert.equal(recovered.status, 200, await recovered.clone().text());
    assert.equal(
      await shadow.collection('journal').countDocuments(),
      beforeLost + 1,
    );

    const inquiry = await post(
      await command({
        type: 'lead.create',
        clientId: data.clients[4].id,
        source: 'Phone',
        request: 'Studio enquiry',
        city: 'Surat',
        followup: '2027-01-11',
      }),
    );
    assert.equal(inquiry.status, 200, await inquiry.clone().text());
    const requestId = id();
    for (const res of await Promise.all([
      submit(requestId),
      submit(id()),
      submit(id()),
    ])) {
      assert.equal(res.status, 201);
      assert.deepEqual(await res.json(), { submitted: true });
    }
    assert.deepEqual(await (await submit(requestId)).json(), {
      submitted: true,
    });

    const followup = await post(
      await command({
        type: 'lead.followup',
        id: data.leads[0].id,
        followup: '2027-02-01',
        note: 'Callback',
      }),
    );
    assert.equal(followup.status, 200, await followup.clone().text());
    const beforeReorder = (await c.workspaceData.findOne({ _id: 'studio' }))!
      .data.clients;
    const quote = await post(
      await command({
        ...draft,
        leadId: data.leads[0].id,
        client: { ...clientInput, name: 'અનિતા revised' },
      }),
    );
    assert.equal(quote.status, 200, await quote.clone().text());

    const afterReorder = (await c.workspaceData.findOne({ _id: 'studio' }))!
      .data.clients;
    const oldPositions = new Map(
      beforeReorder.map((value, index) => [value.id, { value, index }]),
    );
    const legacyChanges = afterReorder.flatMap((value, index) => {
      const old = oldPositions.get(value.id);
      return old?.index === index &&
        JSON.stringify(old.value) === JSON.stringify(value)
        ? []
        : [{ value, index }];
    });
    const orderEntry = await shadow
      .collection<{ _id: number; changes: { kind: string }[] }>('journal')
      .find()
      .sort({ _id: -1 })
      .limit(1)
      .next();
    assert.ok(orderEntry);
    const movedClients = orderEntry.changes.filter(
      (change) => change.kind === 'clients',
    );
    assert.equal(movedClients.length, 1);
    assert.ok(legacyChanges.length > 1);
    console.log(
      'Order amplification ' +
        JSON.stringify({
          ordinalRows: legacyChanges.length,
          ordinalBsonBytes: BSON.calculateObjectSize({
            changes: legacyChanges,
          }),
          sequenceRows: movedClients.length,
          sequenceBsonBytes: BSON.calculateObjectSize(orderEntry),
        }),
    );
    const quoteId = (await quote.json()).result.id;
    await sampleDefaults(c);
    const issue = await post(
      await command({ type: 'quote.issue', id: quoteId, version: 1 }),
    );
    assert.equal(issue.status, 200, await issue.clone().text());
    const revise = await post(
      await command({
        ...draft,
        id: quoteId,
        baseVersion: 1,
        leadId: data.leads[0].id,
        client: { ...clientInput, name: 'અનિતા version two' },
        version: { ...draft.version, change: 'Corrected client label' },
      }),
    );
    assert.equal(revise.status, 200, await revise.clone().text());
    const booked = await post(
      await command({
        type: 'quote.accept',
        id: quoteId,
        version: 1,
        clientAccepted: true,
        advanceException: 'Synthetic approval',
      }),
    );
    assert.equal(booked.status, 200, await booked.clone().text());

    const existingFlag = process.env.STUDIO_STRUCTURED_ESTIMATES;
    process.env.STUDIO_STRUCTURED_ESTIMATES = 'true';
    t.after(() => {
      if (existingFlag === undefined)
        delete process.env.STUDIO_STRUCTURED_ESTIMATES;
      else process.env.STUDIO_STRUCTURED_ESTIMATES = existingFlag;
    });
    const structured = {
      requestId: id(),
      revision: 0,
      leadId: data.leads[1].id,
      client: clientInput,
      estimate: {
        title: 'Synthetic Portrait',
        change: '',
        basePaise: 1250001,
        events: [
          {
            ...event,
            id: id(),
            coverage: ['Photography'],
            requirements: [],
            crewRequirements: [
              {
                code: 'traditionalPhotographer',
                label: 'Traditional Photographer',
                quantity: 1,
              },
            ],
          },
        ],
        deliverables: [],
        lines: [],
        clauses: [],
        discount: { mode: 'fixed', value: 0 },
        tax: { treatment: 'inactive', note: '' },
        milestones: [
          {
            id: id(),
            name: 'Balance',
            mode: 'remaining',
            value: 0,
            due: { anchor: 'booking' },
          },
        ],
      },
    };
    const saveVersion = () =>
      legacy.call(
        '/api/workspace/structured-estimates/versions',
        'owner',
        structured,
      );
    const version = await saveVersion();
    assert.equal(version.status, 200, await version.clone().text());
    const savedVersion = await version.json();
    assert.deepEqual(await (await saveVersion()).json(), savedVersion);
    const structuredRevise = await legacy.call(
      '/api/workspace/structured-estimates/versions',
      'owner',
      {
        ...structured,
        requestId: id(),
        id: savedVersion.id,
        revision: 1,
        estimate: {
          ...structured.estimate,
          change: 'Revised without changing the enquiry link',
        },
      },
    );
    assert.equal(
      structuredRevise.status,
      200,
      await structuredRevise.clone().text(),
    );
    const packageId = id();
    const { estimate } = structured;
    const scope = {
      deliverables: estimate.deliverables,
      basePaise: estimate.basePaise,
      lines: estimate.lines,
      clauses: estimate.clauses,
      discount: estimate.discount,
      tax: estimate.tax,
      milestones: estimate.milestones,
      events: estimate.events.map((value) => ({
        id: value.id,
        name: value.name,
        coverage: value.coverage,
        requirements: value.requirements,
        crewRequirements: value.crewRequirements,
      })),
    };
    const packageData = packageInput.parse({
      name: 'Synthetic package',
      categoryId: id(),
      description: '',
      duration: '1 day',
      coverageDays: 1,
      exclusions: '',
      order: 0,
      visibility: 'private',
      showPrice: true,
      whatsapp: '',
      scope,
    });
    await sampleCollections(source).packageVersions.insertOne({
      _id: packageId + ':1',
      packageId,
      version: 1,
      token: id(),
      savedAt: new Date(),
      data: packageData,
    });

    const packageSave = await legacy.call(
      '/api/workspace/structured-estimates/versions',
      'owner',
      {
        revision: 0,
        estimate,
        requestId: id(),
        sourcePackage: { id: packageId, version: 1 },
        client: { ...clientInput, name: 'Package customer', phone: '' },
      },
    );
    assert.equal(packageSave.status, 200, await packageSave.clone().text());
    const packaged = await c.estimateVersions.findOne({
      quoteId: (await packageSave.json()).id,
      version: 1,
    });
    assert.deepEqual(packaged?.sourcePackage, { id: packageId, version: 1 });
    const editing = await legacy.call('/api/workspace/editing', 'owner', {
      requestId: id(),
      operation: {
        type: 'create',
        client: 'Synthetic Editing Client',
        name: 'Photo Editing',
        outputs: [
          {
            name: 'Final photographs',
            service: 'Editing',
            quantity: 1,
            unit: 'set',
          },
        ],
      },
    });
    assert.equal(editing.status, 200, await editing.clone().text());

    const rolledBack = id();
    await assert.rejects(
      mongo.withSession((session) =>
        session.withTransaction(async () => {
          await pilot.guarded.updateOne(
            { _id: 'studio' },
            {
              $push: { 'data.clients': { ...clientInput, id: rolledBack } },
              $inc: { revision: 1 },
            },
            { session },
          );
          throw new Error('aborted source transaction');
        }),
      ),
      /aborted source transaction/,
    );

    // A synthetic deletion exercises tombstones even though the app has
    // no deletion endpoint. Replay before finishing the base copy.
    const removable = data.clients.findLast(
      (item) =>
        !data.leads.some((lead) => lead.clientId === item.id) &&
        item.id !== data.bookings[0].clientId,
    )!;
    await pilot.guarded.updateOne(
      { _id: 'studio' },
      {
        $pull: { 'data.clients': { id: removable.id } },
        $inc: { revision: 1 },
      },
    );
    const entry = await shadow
      .collection('journal')
      .findOne({ _id: 1 as never });
    assert.ok(entry);
    await shadow.collection('journal').deleteOne({ _id: entry._id });
    await assert.rejects(pilot.replayNext(), /sequence gap/);
    await shadow.collection('journal').insertOne(entry);
    await assert.rejects(
      pilot.replayNext(() => {
        throw new Error('Replay interrupted before applied checkpoint');
      }),
      /Replay interrupted/,
    );
    assert.equal((await shadow.collection('manifests').findOne())?.applied, 0);
    const firstChange = (entry.changes as { _id: string }[])[0]!;
    assert.equal(
      await shadow
        .collection('clients')
        .countDocuments({ _id: firstChange._id }),
      0,
    );
    const replayStarted = performance.now();
    while (await pilot.replayNext()) {
      /* ordered replay */
    }
    const replayMs = performance.now() - replayStarted;
    const copyStarted = performance.now();
    const restarted = createClientEnquiryPilot(source, shadow);
    await restarted.seal();
    while (
      (await Promise.all([restarted.copyBatch(), pilot.copyBatch()])).some(
        Boolean,
      )
    ) {
      /* Concurrent resumptions contend on the exact same checkpoint. */
    }
    assert.equal(await restarted.copyBatch(), 0);
    assert.equal(await restarted.replayNext(), false);
    const resumeCopyMs = performance.now() - copyStarted;
    const result = await restarted.reconcile();
    assert.deepEqual(result.differences, []);
    assert.equal(result.counts.clients, 154);
    assert.equal(result.counts.enquiries, 74);
    assert.equal(result.captured, 16);
    assert.equal(result.applied, result.captured);
    assert.equal(
      await shadow.collection('clients').countDocuments({ _id: rolledBack }),
      0,
    );

    // Compare existing authorized readers at a matched revision in an offline
    // compatibility copy. Only the two pilot arrays are reconstructed.
    const current = (await c.workspaceData.findOne({ _id: 'studio' }))!;
    const readShadow = async <T>(name: string) =>
      (
        await shadow
          .collection<{ row: { position: number; value: T } }>(name)
          .find({ row: { $exists: true } }, { projection: { 'row.value': 1 } })
          .sort({ 'row.position': 1 })
          .toArray()
      ).map((item) => item.row.value);
    const candidate = {
      ...current,
      data: {
        ...current.data,
        clients: await readShadow<Client>('clients'),
        leads: await readShadow<Lead>('enquiries'),
      },
    };
    assert.deepEqual(candidate, current);
    assert.deepEqual(report(candidate.data, []), report(current.data, []));
    assert.deepEqual(
      candidate.data.documents.slice(
        0,
        recovery.workspace.data.documents.length,
      ),
      recovery.workspace.data.documents,
    );
    // Demonstrate the compare-and-swap fence and reverse materialization in
    // the disposable copy. The serving source never observes this epoch.
    const fence = restored.collection<{
      _id: string;
      epoch: number;
      writes: number;
    }>('rehearsalFence');
    await fence.insertOne({ _id: 'studio', epoch: 2, writes: 0 });
    async function reverse(epoch: number) {
      return mongo.withSession((session) =>
        session.withTransaction(async () => {
          const matched = await fence.updateOne(
            { _id: 'studio', epoch },
            { $inc: { writes: 1 } },
            { session },
          );
          if (!matched.matchedCount) throw new Error('Stale writer epoch');
          const restored = await recoveryCollections.workspaceData.replaceOne(
            { _id: 'studio', revision: recovery.workspace.revision },
            candidate,
            { session },
          );
          if (!restored.matchedCount)
            throw new Error('Reverse copy already applied');
        }),
      );
    }
    await assert.rejects(reverse(1), /Stale writer epoch/);
    await reverse(2);
    await assert.rejects(reverse(2), /already applied/);
    assert.deepEqual(
      await recoveryCollections.workspaceData.findOne({ _id: 'studio' }),
      current,
    );
    assert.deepEqual(await c.workspaceData.findOne({ _id: 'studio' }), current);
    const comparison = await start(source, true, true);
    const converted = await comparison.call(
      '/api/workspace/sales/enquiries?status=Converted',
    );
    assert.ok(
      (await converted.json()).data.leads.some(
        (l: Lead) => l.id === data.leads[0].id,
      ),
    );
    const routes = [
      '/api/workspace/clients?limit=10',
      '/api/workspace/clients?q=' + encodeURIComponent('અનિતા'),
      '/api/workspace/clients/options?selected=' + data.clients[0].id,
      '/api/workspace/clients?after=' + data.clients[0].id,
      '/api/workspace/clients?after=' + id(),
      '/api/workspace/clients?q=Duplicate',
      '/api/workspace/clients?q=Missing',
      '/api/workspace/clients/' + data.clients[0].id,
      '/api/workspace/clients/' + id(),
      '/api/workspace/sales/enquiries',
      '/api/workspace/sales/enquiries?page=2',
      '/api/workspace/sales/enquiries?status=Quoted',
      '/api/workspace/sales/enquiries?status=Converted',
      '/api/workspace/sales/enquiries?followup=2027-02-01',
      '/api/workspace/sales/enquiries?lead=' + data.leads[0].id,
    ];
    let checks = 0;
    for (const role of [...roles, 'signed-out'])
      for (const path of routes) {
        const a = await legacy.call(path, role),
          b = await comparison.call(path, role);
        assert.equal(b.status, a.status, role + ' ' + path);
        assert.deepEqual(await b.json(), await a.json(), role + ' ' + path);
        checks++;
      }
    for (const role of [
      'owner',
      'manager',
      'editor',
      'portfolio-editor',
      'signed-out',
    ]) {
      const path = '/api/workspace/clients/options';
      const payload = { phone: clientInput.phone, draftId: data.clients[0].id };
      const a = await legacy.call(path, role, payload),
        b = await comparison.call(path, role, payload);
      assert.equal(b.status, a.status);
      assert.deepEqual(await b.json(), await a.json());
      checks++;
    }
    assert.equal(
      (await comparison.call('/api/enquiries', 'signed-out', {})).status,
      404,
    );
    let indexedSelectorChecks = 0;
    for (const q of ['', 'Duplicate', 'અનિતા', '[literal]']) {
      let after = '';
      for (let page = 0; page < 3; page++) {
        const query = new URLSearchParams({
          limit: '10',
          q,
          ...(after && { after }),
        });
        const response = await legacy.call('/api/workspace/clients?' + query);
        assert.equal(response.status, 200);
        const result = await response.json();
        const selected = await restarted.selectClients({ q, after, limit: 10 });
        assert.deepEqual(
          selected.id,
          result.items.map((item: { id: string }) => item.id),
        );
        assert.equal(selected.more, !!result.next);
        indexedSelectorChecks++;
        if (!result.next) break;
        after = result.next;
      }
    }
    await assert.rejects(
      restarted.selectClients({ after: id() }),
      /Directory changed/,
    );
    for (const [page, followup] of [
      [1, ''],
      [2, ''],
      [1, '2027-02-01'],
    ] as const) {
      const params = new URLSearchParams({
        page: String(page),
        ...(followup && { followup }),
      });
      const response = await legacy.call(
        '/api/workspace/sales/enquiries?' + params,
      );
      assert.equal(response.status, 200);
      const result = await response.json();
      const selected = await restarted.selectEnquiries({
        page,
        followup: followup || undefined,
      });
      assert.deepEqual(
        selected.id,
        result.data.leads.map((item: { id: string }) => item.id),
      );
      assert.equal(selected.total, result.total);
      indexedSelectorChecks++;
    }
    // Force the journal size guard after a source mutation, inside its transaction.
    const oversizedClient = id();
    await assert.rejects(
      pilot.guarded.updateOne(
        { _id: 'studio' },
        {
          $push: {
            'data.clients': {
              ...clientInput,
              id: oversizedClient,
              address: 'x'.repeat(4 * 1024 * 1024),
            },
          },
          $inc: { revision: 1 },
        },
      ),
      /journal entry exceeds/,
    );
    assert.deepEqual(await c.workspaceData.findOne({ _id: 'studio' }), current);
    assert.equal(
      await shadow.collection('journal').countDocuments(),
      result.captured,
    );

    const durations: number[] = [];
    const lags: number[] = [];
    let applied = result.applied;
    let staleRetries = 0;
    let running = true;
    let timer: Promise<void> | undefined;
    let replayError: unknown;
    const replay = async () => {
      try {
        while (running) {
          if (await restarted.replayNext()) {
            const appliedAt = Date.now();
            const entry = await shadow
              .collection<{ _id: number; capturedAt: Date }>('journal')
              .findOne({ _id: ++applied });
            assert.ok(entry);
            lags.push(appliedAt - entry.capturedAt.getTime());
          } else await new Promise((resolve) => setTimeout(resolve, 8));
        }
      } catch (error) {
        replayError = error;
      }
    };
    async function writeWithRetry(value: object) {
      const start = performance.now();
      for (let attempt = 0; attempt < 12; attempt++) {
        const response = await post(await command(value));
        if (response.status === 409) {
          staleRetries++;
          continue;
        }
        assert.equal(response.status, 200, await response.clone().text());
        durations.push(performance.now() - start);
        return;
      }
      throw new Error(
        'Sustained synthetic writer could not complete after conflicts.',
      );
    }
    const sustainedStarted = performance.now();
    const memoryBefore = process.memoryUsage().rss;
    try {
      timer = replay();
      for (let i = 0; i < 10; i++) {
        if (i === 5) {
          running = false;
          await timer;
          if (replayError) throw replayError;
        }
        await Promise.all([
          writeWithRetry({
            type: 'client.create',
            client: { ...clientInput, name: 'Sustained contact ' + i },
          }),
          writeWithRetry({
            type: 'lead.followup',
            id: data.leads[1].id,
            followup: '2027-03-01',
            note: 'Round ' + i,
          }),
          writeWithRetry({
            ...draft,
            clientId: data.clients[5 + i].id,
            client: { ...clientInput, name: 'Profile update ' + i },
          }),
          (async () => {
            const start = performance.now();
            const response = await submit(id());
            assert.equal(response.status, 201);
            durations.push(performance.now() - start);
          })(),
        ]);
        if (i === 5) {
          const lagged = await comparison.call('/api/workspace/clients');
          assert.equal(lagged.status, 503);
          running = true;
          timer = replay();
        }
      }
      const until = performance.now() + 5000;
      while (
        applied < result.applied + 40 &&
        performance.now() < until &&
        !replayError
      )
        await new Promise((resolve) => setTimeout(resolve, 10));
      if (replayError) throw replayError;
      assert.equal(applied, result.applied + 40);
      const fresh = await comparison.call(
        '/api/workspace/clients?q=Sustained+contact+9',
      );
      assert.equal(fresh.status, 200);
      assert.equal((await fresh.json()).items.length, 1);
      assert.deepEqual((await restarted.reconcile()).differences, []);
    } finally {
      running = false;
      await timer;
    }
    const journalGroups = await shadow
      .collection<{ _id: number; changes: unknown[] }>('journal')
      .find({ _id: { $gt: result.applied } })
      .toArray();
    const ms = performance.now() - sustainedStarted;
    const summary = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return [0.5, 0.95, 1].map((q) =>
        Number(sorted[Math.ceil(q * sorted.length) - 1].toFixed(2)),
      );
    };
    console.log(
      'Continuous journal ' +
        JSON.stringify({
          accepted: durations.length,
          applied: lags.length,
          elapsedMs: ms,
          replayPerSecond: lags.length / (ms / 1000),
          captureHttpMs: summary(durations),
          lagMs: summary(lags),
          staleRetries,
          journalBytes: summary(
            journalGroups.map((group) => BSON.calculateObjectSize(group)),
          ),
          rowsPerGroup: summary(
            journalGroups.map((group) => group.changes.length),
          ),
          rssDelta: process.memoryUsage().rss - memoryBefore,
          storage: (await shadow.command({ dbStats: 1 })).dataSize,
        }),
    );
    // Use the independent restored server as the paired no-capture HTTP control.
    const control = await start(restored, false);
    async function sampleCreate(useCapture: boolean, index: number) {
      const boundary = await (
        useCapture ? c : recoveryCollections
      ).workspaceData.findOne(
        { _id: 'studio' },
        { projection: { revision: 1 } },
      );
      const body = {
        requestId: id(),
        revision: boundary!.revision,
        command: {
          type: 'client.create',
          client: { ...clientInput, name: 'Paired write ' + index },
        },
      };
      const begin = performance.now();
      const response = await (useCapture ? legacy : control).call(
        '/api/workspace/commands?response=receipt',
        'owner',
        body,
      );
      assert.equal(response.status, 200, await response.clone().text());
      await response.json();
      return performance.now() - begin;
    }
    await control.call('/api/workspace/clients');
    const baselineHttp = [],
      capturedHttp = [];
    for (let i = 0; i < 20; i++) {
      baselineHttp.push(await sampleCreate(false, i));
      capturedHttp.push(await sampleCreate(true, i));
    }
    while (await restarted.replayNext()) {
      /* settle paired benchmark writes */
    }
    assert.deepEqual((await restarted.reconcile()).differences, []);
    console.log(
      'Capture control ' +
        JSON.stringify({
          samples: 20,
          baselineHttp: summary(baselineHttp),
          captureHttp: summary(capturedHttp),
        }),
    );
    const beforeAuthority = (await c.workspaceData.findOne({ _id: 'studio' }))!;
    const promoted = await restarted.authority.promote(0);
    assert.equal(promoted.revision, beforeAuthority.revision);
    await assert.rejects(restarted.authority.promote(0), /epoch changed/);
    const active = await start(source, true, true, promoted.epoch);
    const sendNative = (body: object, role = 'owner') =>
      active.call('/api/workspace/commands?response=receipt', role, body);
    const blocked = await post(
      await command({ type: 'client.create', client: clientInput }),
    );
    assert.equal(blocked.status, 409, await blocked.clone().text());
    const createId = id();
    const create = {
      requestId: createId,
      revision: promoted.revision,
      command: {
        type: 'client.create',
        client: { ...clientInput, name: 'Authority customer' },
      },
    };
    const forbidden = await sendNative(create, 'editor');
    assert.equal(forbidden.status, 403);
    // Exercise the driver retry in the promoted writer as well as in capture.
    const createdRecord = await (async () => {
      let payload: { revision: number; result: { id: string } } | undefined;
      await inject(
        'commitTransaction',
        251,
        'UnknownTransactionCommitResult',
        async () => {
          const response = await sendNative(create);
          assert.equal(response.status, 200, await response.clone().text());
          payload = await response.json();
        },
      );
      assert.ok(payload);
      return payload;
    })();
    assert.deepEqual(await (await sendNative(create)).json(), createdRecord);
    assert.equal(
      (
        await sendNative({
          ...create,
          command: { ...create.command, client: clientInput },
        })
      ).status,
      409,
    );
    const existingReceipt = await sendNative(receipt);
    assert.equal(existingReceipt.status, 200);
    assert.ok((await existingReceipt.json()).result.id);
    const leadResult = await sendNative(
      {
        requestId: id(),
        revision: createdRecord.revision,
        command: {
          type: 'lead.create',
          clientId: createdRecord.result.id,
          source: 'Phone',
          request: 'Authority rehearsal',
          followup: '2027-03-10',
        },
      },
      'manager',
    );
    assert.equal(leadResult.status, 200, await leadResult.clone().text());
    const newLead = await leadResult.json();
    const follow = {
      requestId: id(),
      revision: newLead.revision,
      command: {
        type: 'lead.followup',
        id: newLead.result.id,
        followup: '2027-03-11',
        note: 'Native writer',
      },
    };
    const finalized = await sendNative(follow);
    assert.equal(finalized.status, 200, await finalized.clone().text());
    const initialNativeRevision = (await finalized.json()).revision;
    const publicPayload = {
      requestId: id(),
      name: 'New public contact',
      phone: clientInput.phone,
      category: 'Wedding',
      city: 'Surat',
      date: '2027-01-16',
      requirements: 'Synthetic rehearsal',
    };
    const submitNative = () =>
      active.call('/api/enquiries', 'signed-out', publicPayload);
    const publicRaces = await Promise.all([submitNative(), submitNative()]);
    assert.deepEqual(
      publicRaces.map((response) => response.status).sort(),
      [200, 201],
    );
    for (const response of publicRaces)
      assert.deepEqual(await response.json(), { submitted: true });
    const newRevision = initialNativeRevision + 1;
    const directory = await active.call(
      '/api/workspace/clients?q=Authority+customer',
    );
    const directoryBody = await directory.json();
    assert.equal(directoryBody.revision, newRevision);
    assert.equal(directoryBody.items[0]?.id, createdRecord.result.id);
    const details = await active.call(
      '/api/workspace/sales/enquiries?lead=' + newLead.result.id,
    );
    const detailsBody = await details.json();
    assert.equal(detailsBody.revision, newRevision);
    assert.equal(detailsBody.data.leads[0]?.followupNote, 'Native writer');
    assert.deepEqual(
      await c.workspaceData.findOne({ _id: 'studio' }),
      beforeAuthority,
    );
    assert.equal(
      await shadow.collection('authorityReceipts').countDocuments(),
      4,
    );
    const nativeContact = shadow.collection<{
      _id: string;
      row: { value: { name: string } };
    }>('clients');
    await nativeContact.updateOne(
      { _id: createdRecord.result.id },
      { $set: { 'row.value.name': 'Simulated damaged row' } },
    );
    await assert.rejects(
      restarted.authority.reverse(promoted.epoch),
      /rollback reconciliation failed/,
    );
    assert.deepEqual(
      await c.workspaceData.findOne({ _id: 'studio' }),
      beforeAuthority,
    );
    await nativeContact.updateOne(
      { _id: createdRecord.result.id },
      { $set: { 'row.value.name': 'Authority customer' } },
    );
    const reversed = await restarted.authority.reverse(promoted.epoch);
    assert.equal(reversed.revision, newRevision);
    assert.equal((await sendNative(follow)).status, 409);
    assert.deepEqual(await (await post(follow)).json(), {
      revision: newRevision,
      result: { id: newLead.result.id },
    });
    const afterAuthority = (await c.workspaceData.findOne({ _id: 'studio' }))!;
    assert.deepEqual(
      { ...afterAuthority.data, clients: [], leads: [] },
      { ...beforeAuthority.data, clients: [], leads: [] },
    );
    assert.deepEqual(
      report(afterAuthority.data, []),
      report(beforeAuthority.data, []),
    );
    assert.deepEqual((await restarted.reconcile()).differences, []);
    console.log(
      'Authority transition ' +
        JSON.stringify({ promoted, reversed, acknowledgedNativeWrites: 4 }),
    );
    console.log(
      JSON.stringify({
        ...result,
        matchedApiResponses: checks,
        indexedSelectorChecks,
        replayMs,
        resumeCopyMs,
      }),
    );
  },
);
