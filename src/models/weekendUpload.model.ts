import { Schema, model } from 'mongoose';
import { mediaSchema } from '@models/shared/media.schema';

// Private upload ownership and finalization state; never expose this record.
const schema = new Schema({
  buyerId: { type: Schema.Types.ObjectId, required: true, index: true },
  rawUrl: { type: String, required: true, unique: true },
  media: { type: mediaSchema, required: true },
}, { timestamps: true });
export const WeekendUpload = model('WeekendUpload', schema);
