import mongoose from "mongoose";
import { GrowthPolicy, GrowthControl, GrowthRedemption } from "@models/growthWallet.model";
import { BASE_GROWTH_RATES, CONTRIBUTION_POLICY_KEY, assertGrowthEnabled } from "@services/growthWallet/policy.service";
export async function migrateGrowthRates() {
  assertGrowthEnabled();
  if (process.env["NODE_ENV"] === "production") throw new Error("Historical dev rates migration cannot run on production");
  await GrowthControl.createCollection(); await GrowthControl.createIndexes();
  const session = await mongoose.startSession();
  try { await session.withTransaction(async () => {
    const policies = await GrowthPolicy.find().session(session).lean();
    if (!policies.length) throw new Error("No existing dev programme to migrate");
    for (const policy of policies) {
      if (!policy.rates) await GrowthPolicy.collection.updateOne({_id: policy._id, rates: {$exists: false}}, {$set: {rates: structuredClone(BASE_GROWTH_RATES), reason: "Explicit migration of the unchanged dev base rates"}}, {session});
    }
    await GrowthRedemption.collection.updateMany({policyKey: {$exists: false}}, {$set: {policyKey: CONTRIBUTION_POLICY_KEY}}, {session});
    if (!(await GrowthControl.exists({}).session(session))) {
      const first = [...policies].sort((a,b) => a.startsAt.getTime() - b.startsAt.getTime())[0]!;
      await GrowthControl.create([{active: true, reason: "Historical dev programme activation", effectiveAt: first.startsAt}], {session});
      if (policies.find(p => p.key === CONTRIBUTION_POLICY_KEY)?.paused) await GrowthControl.create([{active: false, reason: "Preserved existing dev pause", effectiveAt: new Date()}], {session});
    }
  }); } finally { await session.endSession(); }
  return {migrated: true, database: mongoose.connection.name};
}
