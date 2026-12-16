import mongoose from 'mongoose';
import { GrowthAccount, GrowthAward, GrowthIssue, GrowthJournal, GrowthPolicy, GrowthRedemption } from '@models/growthWallet.model';
import { TicketSale } from '@models/ticketSale.model';
import { HttpError } from '@utils/httpError.util';

export const TICKET_POLICY_KEY = 'dev-paid-tickets-v1';
export function growthRewardsEnabled(): boolean {
  return process.env['GROWTH_REWARDS_ENABLED'] === 'true' && ['development','test'].includes(process.env['NODE_ENV'] || '');
}
export function assertGrowthEnabled(): void {
  if (!growthRewardsEnabled()) throw new HttpError(404, 'Growth Wallet is not enabled in this environment');
  if (!/(dev|test)/i.test(mongoose.connection.name || '')) throw new Error('Growth Wallet requires a verified dev/test database');
}
export async function initializeGrowthRewards(): Promise<void> {
  if (!growthRewardsEnabled()) return;
  assertGrowthEnabled();
  for (const model of [GrowthAccount, GrowthAward, GrowthIssue, GrowthJournal, GrowthPolicy, GrowthRedemption]) {
    await model.createCollection();
    await model.createIndexes();
  }
  await TicketSale.collection.createIndex({ paymentStatus: 1, createdAt: 1, vendorId: 1 }, { name: 'growth_reward_sources' });
  await GrowthPolicy.updateOne({ key: TICKET_POLICY_KEY }, { $setOnInsert: {
    key: TICKET_POLICY_KEY, startsAt: new Date(), pointsPerTicket: 10, holdSeconds: 60,
  } }, { upsert: true });
}
export async function ticketPolicy() {
  assertGrowthEnabled();
  const policy = await GrowthPolicy.findOne({ key: TICKET_POLICY_KEY }).lean();
  if (!policy) throw new Error('Growth reward policy is missing; initialise the dev programme');
  if (!Number.isSafeInteger(policy.pointsPerTicket) || policy.pointsPerTicket <= 0 || !Number.isSafeInteger(policy.holdSeconds) || policy.holdSeconds < 0) throw new Error('Growth ticket policy contains invalid point or clearing rules');
  return policy;
}
export const GROWTH_OFFERS = [
  { id: 'homepage', name: 'Homepage feature request', category: 'Promotion', points: 1000, description: 'Request a homepage placement for your event. Dev staff review and test fulfilment are required.' },
  { id: 'push', name: 'Event notification request', category: 'Promotion', points: 2500, description: 'Request an opted-in event campaign. No notification is sent by reserving points.' },
  { id: 'cashless', name: 'Cashless support request', category: 'Cashless', points: 500, description: 'Request cashless event support. This pilot does not issue a currency credit.' },
  { id: 'featured', name: 'Featured event request', category: 'Featured', points: 750, description: 'Request a featured event placement. Fulfilment is reviewed separately.' },
  { id: 'supplier', name: 'Supplier support request', category: 'Suppliers', points: 1000, description: 'Request event supplier support. No supplier booking or payment is made automatically.' },
] as const;
