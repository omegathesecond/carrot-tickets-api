import mongoose from 'mongoose';
import { Ticket } from '@models/ticket.model';
import { TicketRefundRequest } from '@models/tagWithdrawalRequest.model';
import { IBuyer } from '@models/buyer.model';
import { HttpError } from '@utils/httpError.util';
import { validateTagWithdrawalInput } from '@utils/tagWithdrawalDetails.util';
import { hash, payoutDetails, publicTagWithdrawal } from './tagWithdrawal.service';
import { quoteTicketRefund } from './ticketRefundSettlement.service';
import { initialPayoutState, TagWithdrawalPayoutService } from './tagWithdrawalPayout.service';

export class TicketRefundService {
  static async lookup(eventId: string, buyer: IBuyer) {
    const data = await quoteTicketRefund(eventId, buyer, null);
    return { ...data, balance: data.amount, eligible: true, reason: null,
      contact: { fullName: buyer.name, contactPhone: buyer.phone, email: buyer.email } };
  }

  static async request(input: unknown, buyer: IBuyer) {
    const value = validateTagWithdrawalInput(input, 'ticketIds');
    // Wallet requests already enforce uniqueness on (walletId, clientTxnId).
    // Namespace the key by buyer for wallet-less payouts.
    const clientTxnId = hash(String(buyer._id) + ':' + value.clientTxnId);
    const trackingHash = hash(value.trackingToken);
    const inputHash = hash(JSON.stringify({ ...value, buyerId: String(buyer._id) }));
    const replay = async () => {
      const row = await TicketRefundRequest.findOne({ buyerId: buyer._id, clientTxnId }).select('+inputHash');
      if (!row) return null;
      if (row.inputHash !== inputHash) throw new HttpError(409, 'Request reference already used with different details');
      return publicTagWithdrawal(row);
    };
    const existing = await replay();
    if (existing) return existing;
    const id = new mongoose.Types.ObjectId();
    const state = initialPayoutState(value, String(buyer._id));
    const destination = payoutDetails({ ...value, clientTxnId }, id, 'ticket-refund');
    await TicketRefundRequest.createIndexes();
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        // The client confirms a snapshot, never chooses a subset. Recalculate
        // the entire eligible event balance at the point of reservation.
        const data = await quoteTicketRefund(value.eventId, buyer, session);
        const expected = new Set<string>(value.ticketIds);
        if (data.tickets.length !== expected.size || data.tickets.some(t => !expected.has(t.ticketId)))
          throw new HttpError(409, 'Your refundable tickets changed. Refresh to review the new total.');
        if (data.amount !== value.expectedAmount || data.payoutAmount !== value.expectedPayoutAmount)
          throw new HttpError(409, 'The refund amount changed. Refresh to review the new total.');
        // Serialize with any competing ticket update and the payment transaction.
        const reserved = await Ticket.updateMany({ ticketId: { $in: value.ticketIds }, status: 'sold' }, { $inc: { __v: 1 } }, { session });
        if (reserved.matchedCount !== data.tickets.length) throw new HttpError(409, 'This ticket is no longer available for refund');
        await TicketRefundRequest.create([{
          _id: id, ...data, ...destination, buyerId: buyer._id, trackingHash, inputHash,
          ...state,
        }], { session });
      });
    } catch (error: any) {
      if (error.code !== 11000 && !(error instanceof HttpError && error.statusCode === 409)) throw error;
      const duplicate = await replay();
      if (duplicate) return duplicate;
      if (error.code !== 11000) throw error;
      throw new HttpError(409, 'A refund has already been requested for this ticket');
    } finally { await session.endSession(); }

    // Commit the ticket reservation before any external call. The shared
    // worker can recover this request after a crash using the same key.
    if (state.automation) await TagWithdrawalPayoutService.process(String(id), TicketRefundRequest);
    return publicTagWithdrawal(await TicketRefundRequest.findById(id));
  }
}
