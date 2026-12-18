import crypto from 'crypto';
import sharp from 'sharp';
import { updatesR2 } from '@utils/updatesR2';
import { HttpError } from '@utils/httpError.util';

let busy = false;
export async function withImageAdmission<T>(work: () => Promise<T>): Promise<T> {
  if (busy) throw new HttpError(503, 'Image processing is busy. Please retry.');
  busy = true;
  try { return await work(); } finally { busy = false; }
}

export const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 40_000_000;

export interface ImageStorage { publicUrl(key: string): string; putImmutableBuffer(key: string, input: Buffer, contentType: string): Promise<unknown> }

export interface ImageCrop { left: number; top: number; width: number; height: number }
export interface ImageAsset { key: string; url: string; width: number; height: number; contentType: string; bytes: number }
export interface ImageRenditions {
  original: ImageAsset;
  crop?: ImageCrop;
  high: ImageAsset;
  display: ImageAsset;
  thumbnail: ImageAsset;
  print?: ImageAsset;
}

export function validateImageCrop(crop: unknown): crop is ImageCrop {
  if (!crop || typeof crop !== 'object') return false;
  const c = crop as ImageCrop;
  return [c.left, c.top, c.width, c.height].every(Number.isSafeInteger) && c.left >= 0 && c.top >= 0 && c.width > 0 && c.height > 0;
}

/** Crop coordinates are integer pixels in the auto-oriented original. */
export async function createImageRenditions(input: Buffer, crop?: ImageCrop, storage: ImageStorage = updatesR2, folder = 'updates/images', includePrint = false): Promise<ImageRenditions> {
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
  // A bounded small output forces a full decode without retaining full-size pixels.
  await sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning' })
    .rotate().resize(1, 1, { fit: 'inside' }).raw().toBuffer();
  const id = crypto.randomUUID();
  const prefix = `${folder}/${id}`;
  // A separate random identifier prevents deriving the uncropped source from a public rendition.
  const originalKey = `${folder}/originals/${crypto.randomUUID()}.${format.ext}`;
  const original: ImageAsset = { key: originalKey, url: storage.publicUrl(originalKey), width, height,
    contentType: format.contentType, bytes: input.length };
  const make = async (name: string, bound: number): Promise<{ asset: ImageAsset; data: Buffer }> => {
    let pipeline = sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning' }).rotate().toColourspace('srgb');
    if (crop) pipeline = pipeline.extract(crop);
    const { data, info } = await pipeline.resize({ width: bound, height: bound, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: name === 'high' ? 95 : 90 }).toBuffer({ resolveWithObject: true });
    const key = `${prefix}/${name}.webp`;
    return { data, asset: { key, url: storage.publicUrl(key), width: info.width, height: info.height,
      contentType: 'image/webp', bytes: data.length } };
  };
  await storage.putImmutableBuffer(originalKey, input, format.contentType);
  const assets: ImageAsset[] = [];
  for (const [name, bound] of [['high', 4096], ['display', 1280], ['thumbnail', 320]] as const) {
    const rendition = await make(name, bound);
    await storage.putImmutableBuffer(rendition.asset.key, rendition.data, rendition.asset.contentType);
    assets.push(rendition.asset);
  }
  let print: ImageAsset | undefined;
  if (includePrint) {
    let pipeline = sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'warning' }).rotate().toColourspace('srgb');
    if (crop) pipeline = pipeline.extract(crop);
    const { data, info } = await pipeline.resize({ width: 4096, height: 4096, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
    const key = `${prefix}/print.png`;
    print = { key, url: storage.publicUrl(key), width: info.width, height: info.height, contentType: 'image/png', bytes: data.length };
    await storage.putImmutableBuffer(key, data, print.contentType);
  }
  return { original, ...(crop ? { crop } : {}), high: assets[0]!, display: assets[1]!, thumbnail: assets[2]!, ...(print ? { print } : {}) };
}
