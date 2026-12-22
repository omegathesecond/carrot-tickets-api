import { growthPolicyInputSchema, publishGrowthPolicy } from "@services/growthWallet/policy.service";
import { Request, Response } from "express";
import Joi from "joi";
import {
  hexId,
  failWithHttpError,
  requireRouteParam,
} from "@utils/controllerHelpers.util";
import { ApiResponseUtil } from "@utils/apiResponse.util";
import { HttpError } from "@utils/httpError.util";
import { ReportingPreferencesService, ReportingPreferences } from "@services/growthWallet/reportingPreferences.service";
import { GrowthAudienceService } from "@services/growthWallet/audience.service";
import { GrowthWalletQueryService } from "@services/growthWallet/query.service";
import { GrowthRedemptionService } from "@services/growthWallet/redemption.service";
import { TicketRewardsService } from "@services/growthWallet/ticketRewards.service";
import { GROWTH_ASSETS } from "@interfaces/growthWallet.interface";
import { GrowthAttributionService } from "@services/growthWallet/attribution.service";
import { GrowthAdminService } from "@services/growthWallet/admin.service";
import { assertGrowthEnabled } from "@services/growthWallet/policy.service";
import { Event } from "@models/event.model";
import { Vendor } from "@models/vendor.model";
import { Types } from "mongoose";
import { GrowthAccount, GrowthAward, GrowthRedemption } from "@models/growthWallet.model";
import { GrowthAdminAudit } from "@models/growthAdminAudit.model";
import { GrowthContribution, GrowthLink, GrowthOrigin, GrowthTouch, GrowthSettlement } from "@models/growthContribution.model";
import { growthLevel } from "@services/growthWallet/levels.service";

const id = Joi.string().hex().length(24).required();
const dates = Joi.string()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value, helpers) =>
    Number.isNaN(Date.parse(value + "T00:00:00Z")) ||
    new Date(value + "T00:00:00Z").toISOString().slice(0, 10) !== value
      ? helpers.error("any.invalid")
      : value,
  );
