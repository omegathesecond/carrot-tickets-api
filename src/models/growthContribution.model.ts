import { Schema, model, Types } from "mongoose";
import { GrowthAsset, GROWTH_ASSETS } from "@interfaces/growthWallet.interface";
const options = { autoCreate: false, autoIndex: false, timestamps: true };
const oid = { type: Schema.Types.ObjectId, required: true };
const int = {
  type: Number,
  required: true,
  min: 0,
  validate: Number.isSafeInteger,
};
export interface GrowthLinkRecord {
  _id: Types.ObjectId;
  vendorId: Types.ObjectId;
  eventId: Types.ObjectId;
  code: string;
  name: string;
  active: boolean;
  createdAt: Date;
}
const link = new Schema<GrowthLinkRecord>(
  {
    vendorId: oid,
    eventId: oid,
    code: { type: String, required: true, unique: true, immutable: true },
    name: { type: String, required: true, maxlength: 80 },
    active: { type: Boolean, required: true, default: true },
  },
  options,
);
link.index({ vendorId: 1, createdAt: -1 });
export interface GrowthTouchRecord {
  _id: Types.ObjectId;
  buyerId: Types.ObjectId;
  vendorId: Types.ObjectId;
  eventId: Types.ObjectId;
  linkId: Types.ObjectId;
  touchedAt: Date;
}
const touch = new Schema<GrowthTouchRecord>(
  {
    buyerId: oid,
    vendorId: oid,
    eventId: oid,
    linkId: oid,
    touchedAt: { type: Date, required: true, immutable: true },
  },
  options,
);
touch.index({ buyerId: 1, eventId: 1, touchedAt: -1 });
export interface GrowthOriginRecord {
  _id: Types.ObjectId;
  buyerId: Types.ObjectId;
  vendorId: Types.ObjectId;
  linkId: Types.ObjectId;
  introducedAt: Date;
  expiresAt: Date;
}
const origin = new Schema<GrowthOriginRecord>(
  {
    buyerId: { ...oid, unique: true, immutable: true },
    vendorId: { ...oid, immutable: true },
    linkId: { ...oid, immutable: true },
    introducedAt: { type: Date, required: true, immutable: true },
    expiresAt: { type: Date, required: true, immutable: true },
  },
  options,
);
origin.index({ vendorId: 1 });
export interface GrowthContributionRecord {
  _id: Types.ObjectId;
  sourceKey: string;
  triggerKey: string;
  category: string;
  buyerId?: Types.ObjectId;
  eventId: Types.ObjectId;
  eventName: string;
  policyKey: string;
  earnedAt: Date;
  clearAt: Date;
  currency: "SZL" | "ZAR";
  grossSpendCents: number;
  netSpendCents: number;
  grossPoolCents: number;
  netPoolCents: number;
  roles: Array<{ role: string; vendorId: Types.ObjectId; bps: number }>;
  grants: Array<{
    vendorId: Types.ObjectId;
    asset: GrowthAsset;
    roles: string[];
    gross: number;
    current: number;
    cleared: boolean;
  }>;
  sourceUpdatedAt: Date;
  processedAt: Date;
  cancelled: boolean;
}
const grant = new Schema(
  {
    vendorId: oid,
    asset: { type: String, enum: GROWTH_ASSETS, required: true },
    roles: [String],
    gross: int,
    current: int,
    cleared: { type: Boolean, required: true },
  },
  { _id: false },
);
const contribution = new Schema<GrowthContributionRecord>(
  {
    sourceKey: { type: String, required: true, unique: true, immutable: true },
    triggerKey: { type: String, required: true, immutable: true },
    category: { type: String, required: true },
    buyerId: Schema.Types.ObjectId,
    eventId: oid,
    eventName: { type: String, required: true },
    policyKey: { type: String, required: true, immutable: true },
    earnedAt: { type: Date, required: true, immutable: true },
    clearAt: { type: Date, required: true, immutable: true },
    currency: {
      type: String,
      enum: ["SZL", "ZAR"],
      required: true,
      immutable: true,
    },
    grossSpendCents: int,
    netSpendCents: int,
    grossPoolCents: int,
    netPoolCents: int,
    roles: [
      {
        _id: false,
        role: { type: String, required: true },
        vendorId: oid,
        bps: int,
      },
    ],
    grants: [grant],
    sourceUpdatedAt: { type: Date, required: true },
    processedAt: { type: Date, required: true },
    cancelled: { type: Boolean, required: true },
  },
  options,
);
contribution.index({ "grants.vendorId": 1, earnedAt: -1 });
export interface GrowthSettlementRecord {
  _id: Types.ObjectId;
  reference: string;
  eventId: Types.ObjectId;
  buyerId: Types.ObjectId;
  category: string;
  currency: "SZL" | "ZAR";
  spendCents: number;
  marginCents: number;
  refundedCents: number;
  purchasedAt: Date;
  status: "settled" | "refunded";
  evidence: string;
  actorId: Types.ObjectId;
  updatedAt: Date;
  createdAt: Date;
}
const settlement = new Schema<GrowthSettlementRecord>(
  {
    reference: {
      type: String,
      required: true,
      unique: true,
      immutable: true,
      maxlength: 100,
    },
    eventId: oid,
    buyerId: oid,
    category: {
      type: String,
      enum: [
        "accommodation",
        "transport",
        "experience",
        "restaurant",
        "supplier",
      ],
      required: true,
    },
    currency: {
      type: String,
      enum: ["SZL", "ZAR"],
      required: true,
      immutable: true,
    },
    spendCents: int,
    marginCents: int,
    refundedCents: int,
    purchasedAt: { type: Date, required: true, immutable: true },
    status: { type: String, enum: ["settled", "refunded"], required: true },
    evidence: { type: String, required: true, maxlength: 500, immutable: true },
    actorId: { ...oid, immutable: true },
  },
  options,
);
export interface GrowthDeliveryRecord {
  _id: Types.ObjectId;
  redemptionId: Types.ObjectId;
  vendorId: Types.ObjectId;
  eventId: Types.ObjectId;
  asset: GrowthAsset;
  amount: number;
  kind: string;
  reference: string;
  createdAt: Date;
}
const delivery = new Schema<GrowthDeliveryRecord>(
  {
    redemptionId: { ...oid, unique: true },
    vendorId: oid,
    eventId: oid,
    asset: { type: String, enum: GROWTH_ASSETS, required: true },
    amount: int,
    kind: { type: String, required: true },
    reference: { type: String, required: true },
  },
  options,
);
export interface GrowthPartnershipRecord {
  _id: Types.ObjectId;
  vendorId: Types.ObjectId;
  kind: "preferred" | "exclusive";
  status: "submitted" | "approved" | "declined";
  note: string;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  createdAt: Date;
}
const partnership = new Schema<GrowthPartnershipRecord>(
  {
    vendorId: oid,
    kind: { type: String, enum: ["preferred", "exclusive"], required: true },
    status: {
      type: String,
      enum: ["submitted", "approved", "declined"],
      required: true,
    },
    note: { type: String, required: true, maxlength: 500 },
    reviewedBy: Schema.Types.ObjectId,
    reviewedAt: Date,
  },
  options,
);
partnership.index({ vendorId: 1, kind: 1 }, { unique: true });
export const GrowthLink = model<GrowthLinkRecord>("GrowthLink", link);
export const GrowthTouch = model<GrowthTouchRecord>("GrowthTouch", touch);
export const GrowthOrigin = model<GrowthOriginRecord>("GrowthOrigin", origin);
export const GrowthContribution = model<GrowthContributionRecord>(
  "GrowthContribution",
  contribution,
);
export const GrowthSettlement = model<GrowthSettlementRecord>(
  "GrowthSettlement",
  settlement,
);
export const GrowthDelivery = model<GrowthDeliveryRecord>(
  "GrowthDelivery",
  delivery,
);
export const GrowthPartnership = model<GrowthPartnershipRecord>(
  "GrowthPartnership",
  partnership,
);
