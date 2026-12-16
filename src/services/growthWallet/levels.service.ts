import { Types, ClientSession } from "mongoose";
import { GrowthAward } from "@models/growthWallet.model";
import { GrowthPartnership } from "@models/growthContribution.model";
export const GROWTH_LEVELS = [
  {
    name: "Starter",
    tickets: 0,
    multiplierBps: 10000,
    marketingCreditCents: 0,
    cashlessDiscountBps: 0,
  },
  {
    name: "Silver",
    tickets: 1000,
    multiplierBps: 12500,
    marketingCreditCents: 100000,
    cashlessDiscountBps: 1000,
  },
  {
    name: "Gold",
    tickets: 5000,
    multiplierBps: 15000,
    marketingCreditCents: 350000,
    cashlessDiscountBps: 2500,
  },
  {
    name: "Platinum",
    tickets: 10000,
    multiplierBps: 20000,
    marketingCreditCents: 750000,
    cashlessDiscountBps: 5000,
  },
] as const;
export async function growthLevel(vendorId: string, session?: ClientSession) {
  const aggregate = GrowthAward.aggregate<{ tickets: number }>([
    { $match: { vendorId: new Types.ObjectId(vendorId) } },
    { $group: { _id: null, tickets: { $sum: "$currentTicketCount" } } },
  ]);
  if (session) aggregate.session(session);
  const tickets = (await aggregate)[0]?.tickets ?? 0;
  const current = [...GROWTH_LEVELS]
    .reverse()
    .find((l) => tickets >= l.tickets)!;
  const next = GROWTH_LEVELS.find((l) => l.tickets > tickets);
  const partnershipQuery = GrowthPartnership.find({
    vendorId,
    status: "approved",
  }).lean();
  if (session) partnershipQuery.session(session);
  const partnerships = await partnershipQuery;
  const partnershipBps = partnerships.some((p) => p.kind === "exclusive")
    ? 20000
    : partnerships.some((p) => p.kind === "preferred")
      ? 17500
      : 10000;
  return {
    tickets,
    current: current.name,
    multiplierBps: Math.max(current.multiplierBps, partnershipBps),
    earnedMultiplierBps: current.multiplierBps,
    next: next?.name ?? null,
    nextTickets: next?.tickets ?? null,
    progress: next ? Math.min(100, (tickets / next.tickets) * 100) : 100,
    benefits: current,
    tiers: GROWTH_LEVELS,
    partnerships,
  };
}
