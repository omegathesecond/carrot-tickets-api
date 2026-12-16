import mongoose, { ClientSession } from "mongoose";
import { GrowthAccount, GrowthJournal } from "@models/growthWallet.model";
import {
  GROWTH_BUCKETS,
  GrowthAsset,
  GrowthAccountRecord,
  GrowthJournalRecord,
  GrowthPosting,
} from "@interfaces/growthWallet.interface";
import { assertGrowthEnabled } from "./policy.service";

export type GrowthAccountKey = { vendorId: string; asset: GrowthAsset };
export function accountKey(key: GrowthAccountKey): string {
  return `${key.vendorId}:${key.asset}`;
}
export async function withGrowthAccounts<T>(
  keys: GrowthAccountKey[],
  work: (
    accounts: Map<string, GrowthAccountRecord>,
    session: ClientSession,
  ) => Promise<T>,
): Promise<T> {
  assertGrowthEnabled();
  const ordered = [
    ...new Map(keys.map((k) => [accountKey(k), k])).values(),
  ].sort((a, b) => accountKey(a).localeCompare(accountKey(b)));
  for (const key of ordered) {
    try {
      await GrowthAccount.updateOne(
        key,
        { $setOnInsert: key },
        { upsert: true },
      );
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
  }
  const session = await mongoose.startSession();
  let result!: T;
  try {
    await session.withTransaction(async () => {
      const accounts = new Map<string, GrowthAccountRecord>();
      for (const key of ordered) {
        const account = await GrowthAccount.findOneAndUpdate(
          key,
          { $inc: { revision: 1 } },
          { new: true, session },
        );
        if (!account) throw new Error("Growth account disappeared");
        accounts.set(accountKey(key), account);
      }
      result = await work(accounts, session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}
export function withGrowthAccount<T>(
  vendorId: string,
  asset: GrowthAsset,
  work: (account: GrowthAccountRecord, session: ClientSession) => Promise<T>,
): Promise<T> {
  const key = { vendorId, asset };
  return withGrowthAccounts([key], (accounts, session) =>
    work(accounts.get(accountKey(key))!, session),
  );
}
export function validateGrowthPostings(postings: GrowthPosting[]): void {
  if (
    postings.length < 2 ||
    postings.some((p) => !Number.isSafeInteger(p.delta)) ||
    !Number.isSafeInteger(postings.reduce((s, p) => s + p.delta, 0)) ||
    postings.reduce((s, p) => s + p.delta, 0) !== 0
  )
    throw new Error("Growth journal requires balanced integer postings");
}
export async function postGrowthJournal(
  account: GrowthAccountRecord,
  session: ClientSession,
  entry: Omit<GrowthJournalRecord, "_id" | "vendorId" | "asset" | "createdAt">,
): Promise<void> {
  if (!session.inTransaction())
    throw new Error("Growth journal requires an active transaction");
  if (!Number.isSafeInteger(entry.amount) || entry.amount <= 0)
    throw new Error("Journal amount must be positive integer units");
  validateGrowthPostings(entry.postings);
  const increments: Record<string, number> = {};
  for (const bucket of GROWTH_BUCKETS) {
    const delta = entry.postings
      .filter((p) => p.account === bucket)
      .reduce((s, p) => s + p.delta, 0);
    const next = account[bucket] + delta;
    if (!Number.isSafeInteger(next) || (bucket !== "available" && next < 0))
      throw new Error(`Invalid ${bucket} balance`);
    increments[bucket] = delta;
    account[bucket] = next;
  }
  await GrowthJournal.create(
    [{ ...entry, vendorId: account.vendorId, asset: account.asset }],
    { session },
  );
  await GrowthAccount.updateOne(
    { _id: account._id },
    { $inc: increments },
    { session },
  );
}
