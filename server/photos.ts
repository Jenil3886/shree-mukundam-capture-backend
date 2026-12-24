import { randomUUID } from 'node:crypto';
import { Router, type RequestHandler } from 'express';
import multer from 'multer';
import { MongoServerError } from 'mongodb';
import sharp from 'sharp';
import {
  cropPositions,
  maxPhotoBytes,
  type CropPosition,
} from './photoContract.js';
import { initialPhotos } from './seedData.js';
import { publicPhoto, type StudioCollections } from './database.js';
import { errorDetails, serviceLog } from './serviceLog.js';
import type { PhotoStorage } from './services/cloudinary.js';

const placementIds = new Set(initialPhotos.map((photo) => photo.id));

const acceptedFormats = ['jpeg', 'png', 'webp'];
const multipart = multer({
  limits: {
    fileSize: maxPhotoBytes,
    files: 1,
    fields: 3,
    fieldSize: 2048,
    parts: 5,
  },
}).single('photo');

async function validatedImage(buffer: Buffer) {
  const decoder = sharp(buffer, {
    limitInputPixels: 40_000_000,
    failOn: 'warning',
  });
  const { format, pages } = await decoder.metadata();
  if (!format || !acceptedFormats.includes(format) || (pages ?? 1) > 1) {
    throw new Error('Unsupported image format');
  }
  return decoder
    .rotate()
    .resize({
      width: 3840,
      height: 3840,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 94 })
    .toBuffer();
}

export function photoRoutes(
  photos: StudioCollections['photos'],
  requireOwner: RequestHandler,
  storage?: PhotoStorage,
  observe?: (ok: boolean) => void,
) {
  const router = Router();

  async function removeIfUnused(publicId: string, requestId?: string) {
    if (!storage) return;
    try {
      if (!(await photos.findOne({ publicId }, { projection: { _id: 1 } })))
        await storage.remove(publicId);
    } catch (error) {
      serviceLog('warn', 'photos.cleanup.failure', {
        requestId,
        ...errorDetails(error),
      });
    }
  }

  router.get('/', async (_req, res) => {
    const documents = await photos.find().toArray();
    res
      .set('Cache-Control', 'no-cache')
      .json(
        documents
          .filter((photo) => placementIds.has(photo._id))
          .map(publicPhoto),
      );
  });

  router.use((req, res, next) => {
    if (req.method === 'PUT') res.set('Cache-Control', 'no-store');
    next();
  });

  let uploading = false;
  const reserveUpload: RequestHandler = (_req, res, next) => {
    if (uploading) {
      res.set('Retry-After', '2').status(503).json({
        message:
          'Another photo is being processed. Try this upload again shortly.',
      });
      return;
    }
    uploading = true;
    // The request can disconnect while Sharp or Cloudinary still owns memory.
    next();
  };
  const upload: RequestHandler = async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !placementIds.has(id)) {
      res.status(404).json({ message: 'Photo placement not found.' });
      return;
    }
    if (!storage) {
      res.status(503).json({ message: 'Photo storage is not configured.' });
      return;
    }

    const { alt, crop, revision: revisionInput } = req.body ?? {};
    if (
      !req.file ||
      typeof alt !== 'string' ||
      alt.length > 500 ||
      !cropPositions.includes(crop as CropPosition) ||
      typeof revisionInput !== 'string' ||
      !/^(0|[1-9]\d*)$/.test(revisionInput) ||
      !Number.isSafeInteger(Number(revisionInput))
    ) {
      res.status(400).json({
        message:
          'Provide an image, valid crop and up to 500 characters of alt text.',
      });
      return;
    }
    const revision = Number(revisionInput);
    const previous = await photos.findOne({ _id: id });
    if (!previous) {
      res.status(404).json({ message: 'Photo placement not found.' });
      return;
    }
    const conflict = {
      message:
        'This photo was changed by another editor. Refresh the page before trying again.',
    };
    if (previous.revision !== revision) {
      res.status(409).json(conflict);
      return;
    }

    let bytes: Buffer;
    try {
      bytes = await validatedImage(req.file.buffer);
    } catch {
      res.status(400).json({
        message:
          'Choose a valid JPEG, PNG, or WebP image (up to 8 MB and 40 megapixels).',
      });
      return;
    }

    const publicId = `shree-mukundam/${randomUUID()}`;
    let asset;
    try {
      asset = await storage.upload(bytes, publicId);
      observe?.(true);
    } catch (error) {
      observe?.(false);
      // A timed-out upload may still complete. Keep its unique ID for reconciliation.
      serviceLog('warn', 'photos.upload.failure', {
        requestId: res.locals.requestId,
        ...errorDetails(error),
      });
      res.status(502).json({
        message:
          'The photo could not be uploaded. Your current photo is unchanged.',
      });
      return;
    }

    let saved;
    try {
      // Each public ID is written once. Only the request that owns this revision can replace it.
      saved = await photos.findOneAndUpdate(
        { _id: id, revision },
        {
          $set: { ...asset, publicId, alt: alt.trim(), crop },
          $inc: { revision: 1 },
        },
        { returnDocument: 'after' },
      );
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 121) {
        await removeIfUnused(publicId, res.locals.requestId);
        res.status(503).json({
          message:
            'The photo update was rejected. Your current photo is unchanged.',
        });
        return;
      }

      // A database timeout may have followed a successful write. Never delete an asset with an uncertain outcome.
      saved = await photos.findOne({ _id: id, publicId }).catch(() => null);
      if (!saved) {
        serviceLog('warn', 'photos.save.unconfirmed', {
          requestId: res.locals.requestId,
          ...errorDetails(error),
        });
        res.status(503).json({
          message:
            'The save could not be confirmed. Reload the page before trying again.',
        });
        return;
      }
    }
    if (!saved) {
      await removeIfUnused(publicId, res.locals.requestId);
      res.status(409).json(conflict);
      return;
    }

    res.json(publicPhoto(saved));
    if (previous.publicId)
      void removeIfUnused(previous.publicId, res.locals.requestId);
  };

  router.put('/:id', requireOwner, reserveUpload, (req, res, next) => {
    multipart(req, res, (error: unknown) => {
      if (error) {
        uploading = false;
        next(error);
        return;
      }
      void Promise.resolve(upload(req, res, next))
        .finally(() => {
          uploading = false;
        })
        .catch(next);
    });
  });

  return router;
}
