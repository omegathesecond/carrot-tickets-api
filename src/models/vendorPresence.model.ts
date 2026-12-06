import { Schema, model, Document, Types } from 'mongoose';

export interface IVendorPresence extends Document {
  vendorId: Types.ObjectId;
  socketId: string;
  instanceId: string;
  lastSeenAt: Date;
}

const vendorPresenceSchema = new Schema<IVendorPresence>({
  vendorId: { type: Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
  socketId: { type: String, required: true, unique: true },
  instanceId: { type: String, required: true, index: true },
  lastSeenAt: { type: Date, required: true, index: { expires: 300 } },
}, { timestamps: true });

export const VendorPresence = model<IVendorPresence>('VendorPresence', vendorPresenceSchema);
