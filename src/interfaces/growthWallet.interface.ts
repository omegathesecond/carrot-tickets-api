import { Types } from 'mongoose';

export const GROWTH_BUCKETS = ['pending', 'available', 'reserved', 'redeemed'] as const;
export type GrowthBucket = typeof GROWTH_BUCKETS[number];
export type GrowthPosting = { account: GrowthBucket | 'programme'; delta: number };
export type GrowthJournalKind = 'award' | 'clear' | 'reversal' | 'reserve' | 'release' | 'fulfil';
export interface GrowthPolicyRecord {
  _id: Types.ObjectId; key: string; startsAt: Date; pointsPerTicket: number; holdSeconds: number;
}
export interface GrowthAccountRecord {
  _id: Types.ObjectId; vendorId: Types.ObjectId; revision: number;
  pending: number; available: number; reserved: number; redeemed: number;
}
export interface GrowthJournalRecord {
  _id: Types.ObjectId; vendorId: Types.ObjectId; operationKey: string; kind: GrowthJournalKind;
  points: number; postings: GrowthPosting[]; policyKey: string;
  saleId?: Types.ObjectId; saleRef?: string; eventId?: Types.ObjectId; eventName: string;
  redemptionId?: Types.ObjectId; actorId?: Types.ObjectId; note: string; createdAt: Date;
}
export interface GrowthAwardRecord {
  _id: Types.ObjectId; saleId: Types.ObjectId; vendorId: Types.ObjectId; eventId: Types.ObjectId;
  buyerId?: Types.ObjectId; saleRef: string; eventName: string; policyKey: string; pointsPerTicket: number;
  eligibleTicketIds: Types.ObjectId[]; grossPoints: number; currentPoints: number; cleared: boolean;
  earnedAt: Date; clearAt: Date; sourceUpdatedAt: Date; eventUpdatedAt: Date;
  netSpendCents: number; currency: 'SZL' | 'ZAR'; processedAt: Date;
}
export interface GrowthIssueRecord {
  _id: Types.ObjectId; saleId: Types.ObjectId; vendorId: Types.ObjectId; message: string;
  attempts: number; nextAttemptAt: Date; updatedAt: Date;
}
export interface GrowthRedemptionRecord {
  _id: Types.ObjectId; vendorId: Types.ObjectId; eventId: Types.ObjectId; eventName: string;
  requestKey: string; offerId: string; offerName: string; points: number;
  status: 'reserved' | 'cancelled' | 'fulfilled'; createdAt: Date;
  completedAt?: Date; completedBy?: Types.ObjectId; completionReference?: string;
}
