import { Router, Request, Response, NextFunction } from 'express';
import Joi from 'joi';
import { Event } from '@models/event.model';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { authenticateTickets, requireTicketsOwner, requireSuperAdminOrPermission, authenticateBuyerOrOrganizer } from '@middleware/ticketsAuth.middleware';
import { TagWithdrawalService } from '@services/tagWithdrawal.service';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
import { TicketRefundService } from '@services/ticketRefund.service';
import { TagWithdrawalRequest, TicketRefundRequest, reviewScope, TAG_WITHDRAWAL_STATUSES } from '@models/tagWithdrawalRequest.model';
import { SecurityRateLimitService, SecurityRateLimitError } from '@services/securityRateLimit.service';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { HttpError } from '@utils/httpError.util';

const handle = (fn: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  try { await fn(req, res); }
  catch (error) {
    if (error instanceof SecurityRateLimitError) res.setHeader('Retry-After', error.retryAfterSeconds);
    if (error instanceof HttpError) { ApiResponseUtil.error(res, error.message, error.statusCode); return; }
    next(error);
  }
};
// Cloud Run appends the connection IP to X-Forwarded-For; use the last value,
// never a caller-prepended first value, for the same cross-instance quota.
const sourceIp = (req: Request) => req.get('x-forwarded-for')?.split(',').at(-1)?.trim() || req.ip || 'unknown';
const escapeSearch = (search: string) => search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function limit(req: Request) {
  const user = (req as any).ticketsUser;
  await SecurityRateLimitService.consume('tag-withdrawal-user', String(user.buyerId ?? user.userId ?? user.vendorId), 100, 15 * 60_000);
  await SecurityRateLimitService.consume('tag-withdrawal-ip', sourceIp(req), 1000, 15 * 60_000);
}
async function purchaser(req: Request) {
  const buyer = await resolvePlanParticipant(req);
  if (!buyer) throw new HttpError(403, 'Sign in with the account used to buy the ticket');
  return buyer;
}

export const publicTicketRefundRoutes = Router();
publicTicketRefundRoutes.use(authenticateBuyerOrOrganizer);
publicTicketRefundRoutes.post('/lookup', handle(async (req, res) => {
  await limit(req);
  const { error, value } = Joi.object({
    eventId: Joi.string().hex().length(24).required(),
  }).required().unknown(false).validate(req.body);
  if (error) throw new HttpError(400, 'Choose tickets from one event');
  ApiResponseUtil.success(res, await TicketRefundService.lookup(value.eventId, await purchaser(req)));
}));
publicTicketRefundRoutes.post('/', handle(async (req, res) => {
  await limit(req);
  ApiResponseUtil.success(res, await TicketRefundService.request(req.body, await purchaser(req)), 'Refund requested. Keep your tracking link.');
}));

export const publicTagWithdrawalRoutes = Router();
publicTagWithdrawalRoutes.use(authenticateBuyerOrOrganizer);
publicTagWithdrawalRoutes.post('/lookup', handle(async (req, res) => {
  await limit(req);
  const { error, value } = Joi.object({ bandUid: Joi.string().trim().max(64).required(), eventId: Joi.string().hex().length(24).required() }).unknown(false).validate(req.body);
  if (error) throw new HttpError(400, 'Enter the printed tag code');
  ApiResponseUtil.success(res, await TagWithdrawalService.lookup(value.bandUid, value.eventId));
}));
publicTagWithdrawalRoutes.post('/', handle(async (req, res) => {
  await limit(req);
  ApiResponseUtil.success(res, await TagWithdrawalService.request(req.body, String((req as any).ticketsUser.buyerId ?? (req as any).ticketsUser.userId ?? (req as any).ticketsUser.vendorId)), 'Withdrawal requested. Keep your tracking link.');
}));
for (const router of [publicTagWithdrawalRoutes, publicTicketRefundRoutes]) router.post('/:id/track', handle(async (req, res) => {
  await limit(req);
  const { error, value } = Joi.object({ token: Joi.string().max(100).required(), eventId: Joi.string().hex().length(24).required() }).unknown(false).validate(req.body);
  if (error) throw new HttpError(400, 'A tracking token is required');
  ApiResponseUtil.success(res, await TagWithdrawalService.track(String(req.params['id']), value.token, value.eventId,
    router === publicTicketRefundRoutes ? String((await purchaser(req))._id) : undefined));
}));

function reviewRouter() {
  const router = Router();
  router.use(authenticateTickets, authenticateBuyerOrOrganizer, requireSuperAdminOrPermission(TicketsPermission.VIEW_REVENUE));
  return router;
}
export const adminTagWithdrawalRoutes = reviewRouter();
export const adminTicketRefundRoutes = reviewRouter();

