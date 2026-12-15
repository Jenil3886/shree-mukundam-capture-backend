import { createHash } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import type { StudioCollections } from './database.js';

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const window = 15 * 60_000;

export function rateLimitRetryAfter() {
  return String(Math.ceil((window - (Date.now() % window)) / 1_000));
}

export async function withinLimit(
  limits: StudioCollections['limits'],
  key: string,
  max: number,
) {
  const bucket = Math.floor(Date.now() / window);
  const id = hash(`${bucket}:${key}`);
  const update = {
    $inc: { count: 1 },
    $setOnInsert: { expiresAt: new Date((bucket + 1) * window) },
  };
  try {
    const result = await limits.findOneAndUpdate({ _id: id }, update, {
      upsert: true,
      returnDocument: 'after',
    });
    return !!result && result.count <= max;
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000)
      throw error;
    const result = await limits.findOneAndUpdate({ _id: id }, update, {
      returnDocument: 'after',
    });
    return !!result && result.count <= max;
  }
}
