import { Schema, model, Types } from 'mongoose';

/** A grant never confers staff privileges. Access is resolved from this row on
 * every request, so revocation takes effect without waiting for token expiry. */
export interface OrganizerViewerGrant {
  ownerId: Types.ObjectId;
  buyerId: Types.ObjectId;
  status: 'invited' | 'accepted' | 'rejected' | 'revoked';
  allEvents: boolean;
  eventIds: Types.ObjectId[];
  sections: string[];
  invitedAt: Date;
  acceptedAt?: Date;
  revokedAt?: Date;
  expiresAt?: Date;
}

const schema = new Schema<OrganizerViewerGrant>({
  ownerId: { type: Schema.Types.ObjectId, ref: 'Vendor', required: true, immutable: true },
  buyerId: { type: Schema.Types.ObjectId, ref: 'Buyer', required: true, immutable: true },
  status: { type: String, enum: ['invited', 'accepted', 'rejected', 'revoked'], required: true },
  allEvents: { type: Boolean, required: true },
  eventIds: [{ type: Schema.Types.ObjectId, ref: 'Event' }],
  sections: [{ type: String, required: true }],
  invitedAt: { type: Date, required: true, immutable: true },
  acceptedAt: Date,
  revokedAt: Date,
  expiresAt: Date,
}, { timestamps: true });
schema.index({ ownerId: 1, buyerId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['invited', 'accepted'] } } });
schema.index({ buyerId: 1, status: 1 });
export const OrganizerViewerGrant = model<OrganizerViewerGrant>('OrganizerViewerGrant', schema);
