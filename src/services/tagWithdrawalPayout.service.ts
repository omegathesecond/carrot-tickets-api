import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { TagWithdrawalRequest, TicketRefundRequest } from '@models/tagWithdrawalRequest.model';
import { Event } from '@models/event.model';
import { Wallet, withdrawalAllowed } from '@models/wallet.model';
import { YeboPayClient, WITHDRAWAL_CHANNEL, YeboPayDisbursement, PayoutPurpose } from '@services/payments/yebopay.client';
import { decryptOperatorPin } from '@utils/operatorPinEncryption.util';
import { centsToMajorUnits } from '@utils/menuServiceFee.util';
import { toCents } from '@utils/serviceFee.util';
import { verifyReservedRefund, completeTicketRefund, reversePaidReferrals, RefundAccounting } from './ticketRefundSettlement.service';
import { completeTagWithdrawal, handoffToManual } from './tagWithdrawalSettlement.service';

const ACTOR = 'yebopay';
const CHECK_MS = 60_000;
const LEASE_MS = 120_000;
export const withdrawalReference = (id: string, purpose: PayoutPurpose = 'after_event_withdrawal') =>
  purpose === 'cancelled_event_refund' ? `carrot-ticket-refund:${id}` : `carrot-tag-withdrawal:${id}`;
export function isAutomaticMtnWithdrawal(value: { country: string; method: string; details: { provider?: string } }): boolean {
  return value.country === 'SZ' && value.method === 'mobile_money' && value.details.provider === 'MTN MoMo';
}

export function initialPayoutState(value: Parameters<typeof isAutomaticMtnWithdrawal>[0], actor: string) {
  const automatic = isAutomaticMtnWithdrawal(value);
  const status = automatic ? 'processing' : 'pending';
  const at = new Date();
  return { status, active: true, history: [{ status, at, by: actor }],
    ...(automatic ? { automation: 'yebopay_mtn', nextCheckAt: at, processingBy: ACTOR } : {}) };
}

/** Reject mismatched or sandbox results before touching the reserved ledger. */
export function assertWithdrawalResult(row: any, result: YeboPayDisbursement, msisdn: string, purpose: PayoutPurpose = 'after_event_withdrawal') {
  if (result.livemode !== true || result.channel !== WITHDRAWAL_CHANNEL || result.currency !== 'SZL' ||
      toCents(Number(result.amount)) !== row.payoutAmount || result.payee_msisdn !== msisdn ||
      result.metadata?.source !== 'carrot_tickets' || result.metadata?.purpose !== purpose ||
      result.metadata?.withdrawal_id !== String(row._id) || result.metadata?.event_id !== String(row.eventId) ||
      row.disbursementId && row.disbursementId !== result.id)
    throw new Error('YeboPay transfer details do not match this withdrawal; support must reconcile it');
}

