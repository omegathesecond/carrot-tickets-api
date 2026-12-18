import { Vendor } from "@models/vendor.model";
import { HttpError } from "@utils/httpError.util";
import { reportingTimeZone } from "./reporting.util";
export interface GrowthReportingPreferences { currency: "SZL" | "ZAR"; timeZone: string }
export class GrowthReportingPreferencesService {
  static async get(vendorId: string): Promise<GrowthReportingPreferences | null> {
    const account = await Vendor.findById(vendorId).select("apps.tickets.reportingPreferences").lean();
    if (!account) throw new HttpError(404, "Organizer account not found");
    const preferences = account.apps.tickets.reportingPreferences;
    if (!preferences) return null;
    if (!["SZL", "ZAR"].includes(preferences.currency) || !preferences.timeZone) throw new Error("Account reporting preferences are invalid; repair the account settings");
    return {currency: preferences.currency, timeZone: reportingTimeZone(preferences.timeZone)};
  }
  static async require(vendorId: string): Promise<GrowthReportingPreferences> {
    const preferences = await this.get(vendorId);
    if (!preferences) throw new HttpError(409, "Choose and save your reporting currency and timezone to view local reports");
    return preferences;
  }
  static async save(vendorId: string, input: GrowthReportingPreferences): Promise<GrowthReportingPreferences> {
    if (!["SZL", "ZAR"].includes(input.currency)) throw new HttpError(400, "Choose a supported reporting currency");
    const preferences = {currency: input.currency, timeZone: reportingTimeZone(input.timeZone)};
    const account = await Vendor.findByIdAndUpdate(vendorId, {$set: {"apps.tickets.reportingPreferences": preferences}}, {new: true, runValidators: true}).select("_id");
    if (!account) throw new HttpError(404, "Organizer account not found");
    return preferences;
  }
}
