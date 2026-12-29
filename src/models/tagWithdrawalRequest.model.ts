import { Schema, model } from 'mongoose';

export const TAG_WITHDRAWAL_STATUSES = ['pending', 'processing', 'paid', 'rejected'] as const;
export type TagWithdrawalStatus = typeof TAG_WITHDRAWAL_STATUSES[number];

// Separate collections keep ticket claims outside the wallet indexes, ledger
// and automated tag disbursement worker. Both use the same review contract.
function payoutSchema(refund: boolean) {
  const schema = new Schema({
    tickets: { type: [new Schema({
      ticketId: { type: String, required: true },
      ticketType: { type: String, required: true },
      amount: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    }, { _id: false })], required: refund, default: undefined },
    buyerId: { type: Schema.Types.ObjectId, required: refund, ref: 'Buyer', select: false },
    walletId: { type: Schema.Types.ObjectId, required: !refund, ref: 'Wallet' },
    eventId: { type: Schema.Types.ObjectId, required: true, ref: 'Event' },
    eventName: { type: String, required: true },
    bandUid: { type: String, required: !refund },
    feeAmount: { type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger },
    payoutAmount: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    amount: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
    currency: { type: String, required: true, enum: ['SZL', 'ZAR'] },
    country: { type: String, required: true, enum: ['SZ', 'ZA'] },
    method: { type: String, required: true, enum: ['mobile_money', 'bank_transfer'] },
    // Payout/contact details are encrypted with the existing authenticated key lifecycle.
    detailsEncrypted: { type: String, required: true, select: false },
    destinationSummary: { type: String, required: true },
    clientTxnId: { type: String, required: true },
    trackingHash: { type: String, required: true, select: false },
    inputHash: { type: String, required: true, select: false },
    status: { type: String, enum: TAG_WITHDRAWAL_STATUSES, default: 'pending', required: true },
    active: { type: Boolean, required: true, default: true },
    processingBy: String,
    automation: { type: String, enum: ['yebopay_mtn'] },
    manualHandoffAt: Date,
    manualHandoffReason: String,
    canonical: { type: Boolean, required: true, default: true },
    duplicateOf: { type: Schema.Types.ObjectId, ref: 'TagWithdrawalRequest' },
    disbursementId: String,
    providerStatus: String,
    processingError: String,
    nextCheckAt: Date,
    leaseToken: { type: String, select: false },
    leaseUntil: Date,
    attempts: { type: Number, default: 0 },
    paymentReference: String,
    paidAt: Date,
    rejectionReason: String,
    history: [{ status: { type: String, enum: TAG_WITHDRAWAL_STATUSES, required: true }, at: { type: Date, required: true }, by: { type: String, required: true }, note: String }],
  }, { timestamps: true });
  schema.index({ status: 1, createdAt: -1 });
  schema.index({ eventId: 1, createdAt: -1 });
  schema.index({ automation: 1, active: 1, nextCheckAt: 1 });
  schema.index({ disbursementId: 1 }, { unique: true, partialFilterExpression: { disbursementId: { $type: 'string' } } });
  return schema;
}

const refundSchema = payoutSchema(true);
// A multikey unique index reserves every ticket in a grouped request.
refundSchema.index({ 'tickets.ticketId': 1 }, { unique: true, partialFilterExpression: { active: true } });
refundSchema.index({ buyerId: 1, clientTxnId: 1 }, { unique: true });
export const TicketRefundRequest = model('TicketRefundRequest', refundSchema);

const schema = payoutSchema(false);
schema.index({ walletId: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ walletId: 1 }, { name: 'one_tag_withdrawal_per_wallet', unique: true, partialFilterExpression: { canonical: true } });
schema.index({ walletId: 1, clientTxnId: 1 }, { unique: true });
export const TagWithdrawalRequest = model('TagWithdrawalRequest', schema);
