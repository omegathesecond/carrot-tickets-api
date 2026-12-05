import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Event } from '@models/event.model';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { viewerCanRead } from '@services/organizerViewerPolicy';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';

/** A separate buyer-only surface: no vendor or staff credentials are issued. */
export class OrganizerViewerDashboardController {
  static async events(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const buyer = await resolveBuyerFromRequest(req);
      if (!buyer) { ApiResponseUtil.unauthorized(res, 'Buyer account not found'); return; }
      if (!mongoose.isValidObjectId(req.params.grantId)) { ApiResponseUtil.badRequest(res, 'Invalid grant'); return; }
      const grant = await OrganizerViewerGrant.findOne({ _id: req.params.grantId, buyerId: buyer._id, status: 'accepted' });
      if (!grant) { ApiResponseUtil.notFound(res, 'Shared dashboard not found'); return; }
      const scope = { status: grant.status, allEvents: grant.allEvents, eventIds: grant.eventIds.map(String), sections: grant.sections };
      if (!grant.sections.includes('events')) { ApiResponseUtil.forbidden(res, 'Section access denied'); return; }
      // Restrict the database query itself, and re-check current ownership on every request.
      const filter: Record<string, unknown> = { vendorId: grant.ownerId };
      if (!grant.allEvents) filter._id = { $in: grant.eventIds };
      const events = await Event.find(filter).select('_id name venue eventDate status').lean();
      const visible = events.filter(event => viewerCanRead(scope, 'GET', 'events', String(event._id)));
      await OrganizerViewerGrantAudit.create({ grantId: grant._id, ownerId: grant.ownerId, actorId: String(buyer._id), actorType: 'buyer', action: 'view', section: 'events', occurredAt: new Date() });
      ApiResponseUtil.success(res, visible);
    } catch (error) { next(error); }
  }
}
