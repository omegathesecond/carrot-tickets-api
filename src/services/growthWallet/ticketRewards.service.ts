import { Types } from "mongoose";
import { GrowthContribution } from "@models/growthContribution.model";
import { GrowthAward, GrowthIssue } from "@models/growthWallet.model";
import { TicketSale } from "@models/ticketSale.model";
import { Ticket } from "@models/ticket.model";
import { Event } from "@models/event.model";
import {
  PaymentStatus,
  SalesChannel,
  TicketStatus,
} from "@interfaces/ticket.interface";
import { EventStatus } from "@interfaces/event.interface";
import { toCents } from "@utils/serviceFee.util";
import { ticketPolicy, growthRewardsEnabled, growthPolicyAt, growthEarningActiveAt, assertGrowthTransactionActive } from "./policy.service";
import { growthLevel } from "./levels.service";
import { contributionPolicy } from "./policy.service";
import { ContributionRewardsService } from "./contribution.service";
import { recordGrowthIssue } from "./issues.service";
import { withGrowthAccount, postGrowthJournal } from "./journal.service";

/** The committed sale is the durable work source. A failed callback or process
 * cannot lose an award: a source stays eligible until its revision is recorded
 * in the SAME transaction as the journal and balance. No payment rail changes. */
export class TicketRewardsService {
  static async candidates(
    vendorId?: string,
    limit = 100,
  ): Promise<Array<{ _id: Types.ObjectId; vendorId: Types.ObjectId }>> {
    const policy = await ticketPolicy();
    const now = new Date();
    const v2 = await contributionPolicy();
    return TicketSale.aggregate([
      {
        $match: {
          createdAt: { $gte: policy.startsAt },
          paymentStatus: {
            $in: [PaymentStatus.COMPLETED, PaymentStatus.REFUNDED],
          },
          ...(vendorId ? { vendorId: new Types.ObjectId(vendorId) } : {}),
        },
      },
      { $sort: { updatedAt: 1, _id: 1 } },
      {
        $lookup: {
          from: GrowthAward.collection.name,
          localField: "_id",
          foreignField: "saleId",
          as: "awards",
        },
      },
      { $set: { award: { $arrayElemAt: ["$awards", 0] } } },
      {
        $lookup: {
          from: Event.collection.name,
          localField: "eventId",
          foreignField: "_id",
          as: "events",
        },
      },
      { $set: { sourceEvent: { $arrayElemAt: ["$events", 0] } } },
      {
        $lookup: {
          from: GrowthIssue.collection.name,
          localField: "_id",
          foreignField: "saleId",
          as: "issues",
        },
      },
      {
        $lookup: {
          from: GrowthContribution.collection.name,
          let: { key: { $concat: ["ticket:", { $toString: "$_id" }] } },
          pipeline: [{ $match: { $expr: { $eq: ["$sourceKey", "$$key"] } } }],
          as: "contributions",
        },
      },
      {
        $match: {
          ...(v2.paused ? {"award._id": {$exists: true}} : {}),
          $or: [
            ...(!v2.paused ? [{ "award._id": { $exists: false } }] : []),
            { "issues.0": { $exists: true } },
            {
              createdAt: { $gte: v2.startsAt },
              "contributions.0": { $exists: false },
              ...(v2.paused ? {"award._id": {$exists: true}} : {}),
            },
            { $expr: { $lt: ["$award.sourceUpdatedAt", "$updatedAt"] } },
            {
              "sourceEvent.status": "cancelled",
              "award.currentTicketCount": {$gt: 0},
            },
            {
              "award.cleared": false,
              "award.currentPoints": { $gt: 0 },
              "award.clearAt": { $lte: now },
            },
          ],
        },
      },
      {
        $match: {
          $or: [
            { "issues.0": { $exists: false } },
            { "issues.0.nextAttemptAt": { $lte: now } },
          ],
        },
      },
      { $limit: limit },
      { $project: { _id: 1, vendorId: 1 } },
    ]).option({ maxTimeMS: 30000 });
  }