import { EARNINGS_SOURCES, STATUS_KINDS, reportingTimeZone, localDayBoundary } from "@services/growthWallet/reporting.util";
const timeZone = Joi.string().max(100).custom((value, helpers) => {
  try { return reportingTimeZone(value); } catch { return helpers.error("any.invalid"); }
});
const activitySchema = Joi.object({
  timeZone,
  source: Joi.string().valid(...EARNINGS_SOURCES),
  status: Joi.string().valid(...Object.keys(STATUS_KINDS)),
  sort: Joi.string().valid("newest", "oldest", "highest", "lowest"),
  page: Joi.number().integer().min(1).max(100000).default(1),
  limit: Joi.number().integer().min(1).max(100).default(10),
  asset: Joi.string().valid(...GROWTH_ASSETS),
  kind: Joi.string().valid(
    "award",
    "clear",
    "reversal",
    "reserve",
    "release",
    "fulfil",
  ),
  search: Joi.string().trim().max(100).allow(""),
  from: dates,
  to: dates,
}).custom((value, helpers) =>
  value.from && value.to && value.from > value.to
    ? helpers.error("any.invalid")
    : value,
);
const reserveSchema = Joi.object({
  offerId: Joi.string().max(50).required(),
  eventId: id,
  amount: Joi.number().integer().positive().required(),
  asset: Joi.string()
    .valid(...GROWTH_ASSETS)
    .required(),
  requestKey: Joi.string().guid({ version: "uuidv4" }).required(),
});
function validate<T>(schema: Joi.Schema, input: unknown): T {
  const result = schema.validate(input, { abortEarly: true });
  if (result.error)
    throw new HttpError(
      400,
      result.error.details[0]?.message || "Invalid Growth Wallet request",
    );
  return result.value as T;
}
function owner(req: Request): string {
  assertGrowthEnabled();
  const user = (
    req as Request & {
      ticketsUser?: {
        userType: string;
        vendorId?: string;
        authenticatedVia?: string;
      };
    }
  ).ticketsUser;
  const vendorId = hexId(user?.vendorId);
  if (
    !vendorId ||
    user?.userType !== "vendor" ||
    user.authenticatedVia === "service"
  )
    throw new HttpError(
      403,
      "Growth Wallet requires the authenticated organiser owner",
    );
  return vendorId;
}
export class GrowthWalletController {
  static async adminAudit(req: Request, res: Response) {
    try {
      assertGrowthEnabled();
      const input = validate<{eventId?: string; page: number}>(Joi.object({eventId: Joi.string().hex().length(24), page: Joi.number().integer().min(1).max(100000).default(1)}).unknown(false), req.query);
      if (input.eventId && !(await Event.exists({_id: input.eventId, vendorId: {$exists: true, $ne: null}}))) throw new HttpError(404, "Organiser event not found");
      const filter = input.eventId ? {eventId: new Types.ObjectId(input.eventId)} : {};
      const rows = await GrowthAdminAudit.find(filter).sort({createdAt: -1, _id: -1}).skip((input.page - 1) * 50).limit(51).lean();
      return ApiResponseUtil.success(res, {entries: rows.slice(0, 50).map(row => ({id: String(row._id), actorId: String(row.actorId), eventId: String(row.eventId), targetId: String(row.targetId), action: row.action, currency: row.currency, previousAmount: row.previousAmount, amount: row.amount, createdAt: row.createdAt})), page: input.page, hasMore: rows.length > 50});
    } catch (error) { return failWithHttpError(res, error, "Growth Wallet audit history failed"); }
  }
  static async levels(req: Request, res: Response) {
    try {
      assertGrowthEnabled();
      const { search, page, eventId } = validate<{ search: string; page: number; eventId?: string }>(
        Joi.object({ search: Joi.string().trim().max(100).allow("").default(""), page: Joi.number().integer().min(1).max(10000).default(1), eventId: Joi.string().hex().length(24) }).unknown(false), req.query,
      );
      const eventFilter = eventId ? { _id: new Types.ObjectId(eventId) } : {};
      const vendorIds = await Event.distinct("vendorId", { ...eventFilter, vendorId: { $exists: true, $ne: null } });
      if (eventId && vendorIds.length === 0) throw new HttpError(404, "Organiser event not found");
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const vendors = await Vendor.find({ _id: { $in: vendorIds }, ...(search ? { businessName: new RegExp(escaped, "i") } : {}) })
        .select("businessName").sort({ businessName: 1, _id: 1 }).skip((page - 1) * 50).limit(51).lean();
      const rows = await Promise.all(vendors.slice(0, 50).map(async vendor => {
        const vendorId = String(vendor._id);
        const [level, points] = await Promise.all([
          growthLevel(vendorId),
          GrowthAccount.findOne({ vendorId: vendor._id, asset: "points" }).lean(),
        ]);
        let eventContribution: {qualifyingTickets: number; ticketPoints: number; contributionPoints: number} | null = null;
        if (eventId) {
          const event = new Types.ObjectId(eventId);
          const [ticketTotals, otherPoints] = await Promise.all([
            GrowthAward.aggregate([{$match: {vendorId: vendor._id, eventId: event}}, {$group: {_id: null, tickets: {$sum: "$currentTicketCount"}, points: {$sum: "$currentPoints"}}}]),
            GrowthContribution.aggregate([{$match: {eventId: event, "grants.vendorId": vendor._id}}, {$unwind: "$grants"}, {$match: {"grants.vendorId": vendor._id, "grants.asset": "points"}}, {$group: {_id: null, points: {$sum: "$grants.current"}}}]),
          ]);
          eventContribution = {qualifyingTickets: ticketTotals[0]?.tickets ?? 0, ticketPoints: ticketTotals[0]?.points ?? 0, contributionPoints: otherPoints[0]?.points ?? 0};
        }
        return { organizer: { id: vendorId, name: vendor.businessName }, level, points: points ? points.pending + points.available + points.reserved + points.redeemed : 0, lastLevelChange: null, eventContribution };
      }));
      return ApiResponseUtil.success(res, { organizers: rows, page, hasMore: vendors.length > 50 });
    } catch (error) {
      return failWithHttpError(res, error, "Growth Wallet levels failed");
    }
  }
  static async adminEarnings(req: Request, res: Response) {
    try {
      assertGrowthEnabled();
      const query = validate<{eventId?: string; organizerId?: string; from?: string; to?: string; timeZone: string}>(Joi.object({eventId: Joi.string().hex().length(24), organizerId: Joi.string().hex().length(24), from: dates, to: dates, timeZone: timeZone.default("UTC")}).custom((value, helpers) => value.from && value.to && value.from > value.to ? helpers.error("any.invalid") : value).unknown(false), req.query);
      const event = query.eventId ? await Event.findById(query.eventId).select("vendorId").lean() : null;
      if (query.eventId && !event?.vendorId) throw new HttpError(404, "Organiser event not found");
      if (query.organizerId && !(await Event.exists({vendorId: query.organizerId, ...(query.eventId ? {_id: query.eventId} : {})}))) throw new HttpError(404, "Organiser event not found");
      const preferences = event?.vendorId ? await ReportingPreferencesService.require(String(event.vendorId)) : null;
      return ApiResponseUtil.success(res, await GrowthWalletQueryService.earningsSummary(event?.vendorId ? String(event.vendorId) : query.organizerId, query.eventId, preferences?.timeZone ?? query.timeZone, query.from, query.to));
    } catch (error) { return failWithHttpError(res, error, "Growth Wallet earnings summary failed"); }
  }
  static async adminSettlements(req: Request, res: Response) {
    try {
      assertGrowthEnabled();
      const input = validate<{eventId?: string; from?: string; to?: string; timeZone: string; page: number}>(Joi.object({eventId: Joi.string().hex().length(24), from: dates, to: dates, timeZone: timeZone.default("UTC"), page: Joi.number().integer().min(1).max(100000).default(1)}).custom((value, helpers) => value.from && value.to && value.from > value.to ? helpers.error("any.invalid") : value).unknown(false), req.query);
      const event = input.eventId ? await Event.findById(input.eventId).select("vendorId").lean() : null;
      if (input.eventId && !event?.vendorId) throw new HttpError(404, "Organiser event not found");
      const preferences = event?.vendorId ? await ReportingPreferencesService.require(String(event.vendorId)) : null;
      const zone = preferences?.timeZone ?? input.timeZone;
      const filter = {...(input.eventId ? {eventId: new Types.ObjectId(input.eventId)} : {}), ...(input.from || input.to ? {purchasedAt: {...(input.from ? {$gte: localDayBoundary(input.from, zone)} : {}), ...(input.to ? {$lt: localDayBoundary(input.to, zone, true)} : {})}} : {})};
      const [rows, total] = await Promise.all([GrowthSettlement.find(filter).sort({purchasedAt: -1, _id: -1}).skip((input.page - 1) * 50).limit(50).lean(), GrowthSettlement.countDocuments(filter)]);
      const events = await Event.find({_id: {$in: rows.map(row => row.eventId)}}).select("name vendorId").lean();
      const names = new Map(events.filter(row => row.vendorId).map(row => [String(row._id), row.name]));
      if (rows.some(row => !names.has(String(row.eventId)))) throw new Error("Settlement event metadata is missing; reporting is unavailable until repaired");
      if (rows.some(row => !Number.isSafeInteger(row.spendCents) || !Number.isSafeInteger(row.refundedCents) || row.refundedCents < 0 || row.refundedCents > row.spendCents)) throw new Error("Settlement refund data is invalid; reporting is unavailable until repaired");
      return ApiResponseUtil.success(res, {timeZone: zone, total, page: input.page, limit: 50, settlements: rows.map(row => ({id: String(row._id), eventId: String(row.eventId), eventName: names.get(String(row.eventId)), reference: row.reference, category: row.category, currency: row.currency, spendCents: row.spendCents, refundedCents: row.refundedCents, status: row.status, purchasedAt: row.purchasedAt, evidence: row.evidence}))});
    } catch (error) { return failWithHttpError(res, error, "Growth Wallet settlements failed"); }
  }
  static async adminRedemptions(req: Request, res: Response) {
    try {
      assertGrowthEnabled();
      const input = validate<{eventId?: string; organizerId?: string; page: number; limit: number; status?: string; from?: string; to?: string; timeZone: string}>(Joi.object({eventId: Joi.string().hex().length(24), organizerId: Joi.string().hex().length(24), page: Joi.number().integer().min(1).max(100000).default(1), limit: Joi.number().integer().min(1).max(100).default(10), status: Joi.string().valid("reserved", "fulfilled", "cancelled"), from: dates, to: dates, timeZone: timeZone.default("UTC")}).custom((value, helpers) => value.from && value.to && value.from > value.to ? helpers.error("any.invalid") : value).unknown(false), req.query);
      const events = await Event.find({...(input.eventId ? {_id: input.eventId} : {}), ...(input.organizerId ? {vendorId: input.organizerId} : {vendorId: {$exists: true, $ne: null}})}).select("_id vendorId").lean();
      if (input.eventId && !events.length) throw new HttpError(404, "Organiser event not found");
      const preferences = input.eventId ? await ReportingPreferencesService.require(String(events[0]!.vendorId)) : null;
      const zone = preferences?.timeZone ?? input.timeZone;
      const filter = {eventId: {$in: events.map(event => event._id)}, ...(input.eventId ? {vendorId: events[0]!.vendorId} : input.organizerId ? {vendorId: new Types.ObjectId(input.organizerId)} : {}), ...(input.status ? {status: input.status} : {}), ...(input.from || input.to ? {createdAt: {...(input.from ? {$gte: localDayBoundary(input.from, zone)} : {}), ...(input.to ? {$lt: localDayBoundary(input.to, zone, true)} : {})}} : {})};
      const [requests, total, totals] = await Promise.all([
        GrowthRedemption.find(filter).sort({createdAt: -1, _id: -1}).skip((input.page - 1) * input.limit).limit(input.limit).lean(), GrowthRedemption.countDocuments(filter), GrowthRedemption.aggregate([{$match: filter}, {$group: {_id: {status: "$status", asset: "$asset"}, count: {$sum: 1}, amount: {$sum: "$amount"}}}]),
      ]);
      const vendors = await Vendor.find({_id: {$in: requests.map(row => row.vendorId)}}).select("businessName").lean();
      const names = new Map(vendors.map(vendor => [String(vendor._id), vendor.businessName]));
      return ApiResponseUtil.success(res, {timeZone: zone, availableBalance: null, requests: requests.map(r => ({id: String(r._id), organizer: {id: String(r.vendorId), name: names.get(String(r.vendorId)) ?? null}, offerName: r.offerName, asset: r.asset, amount: r.amount, status: r.status, createdAt: r.createdAt, completedAt: r.completedAt, completionReference: r.completionReference})), total, page: input.page, limit: input.limit, totals: totals.map(row => ({status: row._id.status, asset: row._id.asset, count: row.count, amount: row.amount}))});
    } catch (error) { return failWithHttpError(res, error, "Growth Wallet redemption history failed"); }
  }
  static async adminAudience(req: Request, res: Response) {
    try {
      assertGrowthEnabled();
      const input = validate<{eventId?: string; timeZone: string; currency?: "SZL" | "ZAR"; linkPage: number; from?: string; to?: string}>(Joi.object({eventId: Joi.string().hex().length(24), timeZone: timeZone.default("UTC"), currency: Joi.string().valid("SZL", "ZAR"), from: dates, to: dates, linkPage: Joi.number().integer().min(1).max(100000).default(1)}).custom((value, helpers) => value.from && value.to && value.from > value.to ? helpers.error("any.invalid") : value).unknown(false), req.query);
      const event = input.eventId ? await Event.findById(input.eventId).select("vendorId").lean() : null;
      if (input.eventId && !event?.vendorId) throw new HttpError(404, "Organiser event not found");
      const preferences = event?.vendorId ? await ReportingPreferencesService.require(String(event.vendorId)) : null;
      const vendors = event?.vendorId ? [String(event.vendorId)] : (await Event.distinct("vendorId", {vendorId: {$exists: true, $ne: null}})).map(String);
      const ids = vendors.map(id => new Types.ObjectId(id));
      const eventFilter = input.eventId ? {eventId: new Types.ObjectId(input.eventId)} : {};
      const zone = preferences?.timeZone ?? input.timeZone;
      const currency = input.currency ?? preferences?.currency ?? "SZL";
      const dateRange = {...(input.from ? {$gte: localDayBoundary(input.from, zone)} : {}), ...(input.to ? {$lt: localDayBoundary(input.to, zone, true)} : {})};
      const bounded = (field: string) => Object.keys(dateRange).length ? {[field]: dateRange} : {};
      const [report, links, roles] = await Promise.all([
        GrowthAudienceService.reportScope(vendors, preferences?.timeZone ?? input.timeZone, new Date(), input.eventId, "superAdmin", {from: input.from, to: input.to}, currency),
        GrowthLink.aggregate([
          {$match: {vendorId: {$in: ids}, ...eventFilter}}, {$sort: {createdAt: -1, _id: -1}}, {$skip: (input.linkPage - 1) * 50}, {$limit: 51}, {$project: {name: 1, active: 1, eventId: 1}},
        ]).option({maxTimeMS: 30000}),
        GrowthContribution.aggregate([{$match: {...eventFilter, currency, ...bounded("earnedAt"), "roles.vendorId": {$in: ids}}}, {$unwind: "$roles"}, {$match: {"roles.vendorId": {$in: ids}}}, {$group: {_id: "$roles.role", count: {$sum: 1}}}, {$sort: {_id: 1}}]).option({maxTimeMS: 30000}),
      ]);
      const linkIds = links.slice(0, 50).map(link => link._id);
      const [origins, touches] = await Promise.all([
        GrowthOrigin.aggregate([{$match: {linkId: {$in: linkIds}, ...bounded("introducedAt")}}, {$group: {_id: "$linkId", count: {$sum: 1}}}]).option({maxTimeMS: 30000}),
        GrowthTouch.aggregate([{$match: {linkId: {$in: linkIds}, ...bounded("touchedAt")}}, {$group: {_id: "$linkId", count: {$sum: 1}}}]).option({maxTimeMS: 30000}),
      ]);
      const counts = new Map(origins.map(row => [String(row._id), row.count]));
      const touchCounts = new Map(touches.map(row => [String(row._id), row.count]));
      return ApiResponseUtil.success(res, {...report, currency, scope: input.eventId ? {eventId: input.eventId} : {all: true}, attribution: {roles: roles.map(row => ({role: row._id, count: row.count})), links: links.slice(0, 50).map(link => {const introduced = counts.get(String(link._id)) ?? 0; return {id: String(link._id), name: link.name, active: link.active, eventId: String(link.eventId), introduced: introduced >= report.cohortMinimum ? introduced : null, touches: introduced >= report.cohortMinimum ? (touchCounts.get(String(link._id)) ?? 0) : null};}), page: input.linkPage, hasMore: links.length > 50}});
    } catch (error) { return failWithHttpError(res, error, "Growth Wallet audience failed"); }
  }
  static adminActivity(exportCsv: boolean) {
    return async (req: Request, res: Response) => {
      try {
        assertGrowthEnabled();
        const filter = validate<Parameters<typeof GrowthWalletQueryService.activity>[1]>(activitySchema.keys({eventId: Joi.string().hex().length(24)}).unknown(false), req.query);
        const event = filter.eventId ? await Event.findById(filter.eventId).select("vendorId").lean() : null;
        if (filter.eventId && !event?.vendorId) throw new HttpError(404, "Organiser event not found");
        const vendorId = event?.vendorId ? String(event.vendorId) : undefined;
        const preferences = vendorId ? await ReportingPreferencesService.require(vendorId) : null;
        filter.timeZone = preferences?.timeZone ?? filter.timeZone ?? "UTC";
        if (exportCsv) {
          const csv = await GrowthWalletQueryService.exportActivity(vendorId, filter);
          return res.type("text/csv").setHeader("Content-Disposition", 'attachment; filename="carrot-rewards-ledger.csv"').send(csv);
        }
        return ApiResponseUtil.success(res, await GrowthWalletQueryService.activity(vendorId, filter));
      } catch (error) { return failWithHttpError(res, error, "Growth Wallet reward history failed"); }
    };
  }
  static async searchEvents(req: Request, res: Response) {
    try {
      const { search, page } = validate<{ search: string; page: number }>(
        Joi.object({ search: Joi.string().trim().max(100).allow("").default(""), page: Joi.number().integer().min(1).max(10000).default(1) }).unknown(false),
        req.query,
      );
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const expression = new RegExp(escaped, "i");
      const vendors = search ? await Vendor.find({ businessName: expression }).select("_id").lean() : [];
      const conditions: Record<string, unknown>[] = [
        { name: expression }, { eventId: expression },
        { vendorId: { $in: vendors.map(vendor => vendor._id) } },
      ];
      if (Types.ObjectId.isValid(search) && search.length === 24) conditions.push({ _id: new Types.ObjectId(search) });
      const events = await Event.find({ vendorId: { $exists: true, $ne: null }, ...(search ? { $or: conditions } : {}) })
        .select("name eventId vendorId posterUrl eventDate venue status currency")
        .populate("vendorId", "businessName")
        .sort({ eventDate: -1, _id: -1 }).skip((page - 1) * 50).limit(51).lean();
      return ApiResponseUtil.success(res, { events: events.slice(0, 50), page, hasMore: events.length > 50 });
    } catch (error) {
      return failWithHttpError(res, error, "Event search failed");
    }
  }
  static handle(
    action:
      | "preferences-get"
      | "preferences-save"
      | "dashboard"
      | "audience"
      | "activity"
      | "export"
      | "sync"
      | "reserve"
      | "cancel"
      | "link"
      | "link-status"
      | "partnership",
  ) {
    return async (req: Request, res: Response) => {
      try {
        const vendorId = owner(req);
        if (action === "preferences-get") return ApiResponseUtil.success(res, { preferences: await ReportingPreferencesService.get(vendorId) });
        if (action === "preferences-save") {
          const preferences = validate<ReportingPreferences>(Joi.object({ currency: Joi.string().valid("SZL", "ZAR").required(), timeZone: timeZone.required() }).unknown(false), req.body);
          return ApiResponseUtil.success(res, { preferences: await ReportingPreferencesService.save(vendorId, preferences) });
        }
        if (action === "link-status") {
          const target = hexId(requireRouteParam(req, "id"));
          if (!target) throw new HttpError(400, "Invalid invitation reference");
          const { active } = validate<{ active: boolean }>(
            Joi.object({ active: Joi.boolean().strict().required() }),
            req.body,
          );
          return ApiResponseUtil.success(
            res,
            await GrowthAttributionService.setLinkStatus(
              vendorId,
              target,
              active,
            ),
          );
        }
        if (action === "link") {
          const data = validate<{ eventId: string; name: string }>(
            Joi.object({
              eventId: id,
              name: Joi.string().trim().min(2).max(80).required(),
            }),
            req.body,
          );
          return ApiResponseUtil.created(
            res,
            await GrowthAttributionService.createLink(
              vendorId,
              data.eventId,
              data.name,
            ),
          );
        }
        if (action === "partnership") {
          const data = validate<{
            kind: "preferred" | "exclusive";
            note: string;
          }>(
            Joi.object({
              kind: Joi.string().valid("preferred", "exclusive").required(),
              note: Joi.string().trim().min(10).max(500).required(),
            }),
            req.body,
          );
          return ApiResponseUtil.created(
            res,
            await GrowthAttributionService.apply(
              vendorId,
              data.kind,
              data.note,
            ),
          );
        }
        if (action === "audience") {
          const preferences = await ReportingPreferencesService.require(vendorId);
          return ApiResponseUtil.success(res, { ...await GrowthAudienceService.report(vendorId, preferences.timeZone), currency: preferences.currency });
        }
        if (action === "dashboard") {
          const preferences = await ReportingPreferencesService.get(vendorId);
          return ApiResponseUtil.success(res, { ...await GrowthWalletQueryService.dashboard(vendorId, preferences.timeZone), reportingPreferences: preferences });
        }
        if (action === "sync")
          return ApiResponseUtil.success(
            res,
            await TicketRewardsService.reconcile(vendorId),
          );
        if (action === "reserve")
          return ApiResponseUtil.created(
            res,
            await GrowthRedemptionService.reserve(
              vendorId,
              validate(reserveSchema, req.body),
            ),
            "Points reserved; staff fulfilment is pending",
          );
        if (action === "cancel") {
          const requestId = hexId(requireRouteParam(req, "id"));
          if (!requestId)
            throw new HttpError(400, "Invalid redemption reference");
          return ApiResponseUtil.success(
            res,
            await GrowthRedemptionService.cancel(vendorId, requestId),
          );
        }
        const preferences = await ReportingPreferencesService.require(vendorId);
        const { timeZone: _ignoredTimeZone, ...reportQuery } = req.query;
        const filter = validate<
          Parameters<typeof GrowthWalletQueryService.activity>[1]
        >(activitySchema, reportQuery);
        filter.timeZone = preferences.timeZone;
        if (action === "export") {
          const csv = await GrowthWalletQueryService.exportActivity(
            vendorId,
            filter,
          );
          res
            .type("text/csv")
            .setHeader(
              "Content-Disposition",
              'attachment; filename="carrot-dev-rewards-ledger.csv"',
            );
          return res.send(csv);
        }
        return ApiResponseUtil.success(
          res,
          await GrowthWalletQueryService.activity(vendorId, filter),
        );
      } catch (error) {
        return failWithHttpError(res, error, "Growth Wallet request failed");
      }
    };
  }
  static admin(action: "dashboard" | "settle" | "refund" | "activation" | "rates" | "review") {
    return async (req: Request, res: Response) => {
      try {
        const actorId = owner(req);
        if (action === "dashboard")
          return ApiResponseUtil.success(
            res,
            await GrowthAdminService.dashboard(),
          );
        if (action === "settle") {
          const input = validate<
            Parameters<typeof GrowthAdminService.settle>[1]
          >(
            Joi.object({
              reference: Joi.string().trim().min(8).max(100).required(),
              eventId: id,
              buyerId: id,
              category: Joi.string()
                .valid(
                  "accommodation",
                  "transport",
                  "experience",
                  "restaurant",
                  "supplier",
                )
                .required(),
              currency: Joi.string().valid("SZL", "ZAR").required(),
              spendCents: Joi.number()
                .integer()
                .min(1)
                .max(100000000)
                .required(),
              marginCents: Joi.number()
                .integer()
                .min(0)
                .max(100000000)
                .required(),
              purchasedAt: Joi.string().isoDate().required(),
              evidence: Joi.string().trim().min(10).max(500).required(),
            }),
            req.body,
          );
          return ApiResponseUtil.created(
            res,
            await GrowthAdminService.settle(actorId, input),
          );
        }
        if (action === "rates") {
          return ApiResponseUtil.created(res, await publishGrowthPolicy(actorId, validate(growthPolicyInputSchema, req.body)));
        }
        if (action === "activation") {
          const {active, reason} = validate<{active: boolean; reason: string}>(Joi.object({active: Joi.boolean().strict().required(), reason: Joi.string().trim().min(10).max(500).required()}), req.body);
          return ApiResponseUtil.success(res, await GrowthAdminService.activate(actorId, active, reason));
        }
        const target = hexId(requireRouteParam(req, "id"));
        if (!target) throw new HttpError(400, "Invalid dev review reference");
        if (action === "refund") {
          const { refundedCents } = validate<{ refundedCents: number }>(
            Joi.object({
              refundedCents: Joi.number().integer().min(0).required(),
            }),
            req.body,
          );
          return ApiResponseUtil.success(
            res,
            await GrowthAdminService.refund(target, refundedCents, actorId),
          );
        }
        const { status } = validate<{ status: "approved" | "declined" }>(
          Joi.object({
            status: Joi.string().valid("approved", "declined").required(),
          }),
          req.body,
        );
        return ApiResponseUtil.success(
          res,
          await GrowthAdminService.review(target, actorId, status),
        );
      } catch (error) {
        return failWithHttpError(
          res,
          error,
          "Growth dev administration failed",
        );
      }
    };
  }
  static async fulfil(req: Request, res: Response) {
    try {
      const actorId = owner(req);
      const vendorId = hexId(requireRouteParam(req, "vendorId")),
        requestId = hexId(requireRouteParam(req, "id"));
      if (!vendorId || !requestId)
        throw new HttpError(400, "Invalid owner or redemption reference");
      const { reference } = validate<{ reference: string }>(
        Joi.object({
          reference: Joi.string().trim().min(10).max(200).required(),
        }),
        req.body,
      );
      return ApiResponseUtil.success(
        res,
        await GrowthRedemptionService.fulfil(
          vendorId,
          requestId,
          actorId,
          reference,
        ),
      );
    } catch (error) {
      return failWithHttpError(res, error, "Growth reward fulfilment failed");
    }
  }
}