// Scope requests to the organizer's events. Payout writes also verify event
// ownership inside the ledger transaction, before any status change or replay.
const processorVendorId = (req: Request): string | null => {
  const user = (req as any).ticketsUser;
  return user.isSuperAdmin ? null : String(user.vendorId);
};
async function eventScope(req: Request, eventId?: string) {
  const user = (req as any).ticketsUser;
  if (user.isSuperAdmin) return eventId ? { eventId } : {};
  if (!user.vendorId) throw new HttpError(403, 'Organizer account required');
  const events = await Event.find({ vendorId: user.vendorId, ...(eventId ? { _id: eventId } : {}) }).select('_id');
  return { eventId: { $in: events.map(event => event._id) } };
}
adminTagWithdrawalRoutes.put('/events/:eventId/setting', requireTicketsOwner, handle(async (req, res) => {
  const { error, value } = Joi.object({ enabled: Joi.boolean().strict().required() }).unknown(false).validate(req.body);
  if (error || !/^[a-fA-F0-9]{24}$/.test(String(req.params['eventId']))) throw new HttpError(400, 'Invalid withdrawal setting');
  const user = (req as any).ticketsUser;
  const query: any = { _id: req.params['eventId'] };
  if (!user.isSuperAdmin) {
    if (!user.vendorId) throw new HttpError(403, 'Organizer account required');
    query.vendorId = user.vendorId;
  }
  const event = await Event.findOneAndUpdate(query, { $set: { tagWithdrawalsEnabled: value.enabled } }, { new: true });
  if (!event) throw new HttpError(404, 'Event not found');
  ApiResponseUtil.success(res, { enabled: event.tagWithdrawalsEnabled }, 'Tag withdrawal setting updated');
}));
registerReviewRoutes(adminTagWithdrawalRoutes, TagWithdrawalRequest, 'bandUid');
registerReviewRoutes(adminTicketRefundRoutes, TicketRefundRequest, 'tickets.ticketId');

function registerReviewRoutes(router: Router, model: typeof TagWithdrawalRequest, code: 'bandUid' | 'tickets.ticketId') {
  router.get('/', handle(async (req, res) => {
    const { error, value } = Joi.object({
      status: Joi.string().valid(...TAG_WITHDRAWAL_STATUSES),
      eventId: Joi.string().hex().length(24),
      search: Joi.string().trim().max(120).allow('').default(''),
      page: Joi.number().integer().min(1).default(1),
    }).unknown(false).validate(req.query);
    if (error) throw new HttpError(400, 'Invalid withdrawal filters');
    const query: any = { ...await eventScope(req, value.eventId), ...reviewScope(model) };
    if (value.status) query.status = value.status;
    if (value.search) {
      const text = escapeSearch(value.search);
      query.$or = ['eventName', code, 'paymentReference'].map(key => ({ [key]: { $regex: text, $options: 'i' } }));
    }
    const [items, total] = await Promise.all([
      model.find(query).sort({ createdAt: -1 }).skip((value.page - 1) * 25).limit(25),
      model.countDocuments(query),
    ]);
    ApiResponseUtil.success(res, { items, total, page: value.page });
  }));
  router.get('/events', handle(async (req, res) => {
    const { error, value } = Joi.object({ search: Joi.string().trim().max(120).allow('').default('') }).unknown(false).validate(req.query);
    if (error) throw new HttpError(400, 'Invalid event search');
    const scope = await eventScope(req);
    // Return only events with withdrawal requests visible to this caller.
    // Search/group/limit happen in MongoDB; no client-side event scan is needed.
    const events = await model.aggregate([
      { $match: { ...scope, ...reviewScope(model), ...(value.search ? { eventName: { $regex: escapeSearch(value.search), $options: 'i' } } : {}) } },
      { $group: { _id: '$eventId', name: { $first: '$eventName' } } },
      { $sort: { name: 1, _id: 1 } },
      { $limit: 20 },
      { $project: { _id: 0, id: { $toString: '$_id' }, name: 1 } },
    ]);
    ApiResponseUtil.success(res, events);
  }));
  router.get('/:id', handle(async (req, res) => {
    const user = (req as any).ticketsUser;
    if (user.isSuperAdmin || user.userType === 'vendor') {
      ApiResponseUtil.success(res, await TagWithdrawalService.detail(String(req.params['id']), processorVendorId(req), model));
      return;
    }
    const id = String(req.params['id']);
    if (!/^[a-fA-F0-9]{24}$/.test(id)) throw new HttpError(404, 'Withdrawal request not found');
    // Financial viewers on staff accounts cannot access payout/contact details.
    const row = await model.findOne({ _id: id, ...await eventScope(req) });
    if (!row) throw new HttpError(404, 'Withdrawal request not found');
    ApiResponseUtil.success(res, row);
  }));
  router.post('/:id/status', requireTicketsOwner, handle(async (req, res) => {
    const { error, value } = Joi.object({
      status: Joi.string().valid('processing', 'paid', 'rejected').required(),
      paymentReference: Joi.string().trim().max(120), paymentCompleted: Joi.boolean(),
      rejectionReason: Joi.string().trim().max(1000),
    }).unknown(false).validate(req.body);
    if (error) throw new HttpError(400, 'Invalid withdrawal decision');
    const actor = (req as any).ticketsUser;
    ApiResponseUtil.success(res, await TagWithdrawalService.transition(String(req.params['id']), value.status,
      String(actor.userId ?? actor.vendorId), value, processorVendorId(req), model));
  }));
}
