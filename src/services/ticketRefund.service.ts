import mongoose, { ClientSession } from 'mongoose';
import { Event } from '@models/event.model';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { TicketRefundRequest } from '@models/tagWithdrawalRequest.model';
import { IBuyer } from '@models/buyer.model';
import { purchaserScope } from '@utils/ticketHolder.util';
import { HttpError } from '@utils/httpError.util';
import { toCents } from '@utils/serviceFee.util';
import { validateTagWithdrawalInput } from '@utils/tagWithdrawalDetails.util';
import { hash, oid, payoutDetails, publicTagWithdrawal } from './tagWithdrawal.service';
import { TicketService } from './ticket.service';

async function quote(eventId: string, buyer: IBuyer, session: ClientSession | null) {
  const event = await Event.findOne({ _id: oid(eventId), status: 'cancelled' }).session(session);
  if (!event) throw new HttpError(409, 'Refunds open when the event is cancelled');
  const active = await TicketRefundRequest.distinct('tickets.ticketId', {
    eventId: event._id, active: true, buyerId: buyer._id,
  }).session(session);
  const found = await Ticket.find({
    eventId: event._id, vendorId: event.vendorId, ...purchaserScope(buyer),
    ticketId: { $nin: active }, status: 'sold', price: { $gt: 0 }, checkedInAt: null,
  }).sort({ ticketId: 1 }).session(session);
  const missing = new HttpError(404, 'No matching tickets. Sign in with the account used to purchase them.');
  if (!found.length) throw new HttpError(409, 'No unused paid tickets are available for a refund. Check My Tickets for updates.');
  const currency = found[0]!.currency;
  if (!currency || found.some(t => t.currency !== currency))
    throw new HttpError(409, 'These tickets have different or missing currencies. Contact Carrot support for help.');
  const sales = await TicketSale.find({ _id: { $in: found.map(t => t.saleId) } }).session(session);
  const byId = new Map(sales.map(sale => [String(sale._id), sale]));
  const tickets = found.map(ticket => {
    const sale = byId.get(String(ticket.saleId));
    if (!sale || (sale.buyerId && String(sale.buyerId) !== String(buyer._id))) throw missing;
    TicketService.assertRefundableSale(ticket, sale);
    return { ticketId: ticket.ticketId, ticketType: ticket.ticketType, amount: toCents(ticket.price) };
  });
  const amount = tickets.reduce((sum, t) => sum + t.amount, 0);
  return { tickets, eventId: String(event._id), eventName: event.name,
    amount, feeAmount: 0, payoutAmount: amount, currency };
}

export class TicketRefundService {
  static async lookup(eventId: string, buyer: IBuyer) {
    const data = await quote(eventId, buyer, null);
    return { ...data, balance: data.amount, eligible: true, reason: null,
      contact: { fullName: buyer.name, contactPhone: buyer.phone, email: buyer.email } };
  }

  static async request(input: unknown, buyer: IBuyer) {
    const value = validateTagWithdrawalInput(input, 'ticketIds');
    const clientTxnId = value.clientTxnId;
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
    const destination = payoutDetails(value, id, 'ticket-refund');
    await TicketRefundRequest.createIndexes();
    const session = await mongoose.startSession();
    try {
      let receipt!: ReturnType<typeof publicTagWithdrawal>;
      await session.withTransaction(async () => {
        // The client confirms a snapshot, never chooses a subset. Recalculate
        // the entire eligible event balance at the point of reservation.
        const data = await quote(value.eventId, buyer, session);
        const expected = new Set<string>(value.ticketIds);
        if (data.tickets.length !== expected.size || data.tickets.some(t => !expected.has(t.ticketId)))
          throw new HttpError(409, 'Your refundable tickets changed. Refresh to review the new total.');
        if (data.amount !== value.expectedAmount || data.payoutAmount !== value.expectedPayoutAmount)
          throw new HttpError(409, 'The refund amount changed. Refresh to review the new total.');
        // Serialize with any competing ticket update and the payment transaction.
        const reserved = await Ticket.updateMany({ ticketId: { $in: value.ticketIds }, status: 'sold' }, { $inc: { __v: 1 } }, { session });
        if (reserved.matchedCount !== data.tickets.length) throw new HttpError(409, 'This ticket is no longer available for refund');
        const [row] = await TicketRefundRequest.create([{
          _id: id, ...data, ...destination, buyerId: buyer._id, trackingHash, inputHash,
          history: [{ status: 'pending', at: new Date(), by: String(buyer._id) }],
        }], { session });
        receipt = publicTagWithdrawal(row);
      });
      return receipt;
    } catch (error: any) {
      if (error.code !== 11000 && !(error instanceof HttpError && error.statusCode === 409)) throw error;
      const duplicate = await replay();
      if (duplicate) return duplicate;
      if (error.code !== 11000) throw error;
      throw new HttpError(409, 'A refund has already been requested for this ticket');
    } finally { await session.endSession(); }
  }
}
