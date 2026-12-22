import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { TagWithdrawalRequest } from '@models/tagWithdrawalRequest.model';
import { Event } from '@models/event.model';
import { Wallet, withdrawalAllowed } from '@models/wallet.model';
import { YeboPayClient, WITHDRAWAL_CHANNEL, YeboPayDisbursement } from '@services/payments/yebopay.client';
import { decryptOperatorPin } from '@utils/operatorPinEncryption.util';
import { centsToMajorUnits } from '@utils/menuServiceFee.util';
import { toCents } from '@utils/serviceFee.util';
import { completeTagWithdrawal, handoffTagWithdrawalToManual } from './tagWithdrawalSettlement.service';

const ACTOR = 'yebopay';
const CHECK_MS = 60_000;
const LEASE_MS = 120_000;
export const withdrawalReference = (id: string) => `carrot-tag-withdrawal:${id}`;
export function isAutomaticMtnWithdrawal(value: { country: string; method: string; details: { provider?: string } }): boolean {
  return value.country === 'SZ' && value.method === 'mobile_money' && value.details.provider === 'MTN MoMo';
}

/** Reject mismatched or sandbox results before touching the reserved ledger. */
export function assertWithdrawalResult(row: any, result: YeboPayDisbursement, msisdn: string) {
  if (result.livemode !== true || result.channel !== WITHDRAWAL_CHANNEL || result.currency !== 'SZL' ||
      toCents(Number(result.amount)) !== row.payoutAmount || result.payee_msisdn !== msisdn ||
      result.metadata?.source !== 'carrot_tickets' || result.metadata?.purpose !== 'after_event_withdrawal' ||
      result.metadata?.withdrawal_id !== String(row._id) || result.metadata?.event_id !== String(row.eventId) ||
      row.disbursementId && row.disbursementId !== result.id)
    throw new Error('YeboPay transfer details do not match this withdrawal; support must reconcile it');
}

