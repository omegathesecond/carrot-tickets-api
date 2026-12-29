import { ClientSession } from 'mongoose';
import { Buyer, IBuyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { EventPayout } from '@models/eventPayout.model';
import { Ticket } from '@models/ticket.model';
import { TicketSale } from '@models/ticketSale.model';
import { TicketRefundRequest } from '@models/tagWithdrawalRequest.model';
import { purchaserScope } from '@utils/ticketHolder.util';
import { HttpError } from '@utils/httpError.util';
import { toCents } from '@utils/serviceFee.util';
import { TicketService } from './ticket.service';
import { ShareEarnService } from './shareEarn.service';

type RefundRow = InstanceType<typeof TicketRefundRequest>;
export type RefundAccounting = Awaited<ReturnType<typeof TicketService.recordRefund>>[];

export async function quoteTicketRefund(eventId: string, buyer: IBuyer, session: ClientSession | null,
  reservation?: RefundRow, checkFunding = false) {
  const event = await Event.findOne({ _id: eventId, status: 'cancelled' }).session(session);
  if (!event) throw new HttpError(409, 'Refunds open when the event is cancelled');
  const active = reservation ? [] : await TicketRefundRequest.distinct('tickets.ticketId', {
    eventId: event._id, refundActive: true, buyerId: buyer._id,
  }).session(session);
  const found = await Ticket.find({
    eventId: event._id, vendorId: event.vendorId, ...purchaserScope(buyer),
    ticketId: reservation ? { $in: reservation.tickets.map(t => t.ticketId) } : { $nin: active }, status: 'sold', price: { $gt: 0 }, checkedInAt: null,
  }).sort({ ticketId: 1 }).session(session);
  const missing = new HttpError(404, 'No matching tickets. Sign in with the account used to purchase them.');
  if (!found.length) throw new HttpError(409, 'No unused paid tickets are available for a refund. Check My Tickets for updates.');
  const currency = found[0]!.currency;
  if (!currency || found.some(t => t.currency !== currency))
    throw new HttpError(409, 'These tickets have different or missing currencies. Contact Carrot support for help.');
  const sales = await TicketSale.find({ _id: { $in: found.map(t => t.saleId) } }).session(session);
  const byId = new Map(sales.map(sale => [String(sale._id), sale]));
  if (checkFunding && await EventPayout.exists({ eventId, status: 'paid' }).session(session))
    throw new HttpError(409, 'Organizer already paid. Reconcile the event funds before refunding.');
  const remaining = new Map(sales.map(sale => [String(sale._id), {
    cents: toCents(sale.totalAmount) - toCents(sale.refundedAmount ?? 0),
    count: sale.quantity - (sale.refundedQuantity ?? 0),
  }]));
  const tickets = found.map(ticket => {
    const sale = byId.get(String(ticket.saleId));
    if (!sale || (sale.buyerId && String(sale.buyerId) !== String(buyer._id))) throw missing;
    TicketService.assertRefundableSale(ticket, sale);
    const available = remaining.get(String(sale._id))!;
    available.cents -= toCents(ticket.price);
    if (--available.count < 0 || available.cents < 0)
      throw new HttpError(409, 'The grouped refund exceeds the remaining sale balance.');
    if (checkFunding && sale.fundsCustody !== 'carrot' &&
        !(sale.fundsCustody === 'reseller' && sale.resellerRemitted === true))
      throw new HttpError(409, 'Carrot has not received these sale funds. Reconcile before paying the refund.');
    return { ticketId: ticket.ticketId, ticketType: ticket.ticketType, amount: toCents(ticket.price) };
  });
  const amount = tickets.reduce((sum, t) => sum + t.amount, 0);
  return { tickets, eventId: String(event._id), eventName: event.name,
    amount, feeAmount: 0, payoutAmount: amount, currency };
}

// Recovery always looks up an accepted transfer first. New sends must
// revalidate the exact reserved group, even when new tickets arrived later.
export async function verifyReservedRefund(row: RefundRow, session: ClientSession | null, checkFunding = false) {
  if (!row.buyerId || !row.tickets?.length || row.feeAmount !== 0)
    throw new HttpError(409, 'Missing or invalid ticket reservation');
  const buyer = await Buyer.findById(row.buyerId).session(session);
  if (!buyer) throw new HttpError(409, 'Refund purchaser is unavailable');
  const data = await quoteTicketRefund(String(row.eventId), buyer, session, row, checkFunding);
  const prices = new Map(data.tickets.map(t => [t.ticketId, t.amount]));
  if (row.currency !== data.currency || row.amount !== data.amount || row.payoutAmount !== data.amount ||
      row.tickets.length !== prices.size || row.tickets.some(t => prices.get(t.ticketId) !== t.amount))
    throw new HttpError(409, 'Reserved tickets changed. Reconcile before paying the refund.');
}

export async function completeTicketRefund(row: RefundRow, reference: string, session: ClientSession, applied: RefundAccounting) {
  const event = await Event.findOne({ _id: row.eventId, status: 'cancelled' }).session(session);
  if (!event || !row.tickets?.length || row.tickets.reduce((sum, t) => sum + t.amount, 0) !== row.payoutAmount)
    throw new HttpError(409, 'Refund total or event status changed. Reconcile before confirming payment.');
  for (const ticket of row.tickets) {
    applied.push(await TicketService.recordRefund(ticket.ticketId, String(event.vendorId), session,
      { eventId: String(row.eventId), amount: ticket.amount, currency: row.currency }));
  }
  row.paymentReference = reference;
  row.paidAt = new Date();
}

export async function reversePaidReferrals(applied: RefundAccounting) {
  for (const { sale, ticket } of applied) await ShareEarnService.reverseReferralForRefund(sale, ticket);
}
