import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "@/__tests__/helpers/mongo";
import { GrowthAward } from "@models/growthWallet.model";
import { GrowthAudienceService } from "../audience.service";
import { GrowthContribution, GrowthLink, GrowthOrigin, GrowthSettlement } from "@models/growthContribution.model";
import { TicketSale } from "@models/ticketSale.model";
import { Event } from "@models/event.model";
import { Buyer } from "@models/buyer.model";
import { PaymentMethod, PaymentStatus } from "@interfaces/ticket.interface";

const now = new Date("2026-12-18T12:00:00Z");
const oid = () => new mongoose.Types.ObjectId();
let vendor: mongoose.Types.ObjectId, event: mongoose.Types.ObjectId, buyer: mongoose.Types.ObjectId;
beforeAll(connectTestDb, 60000);
afterEach(clearTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  vendor = oid(); buyer = oid();
  const saved = await Event.create({vendorId: oid(), name: "Other organiser", venue: "Test venue", eventDate: now, startTime: now, endTime: new Date(now.getTime()+86400000), status: "published"});
  event = saved._id;
});
async function introduce(count = 5) {
  await GrowthOrigin.create(Array.from({length: count}, (_, i) => ({buyerId: i === 0 ? buyer : oid(), vendorId: vendor, linkId: oid(), introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01T00:00:00Z")})));
}
async function sale(extra: Record<string, unknown> = {}) {
  return TicketSale.create({soldBy: oid(), soldByType: "Vendor", vendorId: oid(), eventId: event, buyerId: buyer, ticketIds: [oid(), oid()], quantity: 2, totalAmount: 100, refundedAmount: 25, refundedQuantity: 1, currency: "SZL", paymentMethod: PaymentMethod.CASH, paymentStatus: PaymentStatus.COMPLETED, createdAt: new Date("2026-12-05T10:00:00Z"), ...extra});
}
it("reports the introduced cohort's cross-organiser net activity without mixing currencies or counting unpaid/older purchases", async () => {
  await introduce();
  await sale();
  await sale({currency: "ZAR", totalAmount: 200, refundedAmount: 0, refundedQuantity: 0});
  await sale({paymentStatus: PaymentStatus.PENDING});
  await sale({isAllocation: true});
  await sale({createdAt: new Date("2026-11-30T10:00:00Z")});
  await GrowthSettlement.create({reference: "test-settlement", eventId: event, buyerId: buyer, category: "accommodation", currency: "SZL", spendCents: 20000, marginCents: 2000, refundedCents: 5000, purchasedAt: new Date("2026-12-06T10:00:00Z"), status: "settled", evidence: "isolated test fixture", actorId: oid()});
  const result = await GrowthAudienceService.report(String(vendor), "Africa/Mbabane", now);
  expect(result).toMatchObject({introducedUsers: 5, newThisMonth: 5, activeAudience: 1, spendDetailVisible: true});
  expect(result.spending).toEqual(expect.arrayContaining([
    {month: "2026-12", currency: "SZL", category: "ticketing", cents: 7500, count: 1},
    {month: "2026-12", currency: "ZAR", category: "ticketing", cents: 20000, count: 2},
    {month: "2026-12", currency: "SZL", category: "accommodation", cents: 15000, count: 1},
  ]));
  expect(result.spending).toHaveLength(3);
  const other = await GrowthAudienceService.report(String(oid()), "Africa/Mbabane", now);
  expect(other).toMatchObject({introducedUsers: 0, activeAudience: 0, spending: null});
});
it("preserves small-cohort privacy and fails loudly on invalid source refunds", async () => {
  await introduce(1); await sale();
  const result = await GrowthAudienceService.report(String(vendor), "Africa/Mbabane", now);
  expect(result).toMatchObject({introducedUsers: 1, activeAudience: 1, spendDetailVisible: false, spending: null});
  await sale({refundedAmount: 200});
  await expect(GrowthAudienceService.report(String(vendor), "Africa/Mbabane", now)).rejects.toThrow(/invalid refund/);
});

it("limits an event audience to its introduction links and transactions", async () => {
  const selectedLink = await GrowthLink.create({vendorId: vendor, eventId: event, code: "selected-event", name: "Selected event", active: true});
  const otherEvent = (await Event.create({vendorId: vendor, name: "Different event", venue: "Test", eventDate: now, startTime: now, endTime: new Date(now.getTime()+86400000), status: "published"}))._id;
  const otherLink = await GrowthLink.create({vendorId: vendor, eventId: otherEvent, code: "other-event", name: "Other event", active: true});
  await GrowthOrigin.create(Array.from({length: 5}, (_, i) => ({buyerId: i === 0 ? buyer : oid(), vendorId: vendor, linkId: selectedLink._id, introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01T00:00:00Z")})));
  const otherBuyer = oid();
  await GrowthOrigin.create({buyerId: otherBuyer, vendorId: vendor, linkId: otherLink._id, introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01T00:00:00Z")});
  await sale();
  await sale({eventId: otherEvent});
  await sale({buyerId: otherBuyer});
  const result = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, String(event));
  expect(result).toMatchObject({introducedUsers: 5, activeAudience: 1, newThisMonth: 5, spendDetailVisible: true});
  expect(result.spending).toEqual([{month: "2026-12", currency: "SZL", category: "ticketing", cents: 7500, count: 1}]);
});

it("combines organizer cohorts once and filters event activity without mixing currencies", async () => {
  const secondVendor = oid();
  const otherEvent = (await Event.create({vendorId: secondVendor, name: "Second event", venue: "Test", eventDate: now, startTime: now, endTime: now, status: "published"}))._id;
  const firstLink = await GrowthLink.create({vendorId: vendor, eventId: event, code: "first", name: "First", active: true});
  const secondLink = await GrowthLink.create({vendorId: secondVendor, eventId: otherEvent, code: "second", name: "Second", active: true});
  const anotherBuyer = oid();
  await GrowthOrigin.create([
    {buyerId: buyer, vendorId: vendor, linkId: firstLink._id, introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01")},
    {buyerId: anotherBuyer, vendorId: secondVendor, linkId: secondLink._id, introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01")},
  ]);
  await sale();
  await sale({eventId: otherEvent, currency: "ZAR"});
  const combined = await GrowthAudienceService.reportScope([String(vendor), String(secondVendor)], "UTC", now);
  expect(combined).toMatchObject({introducedUsers: 2, activeAudience: 1});
  const selected = await GrowthAudienceService.reportScope([String(vendor), String(secondVendor)], "UTC", now, String(event));
  expect(selected).toMatchObject({introducedUsers: 1, activeAudience: 1});
  const empty = await GrowthAudienceService.reportScope([String(secondVendor)], "UTC", now, String(event));
  expect(empty).toMatchObject({introducedUsers: 0, activeAudience: 0});
});

it("combines identified event buyers and introduced users once across all events", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor}});
  const people = [buyer, oid(), oid(), oid(), oid()];
  await Buyer.collection.insertMany(people.map(_id => ({_id, createdAt: new Date("2026-12-02T00:00:00Z"), updatedAt: now})));
  await GrowthOrigin.create(people.slice(0, 3).map(buyerId => ({buyerId, vendorId: vendor, linkId: oid(), introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01T00:00:00Z")})));
  await sale({buyerId: people[0]}); await sale({buyerId: people[0]}); await sale({buyerId: people[3]}); await sale({buyerId: people[4]}); for (let i = 0; i < 5; i++) await sale({buyerId: undefined});
  await GrowthAward.collection.insertMany([{saleId: oid(), vendorId: vendor, eventId: event, buyerId: people[3], earnedAt: new Date("2026-12-05T10:00:00Z"), currentPoints: 25}, {saleId: oid(), vendorId: vendor, eventId: event, earnedAt: new Date("2026-12-05T10:00:00Z"), currentPoints: 10}]);
  const result = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, undefined, "superAdmin");
  expect(result).toMatchObject({uniqueAudience: 5, introducedUsers: 3, activeAudience: 3, newThisMonth: 3, spendDetailVisible: true});
  expect(result.spending).toEqual([{month: "2026-12", currency: "SZL", category: "ticketing", cents: 30000, count: 4}]);
  expect(result.rewardAssets).toEqual([{asset: "points", amount: 35}]);
  expect(result.unidentifiedSpending).toEqual([{currency: "SZL", cents: 37500, count: 5}]);
  await sale({buyerId: undefined, currency: "ZAR"});
  const mixed = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, undefined, "superAdmin");
  expect(mixed.unidentifiedSpending).toBeNull();
});
it("counts introductions by introduction date for existing buyers in All Events", async () => {
  const olderBuyer = oid();
  await Buyer.collection.insertMany([buyer, olderBuyer].map(_id => ({_id, createdAt: new Date("2025-01-01"), updatedAt: now})));
  await GrowthOrigin.create([
    {buyerId: buyer, vendorId: vendor, linkId: oid(), introducedAt: new Date("2026-12-01T10:00:00Z"), expiresAt: new Date("2027-03-01")},
    {buyerId: olderBuyer, vendorId: vendor, linkId: oid(), introducedAt: new Date("2026-11-15T10:00:00Z"), expiresAt: new Date("2027-03-01")},
  ]);
  const result = await GrowthAudienceService.reportScope([String(vendor)], "UTC", now, undefined, "superAdmin");
  expect(result).toMatchObject({uniqueAudience: 2, introducedUsers: 2, newThisMonth: 1, newLastMonth: 1});
});
it("includes organic identified buyers even when there are no invitation origins", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor}});
  await Buyer.collection.insertOne({_id: buyer, createdAt: new Date("2026-12-02T00:00:00Z"), updatedAt: now});
  await sale();
  const result = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, undefined, "superAdmin");
  expect(result).toMatchObject({uniqueAudience: 1, introducedUsers: 0, activeAudience: 1, spendDetailVisible: false});
});
it("fails the combined audience report when an identified purchase references a missing event", async () => {
  await Buyer.collection.insertOne({_id: buyer, createdAt: new Date("2026-12-02T00:00:00Z"), updatedAt: now});
  await sale({eventId: oid()});
  await expect(GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, undefined, "superAdmin")).rejects.toThrow(/missing event/);
});
it("excludes unintroduced buyers from selected-event introductions and activity", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor}});
  const otherEvent = (await Event.create({vendorId: vendor, name: "Other", venue: "Test", eventDate: now, startTime: now, endTime: now, status: "published"}))._id;
  const people = [buyer, oid(), oid(), oid(), oid(), oid()];
  await Buyer.collection.insertMany(people.map(_id => ({_id, createdAt: new Date("2026-12-02T00:00:00Z"), updatedAt: now})));
  const link = await GrowthLink.create({vendorId: vendor, eventId: event, code: "admin-selected", name: "Selected", active: true});
  await GrowthOrigin.create([buyer, oid(), oid(), oid(), oid()].map(buyerId => ({buyerId, vendorId: vendor, linkId: link._id, introducedAt: new Date("2026-12-01"), expiresAt: new Date("2027-03-01")})));
  for (const person of people.slice(0, 5)) await sale({buyerId: person});
  await sale({buyerId: people[1]});
  await sale({buyerId: people[5], eventId: otherEvent, currency: "ZAR"});
  await GrowthAward.collection.insertMany([{saleId: oid(), vendorId: vendor, eventId: event, buyerId: people[1], earnedAt: new Date("2026-12-05"), currentPoints: 25}, {saleId: oid(), vendorId: vendor, eventId: otherEvent, buyerId: people[5], earnedAt: new Date("2026-12-05"), currentPoints: 99}]);
  const result = await GrowthAudienceService.reportScope([String(vendor)], "UTC", now, String(event));
  expect(result).toMatchObject({introducedUsers: 5, newThisMonth: 5, activeAudience: 1, spendDetailVisible: true});
  expect(result.spending).toEqual([{month: "2026-12", currency: "SZL", category: "ticketing", cents: 7500, count: 1}]);
  expect(result.rewardAssets).toEqual([]);
});
it("excludes cancelled ticket and settlement activity from ordinary organizer reports", async () => {
  await introduce();
  await Event.updateOne({_id: event}, {$set: {status: "cancelled"}});
  const liveEvent = (await Event.create({vendorId: oid(), name: "Live", venue: "Test", eventDate: now, startTime: now, endTime: now, status: "published"}))._id;
  await sale();
  await sale({eventId: liveEvent});
  for (const [reference, eventId] of [["cancelled", event], ["live", liveEvent]] as const) {
    await GrowthSettlement.create({reference, eventId, buyerId: buyer, category: "accommodation", currency: "SZL", spendCents: 20000, marginCents: 2000, refundedCents: 5000, purchasedAt: new Date("2026-12-06"), status: "settled", evidence: "isolated test fixture", actorId: oid()});
  }
  const result = await GrowthAudienceService.report(String(vendor), "UTC", now);
  expect(result).toMatchObject({introducedUsers: 5, activeAudience: 1, spendDetailVisible: true});
  expect(result.spending).toEqual(expect.arrayContaining([
    {month: "2026-12", currency: "SZL", category: "ticketing", cents: 7500, count: 1},
    {month: "2026-12", currency: "SZL", category: "accommodation", cents: 15000, count: 1},
  ]));
  expect(result.spending).toHaveLength(2);
});

