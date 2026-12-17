import { Types } from "mongoose";
import {
  GrowthContribution,
  GrowthContributionRecord,
  GrowthOrigin,
  GrowthTouch,
  GrowthSettlement,
} from "@models/growthContribution.model";
import { GrowthAward, GrowthIssue } from "@models/growthWallet.model";
import { Event } from "@models/event.model";
import { TicketSale } from "@models/ticketSale.model";
import { GrowthAsset } from "@interfaces/growthWallet.interface";
import { contributionPolicy, growthPolicyAt, growthPolicyByKey, assertGrowthTransactionActive, growthEarningActiveAt } from "./policy.service";
import {
  withGrowthAccounts,
  accountKey,
  postGrowthJournal,
} from "./journal.service";
import { toCents } from "@utils/serviceFee.util";
import { recordGrowthIssue } from "./issues.service";
import { growthLevel } from "./levels.service";
const DAY = 86400000;
type Grant = GrowthContributionRecord["grants"][number];
export interface GrowthSource {
  key: string;
  triggerKey?: string;
  category: string;
  buyerId?: Types.ObjectId;
  eventId: Types.ObjectId;
  eventName: string;
  eventOwner: Types.ObjectId;
  currency: "SZL" | "ZAR";
  earnedAt: Date;
  updatedAt: Date;
  grossSpend: number;
  netSpend: number;
  grossMargin: number;
  netMargin: number;
  cancelled: boolean;
  grants?: Array<{
    vendorId: Types.ObjectId;
    asset: GrowthAsset;
    amount: number;
    role: string;
  }>;
}
function splitPool(
  pool: number,
  roles: GrowthContributionRecord["roles"],
): number[] {
  const exact = roles.map((r) => (pool * r.bps) / 10000);
  const units = exact.map(Math.floor);
  // Any unassigned roles stay with the programme. Allocate only the entitled
  // share; deterministic largest remainder, then role name for ties.
  const total = Math.floor(
    (pool * roles.reduce((s, r) => s + r.bps, 0)) / 10000,
  );
  const order = roles
    .map((r, i) => ({ i, fraction: exact[i]! - units[i]!, role: r.role }))
    .sort((a, b) => b.fraction - a.fraction || a.role.localeCompare(b.role));
  for (let n = total - units.reduce((a, b) => a + b, 0), i = 0; n > 0; n--, i++)
    units[order[i % order.length]!.i]!++;
  return units;
}
function grouped(
  grants: Array<{
    vendorId: Types.ObjectId;
    asset: GrowthAsset;
    amount: number;
    role: string;
  }>,
): Grant[] {
  const map = new Map<string, Grant>();
  for (const g of grants) {
    if (g.amount <= 0) continue;
    const key = `${g.vendorId}:${g.asset}`;
    let item = map.get(key);
    if (!item) {
      item = {
        vendorId: g.vendorId,
        asset: g.asset,
        roles: [],
        gross: 0,
        current: 0,
        cleared: false,
      };
      map.set(key, item);
    }
    item.roles.push(g.role);
    item.gross += g.amount;
    item.current += g.amount;
  }
  return [...map.values()];
}
export class ContributionRewardsService {
  private static async roles(source: GrowthSource, rates: import("@interfaces/growthWallet.interface").GrowthRates) {
    const roles: GrowthContributionRecord["roles"] = [];
    const event = await Event.findById(source.eventId).lean();
    if (!event) throw new Error("Attribution event is missing");
    const inWindow =
      source.earnedAt.getTime() >=
        event.startTime.getTime() - rates.beforeEventDays * DAY &&
      source.earnedAt.getTime() <=
        event.endTime.getTime() + rates.afterEventDays * DAY;
    // Tickets directly activate their event even when sold before travel window.
    const currentEligible = source.category === "ticket" || inWindow;
    if (currentEligible)
      roles.push({ role: "event", vendorId: source.eventOwner, bps: rates.eventBps });
    let originId: Types.ObjectId | undefined,
      referrerId: Types.ObjectId | undefined;
    if (source.buyerId) {
      const origin = await GrowthOrigin.findOne({
        buyerId: source.buyerId,
        introducedAt: { $lte: source.earnedAt },
        expiresAt: { $gte: source.earnedAt },
      }).lean();
      originId = origin?.vendorId;
      const touch = await GrowthTouch.findOne({
        buyerId: source.buyerId,
        touchedAt: {
          $gte: new Date(
            source.earnedAt.getTime() - rates.referralDays * DAY,
          ),
          $lte: source.earnedAt,
        },
      })
        .sort({ touchedAt: -1, _id: -1 })
        .lean();
      referrerId = touch?.vendorId;
    }
    if (originId)
      roles.push({ role: "originator", vendorId: originId, bps: rates.originatorBps });
    else if (currentEligible) roles[0]!.bps += rates.originatorBps;
    if (referrerId)
      roles.push({ role: "referrer", vendorId: referrerId, bps: rates.referrerBps });
    else if (currentEligible) roles[0]!.bps += rates.referrerBps;
    return roles;
  }
  static async process(source: GrowthSource, now = new Date()) {
    const programme = await contributionPolicy();
    const previous = await GrowthContribution.findOne({
      sourceKey: source.key,
    }).lean();
    if (!previous && source.earnedAt < programme.startsAt) return;
    const policy = previous ? await growthPolicyByKey(previous.policyKey) : await growthPolicyAt(source.earnedAt);
    const rates = policy.rates;
    const earningActive = previous || await growthEarningActiveAt(source.earnedAt);
    if (
      previous &&
      previous.triggerKey !== (source.triggerKey ?? source.key) &&
      source.category !== "level-benefit"
    )
      return;
    if (!previous && programme.paused)
      throw new Error("Growth reward earning is paused");
    const roles = previous?.roles ?? (await this.roles(source, rates));
    const pool = !earningActive ? 0 : Math.min(
      rates.poolCapCents,
      Math.floor((source.grossMargin * rates.poolBps) / 10000),
    );
    const bucket =
      source.category === "ticket"
        ? "ticket-fee"
        : source.category === "transport"
          ? "cashless"
          : source.category === "supplier"
            ? "supplier"
            : "marketing";
    const shares = splitPool(pool, roles);
    const initialGrants =
      previous?.grants ??
      grouped(
        (!earningActive ? [] : source.grants) ??
          roles.map((r, i) => ({
            vendorId: r.vendorId,
            asset: `${bucket}:${source.currency}` as GrowthAsset,
            amount: shares[i]!,
            role: r.role,
          })),
      );
    if (!initialGrants.length && !previous) {
      // Still persist excluded sources to bound future work and show why nothing earned.
    }
    await withGrowthAccounts(
      initialGrants.map((g) => ({
        vendorId: String(g.vendorId),
        asset: g.asset,
      })),
      async (accounts, session) => {
        let record = await GrowthContribution.findOne({
          sourceKey: source.key,
        }).session(session);
        if (!record) {
          await assertGrowthTransactionActive(session);
          const [created] = await GrowthContribution.create(
            [
              {
                sourceKey: source.key,
                triggerKey: source.triggerKey ?? source.key,
                category: source.category,
                buyerId: source.buyerId,
                eventId: source.eventId,
                eventName: source.eventName,
                policyKey: policy.key,
                earnedAt: source.earnedAt,
                clearAt: new Date(
                  source.earnedAt.getTime() + policy.holdSeconds * 1000,
                ),
                currency: source.currency,
                grossSpendCents: source.grossSpend,
                netSpendCents: source.netSpend,
                grossPoolCents: pool,
                netPoolCents: pool,
                roles,
                grants: initialGrants,
                sourceUpdatedAt: source.updatedAt,
                processedAt: now,
                cancelled: source.cancelled,
              },
            ],
            { session },
          );
          record = created!;
          for (const g of record.grants) {
            if (g.gross === 0) continue;
            const account = accounts.get(
              accountKey({ vendorId: String(g.vendorId), asset: g.asset }),
            );
            if (!account)
              throw new Error(
                "Attribution account lock set changed; retry source",
              );
            await postGrowthJournal(account, session, {
              operationKey: `award:${source.key}`,
              sourceKey: source.key,
              roles: g.roles,
              kind: "award",
              amount: g.gross,
              policyKey: policy.key,
              eventId: source.eventId,
              eventName: source.eventName,
              note: `${source.category} contribution: ${g.roles.join(", ")}`,
              postings: [
                { account: "programme", delta: -g.gross },
                { account: "pending", delta: g.gross },
              ],
            });
          }
        }
        const targetPool = source.cancelled
          ? 0
          : Math.min(
              record.netPoolCents,
              rates.poolCapCents,
              Math.floor((source.netMargin * rates.poolBps) / 10000),
            );
        // Every beneficiary reverses its original allocation proportionally. Original
        // role, currency, policy and owner snapshots never change on a refund.
        for (const g of record.grants) {
          const account = accounts.get(
            accountKey({ vendorId: String(g.vendorId), asset: g.asset }),
          );
          if (!account)
            throw new Error(
              "Attribution account lock set changed; retry source",
            );
          const ratio = source.cancelled
            ? 0
            : source.grants
              ? 1
              : record.grossPoolCents === 0
                ? 0
                : targetPool / record.grossPoolCents;
          const target = Math.min(g.current, Math.floor(g.gross * ratio));
          const reverse = g.current - target;
          const base = {
            sourceKey: source.key,
            roles: g.roles,
            policyKey: record.policyKey,
            eventId: record.eventId,
            eventName: record.eventName,
          };
          if (reverse > 0)
            await postGrowthJournal(account, session, {
              ...base,
              operationKey: `reverse:${source.key}:${target}`,
              kind: "reversal",
              amount: reverse,
              note: "Original shared reward reversed for refund or cancellation",
              postings: [
                {
                  account: g.cleared ? "available" : "pending",
                  delta: -reverse,
                },
                { account: "programme", delta: reverse },
              ],
            });
          g.current = target;
          if (!g.cleared && target > 0 && record.clearAt <= now) {
            await postGrowthJournal(account, session, {
              ...base,
              operationKey: `clear:${source.key}`,
              kind: "clear",
              amount: target,
              note: "Contribution clearing hold completed",
              postings: [
                { account: "pending", delta: -target },
                { account: "available", delta: target },
              ],
            });
            g.cleared = true;
          }
        }
        record.netPoolCents = targetPool;
        record.netSpendCents = Math.min(record.netSpendCents, source.netSpend);
        record.sourceUpdatedAt = source.updatedAt;
        record.processedAt = now;
        record.cancelled = source.cancelled;
        await record.save({ session });
      },
    );
  }
  static async processTicket(saleId: string, now = new Date()) {
    const [sale, award] = await Promise.all([
      TicketSale.findById(saleId).lean(),
      GrowthAward.findOne({ saleId }).lean(),
    ]);
    if (!sale || !award)
      throw new Error(
        "Ticket contribution requires the validated ticket award",
      );
    const event = await Event.findById(sale.eventId).lean();
    if (!event) throw new Error("Ticket contribution event is missing");
    const sourcePolicy = await growthPolicyAt(sale.createdAt);
    const rates = sourcePolicy.rates;
    const activeSource =
      sale.createdAt >= (await contributionPolicy()).startsAt;
    const grossSpend = award.eligibleTicketIds.length
      ? toCents(sale.totalAmount)
      : 0;
    const ratio = grossSpend ? award.netSpendCents / grossSpend : 0;
    if (
      activeSource &&
      award.eligibleTicketIds.length &&
      (!Number.isFinite(sale.serviceFeeAmount) ||
        !Number.isFinite(sale.absorbedServiceFeeAmount))
    )
      throw new Error(
        "Ticket fee snapshot is missing; repair the source before sharing credits",
      );
    const margin =
      activeSource && award.eligibleTicketIds.length
        ? toCents(sale.serviceFeeAmount! + sale.absorbedServiceFeeAmount!)
        : 0;
    const source: GrowthSource = {
      key: `ticket:${saleId}`,
      triggerKey: `ticket:${saleId}`,
      category: "ticket",
      buyerId: sale.buyerId,
      eventId: sale.eventId,
      eventName: event.name,
      eventOwner: sale.vendorId,
      currency: award.currency,
      earnedAt: sale.createdAt,
      updatedAt: new Date(
        Math.max(sale.updatedAt.getTime(), event.updatedAt.getTime()),
      ),
      grossSpend,
      netSpend: award.netSpendCents,
      grossMargin: margin,
      netMargin: Math.floor(margin * ratio),
      cancelled: award.currentTicketCount === 0,
    };
    if (!(await contributionPolicy()).paused || await GrowthContribution.exists({sourceKey: source.key})) await this.process(source, now);
    if (sale.buyerId && award.eligibleTicketIds.length) {
      const origin = await GrowthOrigin.findOne({
        buyerId: sale.buyerId,
        introducedAt: { $lte: sale.createdAt },
        expiresAt: {$gte: sale.createdAt},
      }).lean();
      if (origin)
        await this.bonus(
          {
            ...source,
            key: `acquisition:${sale.buyerId}`,
            category: "acquisition",
          },
          origin.vendorId,
          rates.acquisitionPoints,
          now,
        );
      const prior = await TicketSale.exists({
        buyerId: sale.buyerId,
        createdAt: { $lt: sale.createdAt },
        paymentStatus: "completed",
        totalAmount: { $gt: 0 },
        isAllocation: { $ne: true },
        $expr: {
          $gt: [
            { $subtract: ["$quantity", { $ifNull: ["$refundedQuantity", 0] }] },
            0,
          ],
        },
      });
      if (!origin || String(origin.vendorId) !== String(sale.vendorId))
        await this.bonus(
          {
            ...source,
            key: `activation:${sale.buyerId}:${sale.eventId}`,
            category: "activation",
          },
          sale.vendorId,
          rates.activationPoints,
          now,
        );
      const recent = await TicketSale.exists({
        buyerId: sale.buyerId,
        createdAt: {
          $lt: sale.createdAt,
          $gte: new Date(
            sale.createdAt.getTime() - rates.dormancyDays * DAY,
          ),
        },
        paymentStatus: "completed",
        totalAmount: { $gt: 0 },
        isAllocation: { $ne: true },
        $expr: {
          $gt: [
            { $subtract: ["$quantity", { $ifNull: ["$refundedQuantity", 0] }] },
            0,
          ],
        },
      });
      if (prior && !recent)
        await this.bonus(
          {
            ...source,
            key: `reactivation:${sale.buyerId}:${sale.eventId}`,
            category: "reactivation",
          },
          sale.vendorId,
          rates.activationPoints,
          now,
        );
    }
    const priorEvent = await GrowthAward.exists({
      vendorId: sale.vendorId,
      eventId: { $ne: sale.eventId },
      currentTicketCount: { $gt: 0 },
      earnedAt: { $lt: sale.createdAt },
    });
    if (priorEvent && award.eligibleTicketIds.length)
      await this.bonus(
        { ...source, key: `repeat:${sale.eventId}`, category: "repeat-event" },
        sale.vendorId,
        rates.repeatEventPoints,
        now,
      );
    const level = await growthLevel(String(sale.vendorId), undefined, sourcePolicy);
    for (const tier of level.tiers.filter((t) => t.tickets > 0)) {
      if (
        level.tickets < tier.tickets &&
        !(await GrowthContribution.exists({
          sourceKey: `level:${sale.vendorId}:${tier.name}`,
        }))
      )
        continue;
      const key = `level:${sale.vendorId}:${tier.name}`;
      if ((await contributionPolicy()).paused && !(await GrowthContribution.exists({sourceKey: key}))) continue;
      const existingBenefit = await GrowthContribution.findOne({sourceKey: key}).lean();
      const originalTier = existingBenefit ? (await growthPolicyByKey(existingBenefit.policyKey)).rates.levels.find(t => t.name === tier.name)! : tier;
      await this.process(
        {
          ...source,
          key,
          category: "level-benefit",
          grossMargin: 0,
          netMargin: 0,
          grossSpend: 0,
          netSpend: 0,
          cancelled: level.tickets < originalTier.tickets,
          grants: [
            {
              vendorId: sale.vendorId,
              asset: `marketing:${award.currency}`,
              amount: tier.marketingCreditCents,
              role: `${tier.name} milestone`,
            },
          ],
        },
        now,
      );
    }
  }
  private static async bonus(
    source: GrowthSource,
    vendorId: Types.ObjectId,
    amount: number,
    now: Date,
  ) {
    const old = await GrowthContribution.findOne({
      sourceKey: source.key,
    }).lean();
    if (!old && (await contributionPolicy()).paused) return;
    // A one-off reward keeps its first source; another sale cannot transfer or
    // reactivate an already reversed entitlement.
    if (old && String(old.eventId) !== String(source.eventId)) return;
    await this.process(
      {
        ...source,
        grossMargin: 0,
        netMargin: 0,
        grossSpend: 0,
        netSpend: 0,
        grants: [{ vendorId, asset: "points", amount, role: source.category }],
      },
      now,
    );
  }
  static async settlementCandidates(limit = 100) {
    const policy = await contributionPolicy();
    return GrowthSettlement.aggregate([
      { $match: { createdAt: { $gte: policy.startsAt } } },
      {
        $lookup: {
          from: GrowthContribution.collection.name,
          let: { key: { $concat: ["settlement:", { $toString: "$_id" }] } },
          pipeline: [{ $match: { $expr: { $eq: ["$sourceKey", "$$key"] } } }],
          as: "rewards",
        },
      },
      {
        $lookup: {
          from: Event.collection.name,
          localField: "eventId",
          foreignField: "_id",
          as: "sourceEvents",
        },
      },
      {
        $lookup: {
          from: GrowthIssue.collection.name,
          localField: "_id",
          foreignField: "saleId",
          as: "issues",
        },
      },
      {
        $match: {
          ...(policy.paused ? {"rewards.0": {$exists: true}} : {}),
          $or: [
            { "rewards.0": { $exists: false } },
            {
              $expr: {
                $gt: [
                  "$updatedAt",
                  { $arrayElemAt: ["$rewards.sourceUpdatedAt", 0] },
                ],
              },
            },
            {
              "sourceEvents.status": "cancelled",
              "rewards.cancelled": false,
            },
            {
              "rewards.grants": {
                $elemMatch: { cleared: false, current: { $gt: 0 } },
              },
              "rewards.clearAt": { $lte: new Date() },
            },
            { "issues.0": { $exists: true } },
          ],
        },
      },
      {
        $match: {
          $or: [
            { "issues.0": { $exists: false } },
            { "issues.0.nextAttemptAt": { $lte: new Date() } },
          ],
        },
      },
      { $sort: { updatedAt: 1, _id: 1 } },
      { $limit: limit },
      { $project: { sourceEvents: 0, rewards: 0, issues: 0 } },
    ]).option({ maxTimeMS: 30000 });
  }
  static async hasPending() {
    return (
      (await this.settlementCandidates(1)).length > 0 ||
      !!(await GrowthContribution.exists({
        grants: { $elemMatch: { cleared: false, current: { $gt: 0 } } },
        clearAt: { $lte: new Date() },
      }))
    );
  }
  static async reconcile() {
    let processed = 0,
      failed = 0;
    const sources = await this.settlementCandidates();
    for (const s of sources) {
      try {
        if ((await contributionPolicy()).paused && !(await GrowthContribution.exists({sourceKey: `settlement:${s._id}`}))) continue;
        const event = await Event.findById(s.eventId).lean();
        if (!event || !event.vendorId)
          throw new Error("Service settlement event missing its organiser");
        const remaining = Math.max(0, s.spendCents - s.refundedCents);
        await this.process({
          key: `settlement:${s._id}`,
          category: s.category,
          buyerId: s.buyerId,
          eventId: s.eventId,
          eventName: event.name,
          eventOwner: event.vendorId,
          currency: s.currency,
          earnedAt: s.purchasedAt,
          updatedAt: new Date(
            Math.max(s.updatedAt.getTime(), event.updatedAt.getTime()),
          ),
          grossSpend: s.spendCents,
          netSpend: remaining,
          grossMargin: s.marginCents,
          netMargin: Math.floor((s.marginCents * remaining) / s.spendCents),
          cancelled: s.status === "refunded" || event.status === "cancelled",
        });
        await GrowthIssue.deleteOne({ saleId: s._id });
        processed++;
      } catch (e) {
        failed++;
        const failedEvent = await Event.findById(s.eventId)
          .select("vendorId")
          .lean();
        await recordGrowthIssue(
          s._id,
          failedEvent?.vendorId ?? s.actorId,
          e,
          `settlement:${s._id}`,
          s.buyerId,
        );
      }
    }
    // Contributions and one-off bonuses can remain due even after the ticket
    // point source is fully processed. Re-read their durable ticket source.
    const due = await GrowthContribution.find({
      category: {
        $in: [
          "ticket",
          "acquisition",
          "activation",
          "reactivation",
          "repeat-event",
          "level-benefit",
        ],
      },
      grants: { $elemMatch: { cleared: false, current: { $gt: 0 } } },
      clearAt: { $lte: new Date() },
    })
      .limit(100)
      .lean();
    for (const row of due) {
      const ticket = row.triggerKey.startsWith("ticket:")
        ? await GrowthAward.findOne({ saleId: row.triggerKey.slice(7) }).lean()
        : null;
      if (ticket) {
        try {
          await this.processTicket(String(ticket.saleId));
          processed++;
        } catch (e) {
          failed++;
          await recordGrowthIssue(
            ticket.saleId,
            ticket.vendorId,
            e,
            `ticket:${ticket.saleId}`,
            ticket.buyerId,
          );
        }
      }
    }
    return { processed, failed };
  }
}