export class TagWithdrawalPayoutService {
  /** Atomic cross-instance lease + stable provider key; never mint a retry key. */
  static async process(id: string): Promise<void> {
    const now = new Date();
    const leaseToken = randomUUID();
    const row = await TagWithdrawalRequest.findOneAndUpdate({ _id: id, automation: 'yebopay_mtn', canonical: true, manualHandoffAt: { $exists: false }, active: true,
      status: 'processing', nextCheckAt: { $lte: now },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }],
    }, { $set: { leaseToken, leaseUntil: new Date(now.getTime() + LEASE_MS) }, $inc: { attempts: 1 } },
    { new: true }).select('+detailsEncrypted');
    if (!row) return;
    let safeBeforeSend = false;
    try {
      const details = JSON.parse(decryptOperatorPin(row.detailsEncrypted, `tag-withdrawal:${row._id}`));
      if (!isAutomaticMtnWithdrawal({ country: row.country, method: row.method, details }) || !/^\+2687\d{7}$/.test(details.mobileNumber))
        throw new Error('This withdrawal does not have a valid Eswatini MTN destination');
      if (!Number.isSafeInteger(row.payoutAmount) || row.payoutAmount <= 0 || row.payoutAmount !== row.amount - row.feeAmount)
        throw new Error('Withdrawal fee snapshot is inconsistent; support must reconcile it');
      safeBeforeSend = row.attempts === 1 && !row.disbursementId;
      const client = new YeboPayClient();
      const reference = withdrawalReference(String(row._id));
      // Read-only recovery FIRST, even when sending is disabled or an event
      // setting changed. An accepted transfer may already have paid out.
      let result = row.disbursementId ? await client.getDisbursement(row.disbursementId) : await client.findDisbursement(reference);
      if (!result) {
        const [event, wallet] = await Promise.all([
          Event.exists({ _id: row.eventId, cashless: true, tagWithdrawalsEnabled: true, endTime: { $lt: now } }),
          Wallet.exists({ ...withdrawalAllowed, _id: row.walletId, eventId: row.eventId, balance: row.amount, status: 'frozen', currency: row.currency }),
        ]);
        if (!event || !wallet) throw new Error('Event or reserved wallet changed; support must reconcile this withdrawal');
        await client.assertWithdrawalsReady(details.mobileNumber);
        // From this point a lost response may still represent a real payment.
        safeBeforeSend = false;
        if (!await TagWithdrawalRequest.exists({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, active: true, status: 'processing', leaseToken, leaseUntil: { $gt: new Date() } }))
          throw new Error('Automatic payout lease expired; a newer worker must reconcile it');
        result = await client.sendWithdrawal({ withdrawalId: String(row._id), eventId: String(row.eventId),
          amount: centsToMajorUnits(row.payoutAmount), msisdn: details.mobileNumber, reference });
      }
      safeBeforeSend = false;
      assertWithdrawalResult(row, result, details.mobileNumber);
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const current = await TagWithdrawalRequest.findOne({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, active: true, leaseToken }).session(session);
          if (!current) return; // a newer worker owns settlement
          current.disbursementId = result!.id;
          current.providerStatus = result!.status;
          current.processingError = undefined;
          if (result!.status === 'SUCCEEDED') {
            await completeTagWithdrawal(current, result!.operator_reference || result!.external_ref || result!.id, ACTOR, true, session);
            current.status = 'paid';
            current.active = false;
          } else if (result!.status === 'FAILED') {
            // A local timeout is NOT MTN declining a transfer. Even after the
            // late-success window, never release that balance automatically.
            if (!result!.failure_code || ['PAYER_TIMEOUT', 'UNKNOWN'].includes(result!.failure_code)) {
              current.processingError = 'MTN has not confirmed the payment outcome. Your balance remains reserved while we check it.';
            } else {
              await handoffTagWithdrawalToManual(current, result!.failure_reason || `MTN payout failed (${result!.failure_code})`, session);
            }
          }
          if (!current.active) current.history.push({ status: current.status, at: new Date(), by: ACTOR });
          if (!current.manualHandoffAt) {
            current.nextCheckAt = new Date(Date.now() + CHECK_MS);
            current.leaseUntil = new Date(0);
          }
          await current.save({ session });
        });
      } finally { await session.endSession(); }
    } catch (error) {
      // The reservation stays held across network failures and local crashes.
      // Expose the error on the tracking/admin response; never claim success.
      const message = error instanceof Error ? error.message : 'Automatic withdrawal processing failed';
      console.error('[tag-withdrawal-payout]', { withdrawalId: id, error: message });
      if (safeBeforeSend) {
        const session = await mongoose.startSession();
        try { await session.withTransaction(async () => {
          const current = await TagWithdrawalRequest.findOne({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, active: true, leaseToken }).session(session);
          if (!current) return;
          await handoffTagWithdrawalToManual(current, message, session);
          await current.save({ session });
        }); } finally { await session.endSession(); }
        return;
      }
      await TagWithdrawalRequest.updateOne({ _id: row._id, canonical: true, manualHandoffAt: { $exists: false }, leaseToken, active: true }, {
        $set: { processingError: message, nextCheckAt: new Date(Date.now() + CHECK_MS), leaseUntil: new Date(0) },
      });
    }
  }

  static async sweep(): Promise<number> {
    const deadline = Date.now() + 45_000;
    const rows = await TagWithdrawalRequest.find({ automation: 'yebopay_mtn', canonical: true, manualHandoffAt: { $exists: false }, active: true, status: 'processing',
      nextCheckAt: { $lte: new Date() } }).sort({ nextCheckAt: 1 }).limit(25).select('_id');
    let processed = 0;
    for (const row of rows) {
      if (Date.now() >= deadline) break;
      await this.process(String(row._id));
      processed++;
    }
    return processed;
  }

  /** A signed notification is a wake-up; GET the authoritative transfer. */
  static async reconcileNotification(data: { id?: string; metadata?: Record<string, unknown> }) {
    const id = data.metadata?.withdrawal_id;
    if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) return;
    const row = await TagWithdrawalRequest.findOneAndUpdate({ _id: id, automation: 'yebopay_mtn', canonical: true, manualHandoffAt: { $exists: false }, active: true,
      $or: [{ disbursementId: data.id }, { disbursementId: { $exists: false } }],
    }, { $set: { nextCheckAt: new Date() } });
    if (row) await this.process(id);
  }
}
