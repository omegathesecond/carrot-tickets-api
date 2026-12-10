import Joi from 'joi';
import { TOPUP_METHODS } from '@models/walletTopup.model';
import { MAX_TOPUP_CENTS } from '@services/wallet.service';

const uid = Joi.string().trim().lowercase().pattern(/^[0-9a-f]{8,}$/);

/**
 * POST /api/reseller/wallets/topup — either an already-bound band OR a
 * ticketId, never both (spec §5.2). Amount is integer minor units (cents),
 * capped at MAX_TOPUP_CENTS as a safety ceiling against ledger inflation;
 * clientTxnId makes the top-up idempotent (WalletService.topUpAtDesk).
 */
export const deskTopupSchema = Joi.object({
  ticketId: Joi.string().trim().regex(/^[0-9a-fA-F]{24}$/),
  bandUid: uid,
  eventId: Joi.string().regex(/^[0-9a-fA-F]{24}$/).required(),
  method: Joi.string().valid(...TOPUP_METHODS).required(),
  amount: Joi.number().integer().min(1).max(MAX_TOPUP_CENTS).required(),
  clientTxnId: Joi.string().trim().required(),
}).xor('ticketId', 'bandUid');


export const resellerSaleSchema = Joi.object({
  eventId: Joi.string().required().regex(/^[0-9a-fA-F]{24}$/),
  // A basket, or the legacy single-tier pair the Flutter POS still
  // sends. The till app ships on its own cycle, so the API cannot
  // require the new shape until that build is out — see cartItemsFrom.
  items: Joi.array()
    .items(Joi.object({
      ticketTypeId: Joi.string().required().regex(/^[0-9a-fA-F]{24}$/),
      quantity: Joi.number().integer().min(1).max(20).required(),
    }))
    .min(1).max(20).optional(),
  ticketTypeId: Joi.string().optional().regex(/^[0-9a-fA-F]{24}$/),
  quantity: Joi.number().integer().min(1).max(20).optional(),
  couponCode: Joi.string().trim().uppercase().max(100).optional(),
  expectedAmountCharged: Joi.number().min(0).precision(2).when('couponCode', { is: Joi.exist(), then: Joi.required() }),
  paymentMethod: Joi.string().valid('cash', 'pos_payment', 'mtn_momo', 'keshless_wallet').required(),
  customerName: Joi.string().optional().max(100).trim().allow(''),
  customerPhone: Joi.string().optional().trim().allow(''),
  momoPhone: Joi.string().optional().trim().allow(''),
  keshlessCardNumber: Joi.string().optional().length(8).alphanum().uppercase(),
  keshlessPin: Joi.string().optional().length(4).pattern(/^\d{4}$/),
  // A sale must name at least one tier, in either shape.
}).or('items', 'ticketTypeId');

export const resellerQuoteSchema = resellerSaleSchema.fork(['expectedAmountCharged'], () => Joi.forbidden()).fork(['couponCode'], field => field.required());
