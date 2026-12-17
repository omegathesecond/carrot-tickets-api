import { Types } from "mongoose";

export const GROWTH_BUCKETS = [
  "pending",
  "available",
  "reserved",
  "redeemed",
] as const;
export type GrowthBucket = (typeof GROWTH_BUCKETS)[number];
export type GrowthAsset =
  | "points"
  | "marketing:SZL"
  | "marketing:ZAR"
  | "cashless:SZL"
  | "cashless:ZAR"
  | "supplier:SZL"
  | "supplier:ZAR"
  | "ticket-fee:SZL"
  | "ticket-fee:ZAR";
export const GROWTH_ASSETS: GrowthAsset[] = [
  "points",
  "marketing:SZL",
  "marketing:ZAR",
  "cashless:SZL",
  "cashless:ZAR",
  "supplier:SZL",
  "supplier:ZAR",
  "ticket-fee:SZL",
  "ticket-fee:ZAR",
];
export type GrowthPosting = {
  account: GrowthBucket | "programme";
  delta: number;
};
export type GrowthJournalKind =
  "award" | "clear" | "reversal" | "reserve" | "release" | "fulfil";
export interface GrowthRates {
  originDays: number; referralDays: number; beforeEventDays: number; afterEventDays: number;
  poolBps: number; poolCapCents: number; acquisitionPoints: number; activationPoints: number;
  dormancyDays: number; repeatEventPoints: number;
  originatorBps: number; eventBps: number; referrerBps: number;
  preferredMultiplierBps: number; exclusiveMultiplierBps: number;
  exchangePoints: number; exchangeCreditCents: number; creditRequestCents: number;
  homepagePoints: number; pushPoints: number; cashlessPoints: number; featuredPoints: number; supplierPoints: number;
  manualSettlementsEnabled: boolean;
  levels: Array<{name: string; tickets: number; multiplierBps: number; marketingCreditCents: number; cashlessDiscountBps: number}>;
}
export interface GrowthPolicyRecord {
  _id: Types.ObjectId;
  key: string;
  startsAt: Date;
  pointsPerTicket: number;
  holdSeconds: number;
  paused: boolean;
  rates: GrowthRates;
  createdBy?: Types.ObjectId;
  reason: string;
}
export interface GrowthAccountRecord {
  _id: Types.ObjectId;
  vendorId: Types.ObjectId;
  asset: GrowthAsset;
  revision: number;
  pending: number;
  available: number;
  reserved: number;
  redeemed: number;
}
export interface GrowthJournalRecord {
  _id: Types.ObjectId;
  vendorId: Types.ObjectId;
  asset: GrowthAsset;
  operationKey: string;
  kind: GrowthJournalKind;
  amount: number;
  postings: GrowthPosting[];
  policyKey: string;
  sourceKey?: string;
  roles?: string[];
  saleId?: Types.ObjectId;
  saleRef?: string;
  eventId?: Types.ObjectId;
  eventName: string;
  redemptionId?: Types.ObjectId;
  actorId?: Types.ObjectId;
  note: string;
  createdAt: Date;
}
export interface GrowthAwardRecord {
  _id: Types.ObjectId;
  saleId: Types.ObjectId;
  vendorId: Types.ObjectId;
  eventId: Types.ObjectId;
  buyerId?: Types.ObjectId;
  saleRef: string;
  eventName: string;
  policyKey: string;
  pointsPerTicket: number;
  multiplierBps: number;
  level: string;
  eligibleTicketIds: Types.ObjectId[];
  currentTicketCount: number;
  grossPoints: number;
  currentPoints: number;
  cleared: boolean;
  earnedAt: Date;
  clearAt: Date;
  sourceUpdatedAt: Date;
  eventUpdatedAt: Date;
  netSpendCents: number;
  currency: "SZL" | "ZAR";
  processedAt: Date;
}
export interface GrowthIssueRecord {
  _id: Types.ObjectId;
  saleId: Types.ObjectId;
  vendorId: Types.ObjectId;
  affectedVendorIds: Types.ObjectId[];
  message: string;
  attempts: number;
  nextAttemptAt: Date;
  updatedAt: Date;
}
export interface GrowthRedemptionRecord {
  _id: Types.ObjectId;
  vendorId: Types.ObjectId;
  eventId: Types.ObjectId;
  eventName: string;
  requestKey: string;
  offerId: string;
  offerName: string;
  policyKey: string;
  asset: GrowthAsset;
  amount: number;
  status: "reserved" | "cancelled" | "fulfilled";
  createdAt: Date;
  deliveryId?: Types.ObjectId;
  completedAt?: Date;
  completedBy?: Types.ObjectId;
  completionReference?: string;
}
