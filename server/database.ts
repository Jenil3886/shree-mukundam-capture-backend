import { type Db } from 'mongodb';
import type { WorkspaceDocument } from './workspaceRecords.js';
import type { SavedPhoto } from './photoContract.js';

type PhotoDocument = Omit<SavedPhoto, 'id'> & { _id: string };

interface Admin {
  _id: string;
  lastSignIn: Date;
}

export interface WorkspaceAccount {
  _id: string;
  role: 'owner' | 'editor';
  memberId?: string;
  passwordHash: string;
  revision: number;
  createdAt: Date;
}

export interface WorkspaceSession {
  _id: string;
  email: string;
  accountRevision: number;
  role?: 'owner' | 'editor';
  expiresAt: Date;
}

export interface WorkspaceAccessLink {
  _id: string;
  purpose: 'setup' | 'reset';
  email: string;
  accountRevision?: number;
  accountCreatedAt?: Date;
  expiresAt: Date;
}

export function studioCollections(db: Db) {
  return {
    photos: db.collection<PhotoDocument>('photoPlacements'),
    admins: db.collection<Admin>('studioAdmins'),
    workspaceData: db.collection<WorkspaceDocument>('workspaceData'),
    workspaceAccounts: db.collection<WorkspaceAccount>('workspaceAccounts'),
    workspaceSessions: db.collection<WorkspaceSession>('workspaceSessions'),
    workspaceAccessLinks: db.collection<WorkspaceAccessLink>(
      'workspaceAccessLinks',
    ),
    workspaceAccessLocks: db.collection<{ _id: string; revision: number }>(
      'workspaceAccessLocks',
    ),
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
    ...[
      collections.links,
      collections.sessions,
      collections.workspaceSessions,
      collections.workspaceAccessLinks,
      collections.limits,
    ].map((collection) =>
      collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ),
    collections.workspaceSessions.createIndex({ email: 1 }),
    collections.workspaceAccounts.createIndex(
      { memberId: 1 },
      { unique: true, sparse: true },
    ),
    collections.photos.createIndex({ publicId: 1 }, { sparse: true }),
  ]);
}

export function publicPhoto({ _id, ...photo }: PhotoDocument): SavedPhoto {
  return { id: _id, ...photo };
}
