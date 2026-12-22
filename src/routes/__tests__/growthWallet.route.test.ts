import { Buyer } from "@models/buyer.model";
import request from "supertest";
import app from "@/app";
import {
  connectLedgerTestDb,
  clearTestDb,
  disconnectTestDb,
} from "@/__tests__/helpers/mongo";
import {
  signVendorSessionToken,
  signStaffSessionToken,
  signAdminSessionToken,
} from "@/__tests__/helpers/auth";
import { Vendor } from "@models/vendor.model";
import { GateOperator } from "@models/gateOperator.model";
import { GateOperatorAuthService } from "@services/gateOperatorAuth.service";
import { Event } from "@models/event.model";
import { EventStatus } from "@interfaces/event.interface";
import { TicketsPermission } from "@interfaces/ticketsPermission.interface";
import { PaymentMethod } from "@interfaces/ticket.interface";
import { TicketService } from "@services/ticket.service";
import { TicketRewardsService } from "@services/growthWallet/ticketRewards.service";
import { initializeGrowthRewards } from "@services/growthWallet/policy.service";
import { GrowthAccount, GrowthJournal, GrowthRedemption } from "@models/growthWallet.model";
import { GrowthAdminAudit } from "@models/growthAdminAudit.model";
import { GrowthContribution, GrowthLink, GrowthOrigin, GrowthTouch, GrowthSettlement } from "@models/growthContribution.model";
import { Types } from "mongoose";
import { randomUUID } from "crypto";

