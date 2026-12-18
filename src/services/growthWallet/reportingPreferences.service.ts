import { Vendor } from "@models/vendor.model";
import { HttpError } from "@utils/httpError.util";
import { reportingTimeZone } from "./reporting.util";

export type ReportingPreferences = { currency: "SZL" | "ZAR"; timeZone: string };

export class ReportingPreferencesService {
  static async get(vendorId: string): Promise<ReportingPreferences | null> {
    const vendor = await Vendor.findById(vendorId).select("apps.tickets").lean();
    if (!vendor) throw new HttpError(404, "Organiser account not found");
    if (!vendor.apps?.tickets || typeof vendor.apps.tickets !== "object") throw new Error("Invalid organiser account configuration");
    const value = vendor.apps.tickets.reportingPreferences;
    if (value === undefined) return null;
    if (!value || !["SZL", "ZAR"].includes(value.currency) || typeof value.timeZone !== "string") throw new Error("Invalid saved reporting preferences");
    try {
      if (reportingTimeZone(value.timeZone) !== value.timeZone) throw new Error("Noncanonical timezone");
    } catch { throw new Error("Invalid saved reporting preferences"); }
    return value;
  }
  static async require(vendorId: string): Promise<ReportingPreferences> {
    const preferences = await this.get(vendorId);
    if (!preferences) throw new HttpError(409, "Choose reporting currency and timezone to view reports");
    return preferences;
  }
  static async save(vendorId: string, preferences: ReportingPreferences): Promise<ReportingPreferences> {
    await this.get(vendorId);
    const value = { currency: preferences.currency, timeZone: reportingTimeZone(preferences.timeZone) };
    const vendor = await Vendor.findByIdAndUpdate(vendorId, { $set: { "apps.tickets.reportingPreferences": value } }, { new: true, runValidators: true }).select("_id").lean();
    if (!vendor) throw new HttpError(404, "Organiser account not found");
    return value;
  }
}
