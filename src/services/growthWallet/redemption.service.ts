import { Types } from "mongoose";
import { Event } from "@models/event.model";
import {
  GrowthAccount,
  GrowthRedemption,
  GrowthIssue,
} from "@models/growthWallet.model";
import { GrowthDelivery } from "@models/growthContribution.model";
import { GrowthAsset, GROWTH_ASSETS } from "@interfaces/growthWallet.interface";
import { HttpError } from "@utils/httpError.util";
import { EventStatus } from "@interfaces/event.interface";
import {
  growthOffers,
  growthPolicyAt,
  assertGrowthTransactionActive,
  assertGrowthEnabled,
  assertGrowthSpendingAllowed,
} from "./policy.service";
import {
  withGrowthAccounts,
  withGrowthAccount,
  accountKey,
  postGrowthJournal,
} from "./journal.service";
import { TicketRewardsService } from "./ticketRewards.service";
import { ContributionRewardsService } from "./contribution.service";
import { growthIssuesFor } from "./issues.service";
import { growthLevel } from "./levels.service";

export async function growthCatalogue(vendorId: string) {
  const level = await growthLevel(vendorId);
  const policy = await growthPolicyAt();
  return growthOffers(policy.rates).map((o) => ({
    ...o,
    amount: o.id.startsWith("use-cashless-")
      ? Math.ceil(
          (o.amount * (10000 - level.benefits.cashlessDiscountBps)) / 10000,
        )
      : o.amount,
  }));
}
export class GrowthRedemptionService {
  private static assertReplay(
    existing: {
      offerId: string;
      eventId: Types.ObjectId;
      amount: number;
      asset: GrowthAsset;
    },
    input: {
      offerId: string;
      eventId: string;
      amount: number;
      asset: GrowthAsset;
    },
  ) {
    if (
      existing.offerId !== input.offerId ||
      String(existing.eventId) !== input.eventId ||
      existing.amount !== input.amount ||
      existing.asset !== input.asset
    )
      throw new HttpError(
        409,
        "This request key was already used for a different redemption",
      );
  }
  private static async ready(vendorId: string) {
    await assertGrowthSpendingAllowed();
    await TicketRewardsService.reconcile();
    if (
      (await GrowthIssue.exists(growthIssuesFor(vendorId))) ||
      (await TicketRewardsService.candidates(undefined, 1)).length ||
      (await ContributionRewardsService.hasPending())
    )
      throw new HttpError(
        409,
        "Rewards are still processing. Resolve errors or sync again before redeeming.",
      );
    if (await GrowthAccount.exists({ vendorId, available: { $lt: 0 } }))
      throw new HttpError(
        409,
        "A reward refund shortfall must be resolved before spending any reward asset",
      );
  }
  static async reserve(
    vendorId: string,
    input: {
      offerId: string;
      eventId: string;
      amount: number;
      asset: GrowthAsset;
      requestKey: string;
    },
  ) {
    assertGrowthEnabled();
    const replay = await GrowthRedemption.findOne({
      vendorId,
      requestKey: input.requestKey,
    }).lean();
    if (replay) {
      this.assertReplay(replay, input);
      return replay;
    }
    await this.ready(vendorId);
    const offered = (await growthCatalogue(vendorId)).find(
      (o) => o.id === input.offerId,
    );
    if (!offered) throw new HttpError(404, "Reward offer not found");
    const policy = await growthPolicyAt();
    const keys = GROWTH_ASSETS.map((asset) => ({ vendorId, asset }));
    return withGrowthAccounts(keys, async (accounts, session) => {
      const existing = await GrowthRedemption.findOne({
        vendorId,
        requestKey: input.requestKey,
      }).session(session);
      if (existing) {
        this.assertReplay(existing, input);
        return existing.toObject();
      }
      await assertGrowthTransactionActive(session);
      const latest = await growthPolicyAt();
      if (latest.key !== policy.key) throw new HttpError(409, "Rates changed; review the current offer");
      const level = await growthLevel(vendorId, session);
      const amount = offered.id.startsWith("use-cashless-")
        ? Math.ceil(
            (policy.rates.creditRequestCents * (10000 - level.benefits.cashlessDiscountBps)) / 10000,
          )
        : offered.amount;
      if (amount !== input.amount || offered.asset !== input.asset)
        throw new HttpError(
          409,
          "The reward price changed; review the current offer",
        );
      const event = await Event.findOne({
        _id: input.eventId,
        vendorId,
        status: { $in: [EventStatus.PUBLISHED, EventStatus.ONGOING] },
      }).session(session);
      if (!event)
        throw new HttpError(404, "An eligible event owned by you is required");
      const currencyAsset =
        offered.creditAsset ??
        (offered.asset === "points" ? null : offered.asset);
      if (currencyAsset && currencyAsset.split(":")[1] !== event.currency)
        throw new HttpError(
          409,
          "The credit currency must match the event currency",
        );
      // Re-check every asset inside the write transaction, so a concurrent refund
      // cannot race an exchange into spending from another bucket.
      if (
        await GrowthAccount.exists({ vendorId, available: { $lt: 0 } }).session(
          session,
        )
      )
        throw new HttpError(409, "A refund shortfall blocks reward spending");
      const account = accounts.get(
        accountKey({ vendorId, asset: offered.asset }),
      )!;
      if (account.available < amount)
        throw new HttpError(409, "Insufficient available rewards");
      const [request] = await GrowthRedemption.create(
        [
          {
            vendorId,
            eventId: event._id,
            eventName: event.name,
            offerId: offered.id,
            offerName: offered.name,
            policyKey: policy.key,
            requestKey: input.requestKey,
            asset: offered.asset,
            amount,
            status: offered.delivery === "credit" ? "fulfilled" : "reserved",
            ...(offered.delivery === "credit"
              ? {
                  completedAt: new Date(),
                  completionReference:
                    "Automatic restricted-credit exchange",
                }
              : {}),
          },
        ],
        { session },
      );
      const base = {
        policyKey: policy.key,
        redemptionId: request!._id,
        eventId: event._id,
        eventName: event.name,
        actorId: new Types.ObjectId(vendorId),
      };
      if (offered.delivery === "credit") {
        const [delivery] = await GrowthDelivery.create(
          [
            {
              redemptionId: request!._id,
              vendorId,
              eventId: event._id,
              asset: offered.creditAsset,
              amount: offered.creditCents,
              kind: "credit-exchange",
              reference: "credit-exchange",
            },
          ],
          { session },
        );
        await postGrowthJournal(account, session, {
          ...base,
          operationKey: `exchange:${request!._id}`,
          kind: "fulfil",
          amount,
          note: "Points exchanged for restricted credit; no cash value or cash-out",
          postings: [
            { account: "available", delta: -amount },
            { account: "redeemed", delta: amount },
          ],
        });
        const credit = accounts.get(
          accountKey({ vendorId, asset: offered.creditAsset! }),
        )!;
        await postGrowthJournal(credit, session, {
          ...base,
          operationKey: `exchange:${request!._id}`,
          sourceKey: `exchange:${request!._id}`,
          kind: "award",
          amount: offered.creditCents!,
          note: `Restricted ${offered.creditAsset} dev credit issued from points exchange`,
          postings: [
            { account: "programme", delta: -offered.creditCents! },
            { account: "available", delta: offered.creditCents! },
          ],
        });
        request!.deliveryId = delivery!._id;
        await request!.save({ session });
      } else
        await postGrowthJournal(account, session, {
          ...base,
          operationKey: `reserve:${request!._id}`,
          kind: "reserve",
          amount,
          note: `Reward reserved for ${offered.name}; awaiting staff fulfilment`,
          postings: [
            { account: "available", delta: -amount },
            { account: "reserved", delta: amount },
          ],
        });
      return request!.toObject();
    });
  }
  static async cancel(vendorId: string, redemptionId: string) {
    assertGrowthEnabled();
    const source = await GrowthRedemption.findOne({
      _id: redemptionId,
      vendorId,
    }).lean();
    if (!source) throw new HttpError(404, "Redemption request not found");
    return withGrowthAccount(
      vendorId,
      source.asset,
      async (account, session) => {
        const r = await GrowthRedemption.findOne({
          _id: redemptionId,
          vendorId,
        }).session(session);
        if (!r) throw new HttpError(404, "Redemption request not found");
        if (r.status === "cancelled") return r.toObject();
        if (r.status !== "reserved")
          throw new HttpError(409, "A fulfilled reward cannot be cancelled");
        await postGrowthJournal(account, session, {
          operationKey: `release:${r._id}`,
          kind: "release",
          amount: r.amount,
          policyKey: r.policyKey,
          redemptionId: r._id,
          eventId: r.eventId,
          eventName: r.eventName,
          actorId: new Types.ObjectId(vendorId),
          note: "Redemption cancelled; reserved rewards returned",
          postings: [
            { account: "reserved", delta: -r.amount },
            { account: "available", delta: r.amount },
          ],
        });
        r.status = "cancelled";
        r.completedAt = new Date();
        await r.save({ session });
        return r.toObject();
      },
    );
  }
  static async fulfil(
    vendorId: string,
    redemptionId: string,
    actorId: string,
    reference: string,
  ) {
    assertGrowthEnabled();
    const source = await GrowthRedemption.findOne({
      _id: redemptionId,
      vendorId,
    }).lean();
    if (!source) throw new HttpError(404, "Redemption request not found");
    if (source.status === "fulfilled") {
      if (source.completionReference !== reference) throw new HttpError(409, "Already fulfilled with a different reference");
      return source;
    }
    await this.ready(vendorId);
    return withGrowthAccounts(
      GROWTH_ASSETS.map((asset) => ({ vendorId, asset })),
      async (accounts, session) => {
        const account = accounts.get(
          accountKey({ vendorId, asset: source.asset }),
        )!;
        const r = await GrowthRedemption.findOne({
          _id: redemptionId,
          vendorId,
        }).session(session);
        if (!r) throw new HttpError(404, "Redemption request not found");
        if (r.status === "fulfilled") {
          if (r.completionReference !== reference)
            throw new HttpError(
              409,
              "Already fulfilled with a different reference",
            );
          return r.toObject();
        }
        if (
          r.status !== "reserved" ||
          (await GrowthAccount.exists({
            vendorId,
            available: { $lt: 0 },
          }).session(session))
        )
          throw new HttpError(
            409,
            "Cancelled requests or refund shortfalls cannot be fulfilled",
          );
        await assertGrowthTransactionActive(session);
        const [delivery] = await GrowthDelivery.create(
          [
            {
              redemptionId: r._id,
              vendorId,
              eventId: r.eventId,
              asset: r.asset,
              amount: r.amount,
              kind: "staff-service",
              reference,
            },
          ],
          { session },
        );
        await postGrowthJournal(account, session, {
          operationKey: `fulfil:${r._id}`,
          kind: "fulfil",
          amount: r.amount,
          policyKey: r.policyKey,
          redemptionId: r._id,
          eventId: r.eventId,
          eventName: r.eventName,
          actorId: new Types.ObjectId(actorId),
          note: `Staff fulfilment recorded: ${reference}`,
          postings: [
            { account: "reserved", delta: -r.amount },
            { account: "redeemed", delta: r.amount },
          ],
        });
        r.status = "fulfilled";
        r.completedAt = new Date();
        r.completedBy = new Types.ObjectId(actorId);
        r.completionReference = reference;
        r.deliveryId = delivery!._id;
        await r.save({ session });
        return r.toObject();
      },
    );
  }
}
