import { Schema, model } from 'mongoose';

const schema = new Schema({
  targetType: { type: String, enum: ['buyer', 'vendor'], required: true },
  targetId: { type: Schema.Types.ObjectId, required: true },
  visitorKey: { type: String, required: true },
}, { timestamps: true });
// Lifetime uniqueness, including concurrent page loads. Vendor covers every
// operator vertical (organizer, venue, service provider, transport, etc.).
schema.index({ targetType: 1, targetId: 1, visitorKey: 1 }, { unique: true });
export const ProfileVisit = model('ProfileVisit', schema);

// A browser keeps its resolved account identity after sign-out, avoiding a
// second guest view from the same browser. No IP addresses are stored.
const visitorSchema = new Schema({
  guestKey: { type: String, required: true, unique: true },
  actorKey: { type: String, required: true },
});
export const ProfileVisitor = model('ProfileVisitor', visitorSchema);

// Each deliberate page opening has a client-generated id, so a retried request
// cannot count twice while a later visit from the same account still counts.
const openingSchema = new Schema({
  targetType: { type: String, enum: ['buyer', 'vendor'], required: true },
  targetId: { type: Schema.Types.ObjectId, required: true },
  actorType: { type: String, enum: ['buyer', 'vendor'], required: true },
  actorId: { type: Schema.Types.ObjectId, required: true },
  visitId: { type: String, required: true, unique: true },
}, { timestamps: true });
openingSchema.index({ targetType: 1, targetId: 1 });
export const ProfileOpening = model('ProfileOpening', openingSchema);
