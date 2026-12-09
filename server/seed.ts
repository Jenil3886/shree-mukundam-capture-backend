import { initialPhotos } from './seedData.js';
import type { StudioCollections } from './database.js';

export async function seedPhotoPlacements(photos: StudioCollections['photos']) {
  await photos.bulkWrite(
    initialPhotos.map(({ id, ...photo }) => ({
      updateOne: {
        filter: { _id: id },
        update: { $setOnInsert: photo },
        upsert: true,
      },
    })),
  );
}
