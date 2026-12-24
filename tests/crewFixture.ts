import type { QuotationRuntime } from '../server/quotationArtifacts.js';
import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { MongoClient } from 'mongodb';
import assert from 'node:assert/strict';
import { createApp } from './frontendFixture.js';
import { studioCollections } from '../server/database.js';
import { hashPassword } from '../server/password.js';
import { blankWorkspace } from '../server/workspaceCommands.js';

export const event = {
  name: 'Sagai',
  date: '2027-01-16',
  start: '09:00',
  end: '13:00',
  venue: 'Garden Hall',
  coverage: ['Photography', 'Video'],
};
export const draft = {
  type: 'quote.save',
  client: { name: 'Mira & Dev', couple: '', address: 'Surat', phone: '' },
  version: {
    events: [event],
    deliverables: ['Highlight Film'],
    price: 35000,
    paymentTerms: [
      {
        id: 'delivery',
        name: 'On final delivery',
        paymentTrigger: 'delivery',
        mode: 'remaining',
        value: 0,
      },
    ],
    extras: 2500,
    discount: 2500,
    terms: '',
    change: '',
  },
};

export async function fixture(
  t: { after(cleanup: () => Promise<void>): void },
  studio?: string,
  quotation?: (origin: string) => QuotationRuntime | Promise<QuotationRuntime>,
  portfolio?: string,
  healthOptions?: Pick<
    Parameters<typeof createApp>[0],
    | 'backupOptions'
    | 'verifySmtp'
    | 'verifyEmail'
    | 'emailProvider'
    | 'backupStatusFile'
    | 'frontendErrorReporting'
    | 'storage'
    | 'workspaceAccess'
  >,
) {
  const uri = process.env.IAM_TEST_MONGODB_URI!;
  const client = await MongoClient.connect(uri);
  const db = client.db('crew_test_' + randomUUID().replaceAll('-', ''));
  const server = createServer();
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await db.dropDatabase();
    await client.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = 'http://127.0.0.1:' + addr.port;
  const c = studioCollections(db);
  const data = blankWorkspace();
  const members = ['Anaya Shah', 'Ravi Patel'].map((name) => ({
    id: randomUUID(),
    name,
    role: 'Freelancer',
  }));
  const editor = { id: randomUUID(), role: 'Editor', name: 'Test Editor' };
  data.settings.team = [...members, editor];
  await c.workspaceData.insertOne({
    _id: 'studio',
    revision: 1,
    data,
    replays: [],
  });
  const password = randomUUID() + 'Aa1!';
  const passwordHash = await hashPassword(password);
  for (const role of [
    'owner',
    'manager',
    'editor',
    'portfolio-editor',
  ] as const) {
    const email = role + '@example.test';
    await c.users.insertOne({
      _id: email,
      emailNormalized: email,
      role,
      ...(role === 'editor' && { memberId: editor.id }),
      passwordHash,
      revision: 1,
      createdAt: new Date(),
    });
  }
  const buildApp = async () =>
    createApp({
      db,
      quotationRuntime: await quotation?.(origin),
      auth: {
        origin: portfolio ? origin : 'http://localhost:5175',
        studioOrigin: origin,
        secure: false,
        sameSite: 'lax',
      },
      workspaceAccess: { adminEmails: new Set() },
      ...healthOptions,
      ...(studio && {
        hostedFrontends: { studio, portfolio: portfolio ?? studio + '/unused' },
      }),
    });
  async function attach() {
    const app = await buildApp();
    server.on('request', app);
    server.once('close', () => {
      server.off('request', app);
      app.emit('shutdown');
    });
  }
  await attach();
  async function restart(whileOffline?: () => Promise<void>) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    try {
      await whileOffline?.();
    } finally {
      await attach();
      server.listen(addr.port, '127.0.0.1');
      await once(server, 'listening');
    }
  }
  const cookies = new Map<string, string>();
  async function call(path: string, body?: object, role = 'owner') {
    const request = (endpoint: string, json?: object) =>
      fetch(origin + '/api/workspace/' + endpoint, {
        method: json ? 'POST' : 'GET',
        headers: {
          Origin: origin,
          Cookie: cookies.get(role) ?? '',
          'Content-Type': 'application/json',
        },
        body: json && JSON.stringify(json),
      });
    if (!cookies.has(role)) {
      const login = await request('login', {
        email: role + '@example.test',
        password,
      });
      assert.equal(login.status, 200);
      cookies.set(role, login.headers.get('set-cookie')!.split(';')[0]);
    }
    return request(path, body);
  }
  function disconnectNextWorkspaceResponse(path: string) {
    const disconnect: RequestListener = (req, res) => {
      if (req.url !== '/api/workspace/' + path || req.method !== 'POST') return;
      server.off('request', disconnect);
      res.end = () => {
        res.destroy();
        return res;
      };
    };
    server.prependListener('request', disconnect);
  }
  const current = async () =>
    (await c.workspaceData.findOne({ _id: 'studio' }))!;
  async function send(command: object, role = 'owner', status = 200) {
    const r = await call(
      'commands',
      {
        requestId: randomUUID(),
        command,
        revision: (await current()).revision,
      },
      role,
    );
    const body = await r.json();
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 400));
    return body.result?.id;
  }
  return {
    db,
    c,
    call,
    send,
    current,
    origin,
    password,
    members,
    restart,
    disconnectNextWorkspaceResponse,
  };
}
