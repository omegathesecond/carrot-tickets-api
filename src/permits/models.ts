import mongoose, { ClientSession, Schema, model, HydratedDocument, Types } from 'mongoose';
import { randomBytes } from 'crypto';
export const kinds = {
  passport: 'Passport',
  photo: 'Artist photo',
  clearance: 'Police clearance',
  invitation: 'Invitation letter',
  contract: 'Performance contract',
  supporting: 'Supporting document',
};
export type Kind = keyof typeof kinds;
export type Role = 'verifier' | 'officer';
export type Actor = {
  id: string;
  role: Role | 'artist';
  decide: boolean;
  name: string;
  categories?: string[];
  trainingArtist?: string;
};
export const Staff = model(
  'PermitStaffGrant',
  new Schema({
    buyerId: { type: String, required: true, unique: true },
    validUntil: { type: Date, required: true },
    trainingArtist: { type: String, match: /^[a-f0-9]{24}$/ },
    email: { type: String, required: true, unique: true, lowercase: true },
    phone: { type: String, unique: true, sparse: true },
    active: { type: Boolean, default: false },
    role: { type: String, enum: ['verifier', 'officer'], required: true },
    decide: { type: Boolean, default: false },
    sessionHash: { type: String, unique: true, sparse: true },
    expires: Date,
  }),
);
export type State =
  | 'Draft'
  | 'Submitted'
  | 'Verifying'
  | 'Needs documents'
  | 'Incoming'
  | 'Under review'
  | 'Approved'
  | 'Issued'
  | 'Declined'
  | 'Withdrawn';
export type Slot = {
  kind: Kind;
  status: 'Requested' | 'Received' | 'Verified';
  version: number;
  reason?: string;
};
interface CaseData {
  training: boolean;
  artist: string;
  stage: string;
  category: string;
  event: string;
  eventId?: string;
  requestId?: string;
  organization?: string;
  arrival: string;
  departure: string;
  legal: string;
  code: string;
  state: State;
  slots: Slot[];
  verifier?: string;
  officer?: string;
  submitted?: Date;
  createdAt: Date;
  expires: Date;
  decision?: string;
  reference?: string;
  revision: number;
}
const required = { type: String, required: true };
export const permitCode = {
  ...required,
  unique: true,
  default: () => 'CT-AP-' + randomBytes(5).toString('hex').toUpperCase(),
};
const schema = new Schema<CaseData>(
  {
    training: { type: Boolean, required: true },
    artist: required,
    stage: required,
    category: required,
    event: required,
    eventId: String,
    requestId: { type: String, unique: true, sparse: true },
    organization: String,
    arrival: required,
    departure: required,
    legal: required,
    code: permitCode,
    state: { ...required, default: 'Draft' },
    verifier: String,
    officer: String,
    submitted: Date,
    slots: [
      new Schema({ kind: required, status: required, version: Number, reason: String }, { _id: false }),
    ],
    decision: String,
    reference: String,
    expires: { type: Date, required: true },
  },
  { timestamps: true, versionKey: 'revision', optimisticConcurrency: true },
);
schema.index({ artist: 1, createdAt: -1 });
schema.index({ state: 1, submitted: 1 });
schema.index({ expires: 1 }, { expireAfterSeconds: 0 });
schema.index({ reference: 1 }, { unique: true, sparse: true });
export const Application = model<CaseData>('ArtistPermitApplication', schema);
export type Case = HydratedDocument<CaseData>;
const vault = new Schema({
  application: { type: Schema.Types.ObjectId, required: true },
  kind: required,
  version: { type: Number, required: true },
  bytes: { type: Buffer, select: false, required: true },
  expires: { type: Date, required: true },
});
vault.index({ application: 1, kind: 1 }, { unique: true });
vault.index({ expires: 1 }, { expireAfterSeconds: 0 });
export const Vault = model('PermitPrivateDocument', vault);
const logSchema = new Schema(
  {
    application: { type: Types.ObjectId, index: true, required: true },
    actor: required,
    role: required,
    action: required,
    kind: String,
    version: Number,
    at: { type: Date, default: Date.now, expires: 90 * 86400 },
  },
  { versionKey: false },
);
// This driver's transaction promise resolves to the commit response.
export async function transact<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  let result!: T;
  await mongoose.connection.transaction(async (session) => {
    result = await fn(session);
  });
  return result;
}
export const Log = model('PermitAccess', logSchema);
