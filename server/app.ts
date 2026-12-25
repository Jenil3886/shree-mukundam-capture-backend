import { retireLegacyWorker } from './legacyFrontend.js';
import { environmentMode, isProduction } from './environment.js';
import type { createClientEnquiryPilot } from './clientEnquiryPilot.js';
import { issueInvitation } from './invitation.js';
import { samplePackageRoutes } from './samplePackageRoutes.js';
import { addReviewIndex } from './readiness.js';
import { reconciliation } from './reconciliation.js';
import { bookingOperations } from './bookingOperations.js';
import {
  ensureQuotationIndexes,
  quotationService,
} from './quotationService.js';
import type { QuotationRuntime } from './quotationArtifacts.js';
import {
  publicQuotationRoutes,
  staffQuotationRoutes,
} from './quotationRoutes.js';
import { randomUUID } from 'node:crypto';
import { errorDetails, serviceLog } from './serviceLog.js';
import { backupManagement, type BackupConfig } from './backupManagement.js';
import { systemHealth } from './systemHealth.js';

import express, { type ErrorRequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import type { Db } from 'mongodb';
import {
  ensureStudioIndexes,
  migrateStudioUsers,
  migrateInvitationBindings,
  studioCollections,
} from './database.js';
import { photoRoutes } from './photos.js';
import { websiteEnquiries } from './websiteEnquiries.js';
import {
  SessionAlreadyReplaced,
  workspaceAuth,
  type WorkspaceAuthOptions,
} from './workspaceAuth.js';
import { seedPhotoPlacements } from './seed.js';
import type { PhotoStorage } from './services/cloudinary.js';
import type { WorkspaceAccessOptions } from './workspaceAccess.js';

export async function createApp({
  db,
  auth,
  workspaceAccess,
  storage,
  trustProxy = 0,
  clientEnquiryPilot,
  clientEnquiryCandidate = false,
  clientEnquiryEpoch,
  quotationRuntime,
  backupStatusFile,
  backupOptions,
  storageThresholds,
  verifySmtp,
  verifyEmail,
  emailProvider,
  frontendErrorReporting = false,
}: {
  db: Db;
  auth: WorkspaceAuthOptions;
  workspaceAccess: WorkspaceAccessOptions;
  storage?: PhotoStorage;
  trustProxy?: number;
  clientEnquiryCandidate?: boolean;
  clientEnquiryEpoch?: number;
  clientEnquiryPilot?: ReturnType<typeof createClientEnquiryPilot>;
  quotationRuntime?: QuotationRuntime;
  backupStatusFile?: string;
  backupOptions?: BackupConfig;
  verifySmtp?: () => Promise<unknown>;
  verifyEmail?: () => Promise<unknown>;
  emailProvider?: string;
  storageThresholds?: { warning: number; critical: number };
  frontendErrorReporting?: boolean;
}) {
  const app = express();
  const logLocalRequests =
    environmentMode() === 'development' &&
    process.env.SHREE_DEV_REQUEST_LOG === '1';
  const collections = studioCollections(db);
  if (
    clientEnquiryEpoch !== undefined &&
    (!clientEnquiryCandidate ||
      !Number.isSafeInteger(clientEnquiryEpoch) ||
      clientEnquiryEpoch < 1)
  )
    throw new Error('Invalid synthetic authority epoch.');
  if (clientEnquiryCandidate && !clientEnquiryPilot)
    throw new Error('Candidate readers require the isolated pilot.');
  if (clientEnquiryPilot) {
    const isLoopbackOrigin = (origin?: string) =>
      !!origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin);
    if (
      clientEnquiryPilot.source !== db ||
      !isLoopbackOrigin(auth.origin) ||
      !isLoopbackOrigin(auth.studioOrigin) ||
      workspaceAccess.mail ||
      workspaceAccess.initialAdminEmail ||
      storage ||
      quotationRuntime
    )
      throw new Error(
        'Client and enquiry pilot requires isolated local HTTP with delivery disabled.',
      );
    if (clientEnquiryCandidate) {
      collections.pilotReaders = clientEnquiryPilot.native;
      if (clientEnquiryEpoch !== undefined)
        collections.pilotWriter = {
          epoch: clientEnquiryEpoch,
          command: clientEnquiryPilot.authority.command,
          intake: clientEnquiryPilot.authority.intake,
        };
    } else collections.workspaceData = clientEnquiryPilot.guarded;
  }
  if (clientEnquiryPilot) {
    app.use((req, res, next) => {
      if (
        req.socket.remoteAddress === '127.0.0.1' ||
        req.socket.remoteAddress === '::ffff:127.0.0.1'
      )
        next();
      else res.sendStatus(404);
    });
  }
  if (clientEnquiryCandidate)
    app.use((req, res, next) => {
      const allowed =
        /^\/api\/workspace\/(?:clients(?:\/[a-zA-Z0-9_-]+)?|sales\/enquiries)$/;
      if (
        (req.method === 'GET' && allowed.test(req.path)) ||
        (req.method === 'POST' &&
          (['/api/workspace/login', '/api/workspace/clients/options'].includes(
            req.path,
          ) ||
            (!!collections.pilotWriter &&
              (req.path === '/api/enquiries' ||
                (req.path === '/api/workspace/commands' &&
                  req.query.response === 'receipt')))))
      )
        next();
      else res.sendStatus(404);
    });
  await ensureStudioIndexes(collections);
  const migrated = await migrateStudioUsers(db, collections);
  await migrateInvitationBindings(collections);
  if (migrated)
    serviceLog('info', 'auth.accounts.migrated', { count: migrated });
  if (!isProduction()) await seedPhotoPlacements(collections.photos);
  const backups = backupManagement(
    backupOptions,
    collections,
    db.databaseName,
    quotationRuntime?.storageDirectory,
  );
  const health = systemHealth(db, {
    ...storageThresholds,
    backupSummary: backupOptions ? backups.summary : undefined,
    checks: {
      email: verifyEmail ?? verifySmtp,
      cloudinary: storage?.verify,
    },
    email: Boolean(workspaceAccess.mail),
    emailProvider,
    cloudinary: Boolean(storage),
    renderer: Boolean(quotationRuntime),
    documentDirectory: quotationRuntime?.storageDirectory,
    backupStatusFile,
  });
  if (quotationRuntime?.storageDirectory) health.observe('renderer', true);
  if (workspaceAccess.mail) {
    const mail = workspaceAccess.mail;
    async function observeMail<T>(
      event: 'verify' | 'send',
      run: () => Promise<T>,
    ) {
      try {
        const result = await run();
        health.observe('email', true);
        return result;
      } catch (error) {
        health.observe('email', false);
        serviceLog('warn', 'email.' + event + '.failure', errorDetails(error));
        throw error;
      }
    }
    workspaceAccess = {
      ...workspaceAccess,
      mail: {
        verify: () => observeMail('verify', () => mail.verify()),
        send: (...args) => observeMail('send', () => mail.send(...args)),
      },
    };
  }
  if (quotationRuntime) {
    const renderer = quotationRuntime.renderer;
    async function observeRender(run: () => Promise<Buffer>) {
      try {
        const bytes = await run();
        health.observe('renderer', true);
        return bytes;
      } catch (error) {
        health.observe('renderer', false);
        serviceLog('warn', 'documents.render.failure', errorDetails(error));
        throw error;
      }
    }
    quotationRuntime = {
      ...quotationRuntime,
      renderer: {
        version: renderer.version,
        render: (content) => observeRender(() => renderer.render(content)),
        ...(renderer.renderDocument && {
          renderDocument: (
            html: Parameters<NonNullable<typeof renderer.renderDocument>>[0],
          ) => observeRender(() => renderer.renderDocument!(html)),
        }),
      },
    };
  }
  if (workspaceAccess.initialAdminEmail) {
    const initialize = () =>
      issueInvitation(
        collections,
        db.client,
        { ...workspaceAccess, studioOrigin: auth.studioOrigin },
        {
          email: workspaceAccess.initialAdminEmail!,
          actor: 'system',
          role: 'owner',
          bootstrap: true,
        },
      );
    // Only the transaction winner dispatches. A retry rotates the token.
    if (workspaceAccess.mail) {
      await initialize();
      const timer = setInterval(() => {
        void initialize().catch((error: unknown) =>
          serviceLog(
            'warn',
            'auth.owner-setup.retry.failure',
            errorDetails(error),
          ),
        );
      }, 65000);
      timer.unref();
      setTimeout(() => clearInterval(timer), 200000).unref();
      app.once('shutdown', () => clearInterval(timer));
    } else serviceLog('warn', 'auth.owner-setup.email-unconfigured', {});
  }
  const workspace = workspaceAuth(
    collections,
    { ...auth, portfolioOnStudioOrigin: true },
    db.client,
    workspaceAccess,
  );

  app.disable('x-powered-by');
  let windowStarted = Date.now();
  let apiMetrics = {
    completed: 0,
    disconnected: 0,
    serverErrors: 0,
    authFailures: 0,
    over250ms: 0,
    over1s: 0,
    over2s: 0,
  };
  if (isProduction()) {
    const interval = setInterval(() => {
      const { completed, disconnected } = apiMetrics;
      if (completed || disconnected)
        serviceLog('info', 'http.metrics', {
          windowSeconds: Math.round((Date.now() - windowStarted) / 1000),
          ...apiMetrics,
        });
      windowStarted = Date.now();
      apiMetrics = {
        completed: 0,
        disconnected: 0,
        serverErrors: 0,
        authFailures: 0,
        over250ms: 0,
        over1s: 0,
        over2s: 0,
      };
    }, 60_000);
    interval.unref();
    app.once('shutdown', () => clearInterval(interval));
  }
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy-Report-Only':
        "default-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; font-src 'self' data:",
    });
    const area = req.path.split('/')[2]?.toLowerCase();
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      const requestId = randomUUID();
      res.locals.requestId = requestId;
      res.set('X-Request-ID', requestId);
      const service = [
        'workspace',
        'studio',
        'enquiries',
        'photos',
        'quotation',
        'packages',
      ].includes(area)
        ? area
        : 'other';
      const started = performance.now();
      const sessionStream = req.path.endsWith('/session/changes');
      const login =
        req.method === 'POST' &&
        /^\/api\/(?:studio|workspace)\/login\/?$/i.test(req.path);
      res.once('close', () => {
        const durationMs = Math.round(performance.now() - started);
        const disconnected = !res.writableFinished;
        if (!sessionStream && isProduction()) {
          if (disconnected) apiMetrics.disconnected++;
          else {
            apiMetrics.completed++;
            if (res.statusCode >= 500) apiMetrics.serverErrors++;
            if (login && res.statusCode === 401) apiMetrics.authFailures++;
            if (durationMs > 250) apiMetrics.over250ms++;
            if (durationMs > 1_000) apiMetrics.over1s++;
            if (durationMs > 2_000) apiMetrics.over2s++;
          }
        }
        const failed =
          res.statusCode >= 500 ||
          [403, 429].includes(res.statusCode) ||
          (login && res.statusCode === 401) ||
          (service === 'quotation' && res.statusCode >= 400);
        if (
          failed ||
          logLocalRequests ||
          (!sessionStream && (disconnected || durationMs >= 2_000))
        ) {
          serviceLog(failed || disconnected ? 'warn' : 'info', 'http.request', {
            requestId,
            service,
            ...(login && { operation: 'login' }),
            ...(logLocalRequests && { method: req.method }),
            status: disconnected ? undefined : res.statusCode,
            disconnected,
            durationMs,
          });
        }
      });
    }
    next();
  });
  app.set('trust proxy', trustProxy);
  app.once('shutdown', workspace.closeSessionStreams);
  if (quotationRuntime) {
    await ensureQuotationIndexes(collections);
    const quotations = quotationService(
      collections,
      db.client,
      quotationRuntime,
    );
    const staff = staffQuotationRoutes(quotations, quotationRuntime);
    if (!isProduction())
      staff.use(
        '/operations',
        await bookingOperations(db, collections, quotations, quotationRuntime),
      );
    if (!isProduction()) {
      await addReviewIndex(db);
      staff.use(
        '/historical/review',
        reconciliation(db, collections, quotationRuntime),
      );
    }
    app.locals.staffQuotations = staff;
    app.use(publicQuotationRoutes(quotations, collections, quotationRuntime));
    quotations.kickArtifacts();
    const timer = setInterval(quotations.kickArtifacts, 30_000);
    timer.unref();
    app.once('shutdown', () => {
      clearInterval(timer);
      quotations.stopArtifacts();
    });
  }

  app.get('/livez', (_req, res) =>
    res.set('Cache-Control', 'no-store').status(200).json({ status: 'ok' }),
  );
  app.get(['/readyz', '/healthz'], async (_req, res) => {
    const ready = (await health.database()).status === 'operational';
    res.set('Cache-Control', 'no-store');
    if (!ready) res.set('Retry-After', '2');
    res
      .status(ready ? 200 : 503)
      .json({ status: ready ? 'ok' : 'unavailable' });
  });
  app.use('/api', (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const origin = req.get('Origin');
    res.vary('Origin');
    res.set('X-Content-Type-Options', 'nosniff');

    const workspace = /^\/workspace(?:\/|$)/i.test(req.path);
    const allowed =
      origin !== undefined &&
      (origin === auth.studioOrigin || (!workspace && origin === auth.origin));
    if (allowed) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Allow-Credentials', 'true');
      res.set('Access-Control-Expose-Headers', 'X-Request-ID, Retry-After');
    }
    if (req.method === 'OPTIONS') {
      if (!allowed) {
        res.status(403).end();
        return;
      }
      res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, OPTIONS');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.status(204).end();
      return;
    }
    const mutation = req.method !== 'GET' && req.method !== 'HEAD';
    if (!allowed && (mutation || (workspace && origin !== undefined))) {
      res.set('Cache-Control', 'no-store');
      res
        .status(403)
        .json({ message: 'This request must come from the studio website.' });
      return;
    }
    next();
  });
  const authJson = express.json({ limit: '4kb' });
  const enquiryJson = express.json({ limit: '8kb' });
  const memberJson = express.json({ limit: '512kb' });
  const commandJson = express.json({ limit: '128kb' });
  const packageTransferJson = express.json({ limit: '9mb' });
  app.use(
    '/api',
    (req, res, next) => {
      if (
        /^\/workspace\/packages\/transfer\/(?:export|preview|import)\/?$/.test(
          req.path,
        )
      )
        return packageTransferJson(req, res, next);
      if (req.path === '/workspace/profile') return memberJson(req, res, next);
      if (/^\/workspace\/members(?:\/[^/]+)?\/?$/i.test(req.path))
        return memberJson(req, res, next);
      if (
        /^\/workspace\/(?:assignments|editing|billing|team-payments)\/?$/i.test(
          req.path,
        )
      )
        return commandJson(req, res, next);
      if (
        req.path.startsWith('/workspace/structured-estimates/') ||
        req.path.startsWith('/workspace/quotations/') ||
        /^\/workspace\/packages(?:\/|$)/.test(req.path)
      )
        return memberJson(req, res, next);
      if (/^\/workspace\/commands\/?$/i.test(req.path))
        return commandJson(req, res, next);
      if (/^\/enquiries\/?$/i.test(req.path))
        return enquiryJson(req, res, next);
      return authJson(req, res, next);
    },
    cookieParser(),
  );
  const samplePackages = await samplePackageRoutes(
    db,
    auth.origin,
    quotationRuntime,
  );
  app.locals.staffPackages = samplePackages.staff;
  if (frontendErrorReporting) {
    let reset = 0;
    let reports = 0;
    app.post('/api/frontend-errors', (req, res) => {
      const { application, kind } = req.body ?? {};
      if (
        !['studio', 'website'].includes(application) ||
        !['render', 'runtime', 'rejection'].includes(kind) ||
        (application === 'studio' && req.get('Origin') !== auth.studioOrigin)
      ) {
        res.sendStatus(400);
        return;
      }
      const now = Date.now();
      if (now >= reset) {
        reports = 0;
        reset = now + 60_000;
      }
      if (reports < 10) {
        reports++;
        serviceLog('warn', 'frontend.error', {
          requestId: res.locals.requestId,
          application,
          kind,
        });
      }
      res.status(204).end();
    });
  }
  app.use('/api/packages', samplePackages.publicRoutes);
  app.use('/api/enquiries', websiteEnquiries(collections, auth.origin));
  app.use('/api/studio', workspace.portfolio);
  const healthPath = '/api/workspace/system-health';
  const backupPath = '/api/workspace/backups';
  app.use(
    [healthPath, backupPath],
    (_req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      next();
    },
    workspace.requireSession,
    (_req, res, next) => {
      if (res.locals.workspaceActor.role !== 'owner') {
        res.status(403).json({ message: 'Studio Owner access required.' });
        return;
      }
      next();
    },
  );
  app.use(backupPath, backups.router);
  app.get(healthPath, async (_req, res) => {
    res.json(await health.overview());
  });
  app.post(healthPath + '/verify', async (req, res) => {
    const provider = req.body?.provider;
    if (provider !== 'email' && provider !== 'cloudinary') {
      res.status(400).json({ message: 'Select email or Cloudinary.' });
      return;
    }
    const status = await health.verify(provider);
    if (status !== 200) {
      res.status(status).json({
        message:
          status === 429
            ? 'Please wait 30 seconds before verifying again.'
            : 'Verification is not configured.',
      });
      return;
    }
    res.json(await health.overview());
  });
  app.use('/api/workspace', workspace.router);
  if (quotationRuntime?.storageDirectory && environmentMode() !== 'test') {
    void health.documentStorage();
    const storageMonitor = setInterval(
      () => void health.documentStorage(),
      300_000,
    );
    storageMonitor.unref();
    app.once('shutdown', () => clearInterval(storageMonitor));
  }
  app.use(
    '/api/photos',
    photoRoutes(collections.photos, workspace.requireOwner, storage, (ok) =>
      health.observe('cloudinary', ok),
    ),
  );
  app.use('/api', (_req, res) =>
    res.status(404).json({ message: 'Endpoint not found.' }),
  );

  retireLegacyWorker(app, auth.studioOrigin);
  // Only named legacy frontend locations redirect. API and quotation routes
  // have already been handled above. Never turn unknown API errors into HTML.
  app.use((req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) || !auth.studioOrigin)
      return next();
    if (
      !/^\/(?:$|studio(?:\/|$)|portfolio(?:\/|$)|dashboard(?:\/|$)|settings(?:\/|$)|profile(?:\/|$)|estimates(?:\/|$)|clients(?:\/|$)|bookings(?:\/|$)|payments(?:\/|$)|documents(?:\/|$)|team(?:[-/]|$)|calendar(?:\/|$)|assignments(?:\/|$)|delivery(?:\/|$)|expenses(?:\/|$)|profit-loss(?:\/|$)|activity-log(?:\/|$)|enquiries(?:\/|$)|media(?:\/|$))/.test(
        req.path,
      )
    )
      return next();
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.redirect(302, new URL(req.originalUrl, auth.studioOrigin).href);
  });

  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) {
      _next(new Error('Request failed after the response began.'));
      return;
    }
    if (error instanceof SessionAlreadyReplaced) {
      res.status(409).json({
        message:
          'This browser session has changed. Check which account is signed in and try again.',
      });
      return;
    }
    if (error instanceof multer.MulterError) {
      res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        message:
          error.code === 'LIMIT_FILE_SIZE'
            ? 'Images must be 8 MB or smaller.'
            : 'Invalid photo upload.',
      });
      return;
    }
    if (error?.status === 400 || error?.status === 413) {
      res.status(error.status).json({ message: 'Invalid request.' });
      return;
    }
    const unavailable =
      [
        'MongoServerSelectionError',
        'MongoNetworkError',
        'MongoNetworkTimeoutError',
        'MongoOperationTimeoutError',
        'MongoNotConnectedError',
        'MongoWaitQueueTimeoutError',
        'WaitQueueTimeoutError',
      ].includes(error?.name) ||
      // Session read deadlines use a DOM TimeoutError from the Mongo driver.
      (error instanceof DOMException && error.name === 'TimeoutError');
    serviceLog(unavailable ? 'warn' : 'error', 'http.request.failure', {
      requestId: res.locals.requestId,
      ...errorDetails(error),
    });
    if (unavailable) res.set('Retry-After', '2');
    res.status(unavailable ? 503 : 500).json({
      message:
        'The studio service could not complete the request. Please try again.',
    });
  };
  app.use(handleError);
  return app;
}
// jenil
