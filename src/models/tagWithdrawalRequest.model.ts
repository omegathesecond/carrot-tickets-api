import { Schema, model, Query } from 'mongoose';

export const TAG_WITHDRAWAL_STATUSES = ['pending', 'processing', 'paid', 'rejected'] as const;
export type TagWithdrawalStatus = typeof TAG_WITHDRAWAL_STATUSES[number];

// Both models use the established payout collection. Wallet-only active and
// canonical flags participate in unique wallet indexes and must never be set
// on refunds. Scope even ID-only operations before loading private details.
export const walletScope = { walletId: { $type: 'objectId' }, buyerId: { $exists: false } } as const;
const refundScope = { buyerId: { $type: 'objectId' }, walletId: { $exists: false } } as const;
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
    active: { type: Boolean, required: !refund, default: refund ? undefined : true },
    refundActive: { type: Boolean, required: refund, default: refund ? true : undefined },
    processingBy: String,
    automation: { type: String, enum: ['yebopay_mtn'] },
    manualHandoffAt: Date,
    manualHandoffReason: String,
    canonical: { type: Boolean, required: !refund, default: refund ? undefined : true },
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
  const scope = refund ? refundScope : walletScope;
  schema.pre(/^(find|count|update|delete|replace)/, function (this: Query<unknown, unknown>) {
    this.and([scope]);
  });
  schema.pre('aggregate', function () {
    this.pipeline().unshift({ $match: scope });
  });
  schema.pre('validate', function () {
    if (refund) {
      if (this.walletId != null || this.bandUid != null || this.active != null || this.canonical != null)
        throw new Error('A ticket refund cannot reserve a tag wallet');
      this.refundActive = this.status === 'pending' || this.status === 'processing';
    } else if (this.buyerId != null || this.tickets != null || this.refundActive != null) {
      throw new Error('A tag withdrawal cannot reserve tickets');
    }
  });
  schema.index({ status: 1, createdAt: -1 });
  schema.index({ eventId: 1, createdAt: -1 });
  schema.index({ automation: 1, active: 1, nextCheckAt: 1 });
  schema.index({ disbursementId: 1 }, { unique: true, partialFilterExpression: { disbursementId: { $type: 'string' } } });
  return schema;
}

const schema = payoutSchema(false);
schema.index({ walletId: 1 }, { unique: true, partialFilterExpression: { active: true } });
schema.index({ walletId: 1 }, { name: 'one_tag_withdrawal_per_wallet', unique: true, partialFilterExpression: { canonical: true } });
schema.index({ walletId: 1, clientTxnId: 1 }, { unique: true });
export const TagWithdrawalRequest = model('TagWithdrawalRequest', schema);

const refundSchema = payoutSchema(true);
refundSchema.index({ 'tickets.ticketId': 1 }, { unique: true, partialFilterExpression: { refundActive: true } });
refundSchema.index({ buyerId: 1, clientTxnId: 1 }, { unique: true, partialFilterExpression: { buyerId: { $type: 'objectId' } } });
refundSchema.index({ automation: 1, refundActive: 1, nextCheckAt: 1 });
export const TicketRefundRequest = model('TicketRefundRequest', refundSchema, TagWithdrawalRequest.collection.name);

export function reviewScope(model: typeof TagWithdrawalRequest) {
  return model === TicketRefundRequest ? {} : { canonical: true };
}

export function activePayout(model: typeof TagWithdrawalRequest) {
  return model === TicketRefundRequest ? { refundActive: true } : { canonical: true, active: true };
}
