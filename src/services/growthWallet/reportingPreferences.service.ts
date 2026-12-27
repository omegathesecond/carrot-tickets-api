import { Vendor } from "@models/vendor.model";
import { Event } from "@models/event.model";
import { EventStatus } from "@interfaces/event.interface";
import { EVENT_TIMEZONE } from "@utils/eventTime.util";
import { HttpError } from "@utils/httpError.util";
import { reportingTimeZone } from "./reporting.util";

export type ReportingPreferences = { currency: "SZL" | "ZAR"; timeZone: string };

export class ReportingPreferencesService {
  static async get(vendorId: string): Promise<ReportingPreferences> {
    const vendor = await Vendor.findById(vendorId).select("apps.tickets").lean();
    if (!vendor) throw new HttpError(404, "Organiser account not found");
    if (!vendor.apps?.tickets || typeof vendor.apps.tickets !== "object") throw new Error("Invalid organiser account configuration");
    const value = vendor.apps.tickets.reportingPreferences;
    if (value === undefined) {
      // There is no primary-event field: prefer the nearest active/upcoming
      // published event, then the most recent past published/completed event.
      const now = new Date();
      const active = await Event.findOne({ vendorId, status: { $in: [EventStatus.PUBLISHED, EventStatus.ONGOING] }, endTime: { $gte: now } }).sort({ eventDate: 1, _id: 1 }).select("currency").lean();
      const event = active ?? await Event.findOne({ vendorId, status: { $in: [EventStatus.PUBLISHED, EventStatus.COMPLETED] }, endTime: { $lt: now } }).sort({ eventDate: -1, _id: -1 }).select("currency").lean();
      // Reuse the event schema's declared product currency default for a new organiser.
      const currency = event ? event.currency : Event.schema.path("currency").options.default;
      if (currency !== "SZL" && currency !== "ZAR") throw new Error("Invalid event currency for reporting");
      return { currency, timeZone: EVENT_TIMEZONE };
    }
    if (!value || !["SZL", "ZAR"].includes(value.currency) || typeof value.timeZone !== "string") throw new Error("Invalid saved reporting preferences");
    try {
      if (reportingTimeZone(value.timeZone) !== value.timeZone) throw new Error("Noncanonical timezone");
    } catch { throw new Error("Invalid saved reporting preferences"); }
    return value;
  }
  static async require(vendorId: string): Promise<ReportingPreferences> {
    return this.get(vendorId);
  }
  static async save(vendorId: string, preferences: ReportingPreferences): Promise<ReportingPreferences> {
    await this.get(vendorId);
    const value = { currency: preferences.currency, timeZone: reportingTimeZone(preferences.timeZone) };
    const vendor = await Vendor.findByIdAndUpdate(vendorId, { $set: { "apps.tickets.reportingPreferences": value } }, { new: true, runValidators: true }).select("_id").lean();
    if (!vendor) throw new HttpError(404, "Organiser account not found");
    return value;
  }
}
