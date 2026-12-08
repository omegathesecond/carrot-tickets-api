import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';
import { NotificationService } from '@services/notification.service';
import { Event } from '@models/event.model';
import { liveViewerGrant } from '@services/organizerViewerPolicy';

/** Recipient endpoints use the authenticated buyer identity, never an id supplied by the caller. */
export class OrganizerViewerRecipientController {
  static async invitations(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) { ApiResponseUtil.unauthorized(res, 'Buyer account not found'); return; }
      const grants = await OrganizerViewerGrant.find({ buyerId: buyer._id, status: 'invited', ...liveViewerGrant() }).sort({ invitedAt: -1 });
      const invitations = await Promise.all(grants.map(async grant => {
        const filter: Record<string, unknown> = { vendorId: grant.ownerId };
        if (!grant.allEvents) filter._id = { $in: grant.eventIds };
        const events = await Event.find(filter).select('_id name posterUrl').sort({ name: 1, _id: 1 }).lean();
        return { ...grant.toObject(), events };
      }));
      ApiResponseUtil.success(res, invitations);
    } catch (error) { next(error); }
  }

  static async dashboards(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) { ApiResponseUtil.unauthorized(res, 'Buyer account not found'); return; }
      const grants = await OrganizerViewerGrant.find({ buyerId: buyer._id, status: 'accepted', ...liveViewerGrant() }).sort({ acceptedAt: -1 });
      ApiResponseUtil.success(res, grants);
    } catch (error) { next(error); }
  }

  static async accept(req: Request, res: Response, next: NextFunction): Promise<void> {
    return OrganizerViewerRecipientController.respond(req, res, next, 'accepted');
  }

  static async reject(req: Request, res: Response, next: NextFunction): Promise<void> {
    return OrganizerViewerRecipientController.respond(req, res, next, 'rejected');
  }

  private static async respond(req: Request, res: Response, next: NextFunction, status: 'accepted' | 'rejected'): Promise<void> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) { ApiResponseUtil.unauthorized(res, 'Buyer account not found'); return; }
      if (!mongoose.isValidObjectId(req.params.grantId)) { ApiResponseUtil.badRequest(res, 'Invalid grant'); return; }
      const session = await mongoose.startSession();
      try {
        let grant: any;
        await session.withTransaction(async () => {
          const now = new Date();
          grant = await OrganizerViewerGrant.findOneAndUpdate(
            { _id: req.params.grantId, buyerId: buyer._id, status: 'invited', ...liveViewerGrant() },
            { $set: status === 'accepted' ? { status, acceptedAt: now } : { status } }, { new: true, session },
          );
          if (grant) await OrganizerViewerGrantAudit.create([{
            grantId: grant._id, ownerId: grant.ownerId, actorId: String(buyer._id),
            actorType: 'buyer', action: status === 'accepted' ? 'accept' : 'reject', occurredAt: now,
          }], { session });
          if (grant && status === 'accepted') await NotificationService.create(
            'vendor', String(grant.ownerId), 'dashboard_viewer_accepted', 'Dashboard invitation accepted',
            'Your dashboard invitation was accepted.',
            { grantId: String(grant._id), actorId: String(buyer._id), actorType: 'buyer' }, session,
          );
        });
        if (!grant) { ApiResponseUtil.notFound(res, 'Invitation not found'); return; }
        ApiResponseUtil.success(res, grant);
      } finally { await session.endSession(); }
    } catch (error) { next(error); }
  }
}
