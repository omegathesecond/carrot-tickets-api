import { NextFunction, Request, Response } from 'express';
import mongoose from 'mongoose';
import { Event } from '@models/event.model';
import { TicketScan } from '@models/ticketScan.model';
import { TicketSale } from '@models/ticketSale.model';
import { EventFinancialsService } from '@services/eventFinancials.service';
import { AnalyticsService } from '@services/analytics.service';
import { MarketApplication, MarketOpportunity } from '@/marketplace/models';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { VIEWER_SECTIONS } from '@services/organizerViewerScope';
import { liveViewerGrant, viewerCanRead } from '@services/organizerViewerPolicy';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
import { ApiResponseUtil } from '@utils/apiResponse.util';

/** Buyer credentials are never converted to vendor/staff credentials. Every
 * read resolves the current grant and current event ownership in the database. */
export class OrganizerViewerDashboardController {
  static readOnly(req: Request, res: Response, next: NextFunction): void {
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.method !== 'GET') { ApiResponseUtil.forbidden(res, 'Shared dashboards are read-only'); return; }
    next();
  }

  static async section(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const buyer = await resolvePlanParticipant(req);
      if (!buyer) { ApiResponseUtil.unauthorized(res, 'Account not found'); return; }
      const section = req.params.section;
      const grantId = (req as any).viewerGrantId || req.params.grantId;
      if (typeof grantId !== 'string' || !mongoose.isValidObjectId(grantId) || typeof section !== 'string' || !VIEWER_SECTIONS.includes(section as typeof VIEWER_SECTIONS[number])) {
        ApiResponseUtil.badRequest(res, 'Invalid shared dashboard section'); return;
      }
      const page = req.query.page === undefined ? 1 : Number(req.query.page);
      if (!Number.isSafeInteger(page) || page < 1 || page > 100000) { ApiResponseUtil.badRequest(res, 'Invalid page'); return; }
      const grant = await OrganizerViewerGrant.findOne({ _id: grantId, buyerId: buyer._id, status: 'accepted', ...liveViewerGrant() });
      if (!grant) { ApiResponseUtil.notFound(res, 'Shared dashboard not found or access revoked'); return; }
      if (!grant.sections.includes(section)) { ApiResponseUtil.forbidden(res, 'Section access denied'); return; }
      const filter: Record<string, unknown> = { vendorId: grant.ownerId };
      if (!grant.allEvents) filter._id = { $in: grant.eventIds };
      // Resolve from Event, never trust a stored ID after ownership changes.
      const events = await Event.find(filter).select('_id name venue eventDate startTime endTime isMultiDay eventLocation category description status currency capacity totalTicketsSold posterUrl thumbnailUrl ticketTypes.quantity').lean();
      const scope = { status: grant.status, allEvents: grant.allEvents, eventIds: grant.eventIds.map(String), sections: grant.sections, expiresAt: grant.expiresAt };
      const visible = events.filter(event => viewerCanRead(scope, req.method, section, String(event._id)));
      const eventId = req.query.eventId;
      if (eventId !== undefined && (typeof eventId !== 'string' || !visible.some(event => String(event._id) === eventId))) { ApiResponseUtil.forbidden(res, 'Event access denied'); return; }
      const selected = eventId ? visible.filter(event => String(event._id) === eventId) : visible;
      const eventIds = selected.map(event => event._id);
      const dataFilter = { vendorId: grant.ownerId, eventId: { $in: eventIds } };
      const limit = 50;
      const skip = (page - 1) * limit;
      let rows: unknown[];
      let total: number;
      if (section === 'events') {
        rows = selected.slice(skip, skip + limit);
        total = selected.length;
      } else if (section === 'applications') {
        const opportunityFilter: Record<string, unknown> = { organiserId: grant.ownerId };
        opportunityFilter.eventId = { $in: eventIds };
        const opportunities = await MarketOpportunity.find(opportunityFilter).select('_id').lean();
        const applicationFilter = { organiserId: grant.ownerId, opportunityId: { $in: opportunities.map(item => item._id) } };
        rows = await MarketApplication.find(applicationFilter)
          .select('_id opportunityId stallType status paymentStatus profile.businessName profile.contactName profile.email profile.phone createdAt')
          .sort({ createdAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
        total = await MarketApplication.countDocuments(applicationFilter);
      } else if (section === 'attendance') {
        rows = await TicketScan.find(dataFilter)
          .select('_id ticketId eventId isValid scanResult scannedAt createdAt')
          .populate({ path: 'ticketId', select: 'ticketId', match: { vendorId: grant.ownerId, eventId: { $in: eventIds } } })
          .sort({ scannedAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
        total = await TicketScan.countDocuments(dataFilter);
      } else if (section === 'dashboard' || section === 'reports') {
        if (typeof eventId !== 'string') { ApiResponseUtil.badRequest(res, 'Select an event'); return; }
        const analyticsQuery = { vendorId: String(grant.ownerId), eventId, isSuperAdmin: false };
        const revenue = await AnalyticsService.getRevenueStats(analyticsQuery);
        if (section === 'dashboard') {
          const stats = await AnalyticsService.getDashboardStats(analyticsQuery);
          rows = [{ stats: { totalRevenue: stats.totalRevenue, ticketsSold: stats.ticketsSold, activeEvents: stats.activeEvents, todayScans: stats.todayScans }, revenue }];
        } else rows = [revenue];
        total = 1;
      } else if (section === 'financial') {
        if (typeof eventId !== 'string') { ApiResponseUtil.badRequest(res, 'Select an event'); return; }
        rows = [await EventFinancialsService.getEventFinancials(eventId, String(grant.ownerId), false)];
        total = 1;
      } else {
        const projection = '_id saleId eventId customerName customerPhone quantity totalAmount currency settlementCurrency amountCharged paymentStatus paymentMethod soldAt createdAt channel';
        const saleFilter = { ...dataFilter, paymentStatus: 'completed' };
        rows = await TicketSale.find(saleFilter).select(projection).sort({ soldAt: -1, _id: -1 }).skip(skip).limit(limit).lean();
        total = await TicketSale.countDocuments(saleFilter);
      }
      await OrganizerViewerGrantAudit.create({ grantId: grant._id, ownerId: grant.ownerId, actorId: String(buyer.sourceVendorId || buyer._id), actorType: (req as any).ticketsUser?.userType, action: 'view', section, occurredAt: new Date() });
      ApiResponseUtil.success(res, { section, rows, total, page, limit, events: visible.map(event => ({ _id: event._id, name: event.name })) });
    } catch (error) { next(error); }
  }
}
