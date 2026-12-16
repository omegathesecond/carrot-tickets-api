import mongoose, { ClientSession } from 'mongoose';
import { GrowthAccount, GrowthJournal } from '@models/growthWallet.model';
import { GROWTH_BUCKETS, GrowthAccountRecord, GrowthJournalRecord, GrowthPosting } from '@interfaces/growthWallet.interface';
import { assertGrowthEnabled } from './policy.service';

export async function withGrowthAccount<T>(vendorId: string, work: (account: GrowthAccountRecord, session: ClientSession) => Promise<T>): Promise<T> {
  assertGrowthEnabled();
  try { await GrowthAccount.updateOne({ vendorId }, { $setOnInsert: { vendorId } }, { upsert: true }); }
  catch (error) { if ((error as { code?: number }).code !== 11000) throw error; }
  const session = await mongoose.startSession();
  let result!: T;
  try {
    await session.withTransaction(async () => {
      // Every earning, reversal and redemption serialises through this same
      // account write. Write conflicts retry the whole transaction, not a leg.
      const account = await GrowthAccount.findOneAndUpdate({ vendorId }, { $inc: { revision: 1 } }, { new: true, session });
      if (!account) throw new Error('Growth account disappeared');
      result = await work(account, session);
    });
    return result;
  } finally { await session.endSession(); }
}
export function validateGrowthPostings(postings: GrowthPosting[]): void {
  if (postings.length < 2 || postings.some(p => !Number.isSafeInteger(p.delta)) ||
      !Number.isSafeInteger(postings.reduce((s,p) => s+p.delta,0)) || postings.reduce((s,p) => s+p.delta,0) !== 0) {
    throw new Error('Growth journal requires balanced integer point postings');
  }
}
export async function postGrowthJournal(account: GrowthAccountRecord, session: ClientSession,
  entry: Omit<GrowthJournalRecord, '_id' | 'vendorId' | 'createdAt'>): Promise<void> {
  if (!session.inTransaction()) throw new Error('Growth journal requires an active transaction');
  validateGrowthPostings(entry.postings);
  const increments: Record<string, number> = {};
  for (const bucket of GROWTH_BUCKETS) {
    const delta = entry.postings.filter(p => p.account === bucket).reduce((s,p) => s+p.delta,0);
    const next = account[bucket] + delta;
    if (!Number.isSafeInteger(next) || (bucket !== 'available' && next < 0)) throw new Error(`Invalid ${bucket} point balance`);
    increments[bucket] = delta;
    account[bucket] = next;
  }
  // available may be negative ONLY after a refund of already spent points.
  // It is exposed as debt and blocks new reservations; payouts are untouched.
  await GrowthJournal.create([{ ...entry, vendorId: account.vendorId }], { session });
  await GrowthAccount.updateOne({ _id: account._id }, { $inc: increments }, { session });
}
