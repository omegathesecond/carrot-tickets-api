import mongoose from 'mongoose';
import { Wallet, withdrawalAllowed } from '@models/wallet.model';
import { Event } from '@models/event.model';
import { WalletService } from '@services/wallet.service';
import { FloatTag } from '@interfaces/ledger.interface';
import { verifyReservedRefund } from './ticketRefundSettlement.service';
import { HttpError } from '@utils/httpError.util';

/** Only called after a definite decline, or before the first send began. */
export async function handoffToManual(row: any, reason: string, session: mongoose.ClientSession, refund: boolean) {
  if (refund) {
    await verifyReservedRefund(row, session);
  } else {
    if (!await Event.exists({ _id: row.eventId, cashless: true, endTime: { $lt: new Date() } }).session(session))
      throw new HttpError(409, 'Event changed; reconcile before handing over payment');
    if (!await Wallet.exists({ ...withdrawalAllowed, _id: row.walletId, eventId: row.eventId, status: 'frozen', balance: row.amount, currency: row.currency }).session(session))
      throw new HttpError(409, 'Reserved balance changed; reconcile before handing over payment');
  }
  row.status = 'pending';
  if (!refund) row.active = true;
  row.manualHandoffAt = new Date();
  row.manualHandoffReason = reason;
  row.processingBy = undefined;
  row.processingError = undefined;
  row.rejectionReason = undefined;
  row.nextCheckAt = undefined;
  row.leaseUntil = undefined;
  row.leaseToken = undefined;
  row.history.push({ status: 'pending', at: row.manualHandoffAt, by: 'yebopay', note: 'Automatic payout did not complete. Awaiting manual payment; the balance remains reserved.' });
}

/** The manual and automatic paths close the same reserved wallet and ledger. */
export async function completeTagWithdrawal(row: any, reference: string, actor: string, automated: boolean, session: mongoose.ClientSession) {
  const wallet = await Wallet.findOne({ _id: row.walletId, eventId: row.eventId, status: 'frozen', balance: row.amount, currency: row.currency }).session(session);
  const event = await Event.findById(row.eventId).session(session);
  if (!wallet || !event || event.endTime.getTime() >= Date.now())
    throw new HttpError(409, 'Reserved balance or event settings changed; reconcile before confirming payment');
  await WalletService.recordWithdrawal({ walletId: String(row.walletId), eventId: String(row.eventId), amount: row.amount,
    feeAmount: row.feeAmount, recordedBy: actor, recordedByType: automated ? 'Platform' : 'Vendor', method: row.method,
    floatTag: FloatTag.OFFICE, clientTxnId: `tag-request:${row._id}`, requiredStatus: 'frozen', closeWallet: true, session });
  row.paidAt = new Date();
  row.paymentReference = reference;
}

export async function releaseTagWithdrawal(row: any, reason: string, session: mongoose.ClientSession) {
  const released = await Wallet.updateOne({ _id: row.walletId, eventId: row.eventId, status: 'frozen', balance: row.amount },
    { $set: { status: 'active' } }, { session });
  if (released.modifiedCount !== 1) throw new HttpError(409, 'Reserved balance changed; reconcile before releasing it');
  row.rejectionReason = reason;
}
