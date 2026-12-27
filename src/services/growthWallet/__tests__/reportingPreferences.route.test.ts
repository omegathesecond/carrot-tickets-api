import { GrowthWalletController } from "@controllers/growthWallet.controller";
import { ReportingPreferencesService } from "../reportingPreferences.service";
import { GrowthAudienceService } from "../audience.service";
import { GrowthWalletQueryService } from "../query.service";
import * as policy from "../policy.service";
import { HttpError } from "@utils/httpError.util";

const vendorId = "507f1f77bcf86cd799439011";
const prefs = { currency: "ZAR" as const, timeZone: "Africa/Johannesburg" };
async function call(action: Parameters<typeof GrowthWalletController.handle>[0], overrides: Record<string, unknown> = {}) {
  const req: any = { originalUrl: "/growth-wallet", query: {}, body: {}, ticketsUser: { userType: "vendor", vendorId }, ...overrides };
  const res: any = { req, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), type: jest.fn().mockReturnThis(), setHeader: jest.fn().mockReturnThis(), send: jest.fn().mockReturnThis() };
  await GrowthWalletController.handle(action)(req, res);
  return res;
}
beforeEach(() => { jest.spyOn(policy, "assertGrowthEnabled").mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());
it("requires owner identity and rejects service credentials before reading or saving preferences", async () => {
  const save = jest.spyOn(ReportingPreferencesService, "save");
  for (const ticketsUser of [{userType: "vendor", vendorId, authenticatedVia: "service"}, {userType: "buyer", vendorId}, {userType: "vendor"}]) {
    const res = await call("preferences-save", { ticketsUser, body: prefs });
    expect(res.status).toHaveBeenCalledWith(403);
  }
  expect(save).not.toHaveBeenCalled();
});
it("validates strict currency and timezone and saves only for the authenticated owner", async () => {
  const save = jest.spyOn(ReportingPreferencesService, "save").mockResolvedValue(prefs);
  for (const body of [{currency: "USD", timeZone: prefs.timeZone}, {currency: "ZAR", timeZone: "Invalid/Zone"}, {...prefs, vendorId: "507f191e810c19729de860ea"}]) {
    expect((await call("preferences-save", {body})).status).toHaveBeenCalledWith(400);
  }
  const res = await call("preferences-save", {body: prefs});
  expect(res.status).toHaveBeenCalledWith(200);
  expect(save).toHaveBeenCalledWith(vendorId, prefs);
});
it("gates reports without settings and uses saved ZAR timezone rather than the device for audience, list and CSV", async () => {
  const required = jest.spyOn(ReportingPreferencesService, "require").mockRejectedValueOnce(new HttpError(409, "Choose reporting preferences")).mockResolvedValue(prefs);
  expect((await call("audience")).status).toHaveBeenCalledWith(409);
  const audience = jest.spyOn(GrowthAudienceService, "report").mockResolvedValue({} as any);
  const activity = jest.spyOn(GrowthWalletQueryService, "activity").mockResolvedValue({} as any);
  const csv = jest.spyOn(GrowthWalletQueryService, "exportActivity").mockResolvedValue("csv");
  const response = await call("audience", {query: {timeZone: "UTC"}});
  expect(audience).toHaveBeenCalledWith(vendorId, prefs.timeZone);
  expect(response.json.mock.calls[0][0].data.currency).toBe("ZAR");
  await call("activity", {query: {timeZone: "UTC", from: "2026-12-01"}});
  await call("export", {query: {timeZone: "UTC", from: "2026-12-01"}});
  expect(activity.mock.calls[0]![1].timeZone).toBe(prefs.timeZone);
  expect(csv.mock.calls[0]![1].timeZone).toBe(prefs.timeZone);
  expect(required).toHaveBeenCalledTimes(4);
});
it("returns nullable setup state without attributing months to the device timezone", async () => {
  jest.spyOn(ReportingPreferencesService, "get").mockResolvedValue(prefs);
  const dashboard = jest.spyOn(GrowthWalletQueryService, "dashboard").mockResolvedValue({balance: {available: 17}, months: null} as any);
  const res = await call("dashboard", {query: {timeZone: "UTC"}});
  expect(dashboard).toHaveBeenCalledWith(vendorId, prefs.timeZone);
  expect(res.json.mock.calls[0][0].data).toMatchObject({reportingPreferences: prefs, balance: {available: 17}, months: null});
});