it("includes net ticket and settlement activity for a cancelled selected event", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor, status: "cancelled"}});
  const people = [buyer, oid(), oid(), oid(), oid()];
  await Buyer.collection.insertMany(people.map(_id => ({_id, createdAt: new Date("2026-12-02"), updatedAt: now})));
  for (const person of people) await sale({buyerId: person});
  await GrowthSettlement.create({reference: "cancelled-event-settlement", eventId: event, buyerId: buyer, category: "accommodation", currency: "SZL", spendCents: 20000, marginCents: 2000, refundedCents: 5000, purchasedAt: new Date("2026-12-06"), status: "settled", evidence: "isolated test fixture", actorId: oid()});
  const result = await GrowthAudienceService.reportScope([String(vendor)], "UTC", now, String(event), "superAdmin");
  expect(result).toMatchObject({uniqueAudience: 5, activeAudience: 5, spendDetailVisible: true});
  expect(result.spending).toEqual(expect.arrayContaining([
    {month: "2026-12", currency: "SZL", category: "ticketing", cents: 37500, count: 5},
    {month: "2026-12", currency: "SZL", category: "accommodation", cents: 15000, count: 1},
  ]));
});

it("includes cancelled event completed sales and settlements in all and selected admin audience", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor, status: "cancelled"}});
  const people = [buyer, oid(), oid(), oid(), oid()];
  await Buyer.collection.insertMany(people.map(_id => ({_id, createdAt: new Date("2026-12-02"), updatedAt: now})));
  for (const person of people) await sale({buyerId: person});
  await GrowthSettlement.create({reference: "cancelled-event-settlement", eventId: event, buyerId: people[0], category: "accommodation", currency: "ZAR", spendCents: 20000, marginCents: 2000, refundedCents: 5000, purchasedAt: new Date("2026-12-06"), status: "settled", evidence: "isolated test fixture", actorId: oid()});
  for (let i = 0; i < 5; i++) await sale({buyerId: undefined});
  const otherEvent = (await Event.create({vendorId: oid(), name: "Other organizer", venue: "Test", eventDate: now, startTime: now, endTime: now, status: "cancelled"}))._id;
  await sale({eventId: otherEvent, buyerId: people[0], totalAmount: 9999});
  await GrowthSettlement.create({reference: "other-organizer", eventId: otherEvent, buyerId: people[0], category: "accommodation", currency: "ZAR", spendCents: 999900, marginCents: 2000, refundedCents: 0, purchasedAt: new Date("2026-12-06"), status: "settled", evidence: "isolated test fixture", actorId: oid()});
  for (const selected of [undefined, String(event)]) {
    const result = await GrowthAudienceService.reportScope([String(vendor)], "UTC", now, selected, "superAdmin");
    expect(result).toMatchObject({uniqueAudience: 5, activeAudience: 5, spendDetailVisible: true});
    expect(result.spending).toEqual(expect.arrayContaining([
      {month: "2026-12", currency: "SZL", category: "ticketing", cents: 37500, count: 5},
      {month: "2026-12", currency: "ZAR", category: "accommodation", cents: 15000, count: 1},
    ]));
    expect(result.unidentifiedSpending).toEqual([{currency: "SZL", cents: 37500, count: 5}]);
  }
});

