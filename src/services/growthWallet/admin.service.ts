import {
  GrowthSettlement,
  GrowthPartnership,
} from "@models/growthContribution.model";
import { GrowthPolicy, GrowthControl, GrowthRedemption } from "@models/growthWallet.model";
import { Event } from "@models/event.model";
import { Buyer } from "@models/buyer.model";
import mongoose, { Types } from "mongoose";
import { GrowthAdminAudit } from "@models/growthAdminAudit.model";
import { HttpError } from "@utils/httpError.util";
import {
  contributionPolicy,
  setGrowthActive,
  growthPolicyAt,
  assertGrowthSpendingAllowed,
} from "./policy.service";
import { ContributionRewardsService } from "./contribution.service";
export class GrowthAdminService {
  static async dashboard() {
    await contributionPolicy();
    const [requests, settlements, partnerships] = await Promise.all([
      GrowthRedemption.find({ status: "reserved" })
        .sort({ createdAt: 1 })
        .limit(100)
        .lean(),
      GrowthSettlement.find().sort({ createdAt: -1 }).limit(50).lean(),
      GrowthPartnership.find().sort({ createdAt: -1 }).limit(100).lean(),
    ]);
    const events = await Event.find({
      status: { $in: ["published", "ongoing"] },
    })
      .select("name currency vendorId")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    return {
      policy: await growthPolicyAt(),
      policyHistory: await GrowthPolicy.find().sort({startsAt: -1, _id: -1}).limit(50).lean(),
      controls: await GrowthControl.find().sort({effectiveAt: -1, _id: -1}).limit(50).lean(),
      active: !(await contributionPolicy()).paused,
      requests,
      settlements,
      partnerships,
      events: events.map((e) => ({
        id: String(e._id),
        name: e.name,
        currency: e.currency,
        vendorId: String(e.vendorId),
      })),
    };
  }
  static async settle(
    actorId: string,
    input: {
      reference: string;
      eventId: string;
      buyerId: string;
      category: string;
      currency: "SZL" | "ZAR";
      spendCents: number;
      marginCents: number;
      purchasedAt: string;
      evidence: string;
    },
  ) {
    await assertGrowthSpendingAllowed();
    if (!(await growthPolicyAt()).rates.manualSettlementsEnabled) throw new HttpError(409, "Manual service settlements are disabled by the reward policy");
    const when = new Date(input.purchasedAt),
      policy = await contributionPolicy();
    if (when < policy.startsAt || when > new Date())
      throw new HttpError(
        400,
        "Service settlement must be within the active test policy and not in the future",
      );
    if (input.marginCents > input.spendCents)
      throw new HttpError(400, "Retained margin cannot exceed spend");
    const event = await Event.findById(input.eventId).lean();
    if (
      !event ||
      event.currency !== input.currency ||
      event.status === "cancelled"
    )
      throw new HttpError(
        400,
        "A valid event in the settlement currency is required",
      );
    if (
      !(await Buyer.exists({
        _id: input.buyerId,
        $or: [
          { emailVerifiedAt: { $ne: null } },
          { phoneVerifiedAt: { $ne: null } },
        ],
      }))
    )
      throw new HttpError(400, "A verified buyer identity is required");
    const existing = await GrowthSettlement.findOne({
      reference: input.reference,
    }).lean();
    if (existing) {
      for (const key of [
        "eventId",
        "buyerId",
        "category",
        "currency",
        "spendCents",
        "marginCents",
        "evidence",
      ] as const)
        if (String(existing[key]) !== String(input[key]))
          throw new HttpError(
            409,
            "Settlement reference already has different content",
          );
      if (existing.purchasedAt.getTime() !== when.getTime())
        throw new HttpError(409, "Settlement timestamp changed");
      return existing;
    }
    const result = await GrowthSettlement.create({
      ...input,
      purchasedAt: when,
      actorId,
      refundedCents: 0,
      status: "settled",
    });
    await ContributionRewardsService.reconcile();
    return result;
  }
  static async refund(id: string, refundedCents: number, actorId: string) {
    await contributionPolicy();
    const session = await mongoose.startSession();
    let result: Awaited<ReturnType<typeof GrowthSettlement.findById>>;
    try {
      await session.withTransaction(async () => {
        const settlement = await GrowthSettlement.findById(id).session(session);
        if (!settlement || refundedCents < settlement.refundedCents || refundedCents > settlement.spendCents)
          throw new HttpError(409, "Unknown settlement, decreasing refund, or refund exceeds original spend");
        if (refundedCents !== settlement.refundedCents) {
          const previousAmount = settlement.refundedCents;
          settlement.refundedCents = refundedCents;
          settlement.status = refundedCents === settlement.spendCents ? "refunded" : "settled";
          await settlement.save({session});
          await GrowthAdminAudit.create([{actorId: new Types.ObjectId(actorId), action: "settlement-refund", targetId: settlement._id, eventId: settlement.eventId, currency: settlement.currency, previousAmount, amount: refundedCents}], {session});
        }
        result = settlement;
      });
      if (!result!) throw new Error("Settlement refund transaction completed without a result");
    } finally { await session.endSession(); }
    await ContributionRewardsService.reconcile();
    return result!;
  }
  static async activate(actorId: string, active: boolean, reason: string) {
    return setGrowthActive(actorId, active, reason);
  }
  static async review(
    id: string,
    actorId: string,
    status: "approved" | "declined",
  ) {
    await contributionPolicy();
    const application = await GrowthPartnership.findOneAndUpdate(
      { _id: id, status: "submitted" },
      { $set: { status, reviewedBy: actorId, reviewedAt: new Date() } },
      { new: true },
    );
    if (!application)
      throw new HttpError(409, "Partnership is missing or already reviewed");
    return application;
  }
}
