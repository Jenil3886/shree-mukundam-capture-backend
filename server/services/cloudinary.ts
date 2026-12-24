import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';
import type { SavedPhoto } from '../photoContract.js';

export type UploadedAsset = Pick<
  SavedPhoto,
  'src' | 'width' | 'height' | 'variants'
>;
export interface PhotoStorage {
  verify?(): Promise<void>;
  upload(bytes: Buffer, publicId: string): Promise<UploadedAsset>;
  remove(publicId: string): Promise<void>;
}

export function cloudinaryStorage(config: {
  cloudName: string;
  key: string;
  secret: string;
}): PhotoStorage {
  cloudinary.config({
    cloud_name: config.cloudName,
    api_key: config.key,
    api_secret: config.secret,
    secure: true,
  });

  return {
    async verify() {
      const result = await cloudinary.api.ping({ timeout: 8000 });
      if (result?.status !== 'ok') throw new Error('Cloudinary ping failed.');
    },
    async upload(bytes, publicId) {
      const asset = await new Promise<UploadApiResponse>((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            public_id: publicId,
            resource_type: 'image',
            overwrite: false,
            timeout: 30000,
            disable_promise: true,
          },
          (error, result) => {
            if (error || !result)
              reject(error ?? new Error('Upload returned no image'));
            else resolve(result);
          },
        );
        stream.on('error', reject);
        stream.end(bytes);
      });
      const widths = [
        ...new Set(
          [400, 720, 1080, 1440, 1920].map((width) =>
            Math.min(width, asset.width),
          ),
        ),
      ];
      const variants = widths.map((width) => ({
        width,
        src: cloudinary.url(asset.public_id, {
          secure: true,
          version: asset.version,
          transformation: [
            { width, crop: 'limit', quality: 'auto', fetch_format: 'auto' },
          ],
        }),
      }));
      return {
        width: asset.width,
        height: asset.height,
        src:
          variants.find((variant) => variant.width >= 1080)?.src ??
          variants.at(-1)!.src,
        variants,
      };
    },
    async remove(publicId) {
      const result = await cloudinary.uploader.destroy(publicId, {
        resource_type: 'image',
        invalidate: true,
      });
      if (!['ok', 'not found'].includes(result.result))
        throw new Error('Cloudinary could not remove the image');
    },
  };
}
