import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { validateViewerScope } from '@services/organizerViewerScope';
import { resolveOperatorEventScope } from '@services/operatorEventScope.service';
import { NotificationService } from '@services/notification.service';
import { ApiResponseUtil } from '@utils/apiResponse.util';

async function context(req: Request, res: Response) {
  const actor = (req as any).ticketsUser;
  const ownerId = req.params.ownerId;
  if (!mongoose.isValidObjectId(ownerId)) { ApiResponseUtil.badRequest(res, 'Invalid organizer'); return null; }
  if (!actor || (!actor.isSuperAdmin && String(actor.vendorId) !== ownerId) || !(actor.userId || actor.vendorId)) {
    ApiResponseUtil.forbidden(res, 'Organizer access denied'); return null;
  }
  const allowed = await resolveOperatorEventScope(req);
  return { ownerId, actorId: String(actor.userId || actor.vendorId), actorType: String(actor.userType), allowed };
}
function scopedFilter(allowed: string[] | null): Record<string, unknown> {
  return allowed === null ? {} : { allEvents: false, eventIds: { $not: { $elemMatch: { $nin: allowed.map(id => new mongoose.Types.ObjectId(id)) } } } };
}
export class OrganizerViewerGrantController {
  static async events(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ctx = await context(req, res); if (!ctx) return;
      const filter: Record<string, unknown> = { vendorId: ctx.ownerId };
      if (ctx.allowed !== null) filter._id = { $in: ctx.allowed };
      const events = await Event.find(filter).select('_id name').sort({ name: 1, _id: 1 }).lean();
      ApiResponseUtil.success(res, events);
    } catch (error) { next(error); }
  }
  static async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ctx = await context(req, res); if (!ctx) return;
      const grants = await OrganizerViewerGrant.find({ ownerId: ctx.ownerId, ...scopedFilter(ctx.allowed) }).sort({ createdAt: -1 });
      const buyers = await Buyer.find({ _id: { $in: grants.map(grant => grant.buyerId) } }).select('_id name username').lean();
      const names = new Map(buyers.map(buyer => [String(buyer._id), { name: buyer.name, username: buyer.username }]));
      ApiResponseUtil.success(res, grants.map(grant => ({ ...grant.toObject(), buyer: names.get(String(grant.buyerId)) ?? null })));
    } catch (error) { next(error); }
  }
  static async invite(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ctx = await context(req, res); if (!ctx) return;
      const { buyerId, allEvents, eventIds, sections, expiresAt } = req.body;
      const expiry = expiresAt === undefined ? undefined : new Date(expiresAt);
      if (expiry && (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) { ApiResponseUtil.badRequest(res, 'Expiry must be a future date'); return; }
      if (typeof buyerId !== 'string' || !mongoose.isValidObjectId(buyerId)) { ApiResponseUtil.badRequest(res, 'Invalid buyer'); return; }
      try { validateViewerScope({ allEvents, eventIds, sections }); } catch (error) { ApiResponseUtil.badRequest(res, (error as Error).message); return; }
      if (ctx.allowed !== null && (allEvents || !eventIds.every((id: string) => ctx.allowed!.includes(id)))) { ApiResponseUtil.forbidden(res, 'Event access denied'); return; }
      const session = await mongoose.startSession();
      try {
        let grant: any;
        await session.withTransaction(async () => {
          if (!await Buyer.exists({ _id: buyerId }).session(session)) throw Object.assign(new Error('Buyer not found'), { statusCode: 404 });
          if (!allEvents && await Event.countDocuments({ _id: { $in: eventIds }, vendorId: ctx.ownerId }).session(session) !== eventIds.length) throw Object.assign(new Error('Events must belong to organizer'), { statusCode: 400 });
          const now = new Date();
          [grant] = await OrganizerViewerGrant.create([{ ownerId: ctx.ownerId, buyerId, allEvents, eventIds, sections, expiresAt: expiry, status: 'invited', invitedAt: now }], { session });
          await OrganizerViewerGrantAudit.create([{ grantId: grant._id, ownerId: ctx.ownerId, actorId: ctx.actorId, actorType: ctx.actorType, action: 'invite', occurredAt: now }], { session });
          await NotificationService.create('buyer', buyerId, 'dashboard_viewer_invite', 'Dashboard access invitation', 'You have been invited to view an organizer dashboard.', { grantId: String(grant._id), ownerId: ctx.ownerId }, session);
        });
        ApiResponseUtil.created(res, grant);
      } catch (error: any) {
        if (error?.code === 11000) { res.status(409).json({ success: false, message: 'An active invitation already exists' }); return; }
        if (error?.statusCode === 404) { ApiResponseUtil.notFound(res, error.message); return; }
        if (error?.statusCode === 400) { ApiResponseUtil.badRequest(res, error.message); return; }
        throw error;
      } finally { await session.endSession(); }
    } catch (error) { next(error); }
  }
  static async revoke(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ctx = await context(req, res); if (!ctx) return;
      if (!mongoose.isValidObjectId(req.params.grantId)) { ApiResponseUtil.badRequest(res, 'Invalid grant'); return; }
      const session = await mongoose.startSession();
      try {
        let grant: any;
        await session.withTransaction(async () => {
          const now = new Date();
          grant = await OrganizerViewerGrant.findOneAndUpdate({ _id: req.params.grantId, ownerId: ctx.ownerId, status: { $in: ['invited', 'accepted'] }, ...scopedFilter(ctx.allowed) }, { $set: { status: 'revoked', revokedAt: now } }, { new: true, session });
          if (grant) await OrganizerViewerGrantAudit.create([{ grantId: grant._id, ownerId: ctx.ownerId, actorId: ctx.actorId, actorType: ctx.actorType, action: 'revoke', occurredAt: now }], { session });
        });
        if (!grant) { ApiResponseUtil.notFound(res, 'Active grant not found'); return; }
        ApiResponseUtil.success(res, grant);
      } finally { await session.endSession(); }
    } catch (error) { next(error); }
  }
}
