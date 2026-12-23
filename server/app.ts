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
import {
  localQuotationRuntime,
  type QuotationRuntime,
} from './quotationArtifacts.js';
import {
  publicQuotationRoutes,
  staffQuotationRoutes,
} from './quotationRoutes.js';
import { randomUUID } from 'node:crypto';
import { errorDetails, serviceLog } from './serviceLog.js';
import {
  mountHostedFrontends,
  type HostedFrontends,
} from './hostedFrontends.js';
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
  hostedFrontends,
  clientEnquiryPilot,
  clientEnquiryCandidate = false,
  clientEnquiryEpoch,
  quotationRuntime = localQuotationRuntime(),
}: {
  db: Db;
  auth: WorkspaceAuthOptions;
  workspaceAccess: WorkspaceAccessOptions;
  storage?: PhotoStorage;
  trustProxy?: number;
  hostedFrontends?: HostedFrontends;
  clientEnquiryCandidate?: boolean;
  clientEnquiryEpoch?: number;
  clientEnquiryPilot?: ReturnType<typeof createClientEnquiryPilot>;
  quotationRuntime?: QuotationRuntime;
}) {
  const app = express();
  const logLocalRequests =
    process.env.NODE_ENV === 'development' &&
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
  if (migrated) console.info('Studio accounts migrated:', migrated);
  if (process.env.NODE_ENV !== 'production')
    await seedPhotoPlacements(collections.photos);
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
        void initialize().catch(() => console.warn('Owner setup retry failed'));
      }, 65000);
      timer.unref();
      setTimeout(() => clearInterval(timer), 200000).unref();
      app.once('shutdown', () => clearInterval(timer));
    } else console.warn('Owner invitation requires SMTP configuration.');
  }
  const workspace = workspaceAuth(
    collections,
    { ...auth, portfolioOnStudioOrigin: Boolean(hostedFrontends) },
    db.client,
    workspaceAccess,
  );

  app.disable('x-powered-by');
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
      res.once('close', () => {
        const durationMs = Math.round(performance.now() - started);
        const disconnected = !res.writableFinished;
        const failed =
          res.statusCode >= 500 ||
          [403, 429].includes(res.statusCode) ||
          (service === 'quotation' && res.statusCode >= 400);
        if (
          failed ||
          logLocalRequests ||
          (!sessionStream && (disconnected || durationMs >= 2_000))
        ) {
          serviceLog(failed || disconnected ? 'warn' : 'info', 'http.request', {
            requestId,
            service,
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
    if (process.env.NODE_ENV !== 'production')
      staff.use(
        '/operations',
        await bookingOperations(db, collections, quotations, quotationRuntime),
      );
    if (process.env.NODE_ENV !== 'production') {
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

  let probe: Promise<boolean> | undefined;
  let wasReady = true;
  app.get('/livez', (_req, res) =>
    res.set('Cache-Control', 'no-store').status(200).json({ status: 'ok' }),
  );
  app.get(['/readyz', '/healthz'], async (_req, res) => {
    probe ??= db
      .command(
        { ping: 1 },
        { timeoutMS: 2_000, signal: AbortSignal.timeout(2_000) },
      )
      .then(() => {
        if (!wasReady) serviceLog('info', 'mongo.readiness.restored', {});
        wasReady = true;
        return true;
      })
      .catch((error: unknown) => {
        if (wasReady)
          serviceLog('warn', 'mongo.readiness.lost', errorDetails(error));
        wasReady = false;
        return false;
      })
      .finally(() => {
        probe = undefined;
      });
    const ready = await probe;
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
  app.use(
    '/api',
    (req, res, next) => {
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
  app.use('/api/packages', samplePackages.publicRoutes);
  app.use('/api/enquiries', websiteEnquiries(collections, auth.origin));
  app.use('/api/studio', workspace.portfolio);
  app.use('/api/workspace', workspace.router);
  app.use(
    '/api/photos',
    photoRoutes(collections.photos, workspace.requireOwner, storage),
  );
  app.use('/api', (_req, res) =>
    res.status(404).json({ message: 'Endpoint not found.' }),
  );

  if (hostedFrontends) mountHostedFrontends(app, hostedFrontends);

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