let vendorId: string, token: string, eventId: string, tierId: string;
beforeAll(async () => {
  process.env["GROWTH_REWARDS_ENABLED"] = "true";
  await connectLedgerTestDb();
}, 60000);
beforeEach(async () => {
  await initializeGrowthRewards();
  const vendor = await Vendor.create({
    businessName: "Route Growth",
    email: "route-growth@example.invalid",
    password: "secret123",
    apps: { tickets: { enabled: true, reportingPreferences: {currency: "SZL", timeZone: "Africa/Mbabane"} } },
  });
  vendorId = String(vendor._id);
  token = await signVendorSessionToken(vendorId);
  const event = await Event.create({
    vendorId,
    name: "Dev Route Concert",
    venue: "Test venue",
    status: EventStatus.PUBLISHED,
    eventDate: new Date(Date.now() + 86400000),
    startTime: new Date(Date.now() + 86400000),
    endTime: new Date(Date.now() + 90000000),
    ticketTypes: [
      { name: "General", price: 50, quantity: 1000, sold: 0, reserved: 0 },
    ],
  });
  eventId = String(event._id);
  tierId = String(event.ticketTypes[0]!._id);
});
afterEach(clearTestDb);
afterAll(async () => {
  delete process.env["GROWTH_REWARDS_ENABLED"];
  await disconnectTestDb();
});
const auth = () => ({ Authorization: `Bearer ${token}` });
it("restricts organizer levels to super admins and filters by event or organizer", async () => {
  const url = "/api/tickets/growth-wallet/admin/levels";
  await request(app).get(url).expect(401);
  await request(app).get(url).set(auth()).expect(403);
  const admin = await signAdminSessionToken();
  const headers = { Authorization: `Bearer ${admin}` };
  const result = await request(app).get(url).query({ eventId }).set(headers).expect(200);
  expect(result.body.data.organizers).toHaveLength(1);
  expect(result.body.data.organizers[0]).toMatchObject({ organizer: { id: vendorId, name: "Route Growth" }, points: 0, lastLevelChange: null });
  expect(result.body.data.organizers[0].level.tickets).toBe(0);
  expect(result.body.data.organizers[0].eventContribution).toEqual({qualifyingTickets: 0, ticketPoints: 0, contributionPoints: 0});
  await earn();
  const earned = await request(app).get(url).query({eventId}).set(headers).expect(200);
  expect(earned.body.data.organizers[0].eventContribution.qualifyingTickets).toBe(100);
  expect(earned.body.data.organizers[0].eventContribution.ticketPoints).toBeGreaterThan(0);
  const none = await request(app).get(url).query({ search: ".*" }).set(headers).expect(200);
  expect(none.body.data.organizers).toHaveLength(0);
  await request(app).get(url).query({ eventId: "64c000000000000000000a01" }).set(headers).expect(404);
});
it("denies platform gate-operator sessions access to cross-organizer Growth Wallet reports", async () => {
  const operator = await GateOperator.create({fullName: "Platform operator", scope: "platform", eventIds: [], loginCode: "4KZ821", pin: "792684", grants: []});
  const {accessToken} = await GateOperatorAuthService.login(operator.loginCode, "792684");
  for (const path of ["events", "earnings", "activity", "audience", "redemptions", "levels", "audit", "settlements"]) {
    await request(app).get(`/api/tickets/growth-wallet/admin/${path}`).set("Authorization", `Bearer ${accessToken}`).expect(403);
  }
});
it("restricts cross-organizer event search to super admins and searches event and organizer identifiers literally", async () => {
  const url = "/api/tickets/growth-wallet/admin/events";
  await request(app).get(url).expect(401);
  await request(app).get(url).set(auth()).expect(403);
  const admin = await signAdminSessionToken();
  for (const search of ["Dev Route", "Route Growth", eventId]) {
    const response = await request(app).get(url).query({ search }).set("Authorization", `Bearer ${admin}`).expect(200);
    expect(response.body.data.events.map((event: { _id: string }) => event._id)).toContain(eventId);
  }
  const literal = await request(app).get(url).query({ search: ".*" }).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(literal.body.data.events).toHaveLength(0);
  await request(app).get(url).query({ search: ["one", "two"] }).set("Authorization", `Bearer ${admin}`).expect(400);
});
async function earn() {
  const { sale } = await TicketService.sellTickets({
    vendorId,
    eventId,
    soldBy: vendorId,
    soldByType: "vendor",
    paymentMethod: PaymentMethod.CASH,
    lines: [{ ticketTypeId: tierId, quantity: 100 }],
  });
  await TicketRewardsService.processSale(
    String(sale._id),
    new Date(Date.now() + 120000),
  );
}
it("limits super-admin event history and CSV to the selected event", async () => {
  await earn();
  const other = await Event.create({ vendorId, name: "Other event", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date() });
  const admin = await signAdminSessionToken();
  await request(app).get("/api/tickets/growth-wallet/admin/activity").query({eventId}).set(auth()).expect(403);
  await request(app).get("/api/tickets/growth-wallet/admin/audience").query({eventId}).set(auth()).expect(403);
  await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({eventId}).set(auth()).expect(403);
  const summary = await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(summary.body.data.balances).toBeNull();
  expect(summary.body.data.totals.find((row: {asset: string}) => row.asset === "points").net).toBeGreaterThan(0);
  const emptySummary = await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({eventId: String(other._id)}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(emptySummary.body.data.totals).toEqual([]);
  const now = new Date();
  const credit = {triggerKey: "fixture", category: "accommodation", eventName: "Fixture", policyKey: "fixture", earnedAt: now, clearAt: now, grossSpendCents: 1000, netSpendCents: 1000, grossPoolCents: 100, netPoolCents: 100, roles: [], sourceUpdatedAt: now, processedAt: now, cancelled: false};
  await GrowthContribution.create([
    {...credit, sourceKey: "fixture-szl", eventId, currency: "SZL", grants: [{vendorId, asset: "marketing:SZL", roles: [], gross: 50, current: 50, cleared: false}]},
    {...credit, sourceKey: "fixture-zar", eventId: other._id, currency: "ZAR", grants: [{vendorId, asset: "marketing:ZAR", roles: [], gross: 80, current: 60, cleared: true}]},
  ]);
  await GrowthAccount.create([{vendorId, asset: "marketing:SZL", pending: 50, available: 0, reserved: 0, redeemed: 0}, {vendorId, asset: "marketing:ZAR", pending: 0, available: 60, reserved: 0, redeemed: 0}]);
  await GrowthJournal.create([
    {vendorId, asset: "marketing:SZL", operationKey: "fixture-szl", kind: "award", amount: 50, sourceKey: "fixture-szl", postings: [{account: "programme", delta: -50}, {account: "pending", delta: 50}], policyKey: "fixture", eventId, eventName: "Fixture", note: "SZL reward"},
    {vendorId, asset: "marketing:ZAR", operationKey: "fixture-zar", kind: "award", amount: 60, sourceKey: "fixture-zar", postings: [{account: "programme", delta: -60}, {account: "available", delta: 60}], policyKey: "fixture", eventId: other._id, eventName: "Fixture", note: "ZAR reward"},
  ]);
  const allSummary = await request(app).get("/api/tickets/growth-wallet/admin/earnings").set("Authorization", `Bearer ${admin}`).expect(200);
  expect(allSummary.body.data.totals).toEqual(expect.arrayContaining([
    expect.objectContaining({asset: "marketing:SZL", net: 50, pending: 50}),
    expect.objectContaining({asset: "marketing:ZAR", net: 60, reversed: 20}),
  ]));
  expect(allSummary.body.data.balances).toEqual(expect.arrayContaining([expect.objectContaining({asset: "marketing:SZL", pending: 50}), expect.objectContaining({asset: "marketing:ZAR", available: 60})]));
  const eventSummary = await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(eventSummary.body.data.totals.map((row: {asset: string}) => row.asset)).not.toContain("marketing:ZAR");
  await request(app).get("/api/tickets/growth-wallet/admin/audience").query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  const selected = await request(app).get("/api/tickets/growth-wallet/admin/activity").query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(selected.body.data.total).toBeGreaterThan(0);
  const empty = await request(app).get("/api/tickets/growth-wallet/admin/activity").query({eventId: String(other._id)}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(empty.body.data.entries.map((row: {note: string}) => row.note)).toEqual(["ZAR reward"]);
  const csv = await request(app).get("/api/tickets/growth-wallet/admin/activity/export").query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(csv.text).toContain("Dev Route Concert");
  expect(csv.text).not.toContain("ZAR reward");
});
it("limits settlement refund audit history to super admins and the selected event", async () => {
  const other = await Event.create({vendorId, name: "Other", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date()});
  await GrowthAdminAudit.create([{actorId: vendorId, action: "settlement-refund", targetId: new Types.ObjectId(), eventId, currency: "SZL", previousAmount: 0, amount: 10}, {actorId: vendorId, action: "settlement-refund", targetId: new Types.ObjectId(), eventId: other._id, currency: "ZAR", previousAmount: 0, amount: 20}]);
  const url = "/api/tickets/growth-wallet/admin/audit";
  await request(app).get(url).set(auth()).expect(403);
  const admin = await signAdminSessionToken();
  const selected = await request(app).get(url).query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(selected.body.data.entries).toHaveLength(1);
  expect(selected.body.data.entries[0]).toMatchObject({eventId, actorId: vendorId, previousAmount: 0, amount: 10});
});
it("restricts the combined audience to super admins and reports an empty identified cohort", async () => {
  const url = "/api/tickets/growth-wallet/admin/audience";
  await request(app).get(url).set(auth()).expect(403);
  const admin = await signAdminSessionToken();
  const result = await request(app).get(url).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(result.body.data).toMatchObject({uniqueAudience: 0, introducedUsers: 0, activeAudience: 0, scope: {all: true}});
});
it("reports event invitation performance without exposing small cohorts", async () => {
  const other = await Event.create({vendorId, name: "Other event", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date()});
  const link = await GrowthLink.create({vendorId, eventId, code: "fixture-link", name: "Selected link", active: true});
  await GrowthLink.create({vendorId, eventId: other._id, code: "other-link", name: "Other link", active: true});
  const buyers = Array.from({length: 5}, () => new Types.ObjectId());
  await Buyer.collection.insertMany(buyers.map(_id => ({_id, createdAt: new Date(), updatedAt: new Date()})));
  await GrowthOrigin.create(buyers.map(buyerId => ({buyerId, vendorId, linkId: link._id, introducedAt: new Date(Date.now() - 1000), expiresAt: new Date(Date.now() + 86400000)})));
  const organicBuyer = new Types.ObjectId();
  await Buyer.collection.insertOne({_id: organicBuyer, createdAt: new Date(), updatedAt: new Date()});
  const purchase = {eventId, category: "accommodation", currency: "SZL", spendCents: 10000, marginCents: 1000, refundedCents: 0, purchasedAt: new Date(), status: "settled", evidence: "isolated fixture", actorId: new Types.ObjectId()};
  await GrowthSettlement.create([{...purchase, reference: "introduced", buyerId: buyers[0]}, {...purchase, reference: "organic", buyerId: organicBuyer}]);
  await GrowthTouch.create({buyerId: buyers[0], vendorId, eventId, linkId: link._id, touchedAt: new Date()});
  const admin = await signAdminSessionToken();
  const result = await request(app).get("/api/tickets/growth-wallet/admin/audience").query({eventId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(result.body.data.attribution.links).toEqual([expect.objectContaining({name: "Selected link", introduced: 5, touches: 1})]);
  expect(result.body.data).toMatchObject({uniqueAudience: 6, introducedUsers: 5, newThisMonth: 5, activeAudience: 2});
  expect(result.body.data.spending).toEqual([expect.objectContaining({category: "accommodation", cents: 20000, count: 2})]);
  const zar = await request(app).get("/api/tickets/growth-wallet/admin/audience").query({eventId, currency: "ZAR"}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(zar.body.data).toMatchObject({currency: "ZAR", activeAudience: 0, rewardAssets: []});
  expect(zar.body.data.spending).toEqual([]);
  const small = await request(app).get("/api/tickets/growth-wallet/admin/audience").query({eventId: String(other._id)}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(small.body.data.attribution.links).toEqual([expect.objectContaining({name: "Other link", introduced: null, touches: null})]);
});
it("keeps one organizer’s reward debt separate from another organizer’s available points", async () => {
  const other = await Vendor.create({businessName: "Second organizer", password: "secret123"});
  await Event.create({vendorId: other._id, name: "Other", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date()});
  const now = new Date();
  await GrowthContribution.create({sourceKey: "debt-source", triggerKey: "debt", category: "accommodation", eventId, eventName: "Dev Route Concert", policyKey: "fixture", earnedAt: now, clearAt: now, currency: "SZL", grossSpendCents: 1000, netSpendCents: 1000, grossPoolCents: 100, netPoolCents: 100, roles: [], grants: [{vendorId, asset: "points", roles: [], gross: 10, current: 10, cleared: true}, {vendorId: other._id, asset: "points", roles: [], gross: 20, current: 20, cleared: true}], sourceUpdatedAt: now, processedAt: now, cancelled: false});
  await GrowthAccount.create([{vendorId, asset: "points", pending: 0, available: -10, reserved: 0, redeemed: 20}, {vendorId: other._id, asset: "points", pending: 0, available: 20, reserved: 0, redeemed: 0}]);
  await GrowthJournal.create([
    {vendorId, asset: "points", operationKey: "debt-one", kind: "award", amount: 10, sourceKey: "debt-source", postings: [{account: "programme", delta: -10}, {account: "available", delta: -10}, {account: "redeemed", delta: 20}], policyKey: "fixture", eventId, eventName: "Dev Route Concert", note: "First organizer"},
    {vendorId: other._id, asset: "points", operationKey: "debt-two", kind: "award", amount: 20, sourceKey: "debt-source", postings: [{account: "programme", delta: -20}, {account: "available", delta: 20}], policyKey: "fixture", eventId, eventName: "Dev Route Concert", note: "Second organizer"},
  ]);
  const admin = await signAdminSessionToken();
  const result = await request(app).get("/api/tickets/growth-wallet/admin/earnings").set("Authorization", `Bearer ${admin}`).expect(200);
  expect(result.body.data.balances).toEqual(expect.arrayContaining([expect.objectContaining({asset: "points", available: 20, debt: 10, redeemed: 20})]));
  const scoped = await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({organizerId: String(other._id)}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(scoped.body.data.balances).toEqual([expect.objectContaining({asset: "points", available: 20, debt: 0, redeemed: 0})]);
  const first = await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({organizerId: vendorId}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(first.body.data.balances).toEqual([expect.objectContaining({asset: "points", available: 0, debt: 10, redeemed: 20})]);
  await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({eventId, organizerId: String(other._id)}).set("Authorization", `Bearer ${admin}`).expect(404);
  await request(app).get("/api/tickets/growth-wallet/admin/earnings").query({organizerId: String(other._id)}).set(auth()).expect(403);
});
it("reports all-event reward history with each recipient’s own status", async () => {
  const other = await Vendor.create({businessName: "Second organizer", password: "secret123"});
  const now = new Date();
  await GrowthContribution.create({sourceKey: "shared-source", triggerKey: "shared", category: "accommodation", eventId, eventName: "Dev Route Concert", policyKey: "fixture", earnedAt: now, clearAt: now, currency: "SZL", grossSpendCents: 1000, netSpendCents: 1000, grossPoolCents: 100, netPoolCents: 100, roles: [], grants: [{vendorId, asset: "points", roles: [], gross: 10, current: 10, cleared: false}, {vendorId: other._id, asset: "points", roles: [], gross: 20, current: 20, cleared: true}], sourceUpdatedAt: now, processedAt: now, cancelled: false});
  await GrowthJournal.create([
    {vendorId, asset: "points", operationKey: "fixture-one", kind: "award", amount: 10, sourceKey: "shared-source", postings: [{account: "programme", delta: -10}, {account: "pending", delta: 10}], policyKey: "fixture", eventId, eventName: "Dev Route Concert", note: "First recipient"},
    {vendorId: other._id, asset: "points", operationKey: "fixture-two", kind: "award", amount: 20, sourceKey: "shared-source", postings: [{account: "programme", delta: -20}, {account: "available", delta: 20}], policyKey: "fixture", eventId, eventName: "Dev Route Concert", note: "Second recipient"},
  ]);
  const headers = {Authorization: `Bearer ${await signAdminSessionToken()}`};
  const url = "/api/tickets/growth-wallet/admin/activity";
  const pending = await request(app).get(url).query({status: "pending"}).set(headers).expect(200);
  expect(pending.body.data.entries.map((row: {note: string}) => row.note)).toEqual(["First recipient"]);
  const cleared = await request(app).get(url).query({status: "cleared"}).set(headers).expect(200);
  expect(cleared.body.data.entries.map((row: {note: string}) => row.note)).toEqual(["Second recipient"]);
  const csv = await request(app).get(`${url}/export`).set(headers).expect(200);
  expect(csv.text).toContain("First recipient"); expect(csv.text).toContain("Second recipient");
  const selected = await request(app).get(url).query({eventId}).set(headers).expect(200);
  expect(selected.body.data.entries.map((row: {note: string}) => row.note)).toEqual(["First recipient"]);
});
it("restricts verified settlement history to the selected event and date", async () => {
  const other = await Event.create({vendorId, name: "Other event", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date()});
  const fixture = {buyerId: new Types.ObjectId(), category: "transport", currency: "SZL", spendCents: 5000, marginCents: 1000, refundedCents: 1000, purchasedAt: new Date("2026-01-02T10:00:00Z"), status: "settled", evidence: "Verified service receipt", actorId: vendorId};
  await GrowthSettlement.create([{...fixture, eventId, reference: "selected-settlement"}, {...fixture, eventId: other._id, reference: "other-settlement"}]);
  const url = "/api/tickets/growth-wallet/admin/settlements";
  await request(app).get(url).set(auth()).expect(403);
  const admin = await signAdminSessionToken();
  const selected = await request(app).get(url).query({eventId, from: "2026-01-02", to: "2026-01-02"}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(selected.body.data.settlements).toEqual([expect.objectContaining({reference: "selected-settlement", currency: "SZL", spendCents: 5000, refundedCents: 1000})]);
  const empty = await request(app).get(url).query({eventId, from: "2026-01-03"}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(empty.body.data.total).toBe(0);
});
it("restricts event redemption history and keeps request assets separate", async () => {
  const other = await Event.create({vendorId, name: "Other event", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date()});
  const requestRecord = {vendorId, eventName: "Test", offerId: "offer", offerName: "Reward", policyKey: "policy", status: "reserved"};
  await GrowthRedemption.create([
    {...requestRecord, eventId, requestKey: randomUUID(), asset: "points", amount: 10},
    {...requestRecord, eventId, requestKey: randomUUID(), asset: "marketing:SZL", amount: 500},
    {...requestRecord, eventId: other._id, requestKey: randomUUID(), asset: "points", amount: 99},
  ]);
  const url = `/api/tickets/growth-wallet/admin/redemptions?eventId=${eventId}`;
  await request(app).get(url).set(auth()).expect(403);
  const admin = await signAdminSessionToken();
  const result = await request(app).get(url).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(result.body.data.total).toBe(2);
  expect(result.body.data.availableBalance).toBeNull();
  expect(result.body.data.totals).toEqual(expect.arrayContaining([
    {status: "reserved", asset: "points", count: 1, amount: 10},
    {status: "reserved", asset: "marketing:SZL", count: 1, amount: 500},
  ]));
  const empty = await request(app).get(url).query({status: "cancelled"}).set("Authorization", `Bearer ${admin}`).expect(200);
  expect(empty.body.data.total).toBe(0);
});
it("requires a current owner session and refuses staff despite sales permissions", async () => {
  await request(app).get("/api/tickets/growth-wallet").expect(401);
  const staff = await signStaffSessionToken(vendorId, [
    TicketsPermission.VIEW_SALES,
    TicketsPermission.VIEW_REVENUE,
  ]);
  await request(app)
    .get("/api/tickets/growth-wallet")
    .set("Authorization", `Bearer ${staff}`)
    .expect(403);
  await request(app).get("/api/tickets/growth-wallet").set(auth()).expect(200);
});
it("returns actual zero balances before the first sale, then persists earning and reservation", async () => {
  const empty = await request(app)
    .get("/api/tickets/growth-wallet")
    .set(auth())
    .expect(200);
  expect(empty.body.data.balance.available).toBe(0);
  await earn();
  const snapshot = await request(app)
    .get("/api/tickets/growth-wallet")
    .set(auth())
    .expect(200);
  expect(snapshot.body.data.balance.available).toBe(1000);
  const payload = {
    eventId,
    offerId: "featured",
    amount: 750,
    asset: "points" as const,
    requestKey: randomUUID(),
  };
  const created = await request(app)
    .post("/api/tickets/growth-wallet/redemptions")
    .set(auth())
    .send(payload)
    .expect(201);
  const replay = await request(app)
    .post("/api/tickets/growth-wallet/redemptions")
    .set(auth())
    .send(payload)
    .expect(201);
  expect(replay.body.data._id).toBe(created.body.data._id);
  const reloaded = await request(app)
    .get("/api/tickets/growth-wallet")
    .set(auth())
    .expect(200);
  expect(reloaded.body.data.balance).toMatchObject({
    available: 250,
    reserved: 750,
  });
  expect(reloaded.body.data.redemptions).toHaveLength(1);
  await request(app)
    .post(
      `/api/tickets/growth-wallet/redemptions/${created.body.data._id}/cancel`,
    )
    .set(auth())
    .expect(200);
});
it("rejects price tampering, foreign event targets and reused keys with changed content", async () => {
  await earn();
  await request(app)
    .post("/api/tickets/growth-wallet/redemptions")
    .set(auth())
    .send({
      eventId,
      offerId: "featured",
      amount: 1,
      asset: "points" as const,
      requestKey: randomUUID(),
    })
    .expect(409);
  await request(app)
    .post("/api/tickets/growth-wallet/redemptions")
    .set(auth())
    .send({
      eventId: "64c000000000000000000a01",
      offerId: "featured",
      amount: 750,
      asset: "points" as const,
      requestKey: randomUUID(),
    })
    .expect(404);
  const key = randomUUID();
  await request(app)
    .post("/api/tickets/growth-wallet/redemptions")
    .set(auth())
    .send({
      eventId,
      offerId: "featured",
      amount: 750,
      asset: "points" as const,
      requestKey: key,
    })
    .expect(201);
  await request(app)
    .post("/api/tickets/growth-wallet/redemptions")
    .set(auth())
    .send({
      eventId,
      offerId: "cashless",
      amount: 500,
      asset: "points" as const,
      requestKey: key,
    })
    .expect(409);
});
it("filters and exports the same journal, and validates malformed query/date input", async () => {
  await earn();
  const list = await request(app)
    .get("/api/tickets/growth-wallet/activity?kind=clear&search=Dev")
    .set(auth())
    .expect(200);
  expect(list.body.data.total).toBe(1);
  expect(list.body.data.entries[0].kind).toBe("clear");
  const csv = await request(app)
    .get("/api/tickets/growth-wallet/activity/export?kind=clear&search=Dev")
    .set(auth())
    .expect(200);
  expect(csv.text).toContain("Dev clearing hold completed");
  expect(csv.text).not.toContain("Paid ticket points awarded");
  await request(app)
    .get("/api/tickets/growth-wallet/activity?kind=unknown")
    .set(auth())
    .expect(400);
  await request(app)
    .get("/api/tickets/growth-wallet/activity?from=2026-02-30")
    .set(auth())
    .expect(400);
  await request(app)
    .get("/api/tickets/growth-wallet/activity?from=2026-12-20&to=2026-12-01")
    .set(auth())
    .expect(400);
  await request(app)
    .get("/api/tickets/growth-wallet/activity?search[]=x")
    .set(auth())
    .expect(400);
});
it("does not permit organisers to confirm their own staff fulfilment", async () => {
  await request(app)
    .post(
      `/api/tickets/growth-wallet/owners/${vendorId}/redemptions/64c000000000000000000a01/fulfil`,
    )
    .set(auth())
    .send({ reference: "Fake completion" })
    .expect(403);
});
it("fails loudly when the account projection and journal disagree", async () => {
  await earn();
  await GrowthAccount.updateOne(
    { vendorId, asset: "points" },
    { $inc: { available: 1 } },
  );
  const result = await request(app)
    .get("/api/tickets/growth-wallet")
    .set(auth())
    .expect(500);
  expect(result.body.message).toMatch(/reconciliation failed/);
  const admin = await signAdminSessionToken();
  const combined = await request(app).get("/api/tickets/growth-wallet/admin/earnings").set("Authorization", `Bearer ${admin}`).expect(500);
  expect(combined.body.message).toMatch(/reconciliation failed/);
});
it("refuses a production runtime without an exact approved database binding", async () => {
  const old = process.env["NODE_ENV"];
  process.env["NODE_ENV"] = "production";
  try {
    await request(app)
      .get("/api/tickets/growth-wallet")
      .set(auth())
      .expect(500);
  } finally {
    process.env["NODE_ENV"] = old;
  }
});
it("keeps dev finance controls admin-only and validates owned invitation links", async () => {
  await request(app)
    .get("/api/tickets/growth-wallet/admin")
    .set(auth())
    .expect(403);
  await request(app)
    .post("/api/tickets/growth-wallet/admin/settlements")
    .set(auth())
    .send({})
    .expect(403);
  const created = await request(app)
    .post("/api/tickets/growth-wallet/links")
    .set(auth())
    .send({ eventId, name: "Test invite" })
    .expect(201);
  expect(created.body.data.url).toContain(
    "https://dev.carrottickets.com/events/",
  );
  await request(app)
    .get(`/api/public/growth/invites/${created.body.data.code}`)
    .expect(200);
  await request(app)
    .patch(`/api/tickets/growth-wallet/links/${created.body.data.id}`)
    .set(auth())
    .send({ active: false })
    .expect(200);
  await request(app)
    .get(`/api/public/growth/invites/${created.body.data.code}`)
    .expect(404);
  await request(app)
    .post("/api/tickets/growth-wallet/links")
    .set(auth())
    .send({ eventId: "64c000000000000000000a01", name: "Foreign invite" })
    .expect(404);
  await request(app)
    .post("/api/public/growth/touches")
    .send({ code: created.body.data.code })
    .expect(401);
});

it("reserves rate and activation changes for actual super admins", async () => {
  for (const path of ["rates", "activation"]) await request(app).post(`/api/tickets/growth-wallet/admin/${path}`).set(auth()).send({}).expect(403);
  await Vendor.updateOne({_id: vendorId}, {$set: {isSuperAdmin: true}});
  await request(app).post("/api/tickets/growth-wallet/admin/activation").set(auth()).send({active: false, reason: "Emergency stop route verification"}).expect(200);
  const admin = await request(app).get("/api/tickets/growth-wallet/admin").set(auth()).expect(200);
  expect(admin.body.data.active).toBe(false);
  expect(admin.body.data.controls[0].actorId).toBe(vendorId);
  await request(app).post("/api/tickets/growth-wallet/admin/activation").set(auth()).send({active: true, reason: "short"}).expect(400);
});

it("derives reporting defaults from the event and ignores device timezone hints", async () => {
  await Vendor.updateOne({_id: vendorId}, {$unset: {"apps.tickets.reportingPreferences": ""}});
  const missing = await request(app).get("/api/tickets/growth-wallet/reporting-preferences").set(auth()).expect(200);
  expect(missing.body.data.preferences).toEqual({currency: "SZL", timeZone: "Africa/Mbabane"});
  const defaultAudience = await request(app).get("/api/tickets/growth-wallet/audience?timeZone=UTC").set(auth()).expect(200);
  expect(defaultAudience.body.data).toMatchObject({currency: "SZL", timeZone: "Africa/Mbabane"});
  const wallet = await request(app).get("/api/tickets/growth-wallet").set(auth()).expect(200);
  expect(wallet.body.data.reportingPreferences).toEqual({currency: "SZL", timeZone: "Africa/Mbabane"});
  expect(wallet.body.data.balance.available).toBe(0);
  const saved = await request(app).patch("/api/tickets/growth-wallet/reporting-preferences").set(auth()).send({currency: "ZAR", timeZone: "America/New_York"}).expect(200);
  expect(saved.body.data.preferences).toEqual({currency: "ZAR", timeZone: "America/New_York"});
  const audience = await request(app).get("/api/tickets/growth-wallet/audience?timeZone=UTC").set(auth()).expect(200);
  expect(audience.body.data).toMatchObject({currency: "ZAR", timeZone: "America/New_York"});
  const localWallet = await request(app).get("/api/tickets/growth-wallet?timeZone=UTC").set(auth()).expect(200);
  expect(localWallet.body.data.reportingTimeZone).toBe("America/New_York");
  const history = await request(app).get("/api/tickets/growth-wallet/activity?timeZone=UTC").set(auth()).expect(200);
  expect(history.body.data.timeZone).toBe("America/New_York");
  const csv = await request(app).get("/api/tickets/growth-wallet/activity/export?timeZone=UTC").set(auth()).expect(200);
  expect(csv.text).toContain("Date (America/New_York)");
  await request(app).patch("/api/tickets/growth-wallet/reporting-preferences").set(auth()).send({currency: "USD", timeZone: "UTC"}).expect(400);
  await request(app).patch("/api/tickets/growth-wallet/reporting-preferences").set(auth()).send({currency: "SZL", timeZone: "Broken/Zone"}).expect(400);
  await request(app).patch("/api/tickets/growth-wallet/reporting-preferences").set(auth()).send({currency: "SZL", timeZone: "UTC", vendorId: "64c000000000000000000a01"}).expect(400);
});

it("limits cross-event redemptions to super admins and filters event, organizer, status and date", async () => {
  const otherVendor = await Vendor.create({businessName: "Another organiser", email: "another@example.invalid", password: "secret123"});
  const otherEvent = await Event.create({vendorId: otherVendor._id, name: "Other", venue: "Test", status: EventStatus.COMPLETED, eventDate: new Date(), startTime: new Date(), endTime: new Date()});
  const make = (vendor: string, event: string, status: string, createdAt: string) => ({vendorId: vendor, eventId: event, eventName: "Fixture", requestKey: randomUUID(), offerId: "featured", offerName: "Featured", policyKey: "fixture", asset: "points", amount: 10, status, createdAt: new Date(createdAt)});
  await GrowthRedemption.create([make(vendorId, eventId, "reserved", "2026-01-02T12:00:00Z"), make(String(otherVendor._id), String(otherEvent._id), "fulfilled", "2026-01-03T12:00:00Z")]);
  const url = "/api/tickets/growth-wallet/admin/redemptions";
  await request(app).get(url).set(auth()).expect(403);
  const admin = {Authorization: `Bearer ${await signAdminSessionToken()}`};
  const all = await request(app).get(url).set(admin).expect(200);
  expect(all.body.data.total).toBe(2);
  const selected = await request(app).get(url).set(admin).query({eventId, organizerId: vendorId, status: "reserved", from: "2026-01-02", to: "2026-01-02"}).expect(200);
  expect(selected.body.data.total).toBe(1);
  expect(selected.body.data.requests[0].organizer).toEqual({id: vendorId, name: "Route Growth"});
  const empty = await request(app).get(url).set(admin).query({eventId, status: "fulfilled"}).expect(200);
  expect(empty.body.data.total).toBe(0);
  await request(app).get(url).set(admin).query({from: "2026-01-03", to: "2026-01-02"}).expect(400);
});
