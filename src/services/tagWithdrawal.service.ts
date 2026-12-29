import { withdrawalQuote } from '@utils/purchaseCharge.util';
import { createHash, timingSafeEqual } from 'crypto';
import mongoose from 'mongoose';
import { Event } from '@models/event.model';
import { EventTag } from '@models/eventTag.model';
import { Wallet, withdrawalAllowed, withdrawalBlockedMessage } from '@models/wallet.model';
import { TagWithdrawalRequest, TicketRefundRequest, TagWithdrawalStatus } from '@models/tagWithdrawalRequest.model';
import { completeTagWithdrawal, releaseTagWithdrawal } from './tagWithdrawalSettlement.service';
import { TagWithdrawalPayoutService, isAutomaticMtnWithdrawal } from './tagWithdrawalPayout.service';
import { assertValidBandUid } from '@utils/bandUid.util';
import { HttpError } from '@utils/httpError.util';
import { encryptOperatorPin, decryptOperatorPin } from '@utils/operatorPinEncryption.util';
import { validateTagWithdrawalInput, TagWithdrawalDetails } from '@utils/tagWithdrawalDetails.util';

import { TicketService } from './ticket.service';
import { ShareEarnService } from './shareEarn.service';

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const oid = (value: string) => {
  if (!/^[a-fA-F0-9]{24}$/.test(value)) throw new HttpError(400, 'Invalid request identifier');
  return new mongoose.Types.ObjectId(value);
};
function uid(value: string) {
  try { return assertValidBandUid(value); }
  catch { throw new HttpError(400, 'Enter the printed tag code, using letters A–F and numbers'); }
}

/** Public responses never contain destinations, contact details, ciphertext or staff identities. */
export function publicTagWithdrawal(row: any) {
  return { id: String(row._id), eventName: row.eventName, bandUid: row.bandUid, tickets: row.tickets,
    amount: row.amount, feeAmount: row.feeAmount, payoutAmount: row.payoutAmount, currency: row.currency, method: row.method,
    status: row.manualHandoffAt && row.status === 'pending' ? 'processing' : row.status,
    createdAt: row.createdAt, paidAt: row.paidAt, paymentReference: row.paymentReference,
    rejectionReason: row.automation && row.status === 'rejected'
      ? 'We couldn’t complete this withdrawal. Please contact Carrot support using your tracking link.' : row.rejectionReason,
    automation: row.automation,
    statusMessage: row.status === 'processing' && row.processingError
      ? 'This is taking a little longer. We’re checking your withdrawal. You don’t need to submit it again.'
      : row.manualHandoffAt && row.status !== 'paid' && row.status !== 'rejected'
      ? 'Your withdrawal is being processed. We’ll update this page when it’s complete.'
      : undefined };
}

export function payoutDetails(value: { details: TagWithdrawalDetails; country: string; method: string; clientTxnId: string },
  requestId: mongoose.Types.ObjectId, context: 'tag-withdrawal' | 'ticket-refund') {
  const { details, country, method, clientTxnId } = value;
  const destinationSummary = details.bank ? `${details.bank.bank} ••••${details.bank.accountNumber.slice(-4)}`
    : `${details.provider} ••••${details.mobileNumber!.slice(-4)}`;
  return { country, method, clientTxnId, destinationSummary,
    detailsEncrypted: encryptOperatorPin(JSON.stringify(details), `${context}:${requestId}`) };
}

export class TagWithdrawalService {
  static async lookup(rawCode: string, eventId: string) {
    const bandUid = uid(rawCode);
    const id = oid(eventId);
    const [wallet, event, registered, requested] = await Promise.all([
      Wallet.findOne({ bandUid, eventId: id }).lean(),
      Event.findOne({ _id: id, cashless: true }).select('name endTime currency tagWithdrawalsEnabled withdrawalFee').lean(),
      EventTag.exists({ bandUid, eventId: id, status: 'active' }),
      TagWithdrawalRequest.exists({ bandUid, eventId: id }),
    ]);
    if (!wallet || !event || !registered) throw new HttpError(404, 'No registered wallet was found for that tag code in this event');
    const ended = event.endTime.getTime() < Date.now();
    const reason = requested ? 'A withdrawal has already been requested for this tag. Use your tracking link or contact Carrot support.'
      : wallet.withdrawalBlockedAt ? withdrawalBlockedMessage
      : !event.tagWithdrawalsEnabled ? 'Tag withdrawals are disabled for this event' : !ended ? 'Withdrawals open after this event ends' : wallet.status !== 'active'
      ? 'This tag is unavailable or already has a withdrawal in progress'
      : wallet.balance <= 0 ? 'There is no remaining balance to withdraw'
      : !['SZL', 'ZAR'].includes(wallet.currency) ? 'This wallet currency is not supported; contact Carrot support' : null;
    const quote = wallet.balance > 0 ? withdrawalQuote(wallet.balance, event.withdrawalFee) : { feeAmount: 0, payoutAmount: 0 };
    const feeReason = quote.payoutAmount <= 0 ? 'The balance must exceed the withdrawal fee' : null;
    return { feeAmount: quote.feeAmount, payoutAmount: quote.payoutAmount, walletId: String(wallet._id), eventId, eventName: event.name,
      endTime: event.endTime, currency: wallet.currency, balance: wallet.balance, eligible: reason === null && feeReason === null, reason: reason || feeReason };
  }

