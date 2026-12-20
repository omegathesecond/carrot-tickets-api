import mongoose, { ClientSession, FilterQuery, Types } from "mongoose";
import {
  GrowthAccount,
  GrowthAward,
  GrowthIssue,
  GrowthJournal,
  GrowthRedemption,
} from "@models/growthWallet.model";
import {
  GrowthContribution,
  GrowthDelivery,
  GrowthLink,
  GrowthOrigin,
  GrowthPartnership,
} from "@models/growthContribution.model";
import {
  GrowthJournalRecord,
  GROWTH_BUCKETS,
  GROWTH_ASSETS,
  GrowthAsset,
} from "@interfaces/growthWallet.interface";
import { Event } from "@models/event.model";
import { ExportService } from "@services/export.service";
import { HttpError } from "@utils/httpError.util";
import {
  ticketPolicy,
  contributionPolicy,
  growthPolicyAt,
} from "./policy.service";
import { growthCatalogue } from "./redemption.service";
import { TicketRewardsService } from "./ticketRewards.service";
import { GrowthAttributionService } from "./attribution.service";
import { ContributionRewardsService } from "./contribution.service";
import { growthIssuesFor } from "./issues.service";
import { growthLevel } from "./levels.service";
import { EARNINGS_SOURCES, SOURCE_CATEGORIES, STATUS_KINDS, reportingTimeZone, localMonth, localDayBoundary } from "./reporting.util";
export interface GrowthActivityFilter {
  eventId?: string;
  timeZone?: string;
  source?: typeof EARNINGS_SOURCES[number];
  status?: string;
  sort?: "newest" | "oldest" | "highest" | "lowest";
  page: number;
  limit: number;
  kind?: string;
  asset?: GrowthAsset;
  search?: string;
  from?: string;
  to?: string;
}
type AccountBuckets = {pending: number; available: number; reserved: number; redeemed: number};
function reconcileAsset(asset: GrowthAsset, account: AccountBuckets | undefined, ledger: Array<{bucket: string; total: number}>, entitlement: number) {
  if (ledger.some(row => !Number.isSafeInteger(row.total) || (row.bucket !== "programme" && !GROWTH_BUCKETS.includes(row.bucket as typeof GROWTH_BUCKETS[number]))) || ledger.reduce((sum, row) => sum + row.total, 0) !== 0) throw new Error("Growth journal is unbalanced");
  const balance: AccountBuckets = {pending: 0, available: 0, reserved: 0, redeemed: 0};
  for (const bucket of GROWTH_BUCKETS) {
    balance[bucket] = account?.[bucket] ?? 0;
    if (!Number.isSafeInteger(balance[bucket]) || balance[bucket] !== (ledger.find(row => row.bucket === bucket)?.total ?? 0)) throw new Error("Growth ledger reconciliation failed; balance is unavailable until repaired");
  }
  if (!Number.isSafeInteger(entitlement) || entitlement !== balance.pending + balance.available + balance.reserved + balance.redeemed) throw new Error("Growth entitlement reconciliation failed; balance is unavailable until repaired");
  return {asset, ...balance, available: Math.max(0, balance.available), debt: Math.max(0, -balance.available)};
}
async function allBalances(session: ClientSession, vendor?: Types.ObjectId) {
  const scope = vendor ? {vendorId: vendor} : {};
  const accounts = await GrowthAccount.find(scope).session(session).lean();
  const ledger = await GrowthJournal.aggregate<{_id: {vendorId: Types.ObjectId; asset: GrowthAsset; bucket: string}; total: number}>([{$match: scope}, {$unwind: "$postings"}, {$group: {_id: {vendorId: "$vendorId", asset: "$asset", bucket: "$postings.account"}, total: {$sum: "$postings.delta"}}}]).session(session).option({maxTimeMS: 30000});
  const awards = await GrowthAward.aggregate<{_id: Types.ObjectId; total: number}>([{$match: scope}, {$group: {_id: "$vendorId", total: {$sum: "$currentPoints"}}}]).session(session).option({maxTimeMS: 30000});
  const grants = await GrowthContribution.aggregate<{_id: {vendorId: Types.ObjectId; asset: GrowthAsset}; total: number}>([{$unwind: "$grants"}, ...(vendor ? [{$match: {"grants.vendorId": vendor}}] : []), {$group: {_id: {vendorId: "$grants.vendorId", asset: "$grants.asset"}, total: {$sum: "$grants.current"}}}]).session(session).option({maxTimeMS: 30000});
  const exchanges = await GrowthDelivery.aggregate<{_id: {vendorId: Types.ObjectId; asset: GrowthAsset}; total: number}>([{$match: {kind: "credit-exchange", ...scope}}, {$group: {_id: {vendorId: "$vendorId", asset: "$asset"}, total: {$sum: "$amount"}}}]).session(session).option({maxTimeMS: 30000});
  const perAccount = new Map<string, {asset: GrowthAsset; account?: AccountBuckets; ledger: Array<{bucket: string; total: number}>; entitlement: number}>();
  function entry(vendorId: Types.ObjectId, asset: GrowthAsset) {
    if (!Types.ObjectId.isValid(vendorId) || !GROWTH_ASSETS.includes(asset)) throw new Error("Invalid growth account identity or asset");
    const key = `${vendorId}:${asset}`;
    if (!perAccount.has(key)) perAccount.set(key, {asset, ledger: [], entitlement: 0});
    return perAccount.get(key)!;
  }
  for (const account of accounts) {const row = entry(account.vendorId, account.asset); if (row.account) throw new Error("Duplicate growth account"); row.account = account;}
  for (const row of ledger) entry(row._id.vendorId, row._id.asset).ledger.push({bucket: row._id.bucket, total: row.total});
  for (const row of awards) entry(row._id, "points").entitlement += row.total;
  for (const row of [...grants, ...exchanges]) entry(row._id.vendorId, row._id.asset).entitlement += row.total;
  const combined = new Map<GrowthAsset, ReturnType<typeof reconcileAsset>>();
  for (const row of perAccount.values()) {
    const balance = reconcileAsset(row.asset, row.account, row.ledger, row.entitlement);
    const total = combined.get(row.asset) ?? {asset: row.asset, pending: 0, available: 0, reserved: 0, redeemed: 0, debt: 0};
    for (const key of ["pending", "available", "reserved", "redeemed", "debt"] as const) {total[key] += balance[key]; if (!Number.isSafeInteger(total[key])) throw new Error("Growth balance total exceeds safe integer range");}
    combined.set(row.asset, total);
  }
  return [...combined.values()];
}
export class GrowthWalletQueryService {
  static async earningsSummary(vendorId: string | undefined, eventId: string | undefined, timeZone: string, from?: string, to?: string) {
    await Promise.all([ticketPolicy(), contributionPolicy()]);
    const vendor = vendorId ? new Types.ObjectId(vendorId) : undefined;
    const event = eventId ? new Types.ObjectId(eventId) : undefined;
    const earnedAt = from || to ? {...(from ? {$gte: localDayBoundary(from, timeZone)} : {}), ...(to ? {$lt: localDayBoundary(to, timeZone, true)} : {})} : undefined;
    const session = await mongoose.startSession();
    let summary: {timeZone: string; balances: Awaited<ReturnType<typeof allBalances>> | null; totals: Array<{asset: GrowthAsset; gross: number; net: number; pending: number; reversed: number; thisMonth: number}>; sources: Array<{category: string; asset: GrowthAsset; net: number}>; months: Array<{month: string; asset: GrowthAsset; net: number}>} | undefined;
    try {
      await session.withTransaction(async () => {
        type EarningsGroup = {_id: {asset: GrowthAsset; category: string; month: string}; gross: number; net: number; pending: number; invalid: number};
        const group = {$group: {_id: {asset: "$asset", category: "$category", month: {$dateToString: {date: "$earnedAt", format: "%Y-%m", timezone: timeZone}}}, gross: {$sum: "$gross"}, net: {$sum: "$net"}, pending: {$sum: {$cond: ["$cleared", 0, "$net"]}}, invalid: {$sum: {$cond: [{$or: [{$not: [{$isNumber: "$gross"}]}, {$not: [{$isNumber: "$net"}]}, {$ne: [{$type: "$cleared"}, "bool"]}, {$lt: ["$gross", 0]}, {$lt: ["$net", 0]}, {$gt: ["$net", "$gross"]}]}, 1, 0]}}}};
        const awards = await GrowthAward.aggregate<EarningsGroup>([
          {$match: {...(vendor ? {vendorId: vendor} : {}), ...(event ? {eventId: event} : {}), ...(earnedAt ? {earnedAt} : {})}},
          {$project: {asset: {$literal: "points"}, category: {$literal: "ticket"}, earnedAt: 1, gross: "$grossPoints", net: "$currentPoints", cleared: 1}}, group,
        ]).session(session).option({maxTimeMS: 30000});
        const contributions = await GrowthContribution.aggregate<EarningsGroup>([
          {$match: {...(event ? {eventId: event} : {}), ...(vendor ? {"grants.vendorId": vendor} : {}), ...(earnedAt ? {earnedAt} : {})}},
          {$unwind: "$grants"}, ...(vendor ? [{$match: {"grants.vendorId": vendor}}] : []),
          {$project: {asset: "$grants.asset", category: 1, earnedAt: 1, gross: "$grants.gross", net: "$grants.current", cleared: "$grants.cleared"}}, group,
        ]).session(session).option({maxTimeMS: 30000});
        const totals = new Map<string, {asset: GrowthAsset; gross: number; net: number; pending: number; reversed: number; thisMonth: number}>();
        const sources = new Map<string, {category: string; asset: GrowthAsset; net: number}>();
        const months = new Map<string, {month: string; asset: GrowthAsset; net: number}>();
        const currentMonth = localMonth(new Date(), timeZone);
        for (const row of [...awards, ...contributions]) {
          const {asset, category, month} = row._id;
          if (!GROWTH_ASSETS.includes(asset) || row.invalid || ![row.gross, row.net, row.pending].every(Number.isSafeInteger)) throw new Error("Event earnings source data is invalid; reporting is unavailable until repaired");
          const total = totals.get(asset) ?? {asset, gross: 0, net: 0, pending: 0, reversed: 0, thisMonth: 0};
          total.gross += row.gross; total.net += row.net; total.reversed += row.gross - row.net; total.pending += row.pending;
          if (month === currentMonth) total.thisMonth += row.net;
          if (![total.gross, total.net, total.pending, total.reversed, total.thisMonth].every(Number.isSafeInteger)) throw new Error("Event earnings exceed safe integer range");
          totals.set(asset, total);
          const key = `${category}:${asset}`;
          const source = sources.get(key) ?? {category, asset, net: 0}; source.net += row.net; sources.set(key, source);
          const monthKey = `${month}:${asset}`;
          const period = months.get(monthKey) ?? {month, asset, net: 0}; period.net += row.net; months.set(monthKey, period);
        }
        const balances = event ? null : await allBalances(session, vendor);
        summary = {timeZone, balances, totals: [...totals.values()], sources: [...sources.values()], months: [...months.values()].sort((a, b) => a.month.localeCompare(b.month))};
      });
      if (!summary) throw new Error("Event summary transaction completed without a result");
      return summary;
    } finally { await session.endSession(); }
  }
  static async dashboard(vendorId: string, requestedTimeZone?: string | null) {
    const timeZone = requestedTimeZone === null ? null : reportingTimeZone(requestedTimeZone);
    const [policy, terms] = await Promise.all([
      ticketPolicy(),
      contributionPolicy(),
    ]);
    const version = await growthPolicyAt();
    const vendor = new Types.ObjectId(vendorId);
    const session = await mongoose.startSession();
    let snapshot!: {
      balance: {
        asset: GrowthAsset;
        pending: number;
        available: number;
        reserved: number;
        redeemed: number;
        debt: number;
      };
      credits: Array<{
        asset: GrowthAsset;
        pending: number;
        available: number;
        reserved: number;
        redeemed: number;
        debt: number;
      }>;
      stats: {
        grossPoints: number;
        netPoints: number;
        reversedPoints: number;
        qualifyingTickets: number;
        qualifyingSales: number;
        registeredCustomers: number;
        guestSales: number;
        lastProcessedAt: Date | null;
      };
      months: Array<{ month: string; points: number; tickets: number }>;
      spendByCurrency: Array<{ currency: string; cents: number }>;
      nextClearAt: Date | null;
      contributionSources: Array<{
        category: string;
        asset: GrowthAsset;
        gross: number;
        net: number;
        introducedNet: number;
      }>;
      audience: {
        usersInfluenced: number;
        roleTransactions: Array<{ role: string; count: number }>;
        cohortMinimum: number;
        spendDetailVisible: boolean;
      };
      hasDebt: boolean;
    };
    try {
      await session.withTransaction(async () => {
        const accounts = await GrowthAccount.find({ vendorId: vendor })
          .session(session)
          .lean();
        const rows = await GrowthJournal.aggregate<{
          _id: { asset: GrowthAsset; bucket: string };
          total: number;
        }>([
          { $match: { vendorId: vendor } },
          { $unwind: "$postings" },
          {
            $group: {
              _id: { asset: "$asset", bucket: "$postings.account" },
              total: { $sum: "$postings.delta" },
            },
          },
        ]).session(session);
        const awards = await GrowthAward.find({ vendorId: vendor })
          .session(session)
          .lean();
        const contributions = await GrowthContribution.find({
          "grants.vendorId": vendor,
        })
          .session(session)
          .lean();
        const exchanges = await GrowthDelivery.find({
          vendorId: vendor,
          kind: "credit-exchange",
        })
          .session(session)
          .lean();
        const assets = GROWTH_ASSETS.map((asset) => {
          const a = accounts.find((v) => v.asset === asset);
          const ledger = rows.filter((v) => v._id.asset === asset);
          const ticketEntitlement = asset === "points" ? awards.reduce((sum, award) => sum + award.currentPoints, 0) : 0;
          const sharedEntitlement = contributions.reduce((sum, contribution) => sum + contribution.grants.filter(grant => String(grant.vendorId) === vendorId && grant.asset === asset).reduce((n, grant) => n + grant.current, 0), 0);
          const exchanged = exchanges.filter(exchange => exchange.asset === asset).reduce((sum, exchange) => sum + exchange.amount, 0);
          return reconcileAsset(asset, a, ledger.map(row => ({bucket: row._id.bucket, total: row.total})), ticketEntitlement + sharedEntitlement + exchanged);
        });
        const point = assets.find((a) => a.asset === "points")!;
        const credits = assets.filter((a) => a.asset !== "points");
        const pointGrants = contributions.flatMap((c) =>
          c.grants.filter(
            (g) => String(g.vendorId) === vendorId && g.asset === "points",
          ),
        );
        const grossPoints =
          awards.reduce((s, a) => s + a.grossPoints, 0) +
          pointGrants.reduce((s, g) => s + g.gross, 0);
        const netPoints =
          awards.reduce((s, a) => s + a.currentPoints, 0) +
          pointGrants.reduce((s, g) => s + g.current, 0);
        const buyers = new Set(
          awards
            .filter((a) => a.buyerId && a.currentTicketCount > 0)
            .map((a) => String(a.buyerId)),
        );
        const spend = new Map<string, number>();
        for (const a of awards)
          spend.set(a.currency, (spend.get(a.currency) ?? 0) + a.netSpendCents);
        const months = new Map<
          string,
          { month: string; points: number; tickets: number }
        >();
        for (const a of timeZone ? awards : []) {
          const month = localMonth(a.earnedAt, timeZone!);
          const m = months.get(month) ?? { month, points: 0, tickets: 0 };
          m.points += a.currentPoints;
          m.tickets += a.currentTicketCount;
          months.set(month, m);
        }
        for (const c of timeZone ? contributions : []) {
          const month = localMonth(c.earnedAt, timeZone!);
          const m = months.get(month) ?? { month, points: 0, tickets: 0 };
          m.points += c.grants
            .filter(
              (g) => String(g.vendorId) === vendorId && g.asset === "points",
            )
            .reduce((s, g) => s + g.current, 0);
          months.set(month, m);
        }
        const sources = new Map<
          string,
          { category: string; asset: GrowthAsset; gross: number; net: number; introducedNet: number }
        >();
        for (const c of contributions)
          for (const g of c.grants.filter(
            (g) => String(g.vendorId) === vendorId,
          )) {
            const key = `${c.category}:${g.asset}`;
            const row = sources.get(key) ?? {
              category: c.category,
              asset: g.asset,
              gross: 0,
              net: 0,
              introducedNet: 0,
            };
            row.gross += g.gross;
            row.net += g.current;
            if (c.roles.some(r => String(r.vendorId) === vendorId && r.role === "originator")) row.introducedNet += g.current;
            sources.set(key, row);
          }
        const roleStats = new Map<string, number>();
        for (const c of contributions)
          for (const r of c.roles.filter(
            (r) => String(r.vendorId) === vendorId,
          ))
            roleStats.set(r.role, (roleStats.get(r.role) ?? 0) + 1);
        const influence = new Set(
          contributions
            .filter(
              (c) =>
                c.buyerId &&
                c.grants.some(
                  (g) => String(g.vendorId) === vendorId && g.current > 0,
                ),
            )
            .map((c) => String(c.buyerId)),
        );
        const clearDates = [
          ...awards
            .filter((a) => !a.cleared && a.currentPoints > 0)
            .map((a) => a.clearAt),
          ...contributions
            .filter((c) =>
              c.grants.some(
                (g) =>
                  String(g.vendorId) === vendorId &&
                  g.asset === "points" &&
                  !g.cleared &&
                  g.current > 0,
              ),
            )
            .map((c) => c.clearAt),
        ];
        snapshot = {
          balance: point,
          credits,
          stats: {
            grossPoints,
            netPoints,
            reversedPoints: grossPoints - netPoints,
            qualifyingTickets: awards.reduce(
              (s, a) => s + a.currentTicketCount,
              0,
            ),
            qualifyingSales: awards.filter((a) => a.currentTicketCount > 0)
              .length,
            registeredCustomers: buyers.size,
            guestSales: awards.filter(
              (a) => !a.buyerId && a.currentTicketCount > 0,
            ).length,
            lastProcessedAt:
              [
                ...awards.map((a) => a.processedAt),
                ...contributions.map((c) => c.processedAt),
              ].sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
          },
          months: [...months.values()].sort((a, b) =>
            a.month.localeCompare(b.month),
          ),
          spendByCurrency: [...spend].map(([currency, cents]) => ({
            currency,
            cents,
          })),
          nextClearAt:
            clearDates.sort((a, b) => a.getTime() - b.getTime())[0] ?? null,
          contributionSources: [...sources.values()],
          audience: {
            usersInfluenced: influence.size,
            roleTransactions: [...roleStats].map(([role, count]) => ({
              role,
              count,
            })),
            cohortMinimum: 5,
            spendDetailVisible: influence.size >= 5,
          },
          hasDebt: assets.some((a) => a.debt > 0),
        };
      });
    } finally {
      await session.endSession();
    }
    const [
      events,
      redemptions,
      redemptionCount,
      issues,
      candidates,
      links,
      origins,
      level,
      partnerships,
      catalogue,
    ] = await Promise.all([
      Event.find({
        vendorId: vendor,
        status: { $in: ["published", "ongoing"] },
      })
        .select("name currency")
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      GrowthRedemption.find({ vendorId: vendor })
        .sort({ createdAt: -1, _id: -1 })
        .limit(50)
        .lean(),
      GrowthRedemption.countDocuments({ vendorId: vendor }),
      GrowthIssue.find(growthIssuesFor(vendorId))
        .select("saleId message attempts")
        .limit(10)
        .lean(),
      TicketRewardsService.candidates(vendorId, 1),
      GrowthLink.find({ vendorId: vendor })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      GrowthOrigin.countDocuments({ vendorId: vendor }),
      growthLevel(vendorId),
      GrowthPartnership.find({ vendorId: vendor }).lean(),
      growthCatalogue(vendorId),
    ]);
    return {
      ...snapshot,
      months: timeZone ? snapshot.months : null,
      reportingTimeZone: timeZone,
      monthlyReportingAvailable: timeZone !== null,
      policy: {
        key: version.key,
        startsAt: terms.startsAt,
        ticketStartsAt: policy.startsAt,
        pointsPerTicket: version.pointsPerTicket,
        holdSeconds: version.holdSeconds,
        environment: process.env["NODE_ENV"] === "production" ? "production" : "dev",
        currencyCreditsEnabled: true,
        acquisitionEnabled: true,
        tierMultipliersEnabled: true,
        paused: terms.paused,
        terms: version.rates,
        active: !terms.paused,
      },
      catalogue,
      events: events.map((e) => ({
        id: String(e._id),
        name: e.name,
        currency: e.currency,
      })),
      redemptions: redemptions.map((r) => ({
        id: String(r._id),
        offerName: r.offerName,
        eventName: r.eventName,
        amount: r.amount,
        asset: r.asset,
        status: r.status,
        createdAt: r.createdAt,
        completedAt: r.completedAt,
        completionReference: r.completionReference,
        deliveryId: r.deliveryId ? String(r.deliveryId) : undefined,
      })),
      redemptionCount,
      links: links.map(GrowthAttributionService.linkView),
      introducedUsers: origins,
      level,
      partnerships,
      processing: {
        failedSales: await GrowthIssue.countDocuments(
          growthIssuesFor(vendorId),
        ),
        hasMoreToSync:
          candidates.length > 0 ||
          (await ContributionRewardsService.hasPending()),
        issues: issues.map((i) => ({
          saleId: String(i.saleId),
          message: i.message,
          attempts: i.attempts,
        })),
      },
    };
  }
  private static async filter(
    vendorId: string | undefined,
    input: GrowthActivityFilter,
  ) {
    const timeZone = reportingTimeZone(input.timeZone);
    if ((input.sort === "highest" || input.sort === "lowest") && !input.asset) throw new HttpError(400, "Choose one reward asset before sorting amounts");
    const vendor = vendorId ? new Types.ObjectId(vendorId) : undefined;
    const [sources, awards] = await Promise.all([
      GrowthContribution.find(vendor ? { "grants.vendorId": vendor } : {}).select("sourceKey category grants").lean(),
      GrowthAward.find(vendor ? { vendorId: vendor } : {}).select("saleId cleared currentPoints").lean(),
    ]);
    const awardStatus = (cleared: boolean, current: number) => current <= 0 ? "reversed" : cleared ? "cleared" : "pending";
    const statusBySale = new Map(awards.map(a => [String(a.saleId), awardStatus(a.cleared, a.currentPoints)]));
    const statusBySource = new Map<string, string>();
    for (const source of sources) for (const grant of source.grants) {
      if (!vendorId || String(grant.vendorId) === vendorId) statusBySource.set(`${grant.vendorId}:${source.sourceKey}:${grant.asset}`, awardStatus(grant.cleared, grant.current));
    }
    const sourceByKey = new Map(sources.map(row => [row.sourceKey, row.category]));
    const filter: FilterQuery<GrowthJournalRecord> = vendor ? {vendorId: vendor} : {};
    if (input.eventId) filter.eventId = new Types.ObjectId(input.eventId);
    if (input.kind) filter.kind = input.kind;
    if (input.asset) filter.asset = input.asset;
    const conditions: FilterQuery<GrowthJournalRecord>[] = [];
    if (input.status) {
      const kind = STATUS_KINDS[input.status];
      if (!kind) throw new HttpError(400, "Unknown earnings status filter");
      const awardConditions: FilterQuery<GrowthJournalRecord>[] = [];
      for (const award of awards) if (statusBySale.get(String(award.saleId)) === input.status)
        awardConditions.push({ saleId: award.saleId, sourceKey: { $exists: false } });
      for (const source of sources) for (const grant of source.grants) {
        if ((!vendorId || String(grant.vendorId) === vendorId) && statusBySource.get(`${grant.vendorId}:${source.sourceKey}:${grant.asset}`) === input.status)
          awardConditions.push({ vendorId: grant.vendorId, sourceKey: source.sourceKey, asset: grant.asset });
      }
      if (input.status === "cleared") awardConditions.push({ sourceKey: /^exchange:/ });
      conditions.push({ $or: [{ kind }, ...(awardConditions.length ? [{ kind: "award", $or: awardConditions }] : [])] });
      if (input.status === "pending") conditions[conditions.length - 1] = { kind: "award", $or: awardConditions.length ? awardConditions : [{ _id: { $exists: false } }] };
    }
    if (input.source === "reversals") conditions.push({ kind: "reversal" });
    else if (input.source === "redeemed") conditions.push({ kind: "fulfil" });
    else if (input.source) {
      const categories = SOURCE_CATEGORIES[input.source];
      if (!categories) throw new HttpError(400, "Unknown earnings source filter");
      const keys = sources.filter(row => categories.includes(row.category)).map(row => row.sourceKey);
      conditions.push(input.source === "tickets"
        ? { $or: [{ sourceKey: { $in: keys } }, { saleId: { $exists: true }, sourceKey: { $exists: false } }] }
        : { sourceKey: { $in: keys } });
    }
    if (conditions.length) filter.$and = conditions;
    if (input.from || input.to)
      filter.createdAt = {
        ...(input.from
          ? { $gte: localDayBoundary(input.from, timeZone) }
          : {}),
        ...(input.to ? { $lt: localDayBoundary(input.to, timeZone, true) } : {}),
      };
    if (input.search) {
      const escaped = input.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.$or = [
        { eventName: { $regex: escaped, $options: "i" } },
        { saleRef: { $regex: escaped, $options: "i" } },
        { note: { $regex: escaped, $options: "i" } },
      ];
    }
    return { filter, sourceByKey, statusBySale, statusBySource, timeZone };
  }
  static async activity(vendorId: string | undefined, input: GrowthActivityFilter) {
    await ticketPolicy();
    const { filter, sourceByKey, statusBySale, statusBySource, timeZone } = await this.filter(vendorId, input);
    const sort: Record<string, 1 | -1> = input.sort === "oldest" ? { createdAt: 1, _id: 1 }
      : input.sort === "highest" ? { amount: -1, createdAt: -1, _id: -1 }
      : input.sort === "lowest" ? { amount: 1, createdAt: -1, _id: -1 }
      : { createdAt: -1, _id: -1 };
    const [rows, total] = await Promise.all([
      GrowthJournal.find(filter)
        .sort(sort)
        .skip((input.page - 1) * input.limit)
        .limit(input.limit)
        .lean(),
      GrowthJournal.countDocuments(filter),
    ]);
    return {
      timeZone,
      entries: rows.map((r) => ({
        id: String(r._id),
        kind: r.kind,
        status: (() => {
          if (r.kind !== "award") return ({ clear: "cleared", reversal: "reversed", reserve: "reserved", fulfil: "redeemed", release: "released" } as Record<string, string>)[r.kind];
          const status = r.sourceKey?.startsWith("exchange:") ? "cleared" : r.sourceKey ? statusBySource.get(`${r.vendorId}:${r.sourceKey}:${r.asset}`) : statusBySale.get(String(r.saleId));
          if (!status) throw new Error("Reward status metadata is missing; history is unavailable until repaired");
          return status;
        })(),
        asset: r.asset,
        amount: r.amount,
        postings: r.postings,
        roles: r.roles,
        sourceKey: r.sourceKey,
        source: (() => {
          if (!r.sourceKey) return r.saleId ? "ticket" : "redemption";
          if (r.sourceKey.startsWith("exchange:")) return "credit exchange";
          const category = sourceByKey.get(r.sourceKey);
          if (!category) throw new Error("Reward source metadata is missing; history is unavailable until repaired");
          return category;
        })(),
        saleRef: r.saleRef,
        eventName: r.eventName,
        note: r.note,
        createdAt: r.createdAt,
      })),
      total,
      page: input.page,
      limit: input.limit,
    };
  }
  static async exportActivity(vendorId: string | undefined, input: GrowthActivityFilter) {
    const result = await this.activity(vendorId, {
      ...input,
      page: 1,
      limit: 10001,
    });
    if (result.total > 10000)
      throw new HttpError(
        400,
        "Narrow the export date range to at most 10,000 entries",
      );
    return (
      "\uFEFF" +
      ExportService.arrayToCSV([
        [
          "Journal reference",
          `Date (${result.timeZone})`,
          "Kind",
          "Status",
          "Source",
          "Event",
          "Sale",
          "Amount (integer units)",
          "Asset",
          "Roles",
          "Postings",
          "Note",
        ],
        ...result.entries.map((e) => [
          e.id,
          new Date(e.createdAt).toLocaleString("en-GB", { timeZone: result.timeZone }),
          e.kind,
          e.status,
          e.source,
          e.eventName,
          e.saleRef ?? "",
          e.amount,
          e.asset,
          (e.roles ?? []).join(", "),
          JSON.stringify(e.postings),
          e.note,
        ]),
      ])
    );
  }
}
