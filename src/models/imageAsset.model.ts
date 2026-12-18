import { Schema, model } from 'mongoose';
import type { ImageRenditions } from '@services/imageRenditions.service';

// Internal recovery index. The original is never returned in public DTOs.
const schema = new Schema({
  publicUrl: { type: String, required: true, unique: true },
  asset: { type: Schema.Types.Mixed, required: true, select: false },
}, { timestamps: true });
export const ImageAssetRecord = model<{ publicUrl: string; asset: ImageRenditions }>('ImageAssetRecord', schema);
