import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "@/__tests__/helpers/mongo";
import { Vendor } from "@models/vendor.model";
import { Event } from "@models/event.model";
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
  expect(await ReportingPreferencesService.get(String(first))).toEqual({currency: "SZL", timeZone: "Africa/Mbabane"});
  expect(await ReportingPreferencesService.save(String(first), {currency: "ZAR", timeZone: "Africa/Johannesburg"})).toEqual({currency: "ZAR", timeZone: "Africa/Johannesburg"});
  expect(await ReportingPreferencesService.get(String(first))).toEqual({currency: "ZAR", timeZone: "Africa/Johannesburg"});
  expect(await ReportingPreferencesService.get(String(second))).toEqual({currency: "SZL", timeZone: "Africa/Mbabane"});
  expect((await Vendor.collection.findOne({_id: first}))?.apps.keshless.enabled).toBe(false);
});
it("fails on missing or corrupt accounts instead of inventing settings", async () => {
  const missing = new mongoose.Types.ObjectId(), corrupt = new mongoose.Types.ObjectId();
  await Vendor.collection.insertOne({_id: corrupt, apps: {tickets: {enabled: true, reportingPreferences: {currency: "USD", timeZone: "UTC"}}}} as any);
  await expect(ReportingPreferencesService.get(String(missing))).rejects.toMatchObject({statusCode: 404});
  await expect(ReportingPreferencesService.get(String(corrupt))).rejects.toThrow(/Invalid saved/);
  await expect(ReportingPreferencesService.save(String(corrupt), {currency: "ZAR", timeZone: "Africa/Johannesburg"})).rejects.toThrow(/Invalid saved/);
});

it("derives currency from the nearest active published event belonging to the owner", async () => {
  const owner = new mongoose.Types.ObjectId(), other = new mongoose.Types.ObjectId();
  await Vendor.collection.insertOne({_id: owner, apps: {tickets: {enabled: true}}} as any);
  const now = Date.now();
  await Event.collection.insertMany([
    {eventId: "future-owner", vendorId: owner, status: "published", eventDate: new Date(now + 2 * 86400000), endTime: new Date(now + 3 * 86400000), currency: "ZAR"},
    {eventId: "past-owner", vendorId: owner, status: "completed", eventDate: new Date(now - 2 * 86400000), endTime: new Date(now - 86400000), currency: "SZL"},
    {eventId: "future-other", vendorId: other, status: "published", eventDate: new Date(now + 86400000), endTime: new Date(now + 86400000), currency: "SZL"},
  ] as any);
  expect(await ReportingPreferencesService.get(String(owner))).toEqual({currency: "ZAR", timeZone: "Africa/Mbabane"});
  await ReportingPreferencesService.save(String(owner), {currency: "SZL", timeZone: "Africa/Johannesburg"});
  expect(await ReportingPreferencesService.get(String(owner))).toEqual({currency: "SZL", timeZone: "Africa/Johannesburg"});
});
it("propagates event lookup failures", async () => {
  const owner = new mongoose.Types.ObjectId();
  await Vendor.collection.insertOne({_id: owner, apps: {tickets: {enabled: true}}} as any);
  const spy = jest.spyOn(Event, "findOne").mockImplementation(() => { throw new Error("database unavailable"); });
  await expect(ReportingPreferencesService.get(String(owner))).rejects.toThrow("database unavailable");
  spy.mockRestore();
});
