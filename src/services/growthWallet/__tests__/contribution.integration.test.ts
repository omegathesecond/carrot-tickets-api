import { Types } from "mongoose";
import { randomUUID } from "crypto";
import {
  connectLedgerTestDb,
  clearTestDb,
  disconnectTestDb,
} from "@/__tests__/helpers/mongo";
import { Vendor } from "@models/vendor.model";
import { Buyer } from "@models/buyer.model";
import { Event } from "@models/event.model";
import {
  GrowthAccount,
  GrowthJournal,
  GrowthAward,
  GrowthPolicy,
} from "@models/growthWallet.model";
import {
  GrowthContribution,
  GrowthOrigin,
  GrowthTouch,
  GrowthSettlement,
  GrowthDelivery,
  GrowthPartnership,
} from "@models/growthContribution.model";
import { GrowthAdminAudit } from "@models/growthAdminAudit.model";
import { GrowthAttributionService } from "../attribution.service";
import {
  ContributionRewardsService,
  GrowthSource,
} from "../contribution.service";
import { GrowthWalletQueryService } from "../query.service";
import { GrowthAdminService } from "../admin.service";
import {
  GrowthRedemptionService,
  growthCatalogue,
} from "../redemption.service";
import {
  initializeGrowthRewards,
  growthPolicyAt, publishGrowthPolicy, growthEarningActiveAt,
  CONTRIBUTION_POLICY_KEY,
} from "../policy.service";
import { growthLevel } from "../levels.service";
import { TicketService } from "@services/ticket.service";
import { TicketRewardsService } from "../ticketRewards.service";
import { PaymentMethod } from "@interfaces/ticket.interface";
let owners: Types.ObjectId[], events: Array<any>, buyerId: Types.ObjectId;
beforeAll(async () => {
  process.env["GROWTH_REWARDS_ENABLED"] = "true";
  await connectLedgerTestDb();
}, 60000);
beforeEach(async () => {
  await initializeGrowthRewards();
  owners = [];
  events = [];
  for (let i = 0; i < 3; i++) {
    const v = await Vendor.create({
      email: `shared-${i}@example.invalid`,
      password: "Synthetic-secret",
      businessName: `Shared ${i}`,
      apps: { tickets: { enabled: true } },
    });
    owners.push(v._id);
    events.push(
      await Event.create({
        vendorId: v._id,
        name: `Test Event ${i}`,
        venue: "Dev",
        status: "published",
        eventDate: new Date(Date.now() + 86400000),
        startTime: new Date(Date.now() + 86400000),
        endTime: new Date(Date.now() + 90000000),
        currency: "SZL",
        ticketTypes: [
          {
            name: "General",
            price: 100,
            quantity: 20000,
            sold: 0,
            reserved: 0,
          },
        ],
      }),
    );
  }
  const link = await GrowthAttributionService.createLink(
    String(owners[0]),
    String(events[0]._id),
    "Origin invitation",
  );
  const buyer = await Buyer.create({
    email: "shared-buyer@example.invalid",
    emailVerifiedAt: new Date(),
    password: "Synthetic-secret",
  });
  buyerId = buyer._id;
  await GrowthAttributionService.capture(String(buyerId), link.code, true);
  const referrer = await GrowthAttributionService.createLink(
    String(owners[2]),
    String(events[2]._id),
    "Current referral",
  );
  await GrowthAttributionService.capture(String(buyerId), referrer.code, false);
});
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(async () => {
  delete process.env["GROWTH_REWARDS_ENABLED"];
  await disconnectTestDb();
});
function source(overrides: Partial<GrowthSource> = {}): GrowthSource {
  return {
    key: "settlement:test-1",
    category: "accommodation",
    buyerId,
    eventId: events[1]._id,
    eventName: events[1].name,
    eventOwner: owners[1]!,
    currency: "SZL",
    earnedAt: new Date(Date.now() + 100),
    updatedAt: new Date(),
    grossSpend: 200000,
    netSpend: 200000,
    grossMargin: 40000,
    netMargin: 40000,
    cancelled: false,
    ...overrides,
  };
}
const later = () => new Date(Date.now() + 120000);
async function available(owner: number, asset = "marketing:SZL") {
  return (
    (await GrowthAccount.findOne({ vendorId: owners[owner], asset }).lean())
      ?.available ?? 0
  );
}
async function sell(quantity = 100) {
  const result = await TicketService.sellTickets({
    vendorId: String(owners[1]),
    eventId: String(events[1]._id),
    soldBy: String(owners[1]),
    soldByType: "vendor",
    paymentMethod: PaymentMethod.CASH,
    buyerId: String(buyerId),
    lines: [{ ticketTypeId: String(events[1].ticketTypes[0]._id), quantity }],
  });
  await TicketRewardsService.processSale(String(result.sale._id), later());
  return result;
}
it("splits a funded pool 20/60/20, replays atomically and reverses the original roles after a new referral", async () => {
  const s = source();
  await Promise.all([
    ContributionRewardsService.process(s, later()),
    ContributionRewardsService.process(s, later()),
  ]);
  expect(await available(0)).toBe(1600);
  expect(await available(1)).toBe(4800);
  expect(await available(2)).toBe(1600);
  expect(
    await GrowthJournal.countDocuments({
      kind: "award",
      asset: "marketing:SZL",
    }),
  ).toBe(3);
  const other = await GrowthAttributionService.createLink(
    String(owners[0]),
    String(events[0]._id),
    "Late change",
  );
  await GrowthAttributionService.capture(String(buyerId), other.code, false);
  await ContributionRewardsService.process(
    { ...s, netSpend: 100000, netMargin: 20000 },
    later(),
  );
  expect(await available(0)).toBe(800);
  expect(await available(1)).toBe(2400);
  expect(await available(2)).toBe(800);
  for (const id of owners) await GrowthWalletQueryService.dashboard(String(id));
});
it("coalesces overlapping roles and redirects absent roles only to an eligible event", async () => {
  await GrowthOrigin.deleteMany({});
  await GrowthTouch.deleteMany({});
  const s = source({ key: "missing-roles" });
  await ContributionRewardsService.process(s, later());
  expect(await available(1)).toBe(8000);
  await ContributionRewardsService.process(
    source({
      key: "outside-window",
      earnedAt: new Date(Date.now() + 30 * 86400000),
    }),
    new Date(Date.now() + 31 * 86400000),
  );
  expect(await available(1)).toBe(8000);
  const record = await GrowthContribution.findOne({
    sourceKey: "outside-window",
  }).lean();
  expect(record?.grants).toHaveLength(0);
});
it("rejects self-referral, cannot overwrite an originator and expires originator eligibility", async () => {
  const old = await GrowthOrigin.findOne({ buyerId }).lean();
  const link = await GrowthAttributionService.createLink(
    String(owners[1]),
    String(events[1]._id),
    "Another origin",
  );
  await expect(
    GrowthAttributionService.capture(String(buyerId), link.code, true),
  ).rejects.toThrow(/Only this verified/);
  expect(
    String((await GrowthOrigin.findOne({ buyerId }).lean())?.vendorId),
  ).toBe(String(old?.vendorId));
  const self = await Buyer.create({
    email: "shared-1@example.invalid",
    emailVerifiedAt: new Date(),
    password: "Synthetic-secret",
  });
  await expect(
    GrowthAttributionService.capture(String(self._id), link.code, true),
  ).rejects.toThrow(/Self-referrals/);
  await GrowthOrigin.collection.updateOne(
    { buyerId },
    { $set: { expiresAt: new Date(0) } },
  );
  await GrowthTouch.deleteMany({});
  await ContributionRewardsService.process(source(), later());
  expect(await available(0)).toBe(0);
  expect(await available(1)).toBe(8000);
});
it("exchanges points and issues restricted credits in one transaction, rejects currency mismatches and cancels reservations", async () => {
  await sell();
  const payload = {
    eventId: String(events[1]._id),
    offerId: "exchange-marketing-SZL",
    amount: 500,
    asset: "points" as const,
    requestKey: randomUUID(),
  };
  const r = await GrowthRedemptionService.reserve(String(owners[1]), payload);
  expect(r.status).toBe("fulfilled");
  expect(await available(1)).toBe(5000);
  expect(await available(1, "points")).toBe(500);
  const replay = await GrowthRedemptionService.reserve(
    String(owners[1]),
    payload,
  );
  expect(String(replay._id)).toBe(String(r._id));
  expect(await GrowthDelivery.countDocuments({ kind: "credit-exchange" })).toBe(
    1,
  );
  await expect(
    GrowthRedemptionService.reserve(String(owners[1]), {
      ...payload,
      offerId: "exchange-marketing-ZAR",
      requestKey: randomUUID(),
    }),
  ).rejects.toThrow(/currency/);
  const use = await GrowthRedemptionService.reserve(String(owners[1]), {
    eventId: String(events[1]._id),
    offerId: "use-marketing-SZL",
    amount: 1000,
    asset: "marketing:SZL",
    requestKey: randomUUID(),
  });
  expect(await available(1)).toBe(4000);
  await GrowthRedemptionService.cancel(String(owners[1]), String(use._id));
  expect(await available(1)).toBe(5000);
  await GrowthWalletQueryService.dashboard(String(owners[1]));
});
it("rolls back points spending when credit issuance fails", async () => {
  await sell();
  jest
    .spyOn(GrowthDelivery, "create")
    .mockRejectedValueOnce(
      new Error("Injected credit delivery outage") as never,
    );
  await expect(
    GrowthRedemptionService.reserve(String(owners[1]), {
      eventId: String(events[1]._id),
      offerId: "exchange-marketing-SZL",
      amount: 500,
      asset: "points",
      requestKey: randomUUID(),
    }),
  ).rejects.toThrow(/outage/);
  expect(await available(1, "points")).toBe(1000);
  expect(await available(1)).toBe(0);
  expect(await GrowthJournal.countDocuments({ operationKey: /exchange/ })).toBe(
    0,
  );
});
it("blocks cross-asset spending after a refund shortfall", async () => {
  const s = source();
  await ContributionRewardsService.process(s, later());
  const r = await GrowthRedemptionService.reserve(String(owners[1]), {
    eventId: String(events[1]._id),
    offerId: "use-marketing-SZL",
    amount: 1000,
    asset: "marketing:SZL",
    requestKey: randomUUID(),
  });
  await GrowthRedemptionService.fulfil(
    String(owners[1]),
    String(r._id),
    String(owners[0]),
    "Dev accepted service proof",
  );
  await ContributionRewardsService.process(
    { ...s, cancelled: true, netMargin: 0, netSpend: 0 },
    later(),
  );
  expect(await available(1)).toBe(-1000);
  await sell();
  await expect(
    GrowthRedemptionService.reserve(String(owners[1]), {
      eventId: String(events[1]._id),
      offerId: "cashless",
      amount: 500,
      asset: "points",
      requestKey: randomUUID(),
    }),
  ).rejects.toThrow(/shortfall/);
});
it("levels use paid ticket counts, snapshot the multiplier and apply reviewed partnerships prospectively", async () => {
  const first = await sell(1000);
  expect((await growthLevel(String(owners[1]))).current).toBe("Silver");
  const second = await sell(3);
  const award = await GrowthAward.findOne({ saleId: second.sale._id }).lean();
  expect(award?.grossPoints).toBe(37);
  expect(award?.multiplierBps).toBe(12500);
  const application = await GrowthAttributionService.apply(
    String(owners[1]),
    "preferred",
    "Synthetic dev partnership review",
  );
  await GrowthAdminService.review(
    String(application._id),
    String(owners[0]),
    "approved",
  );
  const third = await sell(2);
  expect(
    (await GrowthAward.findOne({ saleId: third.sale._id }).lean())?.grossPoints,
  ).toBe(35);
  expect(
    (await GrowthAward.findOne({ saleId: first.sale._id }).lean())
      ?.multiplierBps,
  ).toBe(10000);
  const offer = (await growthCatalogue(String(owners[1]))).find(
    (o) => o.id === "use-cashless-SZL",
  );
  expect(offer?.amount).toBe(900);
  expect(await GrowthPartnership.countDocuments({ status: "approved" })).toBe(
    1,
  );
});
it("records admin settlement evidence idempotently and refunds monotonically through the durable source", async () => {
  const input = {
    reference: "DEV-SETTLEMENT-123",
    eventId: String(events[1]._id),
    buyerId: String(buyerId),
    category: "transport",
    currency: "SZL" as const,
    spendCents: 50000,
    marginCents: 10000,
    purchasedAt: new Date().toISOString(),
    evidence: "Synthetic verified transport service receipt",
  };
  const s = await GrowthAdminService.settle(String(owners[0]), input);
  const replay = await GrowthAdminService.settle(String(owners[0]), input);
  expect(String(replay._id)).toBe(String(s._id));
  expect(await GrowthSettlement.countDocuments()).toBe(1);
  await expect(
    GrowthAdminService.settle(String(owners[0]), {
      ...input,
      marginCents: 20000,
    }),
  ).rejects.toThrow(/different content/);
  await GrowthAdminService.refund(String(s._id), 25000, String(owners[0]));
  await GrowthAdminService.refund(String(s._id), 25000, String(owners[0]));
  expect(await GrowthAdminAudit.countDocuments({targetId: s._id})).toBe(1);
  await expect(GrowthAdminService.refund(String(s._id), 10000, String(owners[0]))).rejects.toThrow(
    /decreasing refund/,
  );
  await GrowthAdminService.refund(String(s._id), 50000, String(owners[0]));
  expect(await GrowthAdminAudit.find({targetId: s._id}).sort({createdAt: 1}).lean()).toEqual(expect.arrayContaining([
    expect.objectContaining({actorId: owners[0], action: "settlement-refund", previousAmount: 0, amount: 25000}),
    expect.objectContaining({actorId: owners[0], action: "settlement-refund", previousAmount: 25000, amount: 50000}),
  ]));
  expect(
    (
      await GrowthContribution.findOne({
        sourceKey: `settlement:${s._id}`,
      }).lean()
    )?.grants.every((g) => g.current === 0),
  ).toBe(true);
});
it("pauses new grants and redemption while preserving refund reversals", async () => {
  const s = source();
  await ContributionRewardsService.process(s, later());
  await GrowthAdminService.activate(String(owners[0]), false, "Testing emergency deactivation");
  await expect(
    ContributionRewardsService.process(
      source({ key: "paused-source" }),
      later(),
    ),
  ).rejects.toThrow(/paused/);
  await ContributionRewardsService.process({ ...s, cancelled: true }, later());
  expect(await available(1)).toBe(0);
  expect(
    (await GrowthPolicy.findOne({ key: CONTRIBUTION_POLICY_KEY }).lean())
      ?.paused,
  ).toBe(true);
});
it("reverses settled service rewards after event cancellation without a settlement edit", async () => {
  const input = {
    reference: "DEV-CANCEL-RECEIPT",
    eventId: String(events[1]._id),
    buyerId: String(buyerId),
    category: "accommodation",
    currency: "SZL" as const,
    spendCents: 200000,
    marginCents: 40000,
    purchasedAt: new Date().toISOString(),
    evidence: "Synthetic verified accommodation receipt",
  };
  const s = await GrowthAdminService.settle(String(owners[0]), input);
  await Event.updateOne(
    { _id: events[1]._id },
    { $set: { status: "cancelled" } },
  );
  await ContributionRewardsService.reconcile();
  const row = await GrowthContribution.findOne({
    sourceKey: `settlement:${s._id}`,
  }).lean();
  expect(row?.grants.every((g) => g.current === 0)).toBe(true);
});
it("holds a source failure for all beneficiaries and recovers without duplicate shared awards", async () => {
  const sale = await sell(2);
  jest
    .spyOn(GrowthJournal, "create")
    .mockRejectedValueOnce(new Error("Shared journal outage") as never);
  // Points are already posted. The contribution phase must stay retryable.
  const result = await TicketRewardsService.reconcile(String(owners[1]));
  expect(result.failed).toBe(1);
  const ownerView = await GrowthWalletQueryService.dashboard(String(owners[0]));
  expect(ownerView.processing.failedSales).toBe(1);
  jest.restoreAllMocks();
  await TicketRewardsService.processSale(String(sale.sale._id));
  await ContributionRewardsService.processTicket(
    String(sale.sale._id),
    later(),
  );
  expect(
    await GrowthContribution.countDocuments({
      sourceKey: `ticket:${sale.sale._id}`,
    }),
  ).toBe(1);
  for (const id of owners) await GrowthWalletQueryService.dashboard(String(id));
});
it("commits verified signup, originator and referral touch together, and leaves a failed signup OTP retryable", async () => {
  const { BuyerAuthService } = await import("@services/buyerAuth.service");
  const { BuyerOtp } = await import("@models/buyerOtp.model");
  const { EmailService } = await import("@services/email.service");
  const send = jest.spyOn(EmailService, "sendOtp").mockResolvedValue(true);
  const link = await GrowthAttributionService.createLink(
    String(owners[0]),
    String(events[0]._id),
    "Verified signup invitation",
  );
  await BuyerAuthService.requestRegistrationOtp(
    "growth-signup@example.invalid",
  );
  const code = send.mock.calls.at(-1)![1];
  await expect(
    BuyerAuthService.registerWithOtp(
      "growth-signup@example.invalid",
      code,
      "Synthetic-secret",
      "Signup Buyer",
      "z".repeat(24),
    ),
  ).rejects.toThrow(/inactive or invalid/);
  expect(
    await Buyer.exists({ email: "growth-signup@example.invalid" }),
  ).toBeNull();
  expect(
    (
      await BuyerOtp.findOne({
        destination: "growth-signup@example.invalid",
      }).lean()
    )?.consumed,
  ).toBe(false);
  await BuyerAuthService.registerWithOtp(
    "growth-signup@example.invalid",
    code,
    "Synthetic-secret",
    "Signup Buyer",
    link.code,
  );
  const created = await Buyer.findOne({
    email: "growth-signup@example.invalid",
  }).lean();
  expect(created?.emailVerifiedAt).toBeTruthy();
  expect(
    await GrowthOrigin.exists({ buyerId: created!._id, vendorId: owners[0] }),
  ).toBeTruthy();
  expect(await GrowthTouch.countDocuments({ buyerId: created!._id })).toBe(1);
});
it("caps a transaction pool and reverses one-time level credit after a qualifying-ticket downgrade", async () => {
  await ContributionRewardsService.process(
    source({ key: "capped", grossMargin: 100000, netMargin: 100000 }),
    later(),
  );
  expect(await available(1)).toBe(6000);
  await GrowthContribution.deleteMany({});
  await GrowthJournal.collection.deleteMany({});
  await GrowthAccount.deleteMany({});
  const result = await sell(1000);
  await ContributionRewardsService.processTicket(
    String(result.sale._id),
    later(),
  );
  expect(await available(1)).toBe(100000);
  await TicketService.refundTicket(
    result.tickets[0]!.ticketId,
    String(owners[1]),
    "Dev threshold refund",
  );
  await TicketRewardsService.reconcile(String(owners[1]));
  expect((await growthLevel(String(owners[1]))).current).toBe("Starter");
  expect(await available(1)).toBe(0);
  const next = await sell(2);
  expect(
    (await GrowthAward.findOne({ saleId: next.sale._id }).lean())
      ?.multiplierBps,
  ).toBe(10000);
});
it("reconciles a later milestone downgrade caused by refunding pre-v2 paid tickets", async () => {
  const first = await sell(1000);
  await GrowthPolicy.collection.updateOne(
    { key: CONTRIBUTION_POLICY_KEY },
    { $set: { startsAt: new Date() } },
  );
  const second = await sell(2);
  await ContributionRewardsService.processTicket(
    String(second.sale._id),
    later(),
  );
  expect(await available(1)).toBe(100000);
  for (const ticket of first.tickets.slice(0, 3))
    await TicketService.refundTicket(
      ticket.ticketId,
      String(owners[1]),
      "Legacy entitlement threshold test",
    );
  await TicketRewardsService.reconcile(String(owners[1]));
  expect((await growthLevel(String(owners[1]))).current).toBe("Starter");
  expect(await available(1)).toBe(0);
});

