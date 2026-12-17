import { randomBytes } from "crypto";
import mongoose, { ClientSession, Types } from "mongoose";
import {
  GrowthLink,
  GrowthOrigin,
  GrowthTouch,
  GrowthPartnership,
} from "@models/growthContribution.model";
import { Buyer } from "@models/buyer.model";
import { Vendor } from "@models/vendor.model";
import { Event } from "@models/event.model";
import { HttpError } from "@utils/httpError.util";
import {
  contributionPolicy,
  assertGrowthSpendingAllowed,
  growthPolicyAt,
} from "./policy.service";
const DAY = 86400000;
export async function assertEligibleGrowthVendor(
  vendorId: string,
  session?: ClientSession,
) {
  const q = Vendor.findOne({
    _id: vendorId,
    isActive: true,
    "apps.tickets.enabled": true,
  });
  if (session) q.session(session);
  if (!(await q))
    throw new HttpError(404, "An active Carrot organiser is required");
}
export class GrowthAttributionService {
  static async createLink(vendorId: string, eventId: string, name: string) {
    await assertGrowthSpendingAllowed();
    if (
      !(await Event.exists({
        _id: eventId,
        vendorId,
        status: { $in: ["published", "ongoing"] },
      }))
    )
      throw new HttpError(404, "Choose an eligible event owned by you");
    const link = await GrowthLink.create({
      vendorId,
      eventId,
      name,
      code: randomBytes(18).toString("base64url"),
      active: true,
    });
    return this.linkView(link);
  }
  static linkView(link: {
    _id: Types.ObjectId;
    code: string;
    eventId: Types.ObjectId;
    name: string;
    active: boolean;
  }) {
    return {
      id: String(link._id),
      code: link.code,
      eventId: String(link.eventId),
      name: link.name,
      active: link.active,
      url: `${process.env["NODE_ENV"] === "production" ? "https://carrottickets.com" : "https://dev.carrottickets.com"}/events/${link.eventId}?growth=${link.code}`,
    };
  }
  static async setLinkStatus(vendorId: string, id: string, active: boolean) {
    await contributionPolicy();
    const link = await GrowthLink.findOneAndUpdate(
      { _id: id, vendorId },
      { $set: { active } },
      { new: true },
    );
    if (!link) throw new HttpError(404, "Invitation link not found");
    return this.linkView(link);
  }
  static async inspect(code: string) {
    await contributionPolicy();
    const link = await GrowthLink.findOne({ code, active: true }).lean();
    if (!link)
      throw new HttpError(
        404,
        "This organiser invitation is inactive or invalid",
      );
    await assertEligibleGrowthVendor(String(link.vendorId));
    const event = await Event.findOne({
      _id: link.eventId,
      status: { $in: ["published", "ongoing"] },
    })
      .select("name")
      .lean();
    if (!event) throw new HttpError(404, "The invited event is not available");
    return {
      eventId: String(link.eventId),
      eventName: event.name,
      notice:
        "This invitation records the organiser who contributed to your visit. It does not restrict who you can buy from. Reward rates and availability are set by Carrot administrators.",
    };
  }
  /** Called in OTP registration's transaction for new buyers, and after normal
   * authenticated login for existing buyers. Owner requests never name a buyer. */
  static async capture(
    buyerId: string,
    code: string,
    isNew: boolean,
    session?: ClientSession,
  ) {
    if (!session) {
      const tx = await mongoose.startSession();
      try {
        let result!: { recorded: boolean };
        await tx.withTransaction(async () => {
          result = await this.capture(buyerId, code, isNew, tx);
        });
        return result;
      } finally {
        await tx.endSession();
      }
    }
    await assertGrowthSpendingAllowed();
    const linkQuery = GrowthLink.findOne({ code, active: true });
    if (session) linkQuery.session(session);
    const link = await linkQuery;
    if (!link)
      throw new HttpError(
        404,
        "This organiser invitation is inactive or invalid",
      );
    await assertEligibleGrowthVendor(String(link.vendorId), session);
    const buyerQuery = Buyer.findById(buyerId);
    if (session) buyerQuery.session(session);
    const buyer = await buyerQuery;
    const vendorQuery = Vendor.findById(link.vendorId);
    if (session) vendorQuery.session(session);
    const vendor = await vendorQuery;
    if (!buyer || !vendor)
      throw new HttpError(404, "Invitation identity is unavailable");
    if (!buyer.emailVerifiedAt && !buyer.phoneVerifiedAt)
      throw new HttpError(
        409,
        "A verified buyer identity is required for organiser attribution",
      );
    if (
      String(buyer.sourceVendorId) === String(vendor._id) ||
      (buyer.email && buyer.email === vendor.email) ||
      (buyer.phone && buyer.phone === vendor.phoneNumber)
    )
      throw new HttpError(409, "Self-referrals are not eligible");
    const eventQuery = Event.findOne({
      _id: link.eventId,
      vendorId: link.vendorId,
      status: { $in: ["published", "ongoing"] },
    });
    if (session) eventQuery.session(session);
    if (!(await eventQuery))
      throw new HttpError(404, "The invitation event is no longer eligible");
    const now = new Date();
    const rates = (await growthPolicyAt(now)).rates;
    if (isNew) {
      if (!buyer.emailVerifiedAt && !buyer.phoneVerifiedAt)
        throw new HttpError(
          409,
          "Verified registration is required for acquisition attribution",
        );
      if (
        buyer.createdAt.getTime() < link.createdAt.getTime() ||
        now.getTime() - buyer.createdAt.getTime() > 60000
      )
        throw new HttpError(
          409,
          "Only this verified registration can record an originator",
        );
      await GrowthOrigin.updateOne(
        { buyerId },
        {
          $setOnInsert: {
            buyerId,
            vendorId: link.vendorId,
            linkId: link._id,
            introducedAt: now,
            expiresAt: new Date(now.getTime() + rates.originDays * DAY),
          },
        },
        { upsert: true, session },
      );
    }
    await GrowthTouch.create(
      [
        {
          buyerId,
          linkId: link._id,
          vendorId: link.vendorId,
          eventId: link.eventId,
          touchedAt: now,
        },
      ],
      { session },
    );
    return { recorded: true };
  }
  static async apply(
    vendorId: string,
    kind: "preferred" | "exclusive",
    note: string,
  ) {
    await assertGrowthSpendingAllowed();
    const existing = await GrowthPartnership.findOne({ vendorId, kind });
    if (existing) return existing;
    return GrowthPartnership.create({
      vendorId,
      kind,
      status: "submitted",
      note,
    });
  }
}
