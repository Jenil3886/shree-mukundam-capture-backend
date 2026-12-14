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
}: {
  db: Db;
  auth: WorkspaceAuthOptions;
  workspaceAccess: WorkspaceAccessOptions;
  storage?: PhotoStorage;
  trustProxy?: number;
}) {
  const app = express();
  const collections = studioCollections(db);
  await ensureStudioIndexes(collections);
  const migrated = await migrateStudioUsers(db, collections);
  if (migrated) console.info('Studio accounts migrated:', migrated);
  await seedPhotoPlacements(collections.photos);
  const workspace = workspaceAuth(
    collections,
    auth,
    db.client,
    workspaceAccess,
  );

  app.disable('x-powered-by');
  app.set('trust proxy', trustProxy);
  app.get('/healthz', async (_req, res) => {
    try {
      await db.command({ ping: 1 });
      res.status(200).json({ status: 'ok' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });
  app.use('/api', (req, res, next) => {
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
      res
        .status(403)
        .json({ message: 'This request must come from the studio website.' });
      return;
    }
    next();
  });
  const authJson = express.json({ limit: '4kb' });
  const enquiryJson = express.json({ limit: '8kb' });
  const commandJson = express.json({ limit: '128kb' });
  app.use(
    '/api',
    (req, res, next) => {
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

  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof SessionAlreadyReplaced) {
      res
        .status(409)
        .json({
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
    console.error('Studio API request failed.');
    res.status(500).json({
      message:
        'The studio service could not complete the request. Please try again.',
    });
  };
  app.use(handleError);
  return app;
}
