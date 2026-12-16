import { Types } from "mongoose";
import { GrowthIssue } from "@models/growthWallet.model";
import {
  GrowthContribution,
  GrowthOrigin,
  GrowthTouch,
} from "@models/growthContribution.model";
export function growthIssuesFor(vendorId: string) {
  const id = new Types.ObjectId(vendorId);
  return { $or: [{ vendorId: id }, { affectedVendorIds: id }] };
}
export async function recordGrowthIssue(
  sourceId: Types.ObjectId,
  vendorId: Types.ObjectId,
  error: unknown,
  sourceKey: string,
  buyerId?: Types.ObjectId,
) {
  const affected = new Set<string>([String(vendorId)]);
  const old = await GrowthContribution.findOne({ sourceKey }).lean();
  for (const g of old?.grants ?? []) affected.add(String(g.vendorId));
  if (buyerId) {
    const origin = await GrowthOrigin.findOne({ buyerId }).lean();
    if (origin) affected.add(String(origin.vendorId));
    const touch = await GrowthTouch.findOne({ buyerId })
      .sort({ touchedAt: -1 })
      .lean();
    if (touch) affected.add(String(touch.vendorId));
  }
  const existing = await GrowthIssue.findOne({ saleId: sourceId }).lean();
  const attempts = (existing?.attempts ?? 0) + 1;
  await GrowthIssue.updateOne(
    { saleId: sourceId },
    {
      $set: {
        vendorId,
        affectedVendorIds: [...affected].map((id) => new Types.ObjectId(id)),
        message:
          error instanceof Error
            ? error.message.slice(0, 500)
            : "Reward source processing failed",
        nextAttemptAt: new Date(
          Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(attempts, 7)),
        ),
      },
      $inc: { attempts: 1 },
    },
    { upsert: true },
  );
}
