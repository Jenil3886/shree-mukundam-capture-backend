export const cropPositions = [
  'top',
  'center',
  'bottom',
  'left',
  'right',
] as const;
export type CropPosition = (typeof cropPositions)[number];
export const maxPhotoBytes = 8 * 1024 * 1024;

export interface SavedPhoto {
  id: string;
  src: string;
  publicId?: string;
  width: number;
  height: number;
  alt: string;
  crop: CropPosition;
  revision: number;
  variants?: { width: number; src: string }[];
}