  static async processSale(saleId: string, now = new Date()): Promise<void> {
    const policy = await ticketPolicy();
    const source = await TicketSale.findById(saleId).select("vendorId");
    if (!source) throw new Error("Reward source sale no longer exists");
    await withGrowthAccount(
      String(source.vendorId),
      "points",
      async (account, session) => {
        const sale = await TicketSale.findById(saleId).session(session);
        if (!sale || String(sale.vendorId) !== String(account.vendorId))
          throw new Error("Reward source ownership changed");
        if (sale.createdAt < policy.startsAt) return;
        const event = await Event.findById(sale.eventId).session(session);
        if (!event || String(event.vendorId) !== String(sale.vendorId))
          throw new Error("Reward source event ownership is invalid");
        const allowedStatus = [
          PaymentStatus.COMPLETED,
          PaymentStatus.REFUNDED,
        ].includes(sale.paymentStatus);
        if (!allowedStatus)
          throw new Error("Reward source payment is not complete");
        const allTickets = await Ticket.find({
          _id: { $in: sale.ticketIds },
          saleId: sale._id,
          vendorId: sale.vendorId,
          eventId: sale.eventId,
        })
          .session(session)
          .lean();
        if (
          sale.ticketIds.length !== sale.quantity ||
          new Set(sale.ticketIds.map(String)).size !== sale.quantity ||
          allTickets.length !== sale.quantity
        ) {
          throw new Error(
            "Paid sale ticket fulfilment is incomplete; reward is held for repair",
          );
        }
        if (allTickets.some((t) => !Number.isFinite(t.price) || t.price < 0))
          throw new Error("Invalid source ticket price");
        const version = await growthPolicyAt(sale.createdAt);
        const excluded = !(await growthEarningActiveAt(sale.createdAt)) ||
          sale.isAllocation === true ||
          sale.channel === SalesChannel.WRISTBAND ||
          sale.totalAmount <= 0;
        const originallyPaid = excluded
          ? []
          : allTickets.filter((t) => t.price > 0);
        let award = await GrowthAward.findOne({ saleId: sale._id }).session(
          session,
        );
        if (!award) {
          const currentPolicy = await contributionPolicy();
          if (currentPolicy.paused)
            throw new Error("Growth reward earning is paused");
          await assertGrowthTransactionActive(session);
          const tier = await growthLevel(String(sale.vendorId), session, version);
          const multiplierBps =
            sale.createdAt >= currentPolicy.startsAt
              ? tier.multiplierBps
              : 10000;
          const grossPoints = Math.floor(
            (originallyPaid.length * version.pointsPerTicket * multiplierBps) /
              10000,
          );
          const earnedAt = new Date(
            Math.max(
              sale.createdAt.getTime(),
              ...allTickets.map((t) => t.createdAt.getTime()),
            ),
          );
          const created = await GrowthAward.create(
            [
              {
                saleId: sale._id,
                vendorId: sale.vendorId,
                eventId: sale.eventId,
                buyerId: sale.buyerId,
                saleRef: sale.saleId,
                eventName: event.name,
                policyKey: version.key,
                pointsPerTicket: version.pointsPerTicket,
                multiplierBps,
                level: tier.current,
                currentTicketCount: originallyPaid.length,
                eligibleTicketIds: originallyPaid.map((t) => t._id),
                grossPoints,
                currentPoints: grossPoints,
                cleared: false,
                earnedAt,
                clearAt: new Date(
                  earnedAt.getTime() + version.holdSeconds * 1000,
                ),
                sourceUpdatedAt: sale.updatedAt,
                eventUpdatedAt: event.updatedAt,
                processedAt: now,
                currency: sale.currency,
                netSpendCents: 0,
              },
            ],
            { session },
          );
          award = created[0]!;
          if (grossPoints > 0)
            await postGrowthJournal(account, session, {
              operationKey: `award:${saleId}`,
              kind: "award",
              amount: grossPoints,
              policyKey: award.policyKey,
              saleId: sale._id,
              saleRef: sale.saleId,
              eventId: sale.eventId,
              eventName: event.name,
              note: "Paid ticket points awarded to pending under the ticket policy",
              postings: [
                { account: "programme", delta: -grossPoints },
                { account: "pending", delta: grossPoints },
              ],
            });
        }
        const eligibleIds = new Set(award.eligibleTicketIds.map(String));
        const valid =
          event.status === EventStatus.CANCELLED ||
          sale.paymentStatus === PaymentStatus.REFUNDED
            ? []
            : allTickets.filter(
                (t) =>
                  eligibleIds.has(String(t._id)) &&
                  [TicketStatus.SOLD, TicketStatus.CHECKED_IN].includes(
                    t.status,
                  ),
              );
        // Refunds only reduce this immutable entitlement. A later source edit can
        // never reissue points or change the policy/rate used for the original sale.
        const target = Math.min(
          award.currentPoints,
          Math.floor(
            (valid.length * award.pointsPerTicket * award.multiplierBps) /
              10000,
          ),
        );
        const reversed = award.currentPoints - target;
        if (reversed > 0)
          await postGrowthJournal(account, session, {
            operationKey: `reverse:${saleId}:${target}`,
            kind: "reversal",
            amount: reversed,
            policyKey: award.policyKey,
            saleId: sale._id,
            saleRef: sale.saleId,
            eventId: sale.eventId,
            eventName: event.name,
            note: "Reward reversed for refunded/cancelled tickets or a cancelled event",
            postings: [
              {
                account: award.cleared ? "available" : "pending",
                delta: -reversed,
              },
              { account: "programme", delta: reversed },
            ],
          });
        award.currentPoints = target;
        award.currentTicketCount = Math.min(
          award.currentTicketCount,
          valid.length,
        );
        if (!award.cleared && target > 0 && award.clearAt <= now) {
          await postGrowthJournal(account, session, {
            operationKey: `clear:${saleId}`,
            kind: "clear",
            amount: target,
            policyKey: award.policyKey,
            saleId: sale._id,
            saleRef: sale.saleId,
            eventId: sale.eventId,
            eventName: event.name,
            note: "Dev clearing hold completed; points moved from pending to available",
            postings: [
              { account: "pending", delta: -target },
              { account: "available", delta: target },
            ],
          });
          award.cleared = true;
        }
        award.netSpendCents = valid
          .slice(0, award.currentTicketCount)
          .reduce((sum, t) => sum + toCents(t.price), 0);
        award.eventName = event.name;
        award.sourceUpdatedAt = sale.updatedAt;
        award.eventUpdatedAt = event.updatedAt;
        award.processedAt = now;
        await award.save({ session });
        await GrowthIssue.deleteOne({ saleId: sale._id }, { session });
      },
    );
  }

