/** Isolated synthetic acceptance scenarios. No provider, SMS, email or production access. */
import mongoose from "mongoose";
import { randomBytes } from "crypto";
import { readFileSync, writeFileSync, existsSync } from "fs";
import { Vendor } from "@models/vendor.model";
import { Buyer } from "@models/buyer.model";
import { Event } from "@models/event.model";
import { PaymentMethod } from "@interfaces/ticket.interface";
import { initializeGrowthRewards } from "@services/growthWallet/policy.service";
import { GrowthAttributionService } from "@services/growthWallet/attribution.service";
import { GrowthAdminService } from "@services/growthWallet/admin.service";
import { TicketService } from "@services/ticket.service";
import { TicketRewardsService } from "@services/growthWallet/ticketRewards.service";
import { GrowthWalletQueryService } from "@services/growthWallet/query.service";
async function main() {
  const uri = process.env["MONGODB_URI"];
  if (
    process.env["NODE_ENV"] !== "development" ||
    process.env["GROWTH_REWARDS_ENABLED"] !== "true" ||
    !uri ||
    new URL(uri).pathname !== "/carrot-tickets-dev"
  )
    throw new Error("Explicit enabled carrot-tickets-dev required");
  const access = "/private/tmp/carrot-growth-wallet-v2-dev-qa.json";
  if (existsSync(access)) {
    const saved = JSON.parse(readFileSync(access, "utf8"));
    if (!saved.complete)
      throw new Error(
        "Incomplete v2 seed: inspect the private receipt before retrying",
      );
    console.log(JSON.stringify({ reused: true, ownerId: saved.ownerId }));
    return;
  }
  const initial = JSON.parse(
    readFileSync(
      "/private/tmp/carrot-growth-wallet-dev-qa-20261216.json",
      "utf8",
    ),
  );
  await mongoose.connect(uri, { autoIndex: false });
  try {
    await initializeGrowthRewards();
    const owner = await Vendor.findById(initial.ownerId);
    const rival = await Vendor.findById(initial.rivalId);
    if (!owner || !rival || owner.email !== initial.email)
      throw new Error("Synthetic initial owner does not match");
    for (const email of [
      "growth-dev-finance@example.invalid",
      "growth-dev-referrer@example.invalid",
      "growth-v2-buyer@example.invalid",
    ])
      if ((await Vendor.exists({ email })) || (await Buyer.exists({ email })))
        throw new Error(
          "V2 fixture identity already exists; refusing credential reset",
        );
    const password = randomBytes(24).toString("base64url");
    const admin = await Vendor.create({
      email: "growth-dev-finance@example.invalid",
      password,
      businessName: "DEV QA · Growth Finance Review",
      isSuperAdmin: true,
      isVerified: true,
      verificationStatus: "verified",
      apps: { tickets: { enabled: true } },
    });
    const referrer = await Vendor.create({
      email: "growth-dev-referrer@example.invalid",
      password,
      businessName: "DEV QA · Current Referrer",
      isVerified: true,
      verificationStatus: "verified",
      apps: { tickets: { enabled: true } },
    });
    const template = await Event.findById(initial.events[0].id);
    if (!template) throw new Error("Missing synthetic event");
    const refEvent = await Event.create({
      vendorId: referrer._id,
      name: "DEV QA · Referrer Showcase",
      venue: "Dev Test Events Centre",
      status: "published",
      eventDate: template.eventDate,
      startTime: template.startTime,
      endTime: template.endTime,
      currency: "SZL",
      ticketTypes: [
        { name: "General", price: 80, quantity: 500, sold: 0, reserved: 0 },
      ],
    });
    const record = {
      complete: false,
      ownerId: initial.ownerId,
      ownerEmail: initial.email,
      ownerPassword: initial.password,
      adminId: String(admin._id),
      adminEmail: admin.email,
      adminPassword: password,
      referrerId: String(referrer._id),
      referrerEmail: referrer.email,
      referrerPassword: password,
      rivalId: initial.rivalId,
      buyerId: "",
      buyerEmail: "growth-v2-buyer@example.invalid",
      buyerPassword: password,
      links: [] as unknown[],
      sales: [] as string[],
      settlements: [] as string[],
    };
    const save = () =>
      writeFileSync(access, JSON.stringify(record, null, 2), { mode: 0o600 });
    save();
    const originLink = await GrowthAttributionService.createLink(
      String(rival._id),
      initial.events[2].id,
      "DEV QA · New buyer origin",
    );
    record.links.push(originLink);
    save();
    const buyer = await Buyer.create({
      email: record.buyerEmail,
      emailVerifiedAt: new Date(),
      password,
      name: "Synthetic V2 Test Attendee",
    });
    record.buyerId = String(buyer._id);
    save();
    await GrowthAttributionService.capture(
      String(buyer._id),
      originLink.code,
      true,
    );
    const currentLink = await GrowthAttributionService.createLink(
      String(referrer._id),
      String(refEvent._id),
      "DEV QA · Current campaign",
    );
    record.links.push(currentLink);
    save();
    await GrowthAttributionService.capture(
      String(buyer._id),
      currentLink.code,
      false,
    );
    record.links.push(
      await GrowthAttributionService.createLink(
        String(owner._id),
        String(template._id),
        "DEV QA · Share this invitation",
      ),
    );
    save();
    const sell = async (quantity: number, buyerId: string, reconcile=true) => {
      const result = await TicketService.sellTickets({
        vendorId: initial.ownerId,
        eventId: String(template._id),
        soldBy: initial.ownerId,
        soldByType: "vendor",
        paymentMethod: PaymentMethod.CASH,
        buyerId,
        customerName: "DEV QA · Growth V2 Synthetic Sale",
        lines: [
          { ticketTypeId: String(template.ticketTypes[0]!._id), quantity },
        ],
      });
      record.sales.push(String(result.sale._id));
      save();
      if(reconcile)await TicketRewardsService.reconcile(initial.ownerId);
    };
    await sell(12, record.buyerId);
    // Increase only the synthetic event's inventory for a realistic Silver test.
    await Event.updateOne(
      { _id: template._id },
      { $inc: { "ticketTypes.0.quantity": 1200 } },
    );
    for(let batch=0;batch<10;batch++)await sell(100,initial.buyerIds[0],false);
    await TicketRewardsService.reconcile(initial.ownerId);
    await sell(2, record.buyerId);
    for (const category of [
      "accommodation",
      "transport",
      "experience",
      "restaurant",
      "supplier",
    ]) {
      const s = await GrowthAdminService.settle(String(admin._id), {
        reference: `DEV-V2-${category}-20261217`,
        eventId: String(template._id),
        buyerId: record.buyerId,
        category,
        currency: "SZL",
        spendCents: 200000,
        marginCents: 40000,
        purchasedAt: new Date().toISOString(),
        evidence: `Synthetic ${category} settled receipt; no real provider or money`,
      });
      record.settlements.push(String(s._id));
      save();
      if (category === "accommodation")
        await GrowthAdminService.refund(String(s._id), 50000, initial.ownerId);
    }
    await GrowthAttributionService.apply(
      initial.ownerId,
      "preferred",
      "Synthetic dev request to review the Preferred multiplier; no commercial contract",
    );
    const snapshot = await GrowthWalletQueryService.dashboard(initial.ownerId);
    record.complete = true;
    save();
    console.log(
      JSON.stringify({
        devOnly: true,
        synthetic: true,
        ownerId: initial.ownerId,
        adminId: String(admin._id),
        buyerId: record.buyerId,
        qualifyingTickets: snapshot.stats.qualifyingTickets,
        level: snapshot.level.current,
        available: snapshot.balance.available,
        pending: snapshot.balance.pending,
        credits: snapshot.credits,
        providerCalled: false,
        contactsCopied: false,
      }),
    );
  } finally {
    await mongoose.disconnect();
  }
}
main().catch((e) => {
  console.error("V2 dev seed failed:", e.message);
  process.exitCode = 1;
});
