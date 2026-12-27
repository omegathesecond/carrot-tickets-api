import { Schema } from 'mongoose';

/**
 * Shared media sub-schema: raw upload -> processing -> ready/failed, with an
 * image or video rendition attached once ready. Originally defined inline in
 * update.model.ts; extracted so Story (ephemeral 24h media) can reuse the
 * exact same shape/behavior instead of re-declaring it (DRY — see
 * story.model.ts). Safe to embed this same Schema instance as a single
 * nested field on multiple parent schemas.
 */
const videoSchema = new Schema({
  url: { type: String, required: true },
  url480: { type: String },
  poster: { type: String, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  durationSec: { type: Number, required: true },
}, { _id: false });

const cropSchema = new Schema({ left: { type: Number, required: true }, top: { type: Number, required: true }, width: { type: Number, required: true }, height: { type: Number, required: true } }, { _id: false });
const assetSchema = new Schema({ key: String, url: String, width: Number, height: Number, contentType: String, bytes: Number }, { _id: false });
const imageSchema = new Schema({
  url: { type: String, required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  original: assetSchema, high: assetSchema, display: assetSchema, thumbnail: assetSchema,
}, { _id: false });

export const mediaSchema = new Schema({
  rawKey: { type: String, required: true },
  crop: cropSchema,
  status: { type: String, enum: ['processing', 'stalled', 'ready', 'failed'], required: true, default: 'processing', index: true },
  video: { type: videoSchema },
  image: { type: imageSchema },
  error: { type: String, maxlength: 500 },
  processingStep: { type: Number, min: 0, max: 7 },
  processingStartedAt: { type: Date },
  imageClaimToken: { type: String },
  imageClaimExpiresAt: { type: Date },
  transcodeClaimedAt: { type: Date },
  transcodeOwner: { type: String },
  transcodeClaims: { type: Number },
  transcodeHeartbeatAt: { type: Date },
  transcodeProgressAt: { type: Date },
}, { _id: false });
