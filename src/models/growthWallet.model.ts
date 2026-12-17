import { Schema, model } from "mongoose";
import {
  GrowthAccountRecord,
  GrowthAwardRecord,
  GrowthIssueRecord,
  GrowthJournalRecord,
  GrowthPolicyRecord,
  GrowthRedemptionRecord,
  GROWTH_ASSETS,
} from "@interfaces/growthWallet.interface";

const options = { autoCreate: false, autoIndex: false };
const integer = {
  type: Number,
  required: true,
  validate: {
    validator: Number.isSafeInteger,
    message: "Points and minor units must be safe integers",
  },
};
const nonnegative = { ...integer, min: 0 };
const ref = { type: Schema.Types.ObjectId, required: true };
const policy = new Schema<GrowthPolicyRecord>(
  {
    key: { type: String, required: true, immutable: true, unique: true },
    startsAt: { type: Date, required: true, immutable: true },
    pointsPerTicket: { ...nonnegative, immutable: true },
    holdSeconds: { ...nonnegative, immutable: true },
    paused: { type: Boolean, required: true, default: false },
    rates: { type: Schema.Types.Mixed, required: true, immutable: true },
    createdBy: { type: Schema.Types.ObjectId, immutable: true },
    reason: { type: String, required: true, immutable: true },
  },
  options,
);
const account = new Schema<GrowthAccountRecord>(
  {
    vendorId: { ...ref, immutable: true },
    asset: {
      type: String,
      enum: GROWTH_ASSETS,
      required: true,
      immutable: true,
    },
    revision: { ...nonnegative, default: 0 },
    pending: { ...nonnegative, default: 0 },
    available: { ...integer, default: 0 },
    reserved: { ...nonnegative, default: 0 },
    redeemed: { ...nonnegative, default: 0 },
  },
  options,
);
account.index({ vendorId: 1, asset: 1 }, { unique: true });
const journal = new Schema<GrowthJournalRecord>(
  {
    vendorId: ref,
    asset: { type: String, enum: GROWTH_ASSETS, required: true },
    operationKey: { type: String, required: true },
    kind: {
      type: String,
      enum: ["award", "clear", "reversal", "reserve", "release", "fulfil"],
      required: true,
    },
    amount: nonnegative,
    sourceKey: String,
    roles: [String],
    postings: {
      type: [
        new Schema(
          {
            account: {
              type: String,
              enum: [
                "programme",
                "pending",
                "available",
                "reserved",
                "redeemed",
              ],
              required: true,
            },
            delta: integer,
          },
          { _id: false },
        ),
      ],
      required: true,
    },
    policyKey: { type: String, required: true },
    saleId: Schema.Types.ObjectId,
    saleRef: String,
    eventId: Schema.Types.ObjectId,
    eventName: { type: String, required: true },
    redemptionId: Schema.Types.ObjectId,
    actorId: Schema.Types.ObjectId,
    note: { type: String, required: true },
  },
  { ...options, timestamps: { createdAt: true, updatedAt: false } },
);
journal.index({ vendorId: 1, asset: 1, operationKey: 1 }, { unique: true });
journal.index({ vendorId: 1, createdAt: -1, _id: -1 });
// Financial journals have one writer and no edit/delete path.
for (const operation of [
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "findOneAndDelete",
] as const) {
  journal.pre(operation, function () {
    throw new Error("Growth journal entries are append-only");
  });
}
journal.pre("save", function () {
  if (!this.isNew) throw new Error("Growth journal entries are append-only");
});
const award = new Schema<GrowthAwardRecord>(
  {
    saleId: { ...ref, unique: true, immutable: true },
    vendorId: { ...ref, immutable: true },
    eventId: { ...ref, immutable: true },
    buyerId: { type: Schema.Types.ObjectId, immutable: true },
    saleRef: { type: String, required: true, immutable: true },
    eventName: { type: String, required: true },
    policyKey: { type: String, required: true, immutable: true },
    pointsPerTicket: { ...nonnegative, immutable: true },
    eligibleTicketIds: {
      type: [Schema.Types.ObjectId],
      required: true,
      immutable: true,
    },
    multiplierBps: { ...nonnegative, immutable: true },
    level: { type: String, required: true, immutable: true },
    currentTicketCount: nonnegative,
    grossPoints: { ...nonnegative, immutable: true },
    currentPoints: nonnegative,
    cleared: { type: Boolean, required: true },
    earnedAt: { type: Date, required: true, immutable: true },
    clearAt: { type: Date, required: true, immutable: true },
    sourceUpdatedAt: { type: Date, required: true },
    eventUpdatedAt: { type: Date, required: true },
    netSpendCents: nonnegative,
    currency: {
      type: String,
      enum: ["SZL", "ZAR"],
      required: true,
      immutable: true,
    },
    processedAt: { type: Date, required: true },
  },
  options,
);
award.index({ vendorId: 1, earnedAt: -1 });
const issue = new Schema<GrowthIssueRecord>(
  {
    saleId: { ...ref, unique: true },
    vendorId: ref,
    affectedVendorIds: [Schema.Types.ObjectId],
    message: { type: String, required: true },
    attempts: { ...nonnegative, default: 0 },
    nextAttemptAt: { type: Date, required: true },
  },
  { ...options, timestamps: true },
);
issue.index({ vendorId: 1 });
const redemption = new Schema<GrowthRedemptionRecord>(
  {
    vendorId: ref,
    eventId: ref,
    eventName: { type: String, required: true },
    requestKey: { type: String, required: true },
    offerId: { type: String, required: true },
    offerName: { type: String, required: true },
    policyKey: {type: String, required: true, immutable: true},
    asset: { type: String, enum: GROWTH_ASSETS, required: true },
    amount: nonnegative,
    deliveryId: Schema.Types.ObjectId,
    status: {
      type: String,
      enum: ["reserved", "cancelled", "fulfilled"],
      required: true,
    },
    completedAt: Date,
    completedBy: Schema.Types.ObjectId,
    completionReference: String,
  },
  { ...options, timestamps: true },
);
redemption.index({ vendorId: 1, requestKey: 1 }, { unique: true });
redemption.index({ vendorId: 1, createdAt: -1 });
export const GrowthPolicy = model<GrowthPolicyRecord>("GrowthPolicy", policy);
export const GrowthAccount = model<GrowthAccountRecord>(
  "GrowthAccount",
  account,
);
export const GrowthJournal = model<GrowthJournalRecord>(
  "GrowthJournal",
  journal,
);
export const GrowthAward = model<GrowthAwardRecord>("GrowthAward", award);
export const GrowthIssue = model<GrowthIssueRecord>("GrowthIssue", issue);
export const GrowthRedemption = model<GrowthRedemptionRecord>(
  "GrowthRedemption",
  redemption,
);

const control = new Schema({
  active: {type: Boolean, required: true, immutable: true},
  actorId: {type: Schema.Types.ObjectId, immutable: true},
  reason: {type: String, required: true, immutable: true},
  effectiveAt: {type: Date, required: true, immutable: true},
}, options);
control.index({effectiveAt: -1, _id: -1});
control.pre("save", function () { if (!this.isNew) throw new Error("Programme controls are append-only"); });
export const GrowthControl = model("GrowthControl", control);
