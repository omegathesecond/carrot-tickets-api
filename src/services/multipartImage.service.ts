import { ImageAssetRecord } from '@models/imageAsset.model';
import { R2Service } from '@utils/r2.service';
import { createImageRenditions, validateImageCrop, withImageAdmission, type ImageCrop } from '@services/imageRenditions.service';
import { HttpError } from '@utils/httpError.util';

export function multipartCrops(body: any, field: string, count: number): (ImageCrop | undefined)[] {
  const value = body?.[`${field}Crops`];
  if (value === undefined) return Array(count).fill(undefined);
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw new HttpError(400, 'Invalid image crop metadata'); }
  if (!Array.isArray(parsed) || parsed.length !== count || parsed.some(c => c !== null && !validateImageCrop(c))) {
    throw new HttpError(400, 'Invalid image crop metadata');
  }
  return parsed.map(c => c ?? undefined);
}

export async function uploadMultipartImage(file: Express.Multer.File, folder: string, crop?: ImageCrop, includePrint = false) {
  return withImageAdmission(async () => {
    const asset = await createImageRenditions(file.buffer, crop, R2Service, folder, includePrint);
    await ImageAssetRecord.create({ publicUrl: (asset.print || asset.high).url, asset });
    return asset;
  });
}
