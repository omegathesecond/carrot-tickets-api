import mongoose from "mongoose";
import {
  GrowthAccount,
  GrowthAward,
  GrowthIssue,
  GrowthJournal,
  GrowthPolicy,
  GrowthRedemption,
} from "@models/growthWallet.model";
import { TicketSale } from "@models/ticketSale.model";
import {
  GrowthLink,
  GrowthTouch,
  GrowthOrigin,
  GrowthContribution,
  GrowthSettlement,
  GrowthDelivery,
  GrowthPartnership,
} from "@models/growthContribution.model";
import { GrowthAsset } from "@interfaces/growthWallet.interface";
import { HttpError } from "@utils/httpError.util";

export const CONTRIBUTION_POLICY_KEY = "dev-contribution-v2";
export const GROWTH_TERMS = {
  originDays: 180,
  referralDays: 28,
  beforeEventDays: 7,
  afterEventDays: 3,
  poolBps: 2000,
  poolCapCents: 10000,
  acquisitionPoints: 50,
  activationPoints: 25,
  dormancyDays: 180,
  repeatEventPoints: 250,
};
export const TICKET_POLICY_KEY = "dev-paid-tickets-v1";
export function growthRewardsEnabled(): boolean {
  return (
    process.env["GROWTH_REWARDS_ENABLED"] === "true" &&
    ["development", "test"].includes(process.env["NODE_ENV"] || "")
  );
}
export function assertGrowthEnabled(): void {
  if (!growthRewardsEnabled())
    throw new HttpError(
      404,
      "Growth Wallet is not enabled in this environment",
    );
  if (!/(dev|test)/i.test(mongoose.connection.name || ""))
    throw new Error("Growth Wallet requires a verified dev/test database");
}
export async function initializeGrowthRewards(): Promise<void> {
  if (!growthRewardsEnabled()) return;
  assertGrowthEnabled();
  if (
    (await GrowthAccount.collection.countDocuments({
      asset: { $exists: false },
    })) ||
    (await GrowthJournal.collection.countDocuments({
      amount: { $exists: false },
    }))
  )
    throw new Error(
      "Run the explicit dev Growth Wallet v2 migration before starting this revision",
    );
  for (const model of [
    GrowthAccount,
    GrowthAward,
    GrowthIssue,
    GrowthJournal,
    GrowthPolicy,
    GrowthRedemption,
    GrowthLink,
    GrowthTouch,
    GrowthOrigin,
    GrowthContribution,
    GrowthSettlement,
    GrowthDelivery,
    GrowthPartnership,
  ]) {
    await model.createCollection();
    await model.createIndexes();
  }
  await TicketSale.collection.createIndex(
    { paymentStatus: 1, createdAt: 1, vendorId: 1 },
    { name: "growth_reward_sources" },
  );
  await GrowthPolicy.updateOne(
    { key: TICKET_POLICY_KEY },
    {
      $setOnInsert: {
        key: TICKET_POLICY_KEY,
        startsAt: new Date(),
        pointsPerTicket: 10,
        holdSeconds: 60,
        paused: false,
      },
    },
    { upsert: true },
  );
  await GrowthPolicy.updateOne(
    { key: CONTRIBUTION_POLICY_KEY },
    {
      $setOnInsert: {
        key: CONTRIBUTION_POLICY_KEY,
        startsAt: new Date(),
        pointsPerTicket: 10,
        holdSeconds: 60,
        paused: false,
      },
    },
    { upsert: true },
  );
}
export async function ticketPolicy() {
  assertGrowthEnabled();
  const policy = await GrowthPolicy.findOne({ key: TICKET_POLICY_KEY }).lean();
  if (!policy)
    throw new Error(
      "Growth reward policy is missing; initialise the dev programme",
    );
  if (
    !Number.isSafeInteger(policy.pointsPerTicket) ||
    policy.pointsPerTicket <= 0 ||
    !Number.isSafeInteger(policy.holdSeconds) ||
    policy.holdSeconds < 0
  )
    throw new Error(
      "Growth ticket policy contains invalid point or clearing rules",
    );
  return policy;
}
export async function contributionPolicy() {
  assertGrowthEnabled();
  const policy = await GrowthPolicy.findOne({
    key: CONTRIBUTION_POLICY_KEY,
  }).lean();
  if (!policy) throw new Error("Contribution policy is not initialised");
  return policy;
}
export async function assertGrowthSpendingAllowed() {
  const policy = await contributionPolicy();
  if (policy.paused)
    throw new HttpError(
      409,
      "Growth reward earning and redemption are paused for dev review",
    );
}
export interface GrowthOffer {
  id: string;
  name: string;
  category: string;
  asset: GrowthAsset;
  amount: number;
  description: string;
  delivery: "review" | "credit";
  creditAsset?: GrowthAsset;
  creditCents?: number;
}
export const GROWTH_OFFERS: GrowthOffer[] = [
  {
    id: "homepage",
    name: "Homepage feature request",
    category: "Promotion",
    asset: "points",
    amount: 1000,
    description: "Staff review is required for homepage placement.",
    delivery: "review",
  },
  {
    id: "push",
    name: "Event notification request",
    category: "Promotion",
    asset: "points",
    amount: 2500,
    description:
      "Request an opted-in campaign. Confirming never sends a message.",
    delivery: "review",
  },
  {
    id: "cashless",
    name: "Cashless support request",
    category: "Cashless",
    asset: "points",
    amount: 500,
    description: "Request support for your event; staff confirm fulfilment.",
    delivery: "review",
  },
  {
    id: "featured",
    name: "Featured event request",
    category: "Featured",
    asset: "points",
    amount: 750,
    description: "Staff review is required for featured placement.",
    delivery: "review",
  },
  {
    id: "supplier",
    name: "Supplier support request",
    category: "Suppliers",
    asset: "points",
    amount: 1000,
    description:
      "Request supplier support; no provider is booked automatically.",
    delivery: "review",
  },
  ...(["SZL", "ZAR"] as const).flatMap((currency) =>
    (["marketing", "cashless", "supplier", "ticket-fee"] as const).flatMap(
      (bucket) => [
        {
          id: `exchange-${bucket}-${currency}`,
          name: `${currency} 50 ${bucket} credit`,
          category: "Credits",
          asset: "points" as const,
          amount: 500,
          description: `Exchange 500 points for ${currency} 50 of restricted dev ${bucket} credit. No cash-out.`,
          delivery: "credit" as const,
          creditAsset: `${bucket}:${currency}` as GrowthAsset,
          creditCents: 5000,
        },
        {
          id: `use-${bucket}-${currency}`,
          name: `Apply ${currency} 10 ${bucket} credit`,
          category: "Credits",
          asset: `${bucket}:${currency}` as GrowthAsset,
          amount: 1000,
          description: `Apply credit to a recorded dev ${bucket} service request for an event in ${currency}. Staff fulfilment is required.`,
          delivery: "review" as const,
        },
      ],
    ),
  ),
];
