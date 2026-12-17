import mongoose from "mongoose";
import { randomUUID } from "crypto";
import Joi from "joi";
import { GrowthRates } from "@interfaces/growthWallet.interface";
import {
  GrowthControl,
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
export const BASE_GROWTH_RATES: GrowthRates = {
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
  originatorBps: 2000, eventBps: 6000, referrerBps: 2000,
  preferredMultiplierBps: 17500, exclusiveMultiplierBps: 20000,
  exchangePoints: 500, exchangeCreditCents: 5000, creditRequestCents: 1000,
  homepagePoints: 1000, pushPoints: 2500, cashlessPoints: 500, featuredPoints: 750, supplierPoints: 1000,
  manualSettlementsEnabled: true,
  levels: [
    {name: "Starter", tickets: 0, multiplierBps: 10000, marketingCreditCents: 0, cashlessDiscountBps: 0},
    {name: "Silver", tickets: 1000, multiplierBps: 12500, marketingCreditCents: 100000, cashlessDiscountBps: 1000},
    {name: "Gold", tickets: 5000, multiplierBps: 15000, marketingCreditCents: 350000, cashlessDiscountBps: 2500},
    {name: "Platinum", tickets: 10000, multiplierBps: 20000, marketingCreditCents: 750000, cashlessDiscountBps: 5000},
  ],
};
export const TICKET_POLICY_KEY = "dev-paid-tickets-v1";
export function growthRewardsEnabled(): boolean {
  return (
    process.env["GROWTH_REWARDS_ENABLED"] === "true" &&
    ["development", "test", "production"].includes(process.env["NODE_ENV"] || "")
  );
}
export function assertGrowthEnabled(): void {
  if (!growthRewardsEnabled())
    throw new HttpError(
      404,
      "Growth Wallet is not enabled in this environment",
    );
  const database = mongoose.connection.name || "";
  if (process.env["NODE_ENV"] === "production"
    ? !process.env["GROWTH_DATABASE_NAME"] || database !== process.env["GROWTH_DATABASE_NAME"]
    : !/(dev|test)/i.test(database))
    throw new Error("Growth Wallet database does not match its approved environment");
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
    GrowthControl,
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
  const wasEmpty = !(await GrowthPolicy.exists({}));
  await GrowthPolicy.updateOne(
    { key: TICKET_POLICY_KEY },
    {
      $setOnInsert: {
        key: TICKET_POLICY_KEY,
        startsAt: new Date(),
        pointsPerTicket: 10,
        holdSeconds: process.env["NODE_ENV"] === "production" ? 259200 : 60,
        paused: process.env["NODE_ENV"] === "production",
        rates: structuredClone(BASE_GROWTH_RATES),
        reason: "Initial base reward policy",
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
        holdSeconds: process.env["NODE_ENV"] === "production" ? 259200 : 60,
        paused: process.env["NODE_ENV"] === "production",
        rates: structuredClone(BASE_GROWTH_RATES),
        reason: "Initial base reward policy",
      },
    },
    { upsert: true },
  );
  if (wasEmpty) {
    const programme = await contributionPolicy();
    await GrowthControl.create({active: !programme.paused, reason: "Initial programme state", effectiveAt: (await ticketPolicy()).startsAt});
  }
  if (await GrowthPolicy.exists({rates: {$exists: false}})) throw new Error("Run the explicit reward rate migration before serving Growth Wallet");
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
      "Growth Wallet is deactivated; new rewards and spending are paused",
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
export function growthOffers(rates: GrowthRates): GrowthOffer[] { return [
  {
    id: "homepage",
    name: "Homepage feature request",
    category: "Promotion",
    asset: "points",
    amount: rates.homepagePoints,
    description: "Staff review is required for homepage placement.",
    delivery: "review",
  },
  {
    id: "push",
    name: "Event notification request",
    category: "Promotion",
    asset: "points",
    amount: rates.pushPoints,
    description:
      "Request an opted-in campaign. Confirming never sends a message.",
    delivery: "review",
  },
  {
    id: "cashless",
    name: "Cashless support request",
    category: "Cashless",
    asset: "points",
    amount: rates.cashlessPoints,
    description: "Request support for your event; staff confirm fulfilment.",
    delivery: "review",
  },
  {
    id: "featured",
    name: "Featured event request",
    category: "Featured",
    asset: "points",
    amount: rates.featuredPoints,
    description: "Staff review is required for featured placement.",
    delivery: "review",
  },
  {
    id: "supplier",
    name: "Supplier support request",
    category: "Suppliers",
    asset: "points",
    amount: rates.supplierPoints,
    description:
      "Request supplier support; no provider is booked automatically.",
    delivery: "review",
  },
  ...(["SZL", "ZAR"] as const).flatMap((currency) =>
    (["marketing", "cashless", "supplier", "ticket-fee"] as const).flatMap(
      (bucket) => [
        {
          id: `exchange-${bucket}-${currency}`,
          name: `${currency} ${rates.exchangeCreditCents / 100} ${bucket} credit`,
          category: "Credits",
          asset: "points" as const,
          amount: rates.exchangePoints,
          description: `Exchange ${rates.exchangePoints} points for ${currency} ${rates.exchangeCreditCents / 100} of restricted ${bucket} credit. No cash-out.`,
          delivery: "credit" as const,
          creditAsset: `${bucket}:${currency}` as GrowthAsset,
          creditCents: rates.exchangeCreditCents,
        },
        {
          id: `use-${bucket}-${currency}`,
          name: `Apply ${currency} ${rates.creditRequestCents / 100} ${bucket} credit`,
          category: "Credits",
          asset: `${bucket}:${currency}` as GrowthAsset,
          amount: rates.creditRequestCents,
          description: `Apply credit to a recorded ${bucket} service request for an event in ${currency}. Staff fulfilment is required.`,
          delivery: "review" as const,
        },
      ],
    ),
  ),
]; }

const uint = (max: number) => Joi.number().integer().strict().min(0).max(max).required();
const positive = (max: number) => Joi.number().integer().strict().min(1).max(max).required();
export const growthRateSchema = Joi.object({
  originDays: positive(730), referralDays: positive(365), beforeEventDays: uint(90), afterEventDays: uint(90),
  poolBps: uint(10000), poolCapCents: uint(1000000), acquisitionPoints: uint(10000), activationPoints: uint(10000),
  dormancyDays: positive(730), repeatEventPoints: uint(100000), originatorBps: uint(10000), eventBps: uint(10000), referrerBps: uint(10000),
  preferredMultiplierBps: positive(50000), exclusiveMultiplierBps: positive(50000),
  exchangePoints: positive(1000000), exchangeCreditCents: positive(1000000), creditRequestCents: positive(1000000),
  homepagePoints: positive(1000000), pushPoints: positive(1000000), cashlessPoints: positive(1000000), featuredPoints: positive(1000000), supplierPoints: positive(1000000),
  manualSettlementsEnabled: Joi.boolean().strict().required(),
  levels: Joi.array().length(4).items(Joi.object({
    name: Joi.string().valid("Starter", "Silver", "Gold", "Platinum").required(), tickets: uint(10000000),
    multiplierBps: positive(50000), marketingCreditCents: uint(10000000), cashlessDiscountBps: uint(9000),
  })).required(),
}).custom((rates: GrowthRates, helpers) => {
  if (rates.originatorBps + rates.eventBps + rates.referrerBps !== 10000) return helpers.message({custom: "Reward shares must total 100%"});
  if (rates.preferredMultiplierBps < 10000 || rates.exclusiveMultiplierBps < rates.preferredMultiplierBps) return helpers.message({custom: "Partnership multipliers must increase from at least 1x"});
  const names = ["Starter", "Silver", "Gold", "Platinum"];
  if (rates.levels.some((l, i) => l.name !== names[i] || (i === 0 ? l.tickets !== 0 || l.multiplierBps !== 10000 : l.tickets <= rates.levels[i-1]!.tickets || l.multiplierBps < rates.levels[i-1]!.multiplierBps))) return helpers.message({custom: "Levels must have ordered names, increasing thresholds and multipliers; Starter begins at zero and 1x"});
  return rates;
});
export const growthPolicyInputSchema = Joi.object({
  expectedKey: Joi.string().max(100).required(),
  reason: Joi.string().trim().min(10).max(500).required(),
  pointsPerTicket: uint(10000), holdSeconds: uint(2592000), rates: growthRateSchema.required(),
});
export async function growthPolicyAt(at = new Date()) {
  assertGrowthEnabled();
  const policy = await GrowthPolicy.findOne({startsAt: {$lte: at}}).sort({startsAt: -1, _id: -1}).lean();
  if (!policy || !policy.rates) throw new Error("Reward rate version is missing; run the explicit rate policy migration");
  const {error} = growthRateSchema.validate(policy.rates);
  if (error) throw new Error(`Invalid stored reward policy: ${error.message}`);
  return policy;
}
export async function growthPolicyByKey(key: string) {
  const policy = await GrowthPolicy.findOne({key}).lean();
  if (!policy?.rates) throw new Error(`Missing immutable reward policy ${key}`);
  return policy;
}
export async function publishGrowthPolicy(actorId: string, input: {expectedKey: string; reason: string; pointsPerTicket: number; holdSeconds: number; rates: GrowthRates}) {
  assertGrowthEnabled();
  const validation = growthPolicyInputSchema.validate(input);
  if (validation.error) throw new HttpError(400, validation.error.message);
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      // Every publisher writes this shared programme row; concurrent edits conflict.
      const lock = await GrowthPolicy.findOneAndUpdate({key: CONTRIBUTION_POLICY_KEY}, {$inc: {__v: 1}}, {session, new: true});
      if (!lock) throw new Error("Reward programme is not initialised");
      const active = await GrowthPolicy.findOne().sort({startsAt: -1, _id: -1}).session(session).lean();
      if (active?.key !== input.expectedKey) throw new HttpError(409, "Rates changed while you were editing. Reload and review the latest version.");
      const [created] = await GrowthPolicy.create([{key: `rates-${randomUUID()}`, startsAt: new Date(), pointsPerTicket: input.pointsPerTicket, holdSeconds: input.holdSeconds, rates: input.rates, paused: false, createdBy: actorId, reason: input.reason}], {session});
      result = created!.toObject();
    });
    return result;
  } finally { await session.endSession(); }
}

export async function assertGrowthTransactionActive(session: mongoose.ClientSession) {
  const programme = await GrowthPolicy.findOneAndUpdate({key: CONTRIBUTION_POLICY_KEY, paused: false}, {$inc: {__v: 1}}, {session, new: true});
  if (!programme) throw new HttpError(409, "Growth Wallet is deactivated. New rewards and spending are stopped.");
}
export async function growthEarningActiveAt(at: Date) {
  const control = await GrowthControl.findOne({effectiveAt: {$lte: at}}).sort({effectiveAt: -1, _id: -1}).lean();
  if (!control) throw new Error("Reward activation history is missing");
  return control.active;
}
export async function setGrowthActive(actorId: string, active: boolean, reason: string) {
  await contributionPolicy();
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await GrowthPolicy.updateOne({key: CONTRIBUTION_POLICY_KEY}, {$set: {paused: !active}, $inc: {__v: 1}}, {session});
      await GrowthControl.create([{active, actorId, reason, effectiveAt: new Date()}], {session});
    });
    return {active};
  } finally { await session.endSession(); }
}
