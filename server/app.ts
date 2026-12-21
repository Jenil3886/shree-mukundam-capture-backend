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
  quotationRuntime = localQuotationRuntime(),
}: {
  db: Db;
  auth: WorkspaceAuthOptions;
  workspaceAccess: WorkspaceAccessOptions;
  storage?: PhotoStorage;
  trustProxy?: number;
  hostedFrontends?: HostedFrontends;
  quotationRuntime?: QuotationRuntime;
}) {
  const app = express();
  const collections = studioCollections(db);
  await ensureStudioIndexes(collections);
  const migrated = await migrateStudioUsers(db, collections);
  if (migrated) console.info('Studio accounts migrated:', migrated);
  if (process.env.NODE_ENV !== 'production')
    await seedPhotoPlacements(collections.photos);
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
    if (
      req.path.startsWith('/api/quotation') ||
      req.path.startsWith('/api/workspace/quotations/operations')
    ) {
      const requestId = randomUUID();
      res.locals.requestId = requestId;
      res.set('X-Request-ID', requestId);
      const start = performance.now();
      res.once('finish', () => {
        if (res.statusCode >= 400)
          console.warn({
            requestId,
            event: req.path.startsWith('/api/quotation')
              ? 'portal.failure'
              : 'operations.failure',
            status: res.statusCode,
            durationMs: Math.round(performance.now() - start),
          });
      });
    }
    next();
  });
  app.set('trust proxy', trustProxy);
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
    const recover = () => {
      void quotations
        .recoverPending()
        .catch(() => console.warn({ event: 'artifact.recovery.failure' }));
    };
    recover();
    const timer = setInterval(recover, 30000);
    timer.unref();
    app.once('shutdown', () => clearInterval(timer));
  }

  app.get('/livez', (_req, res) => res.status(200).json({ status: 'ok' }));
  app.get('/healthz', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await db.command({ ping: 1 }, { timeoutMS: 2_000 });
      res.status(200).json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  app.use('/api', (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const origin = req.get('Origin');
    const requestId = res.locals.requestId ?? randomUUID();
    res.locals.requestId = requestId;
    res.set('X-Request-ID', requestId);
    const area = req.path.split('/')[1]?.toLowerCase();
    const service = ['workspace', 'studio', 'enquiries', 'photos'].includes(
      area,
    )
      ? area
      : 'other';
    const started = performance.now();
    res.once('finish', () => {
      if (res.statusCode >= 500 || [403, 429].includes(res.statusCode)) {
        console.warn('API request', {
          requestId,
          service,
          status: res.statusCode,
          durationMs: Math.round(performance.now() - started),
        });
      }
    });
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
        req.path.startsWith('/workspace/quotations/')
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
    if (error.status === 400 || error.status === 413) {
      res.status(error.status).json({ message: 'Invalid request.' });
      return;
    }
    const unavailable = [
      'MongoServerSelectionError',
      'MongoNetworkError',
      'MongoNetworkTimeoutError',
      'MongoOperationTimeoutError',
      'MongoNotConnectedError',
    ].includes(error?.name);
    res.status(unavailable ? 503 : 500).json({
      message:
        'The studio service could not complete the request. Please try again.',
    });
  };
  app.use(handleError);
  return app;
}
// jenil
