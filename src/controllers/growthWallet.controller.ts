import { Request, Response } from 'express';
import Joi from 'joi';
import { hexId, failWithHttpError, requireRouteParam } from '@utils/controllerHelpers.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HttpError } from '@utils/httpError.util';
import { GrowthWalletQueryService } from '@services/growthWallet/query.service';
import { GrowthRedemptionService } from '@services/growthWallet/redemption.service';
import { TicketRewardsService } from '@services/growthWallet/ticketRewards.service';
import { assertGrowthEnabled } from '@services/growthWallet/policy.service';

const id = Joi.string().hex().length(24).required();
const dates = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value,helpers) => Number.isNaN(Date.parse(value+'T00:00:00Z')) || new Date(value+'T00:00:00Z').toISOString().slice(0,10) !== value ? helpers.error('any.invalid') : value);
const activitySchema = Joi.object({ page: Joi.number().integer().min(1).max(100000).default(1), limit: Joi.number().integer().min(1).max(100).default(10), kind: Joi.string().valid('award','clear','reversal','reserve','release','fulfil'), search: Joi.string().trim().max(100).allow(''), from: dates, to: dates }).custom((value,helpers) => value.from && value.to && value.from > value.to ? helpers.error('any.invalid') : value);
const reserveSchema = Joi.object({ offerId: Joi.string().max(50).required(), eventId: id, points: Joi.number().integer().positive().required(), requestKey: Joi.string().guid({version:'uuidv4'}).required() });
function validate<T>(schema: Joi.Schema,input: unknown): T {
  const result = schema.validate(input,{ abortEarly: true });
  if (result.error) throw new HttpError(400,result.error.details[0]?.message || 'Invalid Growth Wallet request');
  return result.value as T;
}
function owner(req: Request): string {
  assertGrowthEnabled();
  const user = (req as Request & { ticketsUser?: { userType: string; vendorId?: string; authenticatedVia?: string } }).ticketsUser;
  const vendorId = hexId(user?.vendorId);
  if (!vendorId || user?.userType !== 'vendor' || user.authenticatedVia === 'service') throw new HttpError(403,'Growth Wallet requires the authenticated organiser owner');
  return vendorId;
}
export class GrowthWalletController {
  static handle(action: 'dashboard' | 'activity' | 'export' | 'sync' | 'reserve' | 'cancel') {
    return async (req: Request,res: Response) => {
      try {
        const vendorId = owner(req);
        if (action === 'dashboard') return ApiResponseUtil.success(res,await GrowthWalletQueryService.dashboard(vendorId));
        if (action === 'sync') return ApiResponseUtil.success(res,await TicketRewardsService.reconcile(vendorId));
        if (action === 'reserve') return ApiResponseUtil.created(res,await GrowthRedemptionService.reserve(vendorId,validate(reserveSchema,req.body)),'Points reserved; staff fulfilment is pending');
        if (action === 'cancel') {
          const requestId = hexId(requireRouteParam(req,'id'));
          if (!requestId) throw new HttpError(400,'Invalid redemption reference');
          return ApiResponseUtil.success(res,await GrowthRedemptionService.cancel(vendorId,requestId));
        }
        const filter = validate<Parameters<typeof GrowthWalletQueryService.activity>[1]>(activitySchema,req.query);
        if (action === 'export') {
          const csv = await GrowthWalletQueryService.exportActivity(vendorId,filter);
          res.type('text/csv').setHeader('Content-Disposition','attachment; filename="carrot-dev-rewards-ledger.csv"');
          return res.send(csv);
        }
        return ApiResponseUtil.success(res,await GrowthWalletQueryService.activity(vendorId,filter));
      } catch (error) { return failWithHttpError(res,error,'Growth Wallet request failed'); }
    };
  }
  static async fulfil(req: Request,res: Response) {
    try {
      const actorId = owner(req);
      const vendorId = hexId(requireRouteParam(req,'vendorId')), requestId = hexId(requireRouteParam(req,'id'));
      if (!vendorId || !requestId) throw new HttpError(400,'Invalid owner or redemption reference');
      const { reference } = validate<{ reference: string }>(Joi.object({ reference: Joi.string().trim().min(10).max(200).required() }),req.body);
      return ApiResponseUtil.success(res,await GrowthRedemptionService.fulfil(vendorId,requestId,actorId,reference));
    } catch (error) { return failWithHttpError(res,error,'Growth reward fulfilment failed'); }
  }
}
