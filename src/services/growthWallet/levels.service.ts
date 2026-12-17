import { growthPolicyAt } from "./policy.service";
import { GrowthPolicyRecord } from "@interfaces/growthWallet.interface";
import { Types, ClientSession } from "mongoose";
import { GrowthAward } from "@models/growthWallet.model";
import { GrowthPartnership } from "@models/growthContribution.model";
export async function growthLevel(vendorId: string, session?: ClientSession, policy?: GrowthPolicyRecord) {
  const rates = (policy ?? await growthPolicyAt()).rates;
  const levels = rates.levels;
  const aggregate = GrowthAward.aggregate<{ tickets: number }>([
    { $match: { vendorId: new Types.ObjectId(vendorId) } },
    { $group: { _id: null, tickets: { $sum: "$currentTicketCount" } } },
  ]);
  if (session) aggregate.session(session);
  const tickets = (await aggregate)[0]?.tickets ?? 0;
  const current = [...levels]
    .reverse()
    .find((l) => tickets >= l.tickets)!;
  const next = levels.find((l) => l.tickets > tickets);
  const partnershipQuery = GrowthPartnership.find({
    vendorId,
    status: "approved",
  }).lean();
  if (session) partnershipQuery.session(session);
  const partnerships = await partnershipQuery;
  const partnershipBps = partnerships.some((p) => p.kind === "exclusive")
    ? rates.exclusiveMultiplierBps
    : partnerships.some((p) => p.kind === "preferred")
      ? rates.preferredMultiplierBps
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
    tiers: levels,
    partnerships,
  };
}