export class TagWithdrawalPayoutService {
  /** Atomic cross-instance lease + stable provider key; never mint a retry key. */
  static async process(id: string, model = TagWithdrawalRequest): Promise<void> {
    const refund = model === TicketRefundRequest;
    const purpose = refund ? 'cancelled_event_refund' : 'after_event_withdrawal';
    const context = refund ? 'ticket-refund' : 'tag-withdrawal';
    const now = new Date();
    const leaseToken = randomUUID();
    const row = await model.findOneAndUpdate({ _id: id, automation: 'yebopay_mtn', canonical: true, manualHandoffAt: { $exists: false }, active: true,
      status: 'processing', nextCheckAt: { $lte: now },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
    }, { $set: { leaseToken, leaseUntil: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
    { new: true }).select('+detailsEncrypted +buyerId');
    if (!row) return;
    let safeBeforeSend = false;
    try {
      const details = JSON.parse(decryptOperatorPin(row.detailsEncrypted, `${context}:${row._id}`));
      if (!isAutomaticMtnWithdrawal({ country: row.country, method: row.method, details }) || !/^\+2687\d{7}$/.test(details.mobileNumber))
        throw new Error('This withdrawal does not have a valid Eswatini MTN destination');
      if (!Number.isSafeInteger(row.payoutAmount) || row.payoutAmount <= 0 || row.payoutAmount !== row.amount - row.feeAmount)
        throw new Error('Withdrawal fee snapshot is inconsistent; support must reconcile it');
      safeBeforeSend = row.attempts === 1 && !row.disbursementId;
      const client = new YeboPayClient();
      const reference = withdrawalReference(String(row._id), purpose);
      // Read-only recovery FIRST, even when sending is disabled or an event
      // setting changed. An accepted transfer may already have paid out.
      let result = row.disbursementId ? await client.getDisbursement(row.disbursementId) : await client.findDisbursement(reference);
      if (!result) {
        await client.assertWithdrawalsReady(details.mobileNumber);
        if (refund) {
          // An invalid reservation must never become payable by hand.
          safeBeforeSend = false;
          await verifyReservedRefund(row, null, true);
        } else {
          const [event, wallet] = await Promise.all([
            Event.exists({ _id: row.eventId, cashless: true, tagWithdrawalsEnabled: true, endTime: { $lt: now } }),
            Wallet.exists({ ...withdrawalAllowed, _id: row.walletId, eventId: row.eventId, balance: row.amount, status: 'frozen', currency: row.currency }),
          ]);
          if (!event || !wallet) throw new Error('Event or reserved wallet changed; support must reconcile this withdrawal');
        }
        // From this point a lost response may still represent a real payment.
        safeBeforeSend = false;
        if (!await model.exists({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, active: true, status: 'processing', leaseToken, leaseUntil: { $gt: new Date() } }))
          throw new Error('Automatic payout lease expired; a newer worker must reconcile it');
        result = await client.sendWithdrawal({ purpose, withdrawalId: String(row._id), eventId: String(row.eventId),
          amount: centsToMajorUnits(row.payoutAmount), msisdn: details.mobileNumber, reference });
      }
      safeBeforeSend = false;
      assertWithdrawalResult(row, result, details.mobileNumber, purpose);
      const applied: RefundAccounting = [];
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          applied.length = 0;
          const current = await model.findOne({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, active: true, leaseToken }).select('+buyerId').session(session);
          if (!current) return; // a newer worker owns settlement
          current.disbursementId = result!.id;
          current.providerStatus = result!.status;
          current.processingError = undefined;
          if (result!.status === 'SUCCEEDED') {
            const confirmed = result!.operator_reference || result!.external_ref || result!.id;
            if (refund) await completeTicketRefund(current, confirmed, session, applied);
            else await completeTagWithdrawal(current, confirmed, ACTOR, true, session);
            current.status = 'paid';
            current.active = false;
          } else if (result!.status === 'FAILED') {
            // A local timeout is NOT MTN declining a transfer. Even after the
            // late-success window, never release that balance automatically.
            if (!result!.failure_code || ['PAYER_TIMEOUT', 'UNKNOWN'].includes(result!.failure_code)) {
              current.processingError = 'MTN has not confirmed the payment outcome. Your balance remains reserved while we check it.';
            } else {
              await handoffToManual(current, result!.failure_reason || `MTN payout failed (${result!.failure_code})`, session, refund);
            }
          }
          if (!current.active) current.history.push({ status: current.status, at: new Date(), by: ACTOR });
          if (!current.manualHandoffAt) {
            current.nextCheckAt = new Date(Date.now() + CHECK_MS);
            current.leaseUntil = new Date(0);
          }
          await current.save({ session });
        });
        await reversePaidReferrals(applied);
      } finally { await session.endSession(); }
    } catch (error) {
      // The reservation stays held across network failures and local crashes.
      // Expose the error on the tracking/admin response; never claim success.
      const message = error instanceof Error ? error.message : 'Automatic withdrawal processing failed';
      console.error('[attendee-payout]', { purpose, withdrawalId: id, error: message });
      if (safeBeforeSend) {
        const session = await mongoose.startSession();
        try { await session.withTransaction(async () => {
          const current = await model.findOne({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, active: true, leaseToken }).select('+buyerId').session(session);
          if (!current) return;
          await handoffToManual(current, message, session, refund);
          await current.save({ session });
        }); } finally { await session.endSession(); }
        return;
      }
      await model.updateOne({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, leaseToken, active: true }, {
        $set: { processingError: message, nextCheckAt: new Date(Date.now() + CHECK_MS), leaseUntil: new Date(0) },
      });
    }
  }

  static async sweep(): Promise<number> {
    const deadline = Date.now() + 45_000;
    const queues = await Promise.all([TagWithdrawalRequest, TicketRefundRequest].map(async model => {
      const rows = await model.find({ automation: 'yebopay_mtn', canonical: true, manualHandoffAt: { $exists: false },
        active: true, status: 'processing', nextCheckAt: { $lte: new Date() } })
        .sort({ nextCheckAt: 1 }).limit(25).select('_id nextCheckAt');
      return rows.map(row => ({ model, row }));
    }));
    const due = queues.flat().sort((a, b) => a.row.nextCheckAt!.getTime() - b.row.nextCheckAt!.getTime());
    let processed = 0;
    for (const { model, row } of due.slice(0, 25)) {
      if (Date.now() >= deadline) break;
      await this.process(String(row._id), model);
      processed++;
    }
    return processed;
  }

  /** A signed notification is a wake-up; GET the authoritative transfer. */
  static async reconcileNotification(data: { id?: string; metadata?: Record<string, unknown> }) {
    const purpose = data.metadata?.purpose;
    if (purpose !== 'cancelled_event_refund' && purpose !== 'after_event_withdrawal') return;
    const model = purpose === 'cancelled_event_refund' ? TicketRefundRequest : TagWithdrawalRequest;
    const id = data.metadata?.withdrawal_id;
    if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) return;
    const row = await model.findOneAndUpdate({ _id: id, automation: 'yebopay_mtn', canonical: true, manualHandoffAt: { $exists: false }, active: true,
      $or: [{ disbursementId: data.id }, { disbursementId: { $exists: false } }],
    }, { $set: { nextCheckAt: new Date() } });
    if (row) await this.process(id, model);
  }
}