it("applies inclusive local-day boundaries to selected event activity", async () => {
  const link = await GrowthLink.create({vendorId: vendor, eventId: event, code: "date-scope", name: "Date scope", active: true});
  await GrowthOrigin.create(Array.from({length: 5}, (_, i) => ({buyerId: i === 0 ? buyer : oid(), vendorId: vendor, linkId: link._id, introducedAt: new Date("2026-12-04T22:00:00Z"), expiresAt: new Date("2027-03-01")})));
  await sale({createdAt: new Date("2026-12-04T21:59:59Z")});
  await sale({createdAt: new Date("2026-12-04T22:00:00Z")});
  await sale({createdAt: new Date("2026-12-05T21:59:59Z")});
  await sale({createdAt: new Date("2026-12-05T22:00:00Z")});
  const result = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, String(event), "organizer", {from: "2026-12-05", to: "2026-12-05"});
  expect(result.activeAudience).toBe(1);
  expect(result).toMatchObject({introducedUsers: 5, spendDetailVisible: true, spending: [{month: "2026-12", currency: "SZL", category: "ticketing", cents: 15000, count: 2}]});
});

it("filters the combined audience and spending by local dates without mixing event scope", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor}});
  const other = (await Event.create({vendorId: vendor, name: "Other", venue: "Test", eventDate: now, startTime: now, endTime: now, status: "published"}))._id;
  const people = [buyer, oid(), oid(), oid(), oid()];
  await Buyer.collection.insertMany(people.map(_id => ({_id, createdAt: now, updatedAt: now})));
  const at = new Date("2026-12-04T22:00:00Z");
  for (const person of people) await sale({buyerId: person, createdAt: at});
  await sale({buyerId: buyer, eventId: other, createdAt: at});
  await sale({buyerId: buyer, createdAt: new Date("2026-12-05T22:00:00Z")});
  const range = {from: "2026-12-05", to: "2026-12-05"};
  const all = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, undefined, "superAdmin", range);
  const selected = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, String(event), "superAdmin", range);
  expect(all).toMatchObject({uniqueAudience: 5, spending: [{month: "2026-12", currency: "SZL", category: "ticketing", cents: 45000, count: 6}]});
  expect(selected).toMatchObject({uniqueAudience: 5, spending: [{month: "2026-12", currency: "SZL", category: "ticketing", cents: 37500, count: 5}]});
});

