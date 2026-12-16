import { Types } from 'mongoose';
import { Event } from '@models/event.model';
import { GrowthRedemption, GrowthIssue } from '@models/growthWallet.model';
import { HttpError } from '@utils/httpError.util';
import { EventStatus } from '@interfaces/event.interface';
import { GROWTH_OFFERS, TICKET_POLICY_KEY, assertGrowthEnabled } from './policy.service';
import { withGrowthAccount, postGrowthJournal } from './journal.service';
import { TicketRewardsService } from './ticketRewards.service';

export class GrowthRedemptionService {
  private static assertReplay(existing: { offerId: string; eventId: Types.ObjectId; points: number }, input: { offerId: string; eventId: string; points: number }) {
    if (existing.offerId !== input.offerId || String(existing.eventId) !== input.eventId || existing.points !== input.points) throw new HttpError(409, 'This request key was already used for a different redemption');
  }
  static async reserve(vendorId: string, input: { offerId: string; eventId: string; points: number; requestKey: string }) {
    assertGrowthEnabled();
    // A lost success response must remain recoverable even if a later source
    // encounters an unrelated processing error. Replay never reserves again.
    const replay = await GrowthRedemption.findOne({ vendorId, requestKey: input.requestKey }).lean();
    if (replay) {
      this.assertReplay(replay,input);
      return replay;
    }
    // Refresh source refunds before allowing spending, then require a clean
    // processing queue. A stale/failed source must not masquerade as spendable.
    await TicketRewardsService.reconcile(vendorId);
    if (await GrowthIssue.exists({ vendorId }) || (await TicketRewardsService.candidates(vendorId,1)).length) {
      throw new HttpError(409, 'Ticket rewards are still processing. Resolve the processing errors or sync again before redeeming.');
    }
    return withGrowthAccount(vendorId, async (account,session) => {
      const existing = await GrowthRedemption.findOne({ vendorId, requestKey: input.requestKey }).session(session);
      if (existing) {
        this.assertReplay(existing,input);
        return existing.toObject();
      }
      const offer = GROWTH_OFFERS.find(o => o.id === input.offerId);
      if (!offer) throw new HttpError(404, 'Reward offer not found');
      if (offer.points !== input.points) throw new HttpError(409, 'The reward cost changed; review the current offer before confirming');
      const event = await Event.findOne({ _id: input.eventId, vendorId, status: { $in: [EventStatus.PUBLISHED,EventStatus.ONGOING] } }).session(session);
      if (!event) throw new HttpError(404, 'An eligible event owned by you is required');
      if (account.available < offer.points) throw new HttpError(409, 'Insufficient available points, or a refund shortfall is awaiting review');
      const [request] = await GrowthRedemption.create([{ vendorId, eventId: event._id, eventName: event.name, offerId: offer.id, offerName: offer.name,
        requestKey: input.requestKey, points: offer.points, status: 'reserved' }], { session });
      await postGrowthJournal(account,session, { operationKey: `reserve:${request!._id}`, kind: 'reserve', points: offer.points,
        policyKey: TICKET_POLICY_KEY, redemptionId: request!._id, eventId: event._id, eventName: event.name,
        actorId: new Types.ObjectId(vendorId), note: `Points reserved for ${offer.name}; awaiting staff fulfilment`,
        postings: [{ account: 'available', delta: -offer.points }, { account: 'reserved', delta: offer.points }],
      });
      return request!.toObject();
    });
  }

  static async cancel(vendorId: string, redemptionId: string) {
    return withGrowthAccount(vendorId,async (account,session) => {
      const request = await GrowthRedemption.findOne({ _id: redemptionId, vendorId }).session(session);
      if (!request) throw new HttpError(404, 'Redemption request not found');
      if (request.status === 'cancelled') return request.toObject();
      if (request.status !== 'reserved') throw new HttpError(409, 'A fulfilled reward cannot be cancelled');
      await postGrowthJournal(account,session, { operationKey: `release:${request._id}`, kind: 'release', points: request.points,
        policyKey: TICKET_POLICY_KEY, redemptionId: request._id, eventId: request.eventId, eventName: request.eventName,
        actorId: new Types.ObjectId(vendorId), note: 'Redemption cancelled; reserved points returned to the reward account',
        postings: [{ account: 'reserved', delta: -request.points }, { account: 'available', delta: request.points }],
      });
      request.status = 'cancelled'; request.completedAt = new Date(); await request.save({ session });
      return request.toObject();
    });
  }

  static async fulfil(vendorId: string, redemptionId: string, actorId: string, reference: string) {
    await TicketRewardsService.reconcile(vendorId);
    if (await GrowthIssue.exists({ vendorId }) || (await TicketRewardsService.candidates(vendorId,1)).length) throw new HttpError(409, 'Resolve pending source processing before fulfilment');
    return withGrowthAccount(vendorId,async (account,session) => {
      const request = await GrowthRedemption.findOne({ _id: redemptionId, vendorId }).session(session);
      if (!request) throw new HttpError(404, 'Redemption request not found');
      if (request.status === 'fulfilled') {
        if (request.completionReference !== reference) throw new HttpError(409, 'This request has already been fulfilled with a different reference');
        return request.toObject();
      }
      if (request.status !== 'reserved' || account.available < 0) throw new HttpError(409, 'Cancelled requests or accounts with a refund shortfall cannot be fulfilled');
      await postGrowthJournal(account,session, { operationKey: `fulfil:${request._id}`, kind: 'fulfil', points: request.points,
        policyKey: TICKET_POLICY_KEY, redemptionId: request._id, eventId: request.eventId, eventName: request.eventName,
        actorId: new Types.ObjectId(actorId), note: `Dev staff confirmed fulfilment: ${reference}`,
        postings: [{ account: 'reserved', delta: -request.points }, { account: 'redeemed', delta: request.points }],
      });
      request.status = 'fulfilled'; request.completedAt = new Date(); request.completedBy = new Types.ObjectId(actorId); request.completionReference = reference;
      await request.save({ session }); return request.toObject();
    });
  }
}
