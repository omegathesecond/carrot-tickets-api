import crypto from 'crypto';
import sharp from 'sharp';
import { updatesR2 } from '@utils/updatesR2';

export const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 40_000_000;

export interface ImageCrop { left: number; top: number; width: number; height: number }
export interface ImageAsset { key: string; url: string; width: number; height: number; contentType: string; bytes: number }
export interface ImageRenditions {
  original: ImageAsset;
  crop?: ImageCrop;
  high: ImageAsset;
  display: ImageAsset;
  thumbnail: ImageAsset;
}

export function validateImageCrop(crop: unknown): crop is ImageCrop {
  if (!crop || typeof crop !== 'object') return false;
  const c = crop as ImageCrop;
  return [c.left, c.top, c.width, c.height].every(Number.isSafeInteger) && c.left >= 0 && c.top >= 0 && c.width > 0 && c.height > 0;
}

/** Crop coordinates are integer pixels in the auto-oriented original. */
export async function createImageRenditions(input: Buffer, crop?: ImageCrop): Promise<ImageRenditions> {
  if (!Buffer.isBuffer(input) || !input.length || input.length > MAX_IMAGE_BYTES) {
    throw new Error('Image must be between 1 byte and 40 MiB');
  }
  const source = sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning', animated: false });
  const metadata = await source.metadata();
  const formats: Record<string, { ext: string; contentType: string }> = {
    jpeg: { ext: 'jpg', contentType: 'image/jpeg' }, png: { ext: 'png', contentType: 'image/png' },
    webp: { ext: 'webp', contentType: 'image/webp' }, avif: { ext: 'avif', contentType: 'image/avif' },
    heif: { ext: 'heic', contentType: 'image/heic' },
  };
  const format = metadata.format && formats[metadata.format];
  if (!format || !metadata.width || !metadata.height || (metadata.pages || 1) !== 1) {
    throw new Error('Unsupported or invalid image');
  }
  const rotated = metadata.orientation && metadata.orientation >= 5 && metadata.orientation <= 8;
  const width = rotated ? metadata.height : metadata.width;
  const height = rotated ? metadata.width : metadata.height;
  if (crop && (![crop.left, crop.top, crop.width, crop.height].every(Number.isSafeInteger) ||
    crop.left < 0 || crop.top < 0 || crop.width < 1 || crop.height < 1 ||
    crop.left + crop.width > width || crop.top + crop.height > height)) {
    throw new Error('Invalid image crop');
  }
  // Decode before writing anything, including to reject truncated/corrupt data.
  const oriented = await sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning' })
    .rotate().toColourspace('srgb').png().toBuffer();
  const id = crypto.randomUUID();
  const prefix = `updates/images/${id}`;
  const originalKey = `${prefix}/original.${format.ext}`;
  const original: ImageAsset = { key: originalKey, url: updatesR2.publicUrl(originalKey), width, height,
    contentType: format.contentType, bytes: input.length };
  const make = async (name: string, bound: number): Promise<{ asset: ImageAsset; data: Buffer }> => {
    let pipeline = sharp(oriented);
    if (crop) pipeline = pipeline.extract(crop);
    const { data, info } = await pipeline.resize({ width: bound, height: bound, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 }).toBuffer({ resolveWithObject: true });
    const key = `${prefix}/${name}.webp`;
    return { data, asset: { key, url: updatesR2.publicUrl(key), width: info.width, height: info.height,
      contentType: 'image/webp', bytes: data.length } };
  };
  const high = await make('high', 2560);
  const display = await make('display', 1280);
  const thumbnail = await make('thumbnail', 320);
  await updatesR2.putImmutableBuffer(originalKey, input, format.contentType);
  for (const rendition of [high, display, thumbnail]) {
    await updatesR2.putImmutableBuffer(rendition.asset.key, rendition.data, rendition.asset.contentType);
  }
  return { original, ...(crop ? { crop } : {}), high: high.asset, display: display.asset, thumbnail: thumbnail.asset };
}
