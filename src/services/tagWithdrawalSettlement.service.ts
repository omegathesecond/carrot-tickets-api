import mongoose from 'mongoose';
import { Wallet } from '@models/wallet.model';
import { Event } from '@models/event.model';
import { WalletService } from '@services/wallet.service';
import { FloatTag } from '@interfaces/ledger.interface';
import { HttpError } from '@utils/httpError.util';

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