it("scopes active audience and reward assets to the selected currency in event and all-event reports", async () => {
  await Event.updateOne({_id: event}, {$set: {vendorId: vendor}});
  const people = [buyer, oid(), oid(), oid(), oid()];
  await Buyer.collection.insertMany(people.map(_id => ({_id, createdAt: now, updatedAt: now})));
  for (const person of people) await sale({buyerId: person, currency: "SZL"});
  await sale({buyerId: people[1], currency: "ZAR"});
  await GrowthAward.collection.insertMany([
    {saleId: oid(), vendorId: vendor, eventId: event, buyerId: buyer, earnedAt: new Date("2026-12-05"), currency: "SZL", currentPoints: 10},
    {saleId: oid(), vendorId: vendor, eventId: event, buyerId: people[1], earnedAt: new Date("2026-12-05"), currency: "ZAR", currentPoints: 99},
  ]);
  await GrowthContribution.collection.insertMany([
    {vendorId: vendor, eventId: event, buyerId: buyer, earnedAt: new Date("2026-12-05"), currency: "SZL", grants: [{vendorId: vendor, asset: "points", current: 50}]},
    {vendorId: vendor, eventId: event, buyerId: buyer, earnedAt: new Date("2026-12-05"), currency: "ZAR", grants: [{vendorId: vendor, asset: "points", current: 7}]},
  ]);
  for (const selected of [undefined, String(event)]) {
    const result = await GrowthAudienceService.reportScope([String(vendor)], "Africa/Mbabane", now, selected, "superAdmin", {from: "2026-12-05", to: "2026-12-05"}, "ZAR");
    expect(result).toMatchObject({activeAudience: 1, rewardAssets: [{asset: "points", amount: 106}]});
    expect(result.spending).toBeNull();
  }
});