  static async request(input: unknown, actor: string) {
    const value = validateTagWithdrawalInput(input);
    const bandUid = uid(value.bandUid);
    const eventId = oid(value.eventId);
    const trackingHash = hash(value.trackingToken);
    const inputHash = hash(JSON.stringify({ bandUid, eventId: String(eventId), amount: value.expectedAmount, expectedPayoutAmount: value.expectedPayoutAmount,
      country: value.country, method: value.method, details: value.details, trackingHash }));
    const replay = async () => {
      const row = await TagWithdrawalRequest.findOne({ eventId, bandUid, clientTxnId: value.clientTxnId }).select('+inputHash');
      if (!row) return null;
      if (row.inputHash !== inputHash) throw new HttpError(409, 'This request reference was already used with different details');
      return publicTagWithdrawal(row);
    };
    const existing = await replay();
    if (existing) return existing;
    if (await TagWithdrawalRequest.exists({ eventId, bandUid }))
      throw new HttpError(409, 'A withdrawal has already been requested for this tag. Use your tracking link or contact Carrot support.');
    const automatic = isAutomaticMtnWithdrawal(value);
    const requestId = new mongoose.Types.ObjectId();
    const destination = payoutDetails(value, requestId, 'tag-withdrawal');
    // init() retains startup failures even after the connection recovers.
    // Recheck the schema's indexes directly before reserving any balance;
    // a failed check stays loud and a later request can try again.
    await TagWithdrawalRequest.createIndexes();
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        if (await TagWithdrawalRequest.exists({ eventId, bandUid }).session(session))
          throw new HttpError(409, 'A withdrawal has already been requested for this tag. Use your tracking link or contact Carrot support.');
        const event = await Event.findOneAndUpdate({ _id: eventId, cashless: true, tagWithdrawalsEnabled: true }, { $inc: { __v: 1 } }, { new: true, session });
        if (!event) {
          if (!await Event.exists({ _id: eventId, cashless: true }).session(session)) throw new HttpError(404, 'Cashless event not found');
          throw new HttpError(409, 'Tag withdrawals are disabled for this event');
        }
        if (event.endTime.getTime() >= Date.now()) throw new HttpError(409, 'Withdrawals open after the event ends');
        const registered = await EventTag.exists({ eventId, bandUid, status: 'active' }).session(session);
        if (!registered) throw new HttpError(404, 'This tag is not registered for that event');
        const wallet = await Wallet.findOneAndUpdate({ eventId, bandUid, status: 'active', ...withdrawalAllowed,
          currency: { $in: ['SZL', 'ZAR'] }, balance: value.expectedAmount }, { $set: { status: 'frozen' } }, { new: true, session });
        if (!wallet) throw new HttpError(409, 'The balance or tag availability changed. Check the code again before requesting');
        const quote = withdrawalQuote(wallet.balance, event.withdrawalFee);
        if (quote.payoutAmount <= 0) throw new HttpError(400, 'The balance must exceed the withdrawal fee');
        if (quote.payoutAmount !== value.expectedPayoutAmount) throw new HttpError(409, 'Withdrawal fee changed. Check your tag again before requesting');
        await TagWithdrawalRequest.create([{ _id: requestId, walletId: wallet._id, eventId, eventName: event.name,
          bandUid, amount: wallet.balance, feeAmount: quote.feeAmount, payoutAmount: quote.payoutAmount, currency: wallet.currency, ...destination,
          trackingHash, inputHash, status: automatic ? 'processing' : 'pending', active: true,
          ...(automatic ? { automation: 'yebopay_mtn', nextCheckAt: new Date(), processingBy: 'yebopay' } : {}),
          history: [{ status: automatic ? 'processing' : 'pending', at: new Date(), by: actor }] }], { session });
      });
    } catch (error: any) {
      if (error.code === 11000 || error instanceof HttpError && error.statusCode === 409) {
        const duplicate = await replay();
        if (duplicate) return duplicate;
      }
      if (error.code === 11000) throw new HttpError(409, 'This tag already has a withdrawal request in progress');
      throw error;
    } finally { await session.endSession(); }
    // The durable row is committed before any external transfer. A crash or a
    // lost HTTP response is recovered by the sweep with the SAME reference.
    if (automatic) await TagWithdrawalPayoutService.process(String(requestId));
    return publicTagWithdrawal(await TagWithdrawalRequest.findById(requestId));
  }

  static async track(id: string, token: string, eventId: string, buyerId?: string) {
    if (!/^[A-Za-z0-9_-]{32,100}$/.test(token)) throw new HttpError(404, 'Withdrawal request not found');
    const model = buyerId ? TicketRefundRequest : TagWithdrawalRequest;
    const row = await model.findOne({ _id: oid(id), eventId: oid(eventId), ...(buyerId ? { buyerId: oid(buyerId) } : {}) }).select('+trackingHash');
    if (!row || !timingSafeEqual(Buffer.from(hash(token)), Buffer.from(row.trackingHash)))
      throw new HttpError(404, 'Withdrawal request not found');
    return publicTagWithdrawal(row);
  }

  static async detail(id: string, vendorId: string | null, model = TagWithdrawalRequest) {
    const row = await model.findById(oid(id)).select('+detailsEncrypted');
    if (!row) throw new HttpError(404, 'Withdrawal request not found');
    if (vendorId !== null && !await Event.exists({ _id: row.eventId, vendorId: oid(vendorId) }))
      throw new HttpError(404, 'Withdrawal request not found');
    const { detailsEncrypted, ...safe } = row.toObject();
    const details: TagWithdrawalDetails = JSON.parse(decryptOperatorPin(detailsEncrypted, `${model === TicketRefundRequest ? 'ticket-refund' : 'tag-withdrawal'}:${row._id}`));
    return { ...safe, details };
  }

  static async transition(id: string, status: TagWithdrawalStatus, actor: string, input: { paymentReference?: string; paymentCompleted?: boolean; rejectionReason?: string }, vendorId: string | null, model = TagWithdrawalRequest) {
    if (!['processing', 'paid', 'rejected'].includes(status)) throw new HttpError(400, 'Invalid withdrawal decision');
    const reference = input.paymentReference?.trim();
    const reason = input.rejectionReason?.trim();
    if (status === 'paid' && (input.paymentCompleted !== true || !reference || reference.length > 120))
      throw new HttpError(400, 'Confirm that payment was sent and enter its payment reference');
    if (status === 'rejected' && (!reason || reason.length > 1000)) throw new HttpError(400, 'Enter a rejection reason');
    const session = await mongoose.startSession();
    try {
      const applied: Awaited<ReturnType<typeof TicketService.recordRefund>>[] = [];
      await session.withTransaction(async () => {
        applied.length = 0;
        const row = await model.findById(oid(id)).session(session);
        if (!row) throw new HttpError(404, 'Withdrawal request not found');
        const event = await Event.findOne({ _id: row.eventId, ...(vendorId !== null ? { vendorId: oid(vendorId) } : {}) }).session(session);
        if (!event) throw new HttpError(404, 'Withdrawal request not found');
        if (!row.canonical) throw new HttpError(409, 'This duplicate request was merged into the original withdrawal. Open the original request.');
        if (row.automation && !row.manualHandoffAt) throw new HttpError(409, 'This withdrawal is managed by YeboPay. Check the transfer status before taking any action.');
        // Replaying the same payment reference is safe; conflicting decisions are not.
        if (row.status === 'paid' && status === 'paid' && row.paymentReference === reference) return;
        if (status === 'processing' && row.status === 'processing' && row.processingBy === actor) return;
        if (status === 'rejected' && row.status === 'rejected' && row.rejectionReason === reason) return;
        if (status === 'processing' ? row.status !== 'pending' : status === 'paid'
          ? row.status !== 'processing' || row.processingBy !== actor
          : !['pending', 'processing'].includes(row.status) || row.status === 'processing' && row.processingBy !== actor)
          throw new HttpError(409, 'This request changed or is assigned to another person; refresh it');
        if (model === TicketRefundRequest && status === 'paid') {
          if (!row.tickets?.length || row.tickets.reduce((sum, t) => sum + t.amount, 0) !== row.payoutAmount)
            throw new HttpError(409, 'Refund total differs from the selected tickets');
          for (const ticket of row.tickets) {
            applied.push(await TicketService.recordRefund(ticket.ticketId, String(event.vendorId), session,
              { eventId: String(row.eventId), amount: ticket.amount, currency: row.currency }));
          }
          row.paymentReference = reference;
          row.paidAt = new Date();
        } else if (model === TicketRefundRequest && status === 'rejected') {
          row.rejectionReason = reason;
        } else if (status === 'paid') {
          await completeTagWithdrawal(row, reference!, actor, false, session);
        } else if (status === 'rejected') {
          await releaseTagWithdrawal(row, reason!, session);
        } else { row.processingBy = actor; }
        row.status = status;
        row.active = status === 'pending' || status === 'processing';
        row.history.push({ status, at: new Date(), by: actor, ...(status === 'rejected' ? { note: reason! } : {}) });
        await row.save({ session });
      });
      for (const { sale, ticket } of applied) await ShareEarnService.reverseReferralForRefund(sale, ticket);
    } finally { await session.endSession(); }
    return model.findById(oid(id));
  }
}