  static async reconcile(
    vendorId?: string,
  ): Promise<{ processed: number; failed: number }> {
    const rows = await this.candidates(vendorId);
    let processed = 0,
      failed = 0;
    for (const row of rows) {
      try {
        if ((await contributionPolicy()).paused && !(await GrowthAward.exists({saleId: row._id}))) continue;
        await this.processSale(String(row._id));
        await ContributionRewardsService.processTicket(String(row._id));
        processed++;
      } catch (error) {
        failed++;
        // This is durable operational state, NOT an analytics-only log. The
        // organiser sees failed counts and can retry; no fabricated balance.
        const message =
          error instanceof Error
            ? error.message.slice(0, 500)
            : "Reward processing failed";
        const failedSource = await TicketSale.findById(row._id)
          .select("buyerId")
          .lean();
        await recordGrowthIssue(
          row._id,
          row.vendorId,
          error,
          `ticket:${row._id}`,
          failedSource?.buyerId,
        );
        console.error("[growth-wallet] source processing failed", {
          saleId: String(row._id),
          message,
        });
      }
    }
    const contributions = await ContributionRewardsService.reconcile();
    return {
      processed: processed + contributions.processed,
      failed: failed + contributions.failed,
    };
  }

  static async sweep(): Promise<void> {
    if (!growthRewardsEnabled()) return;
    await this.reconcile();
  }
}
