import { Schema, model, Types } from 'mongoose';

interface GrantAudit {
  grantId: Types.ObjectId;
  ownerId: Types.ObjectId;
  actorId: string;
  actorType: string;
  action: 'invite' | 'accept' | 'reject' | 'revoke' | 'view';
  section?: string;
  occurredAt: Date;
}
const schema = new Schema<GrantAudit>({
  grantId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  ownerId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  actorId: { type: String, required: true, immutable: true },
  actorType: { type: String, required: true, immutable: true },
  action: { type: String, enum: ['invite', 'accept', 'reject', 'revoke', 'view'], required: true, immutable: true },
  section: { type: String, immutable: true },
  occurredAt: { type: Date, required: true, immutable: true },
}, { versionKey: false });
schema.index({ grantId: 1, occurredAt: 1 });
export const OrganizerViewerGrantAudit = model<GrantAudit>('OrganizerViewerGrantAudit', schema);
