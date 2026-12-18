import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "@/__tests__/helpers/mongo";
import { Vendor } from "@models/vendor.model";
import { ReportingPreferencesService } from "../reportingPreferences.service";

beforeAll(connectTestDb, 60000);
afterEach(clearTestDb);
afterAll(disconnectTestDb);
it("persists canonical preferences only on the selected organiser and preserves other app settings", async () => {
  const first = new mongoose.Types.ObjectId(), second = new mongoose.Types.ObjectId();
  await Vendor.collection.insertMany([
    {_id: first, slug: "first", apps: {tickets: {enabled: true}, keshless: {enabled: false}}},
    {_id: second, slug: "second", apps: {tickets: {enabled: true}}},
  ] as any);
  expect(await ReportingPreferencesService.get(String(first))).toBeNull();
  expect(await ReportingPreferencesService.save(String(first), {currency: "ZAR", timeZone: "Africa/Johannesburg"})).toEqual({currency: "ZAR", timeZone: "Africa/Johannesburg"});
  expect(await ReportingPreferencesService.get(String(first))).toEqual({currency: "ZAR", timeZone: "Africa/Johannesburg"});
  expect(await ReportingPreferencesService.get(String(second))).toBeNull();
  expect((await Vendor.collection.findOne({_id: first}))?.apps.keshless.enabled).toBe(false);
});
it("fails on missing or corrupt accounts instead of inventing settings", async () => {
  const missing = new mongoose.Types.ObjectId(), corrupt = new mongoose.Types.ObjectId();
  await Vendor.collection.insertOne({_id: corrupt, apps: {tickets: {enabled: true, reportingPreferences: {currency: "USD", timeZone: "UTC"}}}} as any);
  await expect(ReportingPreferencesService.get(String(missing))).rejects.toMatchObject({statusCode: 404});
  await expect(ReportingPreferencesService.get(String(corrupt))).rejects.toThrow(/Invalid saved/);
  await expect(ReportingPreferencesService.save(String(corrupt), {currency: "ZAR", timeZone: "Africa/Johannesburg"})).rejects.toThrow(/Invalid saved/);
});