it("freezes shared reward rates and refund allocations across policy changes", async () => {
  const first = source({earnedAt: new Date()});
  await ContributionRewardsService.process(first, later());
  const prior = await growthPolicyAt();
  const updated = {...structuredClone(prior.rates), poolBps: 1000, poolCapCents: 5000, originatorBps: 1000, eventBps: 8000, referrerBps: 1000};
  await publishGrowthPolicy(String(owners[0]), {expectedKey: prior.key, reason: "Testing revised shared reward rates", pointsPerTicket: 20, holdSeconds: 60, rates: updated});
  await ContributionRewardsService.process({...first, netSpend: 100000, netMargin: 20000, updatedAt: new Date()}, later());
  expect(await available(0)).toBe(800);
  expect(await available(1)).toBe(2400);
  const second = source({key: "settlement:after-rate-change", earnedAt: new Date()});
  await ContributionRewardsService.process(second, later());
  expect(await available(0)).toBe(1200);
  expect(await available(1)).toBe(5600);
  const record = await GrowthContribution.findOne({sourceKey: first.key}).lean();
  expect(record?.policyKey).toBe(prior.key);
});
it("rejects stale publications and invalid split totals", async () => {
  const prior = await growthPolicyAt();
  const input = {expectedKey: prior.key, reason: "Testing valid admin rate publishing", pointsPerTicket: 12, holdSeconds: 60, rates: prior.rates};
  await expect(publishGrowthPolicy(String(owners[0]), {...input, rates: {...prior.rates, eventBps: 5000}})).rejects.toThrow(/100%/);
  await publishGrowthPolicy(String(owners[0]), input);
  await expect(publishGrowthPolicy(String(owners[0]), input)).rejects.toThrow(/Rates changed/);
});
it("excludes transactions during deactivation after reactivation", async () => {
  await GrowthAdminService.activate(String(owners[0]), false, "Emergency switch regression test");
  const off = source({earnedAt: new Date()});
  expect(await growthEarningActiveAt(off.earnedAt)).toBe(false);
  await GrowthAdminService.activate(String(owners[0]), true, "Issue fixed and programme reviewed");
  await ContributionRewardsService.process(off, later());
  expect(await available(0)).toBe(0);
  expect((await GrowthContribution.findOne({sourceKey: off.key}).lean())?.grants).toHaveLength(0);
  await ContributionRewardsService.process(source({key: "settlement:after-reactivation", earnedAt: new Date()}), later());
  expect(await available(1)).toBe(4800);
});

it("uses source-time level thresholds for delayed milestone processing", async () => {
 const oldSale = await sell(10);
 const base = await growthPolicyAt();
 const rates = structuredClone(base.rates); rates.levels[1]!.tickets = 5;
 await publishGrowthPolicy(String(owners[0]), {expectedKey:base.key, reason:"Change future milestone threshold for verification", pointsPerTicket:10, holdSeconds:60, rates});
 await ContributionRewardsService.processTicket(String(oldSale.sale._id), later());
 expect(await GrowthContribution.exists({sourceKey:`level:${owners[1]}:Silver`})).toBeNull();
 const newSale = await sell(1);
 await ContributionRewardsService.processTicket(String(newSale.sale._id), later());
 expect((await GrowthContribution.findOne({sourceKey:`level:${owners[1]}:Silver`}).lean())?.grants[0]?.gross).toBe(100000);
});
