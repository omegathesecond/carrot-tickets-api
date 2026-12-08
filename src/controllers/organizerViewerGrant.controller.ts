import { emitToRoom } from '@/realtime/emitter';
import { actorRoom } from '@/realtime/rooms';
import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { OperatorType } from '@interfaces/vendor.interface';
import { resolveVendorParticipant } from '@utils/planParticipant.util';
import { Event } from '@models/event.model';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { liveViewerGrant } from '@services/organizerViewerPolicy';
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
  static async search(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ctx = await context(req, res); if (!ctx) return;
      const q = String(req.query.q || '').trim().replace(/^@/, '');
      if (q.length < 2 || q.length > 80) { ApiResponseUtil.badRequest(res, 'Search must be 2–80 characters'); return; }
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const [buyers, organizers] = await Promise.all([
        Buyer.find({ sourceVendorId: null, $or: [{ name: { $regex: escaped, $options: 'i' } }, { username: { $regex: `^${escaped}`, $options: 'i' } }] }).select('_id name username avatarUrl').limit(20).lean(),
        Vendor.find({ _id: { $ne: ctx.ownerId }, isActive: true, 'apps.tickets.enabled': true, operatorType: { $in: [OperatorType.EVENTS, OperatorType.BOTH, OperatorType.SERVICES] }, $or: [{ businessName: { $regex: escaped, $options: 'i' } }, { slug: { $regex: `^${escaped}`, $options: 'i' } }] }).select('_id businessName slug logoUrl').limit(20).lean(),
      ]);
      ApiResponseUtil.success(res, { people: [
        ...buyers.map(buyer => ({ id: String(buyer._id), type: 'buyer', name: buyer.name, username: buyer.username, avatarUrl: buyer.avatarUrl })),
        ...organizers.map(vendor => ({ id: String(vendor._id), type: 'vendor', name: vendor.businessName, username: vendor.slug, avatarUrl: vendor.logoUrl })),
      ] });
    } catch (error) { next(error); }
  }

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
      const buyers = await Buyer.find({ _id: { $in: grants.map(grant => grant.buyerId) } }).select('_id name username avatarUrl sourceVendorId').lean();
      const names = new Map(buyers.map(buyer => [String(buyer._id), { name: buyer.name, username: buyer.username, avatarUrl: buyer.avatarUrl, type: buyer.sourceVendorId ? 'vendor' : 'buyer' }]));
      ApiResponseUtil.success(res, grants.map(grant => ({ ...grant.toObject(), buyer: names.get(String(grant.buyerId)) ?? null })));
    } catch (error) { next(error); }
  }
  static async invite(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ctx = await context(req, res); if (!ctx) return;
      const { buyerId: requestedBuyerId, recipientVendorId, allEvents, eventIds, sections, expiresAt } = req.body;
      if (expiresAt !== undefined && typeof expiresAt !== 'string') { ApiResponseUtil.badRequest(res, 'Expiry must be a future date'); return; }
      if ((requestedBuyerId !== undefined) === (recipientVendorId !== undefined)) { ApiResponseUtil.badRequest(res, 'Select one recipient'); return; }
      const recipientId = recipientVendorId ?? requestedBuyerId;
      if (typeof recipientId !== 'string' || !mongoose.isValidObjectId(recipientId)) { ApiResponseUtil.badRequest(res, 'Invalid recipient'); return; }
      const expiry = expiresAt === undefined ? undefined : new Date(expiresAt);
      if (expiry && (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now())) { ApiResponseUtil.badRequest(res, 'Expiry must be a future date'); return; }
      try { validateViewerScope({ allEvents, eventIds, sections }); } catch (error) { ApiResponseUtil.badRequest(res, (error as Error).message); return; }
      if (ctx.allowed !== null && (allEvents || !eventIds.every((id: string) => ctx.allowed!.includes(id)))) { ApiResponseUtil.forbidden(res, 'Event access denied'); return; }
      const recipient = recipientVendorId
        ? await resolveVendorParticipant(recipientVendorId)
        : await Buyer.findOne({ _id: requestedBuyerId, sourceVendorId: null });
      if (!recipient || String(recipient.sourceVendorId) === ctx.ownerId) { ApiResponseUtil.badRequest(res, 'Recipient account is not eligible'); return; }
      const buyerId = String(recipient._id);
      const owner = await Vendor.findById(ctx.ownerId).select('businessName').lean();
      if (!owner) { ApiResponseUtil.notFound(res, 'Organizer not found'); return; }
      const session = await mongoose.startSession();
      try {
        let grant: any;
        await session.withTransaction(async () => {
          // Serialize invitations for this recipient within the transaction. Two
          // concurrent overlapping invites must not both pass the scope check.
          const locked = await Buyer.updateOne({ _id: buyerId }, { $inc: { viewerGrantRevision: 1 } }, { session });
          if (!locked.matchedCount) throw Object.assign(new Error('Buyer not found'), { statusCode: 404 });
          const overlap = await OrganizerViewerGrant.exists({ ownerId: ctx.ownerId, buyerId, status: { $in: ['invited', 'accepted'] }, $and: [liveViewerGrant(), ...(allEvents ? [] : [{ $or: [{ allEvents: true }, { eventIds: { $in: eventIds } }] }])] }).session(session);
          if (overlap) throw Object.assign(new Error('An active invitation already covers these events'), { statusCode: 409 });
          if (!allEvents && await Event.countDocuments({ _id: { $in: eventIds }, vendorId: ctx.ownerId }).session(session) !== eventIds.length) throw Object.assign(new Error('Events must belong to organizer'), { statusCode: 400 });
          const now = new Date();
          const firstEvent = await Event.findOne({ vendorId: ctx.ownerId, ...(allEvents ? {} : { _id: { $in: eventIds } }) }).select('_id name posterUrl').session(session).lean();
          [grant] = await OrganizerViewerGrant.create([{ ownerId: ctx.ownerId, buyerId, allEvents, eventIds, sections, expiresAt: expiry, status: 'invited', invitedAt: now }], { session });
          await OrganizerViewerGrantAudit.create([{ grantId: grant._id, ownerId: ctx.ownerId, actorId: ctx.actorId, actorType: ctx.actorType, action: 'invite', occurredAt: now }], { session });
          await NotificationService.create(recipient.sourceVendorId ? 'vendor' : 'buyer', String(recipient.sourceVendorId || recipient._id), 'dashboard_viewer_invite', `${owner.businessName} invited you as a Viewer`, `${firstEvent?.name || 'Event dashboard'} · Viewer invitation. Accept or reject it in Carrot.`, { grantId: String(grant._id), ownerId: ctx.ownerId, ownerName: owner.businessName, actorId: ctx.ownerId, actorType: 'vendor', eventName: firstEvent?.name, posterUrl: firstEvent?.posterUrl }, session);
        });
        ApiResponseUtil.created(res, grant);
      } catch (error: any) {
        if (error?.code === 11000) { res.status(409).json({ success: false, message: 'An active invitation already exists' }); return; }
        if (error?.statusCode === 409) { res.status(409).json({ success: false, message: error.message }); return; }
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
        let recipient: any;
        await session.withTransaction(async () => {
          const now = new Date();
          grant = await OrganizerViewerGrant.findOneAndUpdate({ _id: req.params.grantId, ownerId: ctx.ownerId, status: { $in: ['invited', 'accepted'] }, ...scopedFilter(ctx.allowed) }, { $set: { status: 'revoked', revokedAt: now } }, { new: true, session });
          if (grant) {
            recipient = await Buyer.findById(grant.buyerId).select('sourceVendorId').session(session).lean();
            await OrganizerViewerGrantAudit.create([{ grantId: grant._id, ownerId: ctx.ownerId, actorId: ctx.actorId, actorType: ctx.actorType, action: 'revoke', occurredAt: now }], { session });
          }
        });
        if (!grant) { ApiResponseUtil.notFound(res, 'Active grant not found'); return; }
        try {
          if (!recipient) throw new Error('Recipient unavailable');
          emitToRoom(actorRoom(recipient.sourceVendorId ? 'vendor' : 'buyer', String(recipient.sourceVendorId || grant.buyerId)), 'dashboard:access-revoked', { grantId: String(grant._id) });
        } catch (error) {
          console.error('Dashboard access revoked but live update failed', error);
          res.status(503).json({ success: false, message: 'Access was revoked, but the live update failed. The viewer’s next access check will deny entry.' }); return;
        }
        ApiResponseUtil.success(res, grant);
      } finally { await session.endSession(); }
    } catch (error) { next(error); }
  }
}
