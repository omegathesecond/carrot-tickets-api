import crypto from 'crypto';
import { HttpError } from '@utils/httpError.util';
import { updatesR2 } from '@utils/updatesR2';
import { createImageRenditions, MAX_IMAGE_BYTES, withImageAdmission, type ImageCrop } from '@services/imageRenditions.service';

// Claims are fenced by token and source key: an expired worker cannot publish
// or fail a newer attempt. Admission occurs before reading the object into memory.
export async function finalizeImage(model: any, id: unknown, path: string, rawKey: string, crop?: ImageCrop): Promise<void> {
  await withImageAdmission(async () => {
    const token = crypto.randomUUID();
    const now = new Date();
    const source: Record<string, unknown> = { _id: id, [`${path}.rawKey`]: rawKey };
    for (const field of ['left', 'top', 'width', 'height'] as const) {
      source[`${path}.crop.${field}`] = crop ? crop[field] : { $exists: false };
    }
    const claimed = await model.findOneAndUpdate({ ...source, [`${path}.status`]: { $in: ['processing', 'failed', 'stalled'] }, $or: [
      { [`${path}.imageClaimExpiresAt`]: { $exists: false } },
      { [`${path}.imageClaimExpiresAt`]: { $lte: now } },
    ] }, { $set: { [`${path}.status`]: 'processing', [`${path}.imageClaimToken`]: token,
      [`${path}.imageClaimExpiresAt`]: new Date(now.getTime() + 10 * 60_000) }, $unset: { [`${path}.error`]: 1 } }, { new: true });
    if (!claimed) {
      const current = await model.findById(id);
      const media = path.split('.').reduce((value: any, key) => value?.[key], current);
      if (media?.rawKey === rawKey && media?.status === 'ready') return;
      throw new HttpError(503, 'Image processing is already in progress. Please retry.');
    }
    const fence = { ...source, [`${path}.imageClaimToken`]: token, [`${path}.status`]: 'processing' };
    try {
      const input = await updatesR2.getObjectBuffer(rawKey, MAX_IMAGE_BYTES);
      const result = await createImageRenditions(input, crop);
      const saved = await model.updateOne({ ...fence, [`${path}.imageClaimExpiresAt`]: { $gt: new Date() } }, { $set: { [`${path}.image`]: { url: result.high.url, width: result.high.width, height: result.high.height, ...result }, [`${path}.status`]: 'ready' }, $unset: { [`${path}.error`]: 1, [`${path}.imageClaimToken`]: 1, [`${path}.imageClaimExpiresAt`]: 1 } });
      if (!saved.modifiedCount) throw new HttpError(503, 'Image processing lease expired. Please retry.');
    } catch (error) {
      await model.updateOne(fence, { $set: { [`${path}.status`]: 'failed', [`${path}.error`]: 'Image processing failed. Please retry.' }, $unset: { [`${path}.imageClaimToken`]: 1, [`${path}.imageClaimExpiresAt`]: 1 } });
      throw error;
    }
  });
}
