import { GrowthContribution } from "@models/growthContribution.model";
import { withGrowthAccount, postGrowthJournal } from "../journal.service";
import { ContributionRewardsService } from "../contribution.service";
import mongoose from "mongoose";
import {
  connectLedgerTestDb,
  clearTestDb,
  disconnectTestDb,
} from "@/__tests__/helpers/mongo";
import { Vendor } from "@models/vendor.model";
import { Event } from "@models/event.model";
import { Ticket } from "@models/ticket.model";
import { TicketSale } from "@models/ticketSale.model";
import { EventStatus } from "@interfaces/event.interface";
import { PaymentMethod, PaymentStatus } from "@interfaces/ticket.interface";
import {
  GrowthAccount,
  GrowthAward,
  GrowthJournal,
  GrowthIssue,
  GrowthRedemption,
} from "@models/growthWallet.model";
import { TicketService } from "@services/ticket.service";
import { initializeGrowthRewards, growthPolicyAt, publishGrowthPolicy, setGrowthActive } from "../policy.service";
import { TicketRewardsService } from "../ticketRewards.service";
import { GrowthWalletQueryService } from "../query.service";
import { GrowthRedemptionService } from "../redemption.service";
import { randomUUID } from "crypto";

let vendorId: string, eventId: string, tierId: string;
beforeAll(async () => {
  process.env["GROWTH_REWARDS_ENABLED"] = "true";
  await connectLedgerTestDb();
}, 60000);
beforeEach(async () => {
  await initializeGrowthRewards();
  const vendor = await Vendor.create({
    email: "growth-owner@example.invalid",
    password: "Local-only-test-password",
    businessName: "Growth Test",
    apps: { tickets: { enabled: true } },
  });
  vendorId = String(vendor._id);
  const event = await Event.create({
    vendorId,
    name: "Growth Test Concert",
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
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(async () => {
  delete process.env["GROWTH_REWARDS_ENABLED"];
  await disconnectTestDb();
});
async function sell(quantity = 3) {
  return TicketService.sellTickets({
    vendorId,
    eventId,
    soldBy: vendorId,
    soldByType: "vendor",
    paymentMethod: PaymentMethod.CASH,
    lines: [{ ticketTypeId: tierId, quantity }],
  });
}
async function clearSale(id: string) {
  const now = new Date(Date.now() + 120000);
  await TicketRewardsService.processSale(id, now);
  await ContributionRewardsService.processTicket(id, now);
}
async function balance() {
  const account = await GrowthAccount.findOne({
    vendorId,
    asset: "points",
  }).lean();
  return {
    pending: account?.pending ?? 0,
    available: account?.available ?? 0,
    reserved: account?.reserved ?? 0,
    redeemed: account?.redeemed ?? 0,
  };
}

it("derives a pending award from an actual completed sale and replays it exactly once", async () => {
  const { sale } = await sell();
  await TicketRewardsService.reconcile(vendorId);
  expect(await balance()).toEqual({
    pending: 30,
    available: 0,
    reserved: 0,
    redeemed: 0,
  });
  await Promise.all([
    TicketRewardsService.processSale(String(sale._id)),
    TicketRewardsService.processSale(String(sale._id)),
    TicketRewardsService.processSale(String(sale._id)),
  ]);
  expect(
    await GrowthJournal.countDocuments({ kind: "award", asset: "points" }),
  ).toBe(1);
  await clearSale(String(sale._id));
  await clearSale(String(sale._id));
  expect(await balance()).toEqual({
    pending: 0,
    available: 30,
    reserved: 0,
    redeemed: 0,
  });
  expect(
    await GrowthJournal.countDocuments({ kind: "clear", asset: "points" }),
  ).toBe(1);
});

it("reverses only the refunded paid ticket and is idempotent through real refund persistence", async () => {
  const { sale, tickets } = await sell(3);
  await clearSale(String(sale._id));
  await TicketService.refundTicket(
    tickets[0]!.ticketId,
    vendorId,
    "Dev test refund",
  );
  await TicketRewardsService.reconcile(vendorId);
  await TicketRewardsService.processSale(String(sale._id));
  expect((await balance()).available).toBe(20);
  expect(
    await GrowthJournal.countDocuments({ kind: "reversal", asset: "points" }),
  ).toBe(1);
  const award = await GrowthAward.findOne({ saleId: sale._id });
  expect(award?.netSpendCents).toBe(10000);
});

it("excludes free tickets, allocations and pre-policy sales", async () => {
  const { sale, tickets } = await sell(2);
  await Ticket.updateOne({ _id: tickets[0]!._id }, { $set: { price: 0 } });
  await clearSale(String(sale._id));
  expect((await balance()).available).toBe(10);
  const allocated = await sell(2);
  await TicketSale.updateOne(
    { _id: allocated.sale._id },
    { $set: { isAllocation: true } },
  );
  await clearSale(String(allocated.sale._id));
  expect((await balance()).available).toBe(10);
  const old = await sell(2);
  await TicketSale.collection.updateOne(
    { _id: old.sale._id },
    { $set: { createdAt: new Date("2020-01-01") } },
  );
  await TicketRewardsService.processSale(String(old.sale._id));
  expect(await GrowthAward.exists({ saleId: old.sale._id })).toBeNull();
});

it("does not award pending or failed payment attempts, and holds incomplete fulfilment visibly", async () => {
  const { sale } = await sell(2);
  await TicketSale.updateOne(
    { _id: sale._id },
    { $set: { paymentStatus: PaymentStatus.PENDING } },
  );
  expect(await TicketRewardsService.reconcile(vendorId)).toEqual({
    processed: 0,
    failed: 0,
  });
  await TicketSale.updateOne(
    { _id: sale._id },
    { $set: { paymentStatus: PaymentStatus.FAILED } },
  );
  expect(await TicketRewardsService.reconcile(vendorId)).toEqual({
    processed: 0,
    failed: 0,
  });
  await TicketSale.updateOne(
    { _id: sale._id },
    { $set: { paymentStatus: PaymentStatus.COMPLETED, ticketIds: [] } },
  );
  expect((await TicketRewardsService.reconcile(vendorId)).failed).toBe(1);
  expect(await GrowthJournal.countDocuments()).toBe(0);
  expect(await GrowthIssue.countDocuments({ saleId: sale._id })).toBe(1);
});

it("rolls back the award and balance together if a journal write fails, then recovers", async () => {
  const { sale } = await sell(3);
  const create = jest
    .spyOn(GrowthJournal, "create")
    .mockRejectedValueOnce(new Error("Injected journal outage") as never);
  expect((await TicketRewardsService.reconcile(vendorId)).failed).toBe(1);
  create.mockRestore();
  expect(await GrowthAward.countDocuments()).toBe(0);
  expect((await balance()).pending).toBe(0);
  await TicketRewardsService.processSale(String(sale._id));
  expect((await balance()).pending).toBe(30);
  expect(await GrowthIssue.countDocuments()).toBe(0);
});

it("reserves once, refuses a second concurrent overspend, and releases once", async () => {
  const { sale } = await sell(100);
  await clearSale(String(sale._id));
  const payload = {
    offerId: "featured",
    eventId,
    amount: 750,
    asset: "points" as const,
    requestKey: randomUUID(),
  };
  const results = await Promise.allSettled([
    GrowthRedemptionService.reserve(vendorId, payload),
    GrowthRedemptionService.reserve(vendorId, {
      ...payload,
      requestKey: randomUUID(),
    }),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const winner = results.find(
    (r) => r.status === "fulfilled",
  ) as PromiseFulfilledResult<
    Awaited<ReturnType<typeof GrowthRedemptionService.reserve>>
  >;
  // The winning request is replayed with its original key regardless of order.
  const request = await GrowthRedemption.findById(winner.value._id);
  const replay = await GrowthRedemptionService.reserve(vendorId, {
    ...payload,
    requestKey: request!.requestKey,
  });
  expect(String(replay._id)).toBe(String(request!._id));
  expect((await balance()).available).toBe(250);
  expect((await balance()).reserved).toBe(750);
  await GrowthRedemptionService.cancel(vendorId, String(request!._id));
  await GrowthRedemptionService.cancel(vendorId, String(request!._id));
  expect((await balance()).available).toBe(1000);
  expect((await balance()).reserved).toBe(0);
  expect(await GrowthJournal.countDocuments({ kind: "release" })).toBe(1);
});

it("shows a refund shortfall after a fulfilled reward and never touches ticket payouts", async () => {
  const { sale, tickets } = await sell(100);
  await clearSale(String(sale._id));
  const request = await GrowthRedemptionService.reserve(vendorId, {
    offerId: "homepage",
    eventId,
    amount: 1000,
    asset: "points" as const,
    requestKey: randomUUID(),
  });
  await GrowthRedemptionService.fulfil(
    vendorId,
    String(request._id),
    vendorId,
    "DEV-ONLY-FULFILMENT-TEST",
  );
  await TicketService.refundTicket(
    tickets[0]!.ticketId,
    vendorId,
    "After fulfilment",
  );
  await TicketRewardsService.reconcile(vendorId);
  expect((await balance()).available).toBe(-10);
  expect((await balance()).redeemed).toBe(1000);
  const snapshot = await GrowthWalletQueryService.dashboard(vendorId);
  expect(snapshot.balance).toMatchObject({ available: 0, debt: 10 });
  await expect(
    GrowthRedemptionService.reserve(vendorId, {
      offerId: "cashless",
      eventId,
      amount: 500,
      asset: "points" as const,
      requestKey: randomUUID(),
    }),
  ).rejects.toThrow(/shortfall/);
});

it("reverses rewards when the event is cancelled, even without a sale update", async () => {
  const { sale } = await sell(3);
  await clearSale(String(sale._id));
  await Event.updateOne(
    { _id: eventId },
    { $set: { status: EventStatus.CANCELLED } },
  );
  expect(
    (await TicketRewardsService.candidates(vendorId)).map((row) =>
      String(row._id),
    ),
  ).toContain(String(sale._id));
  await TicketRewardsService.reconcile(vendorId);
  expect((await balance()).available).toBe(0);
});

it("reconciles every account bucket against balanced immutable journal entries", async () => {
  const { sale } = await sell(4);
  await clearSale(String(sale._id));
  const snapshot = await GrowthWalletQueryService.dashboard(vendorId);
  expect(snapshot.balance).toMatchObject({ available: 40, pending: 0 });
  await expect(
    GrowthJournal.updateOne(
      {},
      { $set: { amount: 5000, asset: "points" as const } },
    ),
  ).rejects.toThrow(/append-only/);
  await GrowthAccount.updateOne(
    { vendorId, asset: "points" },
    { $inc: { available: 1 } },
  );
  await expect(GrowthWalletQueryService.dashboard(vendorId)).rejects.toThrow(
    /reconciliation failed/,
  );
});

it("keeps organiser data and redemptions isolated", async () => {
  const { sale } = await sell(100);
  await clearSale(String(sale._id));
  const request = await GrowthRedemptionService.reserve(vendorId, {
    offerId: "featured",
    eventId,
    amount: 750,
    asset: "points" as const,
    requestKey: randomUUID(),
  });
  const other = String(new mongoose.Types.ObjectId());
  await expect(
    GrowthRedemptionService.cancel(other, String(request._id)),
  ).rejects.toThrow(/not found/);
  expect(
    (await GrowthWalletQueryService.activity(other, { page: 1, limit: 10 }))
      .total,
  ).toBe(0);
  expect(
    (await GrowthWalletQueryService.dashboard(other)).balance,
  ).toMatchObject({ available: 0 });
});

it("uses source policy snapshots and honours the clearing delay without duplicate work", async () => {
  const { sale } = await sell(3);
  await TicketRewardsService.processSale(String(sale._id));
  await ContributionRewardsService.processTicket(String(sale._id));
  const journal = await GrowthJournal.findOne({
    kind: "award",
    asset: "points",
  }).lean();
  expect(journal?.postings.reduce((sum, p) => sum + p.delta, 0)).toBe(0);
  expect((await TicketRewardsService.candidates(vendorId)).length).toBe(0);
  await clearSale(String(sale._id));
  expect((await TicketRewardsService.candidates(vendorId)).length).toBe(0);
});

it("replays a successful reservation even when a later unrelated sale needs repair", async () => {
  const { sale } = await sell(100);
  await clearSale(String(sale._id));
  const payload = {
    offerId: "featured",
    eventId,
    amount: 750,
    asset: "points" as const,
    requestKey: randomUUID(),
  };
  const saved = await GrowthRedemptionService.reserve(vendorId, payload);
  const broken = await sell(2);
  await TicketSale.updateOne(
    { _id: broken.sale._id },
    { $set: { ticketIds: [] } },
  );
  await TicketRewardsService.reconcile(vendorId);
  expect(await GrowthIssue.countDocuments()).toBe(1);
  const replay = await GrowthRedemptionService.reserve(vendorId, payload);
  expect(String(replay._id)).toBe(String(saved._id));
  expect(await GrowthJournal.countDocuments({ kind: "reserve" })).toBe(1);
});

it("uses admin rates for new ticket sales and freezes old rates through refunds", async () => {
  const first = await sell(3);
  await clearSale(String(first.sale._id));
  const base = await growthPolicyAt();
  await publishGrowthPolicy(vendorId, {expectedKey:base.key, reason:"Revised base ticket rate for verification", pointsPerTicket:12, holdSeconds:60, rates:base.rates});
  const second = await sell(2);
  await clearSale(String(second.sale._id));
  expect((await GrowthAward.findOne({saleId:first.sale._id}).lean())?.grossPoints).toBe(30);
  expect((await GrowthAward.findOne({saleId:second.sale._id}).lean())?.grossPoints).toBe(24);
});
it("never awards real ticket sales made while the programme is deactivated", async () => {
  await setGrowthActive(vendorId, false, "Emergency stop before new sale");
  const offSale = await sell(2);
  await setGrowthActive(vendorId, true, "Issue fixed and rates reviewed");
  await clearSale(String(offSale.sale._id));
  const award = await GrowthAward.findOne({saleId:offSale.sale._id}).lean();
  expect(award?.grossPoints).toBe(0);
  expect(award?.currentTicketCount).toBe(0);
  const onSale = await sell(2);
  await clearSale(String(onSale.sale._id));
  expect((await GrowthAward.findOne({saleId:onSale.sale._id}).lean())?.grossPoints).toBe(20);
});

it("keeps source/status filters, deterministic sorting and CSV on the same earnings set", async () => {
  const first = await sell(2);
  const second = await sell(5);
  await TicketRewardsService.processSale(String(first.sale._id));
  await TicketRewardsService.processSale(String(second.sale._id));
  const filters = { page: 1, limit: 1, source: "tickets" as const, asset: "points" as const, status: "pending", sort: "highest" as const, timeZone: "Africa/Mbabane" };
  const result = await GrowthWalletQueryService.activity(vendorId, filters);
  expect(result.total).toBe(2);
  expect(result.entries).toHaveLength(1);
  expect(result.entries[0]).toMatchObject({ kind: "award", source: "ticket", amount: 50 });
  const next = await GrowthWalletQueryService.activity(vendorId, {...filters, page: 2});
  expect(next.entries[0]).toMatchObject({ amount: 20 });
  const csv = await GrowthWalletQueryService.exportActivity(vendorId, filters);
  expect(csv).toContain("Date (Africa/Mbabane)");
  expect(csv).toContain(result.entries[0]!.id);
  expect(csv).toContain(next.entries[0]!.id);
  expect(csv).not.toContain("clearing hold completed");
  expect((await GrowthWalletQueryService.activity(vendorId, {...filters, source: "accommodation"})).total).toBe(0);
  expect((await GrowthWalletQueryService.activity(String(new mongoose.Types.ObjectId()), filters)).total).toBe(0);
});


it("reports current award status consistently in history, filters and CSV", async () => {
  const { sale } = await sell();
  await TicketRewardsService.processSale(String(sale._id));
  const input = { page: 1, limit: 20, timeZone: "Africa/Mbabane" };
  let pending = await GrowthWalletQueryService.activity(vendorId, { ...input, status: "pending" });
  expect(pending.entries.some(e => e.kind === "award" && e.status === "pending")).toBe(true);
  await clearSale(String(sale._id));
  pending = await GrowthWalletQueryService.activity(vendorId, { ...input, status: "pending" });
  expect(pending.entries.some(e => e.kind === "award")).toBe(false);
  const cleared = await GrowthWalletQueryService.activity(vendorId, { ...input, status: "cleared" });
  expect(cleared.entries.some(e => e.kind === "award" && e.status === "cleared")).toBe(true);
  const csv = await GrowthWalletQueryService.exportActivity(vendorId, { ...input, status: "cleared" });
  expect(csv).toContain("cleared");
  expect(csv).toContain(",award,cleared,ticket,");
});


it("filters current credit reward status without splitting colon-delimited source or asset identifiers", async () => {
  const sourceKey = `settlement:${new mongoose.Types.ObjectId()}`;
  const policy = await growthPolicyAt();
  const now = new Date();
  await GrowthContribution.create({sourceKey, triggerKey: sourceKey, category: "accommodation", eventId, eventName: "Accommodation", policyKey: policy.key, earnedAt: now, clearAt: now, currency: "SZL", grossSpendCents: 1000, netSpendCents: 1000, grossPoolCents: 20, netPoolCents: 20, roles: [{role: "originator", vendorId, bps: 10000}], grants: [{vendorId, asset: "marketing:SZL", roles: ["originator"], gross: 20, current: 20, cleared: true}], sourceUpdatedAt: now, processedAt: now, cancelled: false});
  await withGrowthAccount(vendorId, "marketing:SZL", async (account, session) => {
    await postGrowthJournal(account, session, {operationKey: `award:${sourceKey}`, sourceKey, roles: ["originator"], kind: "award", amount: 20, policyKey: policy.key, eventId: new mongoose.Types.ObjectId(eventId), eventName: "Accommodation", note: "Verified accommodation reward", postings: [{account: "programme", delta: -20}, {account: "available", delta: 20}]});
  });
  const input = {page: 1, limit: 10, source: "accommodation" as const, asset: "marketing:SZL" as const, status: "cleared"};
  const result = await GrowthWalletQueryService.activity(vendorId, input);
  expect(result.total).toBe(1);
  expect(result.entries[0]).toMatchObject({source: "accommodation", status: "cleared", asset: "marketing:SZL"});
  expect((await GrowthWalletQueryService.activity(vendorId, {...input, status: "pending"})).total).toBe(0);
  const csv = await GrowthWalletQueryService.exportActivity(vendorId, input);
  expect(csv).toContain(result.entries[0]!.id);
  expect(csv).toContain("cleared");
});

it("uses only pending point grants for the points card clearing date", async () => {
  const policy = await growthPolicyAt();
  const now = new Date();
  const creditDate = new Date(now.getTime() + 86400000);
  const pointDate = new Date(now.getTime() + 3 * 86400000);
  for (const [asset, clearAt] of [["marketing:SZL", creditDate], ["points", pointDate]] as const) {
    const sourceKey = `settlement:${new mongoose.Types.ObjectId()}`;
    await GrowthContribution.create({sourceKey, triggerKey: sourceKey, category: "accommodation", eventId, eventName: "Accommodation", policyKey: policy.key, earnedAt: now, clearAt, currency: "SZL", grossSpendCents: 1000, netSpendCents: 1000, grossPoolCents: 20, netPoolCents: 20, roles: [{role: "originator", vendorId, bps: 10000}], grants: [{vendorId, asset, roles: ["originator"], gross: 20, current: 20, cleared: false}], sourceUpdatedAt: now, processedAt: now, cancelled: false});
    await withGrowthAccount(vendorId, asset, async (account, session) => {
      await postGrowthJournal(account, session, {operationKey: `award:${sourceKey}`, sourceKey, roles: ["originator"], kind: "award", amount: 20, policyKey: policy.key, eventId: new mongoose.Types.ObjectId(eventId), eventName: "Accommodation", note: "Verified accommodation reward", postings: [{account: "programme", delta: -20}, {account: "pending", delta: 20}]});
    });
  }
  const data = await GrowthWalletQueryService.dashboard(vendorId, "Africa/Mbabane");
  expect(data.balance.pending).toBe(20);
  expect(data.nextClearAt).toEqual(pointDate);
  expect(data.contributionSources.find(source => source.asset === "points")).toMatchObject({net: 20, introducedNet: 20});
});

it("isolates introduced-spending subtotals by organiser and uses current net rewards", async () => {
  const policy = await growthPolicyAt();
  const now = new Date();
  const other = new mongoose.Types.ObjectId();
  for (const [originVendor, current, gross] of [[vendorId, 12, 20], [String(other), 7, 7]] as const) {
    const sourceKey = `settlement:${new mongoose.Types.ObjectId()}`;
    const roles = [{role: "originator", vendorId: originVendor, bps: 4000}, {role: "event", vendorId, bps: 6000}];
    await GrowthContribution.create({sourceKey, triggerKey: sourceKey, category: "accommodation", eventId, eventName: "Accommodation", policyKey: policy.key, earnedAt: now, clearAt: now, currency: "SZL", grossSpendCents: 1000, netSpendCents: 600, grossPoolCents: gross, netPoolCents: current, roles, grants: [{vendorId, asset: "points", roles: originVendor === vendorId ? ["originator", "event"] : ["event"], gross, current, cleared: false}], sourceUpdatedAt: now, processedAt: now, cancelled: false});
    await withGrowthAccount(vendorId, "points", async (account, session) => {
      await postGrowthJournal(account, session, {operationKey: `award:${sourceKey}`, sourceKey, roles: ["event"], kind: "award", amount: current, policyKey: policy.key, eventId: new mongoose.Types.ObjectId(eventId), eventName: "Accommodation", note: "Current net accommodation reward", postings: [{account: "programme", delta: -current}, {account: "pending", delta: current}]});
    });
  }
  const data = await GrowthWalletQueryService.dashboard(vendorId, "Africa/Mbabane");
  expect(data.stats.netPoints).toBe(19);
  expect(data.contributionSources).toContainEqual({category: "accommodation", asset: "points", gross: 27, net: 19, introducedNet: 12});
  expect((await GrowthWalletQueryService.dashboard(String(other), "Africa/Mbabane")).contributionSources).toEqual([]);
});
