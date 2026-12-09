import { type Db } from 'mongodb';
import type { SavedPhoto } from './photoContract.js';

type PhotoDocument = Omit<SavedPhoto, 'id'> & { _id: string };

interface Admin {
  _id: string;
  lastSignIn: Date;
}

export function studioCollections(db: Db) {
  return {
    photos: db.collection<PhotoDocument>('photoPlacements'),
    admins: db.collection<Admin>('studioAdmins'),
    links: db.collection<{ _id: string; email: string; expiresAt: Date }>(
      'studioLoginLinks',
    ),
    sessions: db.collection<{ _id: string; email: string; expiresAt: Date }>(
      'studioSessions',
    ),
    limits: db.collection<{ _id: string; count: number; expiresAt: Date }>(
      'studioLoginLimits',
    ),
  };
}

export type StudioCollections = ReturnType<typeof studioCollections>;

export async function ensureStudioIndexes(collections: StudioCollections) {
  await Promise.all([
    ...[collections.links, collections.sessions, collections.limits].map(
      (collection) =>
        collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ),
    collections.photos.createIndex({ publicId: 1 }, { sparse: true }),
  ]);
}

export function publicPhoto({ _id, ...photo }: PhotoDocument): SavedPhoto {
  return { id: _id, ...photo };
}
