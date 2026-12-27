import { Types, PipelineStage } from "mongoose";
import { GrowthAward } from "@models/growthWallet.model";
import { GrowthContribution, GrowthLink, GrowthOrigin, GrowthSettlement } from "@models/growthContribution.model";
import { TicketSale } from "@models/ticketSale.model";
import { Event } from "@models/event.model";
import { Buyer } from "@models/buyer.model";
import { PaymentStatus } from "@interfaces/ticket.interface";
import { NET_SALE_AMOUNT, NET_SALE_QUANTITY } from "@utils/saleReporting.util";
import { localDayBoundary, localMonth, reportingTimeZone } from "./reporting.util";

const COHORT_MINIMUM = 5;
export const AUDIENCE_CATEGORIES = ["ticketing", "accommodation", "transport", "experiences", "restaurants", "services", "other"] as const;
export class GrowthAudienceService {
  static async report(vendorId: string, requestedTimeZone?: string, now = new Date()) {
    return this.reportScope([vendorId], requestedTimeZone, now);
  }

  static async reportScope(vendorIds: string[], requestedTimeZone?: string, now = new Date(), eventId?: string, scope: "organizer" | "superAdmin" = "organizer", range?: {from?: string; to?: string}, currency?: "SZL" | "ZAR") {
    const allParticipants = scope === "superAdmin";
    const eventStatusFilter = scope === "organizer" ? {"event.status": {$ne: "cancelled"}} : {};
    const vendors = vendorIds.map(id => new Types.ObjectId(id));
    const currencyFilter = currency ? {currency} : {};
    const event = eventId ? new Types.ObjectId(eventId) : undefined;
    const timeZone = reportingTimeZone(requestedTimeZone);
    const dateRange = {...(range?.from ? {$gte: localDayBoundary(range.from, timeZone)} : {}), ...(range?.to ? {$lt: localDayBoundary(range.to, timeZone, true)} : {})};
    const bounded = (field: string) => Object.keys(dateRange).length ? {[field]: dateRange} : {};
    const thisMonth = localMonth(now, timeZone);
    const [year, month] = thisMonth.split("-").map(Number) as [number, number];
    const previousMonth = new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
    const monthStart = localDayBoundary(thisMonth + "-01", timeZone);
    const previousStart = localDayBoundary(previousMonth + "-01", timeZone);
    const activeSince = new Date(now.getTime() - 30 * 86400000);
    const originEventFilter: PipelineStage[] = event ? [
      {$lookup: {from: GrowthLink.collection.name, localField: "linkId", foreignField: "_id", as: "originLink"}},
      {$match: {"originLink.eventId": event}},
    ] : [];
    const cohortLookup = (at: string): PipelineStage[] => allParticipants ? [{$match: {$expr: {$lte: [at, now]}}}] : [
      {$lookup: {from: GrowthOrigin.collection.name, localField: "buyerId", foreignField: "buyerId", as: "origin"}},
      {$unwind: "$origin"},
      {$match: {"origin.vendorId": {$in: vendors}, $expr: {$and: [{$gte: [at, "$origin.introducedAt"]}, {$lte: [at, now]}]}}},
      ...(event ? [
        {$lookup: {from: GrowthLink.collection.name, localField: "origin.linkId", foreignField: "_id", as: "originLink"}} as PipelineStage,
        {$match: {"originLink.eventId": event}} as PipelineStage,
      ] : []),
    ];
    const participantsPromise = allParticipants ? GrowthOrigin.aggregate([
      {$match: {vendorId: {$in: vendors}, introducedAt: {$lte: now, ...dateRange}}}, ...originEventFilter, {$project: {buyerId: 1}},
      {$unionWith: {coll: TicketSale.collection.name, pipeline: [{$match: {buyerId: {$type: "objectId"}, paymentStatus: PaymentStatus.COMPLETED, ...currencyFilter, isAllocation: {$ne: true}, createdAt: {$lte: now, ...dateRange}, ...(event ? {eventId: event} : {})}}, {$lookup: {from: Event.collection.name, localField: "eventId", foreignField: "_id", as: "event"}}, {$unwind: "$event"}, {$match: {"event.vendorId": {$in: vendors}}}, {$project: {buyerId: 1}}]}},
      {$unionWith: {coll: GrowthSettlement.collection.name, pipeline: [{$match: {buyerId: {$type: "objectId"}, status: "settled", ...currencyFilter, purchasedAt: {$lte: now, ...dateRange}, ...(event ? {eventId: event} : {})}}, {$lookup: {from: Event.collection.name, localField: "eventId", foreignField: "_id", as: "event"}}, {$unwind: "$event"}, {$match: {"event.vendorId": {$in: vendors}}}, {$project: {buyerId: 1}}]}},
      {$group: {_id: "$buyerId"}}, {$lookup: {from: Buyer.collection.name, localField: "_id", foreignField: "_id", as: "buyer"}}, {$unwind: {path: "$buyer", preserveNullAndEmptyArrays: true}},
      {$group: {_id: null, total: {$sum: 1}, missing: {$sum: {$cond: [{$ne: [{$type: "$buyer._id"}, "objectId"]}, 1, 0]}}}},
    ] as PipelineStage[]).option({maxTimeMS: 30000}) : Promise.resolve([]);
    const unidentifiedPromise = allParticipants ? TicketSale.aggregate([
      {$match: {$or: [{buyerId: {$exists: false}}, {buyerId: null}], paymentStatus: PaymentStatus.COMPLETED, ...currencyFilter, isAllocation: {$ne: true}, createdAt: {$lte: now, ...dateRange}, ...(event ? {eventId: event} : {})}},
      {$lookup: {from: Event.collection.name, localField: "eventId", foreignField: "_id", as: "event"}}, {$unwind: {path: "$event", preserveNullAndEmptyArrays: true}},
      {$match: {$or: [{"event.vendorId": {$in: vendors}}, {"event._id": {$exists: false}}]}},
      {$project: {at: "$createdAt", currency: 1, count: NET_SALE_QUANTITY, cents: {$round: [{$multiply: [NET_SALE_AMOUNT, 100]}, 0]}, invalid: {$or: [{$lt: [NET_SALE_AMOUNT, 0]}, {$lt: [NET_SALE_QUANTITY, 0]}, {$eq: [{$type: "$event._id"}, "missing"]}]}}},
      {$facet: {invalid: [{$match: {invalid: true}}, {$count: "count"}], population: [{$match: {cents: {$gt: 0}, count: {$gt: 0}}}, {$count: "count"}], totals: [{$match: {cents: {$gt: 0}, count: {$gt: 0}}}, {$group: {_id: {currency: "$currency"}, cents: {$sum: "$cents"}, count: {$sum: "$count"}, transactions: {$sum: 1}}}]}},
    ] as PipelineStage[]).option({maxTimeMS: 30000}) : Promise.resolve([]);
    const [cohort, activity, rewardAssets, ticketRewards, participants, unidentified] = await Promise.all([
      GrowthOrigin.aggregate([
        {$match: {vendorId: {$in: vendors}, introducedAt: {$lte: now, ...dateRange}}},
        ...originEventFilter,
        {$group: {_id: null, introduced: {$sum: 1}, newThisMonth: {$sum: {$cond: [{$gte: ["$introducedAt", monthStart]}, 1, 0]}}, newLastMonth: {$sum: {$cond: [{$and: [{$gte: ["$introducedAt", previousStart]}, {$lt: ["$introducedAt", monthStart]}]}, 1, 0]}}}},
      ]).option({maxTimeMS: 30000}),
      TicketSale.aggregate([
        {$match: {buyerId: allParticipants ? {$type: "objectId"} : {$exists: true}, paymentStatus: PaymentStatus.COMPLETED, ...currencyFilter, isAllocation: {$ne: true}, ...bounded("createdAt"), ...(event ? {eventId: event} : {})}},
        ...cohortLookup("$createdAt"),
        {$lookup: {from: Event.collection.name, localField: "eventId", foreignField: "_id", as: "event"}},
        {$unwind: {path: "$event", preserveNullAndEmptyArrays: true}},
        {$match: {...eventStatusFilter, ...(allParticipants ? {$or: [{"event.vendorId": {$in: vendors}}, {"event._id": {$exists: false}}]} : {})}},
        {$project: {buyerId: 1, at: "$createdAt", currency: 1, category: {$literal: "ticketing"}, count: NET_SALE_QUANTITY, cents: {$round: [{$multiply: [NET_SALE_AMOUNT, 100]}, 0]}, invalid: {$or: [{$lt: [NET_SALE_AMOUNT, 0]}, {$lt: [NET_SALE_QUANTITY, 0]}, {$eq: [{$type: "$event._id"}, "missing"]}]}}},
        {$unionWith: {coll: GrowthSettlement.collection.name, pipeline: [
          {$match: {status: "settled", ...currencyFilter, ...bounded("purchasedAt"), ...(allParticipants ? {buyerId: {$type: "objectId"}} : {}), ...(event ? {eventId: event} : {})}},
          ...cohortLookup("$purchasedAt"),
          {$lookup: {from: Event.collection.name, localField: "eventId", foreignField: "_id", as: "event"}},
          {$unwind: {path: "$event", preserveNullAndEmptyArrays: true}},
          {$match: {...eventStatusFilter, ...(allParticipants ? {$or: [{"event.vendorId": {$in: vendors}}, {"event._id": {$exists: false}}]} : {})}},
          {$project: {buyerId: 1, at: "$purchasedAt", currency: 1, category: {$switch: {branches: [{case: {$eq: ["$category", "experience"]}, then: "experiences"}, {case: {$eq: ["$category", "restaurant"]}, then: "restaurants"}, {case: {$eq: ["$category", "supplier"]}, then: "services"}], default: "$category"}}, count: {$literal: 1}, cents: {$subtract: ["$spendCents", "$refundedCents"]}, invalid: {$or: [{$gt: ["$refundedCents", "$spendCents"]}, {$eq: [{$type: "$event._id"}, "missing"]}]}}},
        ]}},
        {$facet: {
          invalid: [{$match: {invalid: true}}, {$count: "count"}],
          totals: [{$match: {cents: {$gt: 0}, count: {$gt: 0}}}, {$group: {_id: {month: {$dateToString: {date: "$at", format: "%Y-%m", timezone: timeZone}}, currency: "$currency", category: "$category"}, cents: {$sum: "$cents"}, count: {$sum: "$count"}}}],
          active: [{$match: {at: {$gte: activeSince}, cents: {$gt: 0}, count: {$gt: 0}}}, {$group: {_id: "$buyerId"}}, {$count: "count"}],
        }},
      ] as PipelineStage[]).option({maxTimeMS: 30000}),
      GrowthContribution.aggregate([
        {$match: {"grants.vendorId": {$in: vendors}, ...currencyFilter, ...bounded("earnedAt"), ...(!allParticipants ? {buyerId: {$exists: true}} : {}), ...(event ? {eventId: event} : {})}},
        ...cohortLookup("$earnedAt"),
        {$unwind: "$grants"}, {$match: {"grants.vendorId": {$in: vendors}}},
        {$group: {_id: "$grants.asset", amount: {$sum: "$grants.current"}, invalid: {$sum: {$cond: [{$or: [{$not: [{$isNumber: "$grants.current"}]}, {$lt: ["$grants.current", 0]}]}, 1, 0]}}}},
      ] as PipelineStage[]).option({maxTimeMS: 30000}),
      GrowthAward.aggregate([
        {$match: {vendorId: {$in: vendors}, ...currencyFilter, ...bounded("earnedAt"), ...(!allParticipants ? {buyerId: {$exists: true}} : {}), ...(event ? {eventId: event} : {})}},
        ...cohortLookup("$earnedAt"),
        {$group: {_id: null, amount: {$sum: "$currentPoints"}, invalid: {$sum: {$cond: [{$or: [{$not: [{$isNumber: "$currentPoints"}]}, {$lt: ["$currentPoints", 0]}]}, 1, 0]}}}},
      ] as PipelineStage[]).option({maxTimeMS: 30000}),
      participantsPromise,
      unidentifiedPromise,
    ]);
    if (allParticipants && participants[0]?.missing) throw new Error("Audience identity metadata is missing; reporting is unavailable until repaired");
    if (unidentified[0]?.invalid.length) throw new Error("Unidentified audience source has invalid refund counters or missing event; reporting is unavailable until repaired");
    if (activity[0]?.invalid.length) throw new Error("Audience source has invalid refund counters or missing event; reporting is unavailable until repaired");
    const counts = cohort[0] ?? {introduced: 0, newThisMonth: 0, newLastMonth: 0};
    const uniqueAudience = allParticipants ? (participants[0]?.total ?? 0) : undefined;
    const spendDetailVisible = (uniqueAudience ?? counts.introduced) >= COHORT_MINIMUM;
    const totals: Array<{_id: {month: string; currency: string; category: string}; cents: number; count: number}> = activity[0]?.totals ?? [];
    for (const row of totals) if (!["SZL", "ZAR"].includes(row._id.currency) || !AUDIENCE_CATEGORIES.includes(row._id.category as typeof AUDIENCE_CATEGORIES[number]) || !Number.isSafeInteger(row.cents)) throw new Error("Audience source has unsupported currency, category or amount; reporting is unavailable until repaired");
    if (rewardAssets.some(row => row.invalid) || ticketRewards.some(row => row.invalid)) throw new Error("Audience reward source data is invalid; reporting is unavailable until repaired");
    const unidentifiedTotals: Array<{_id: {currency: string}; cents: number; count: number; transactions: number}> = unidentified[0]?.totals ?? [];
    for (const row of unidentifiedTotals) if (!["SZL", "ZAR"].includes(row._id.currency) || !Number.isSafeInteger(row.cents) || !Number.isSafeInteger(row.count) || !Number.isSafeInteger(row.transactions)) throw new Error("Unidentified audience spending is invalid; reporting is unavailable until repaired");
    const assets = new Map(rewardAssets.map(row => [String(row._id), row.amount as number]));
    const ticketPoints = ticketRewards[0]?.amount ?? 0;
    if (!Number.isSafeInteger(ticketPoints)) throw new Error("Audience ticket rewards are invalid; reporting is unavailable until repaired");
    if (ticketPoints) assets.set("points", (assets.get("points") ?? 0) + ticketPoints);
    if ([...assets.values()].some(value => !Number.isSafeInteger(value))) throw new Error("Audience rewards exceed safe integer range");
    return {
      timeZone, asOf: now.toISOString(), activeSince: activeSince.toISOString(), activeAudience: activity[0]?.active[0]?.count ?? 0,
      introducedUsers: counts.introduced, ...(allParticipants ? {uniqueAudience} : {}), newThisMonth: counts.newThisMonth, newLastMonth: counts.newLastMonth,
      cohortMinimum: COHORT_MINIMUM, spendDetailVisible,
      ...(allParticipants ? {unidentifiedSpending: (unidentified[0]?.population[0]?.count ?? 0) === 0 ? [] : spendDetailVisible && unidentifiedTotals.every(row => row.transactions >= COHORT_MINIMUM) ? unidentifiedTotals.map(row => ({currency: row._id.currency, cents: row.cents, count: row.count})) : null} : {}),
      rewardAssets: [...assets].map(([asset, amount]) => ({asset, amount})),
      spending: spendDetailVisible ? totals.map(row => ({month: row._id.month, currency: row._id.currency, category: row._id.category, cents: row.cents, count: row.count})) : null,
    };
  }
}
