import { OrganizerViewerDashboardController as Controller } from '../organizerViewerDashboard.controller';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { Event } from '@models/event.model';
import { TicketSale } from '@models/ticketSale.model';
import { EventFinancialsService } from '@services/eventFinancials.service';
import { AnalyticsService } from '@services/analytics.service';
import { TicketScan } from '@models/ticketScan.model';
import { MarketApplication, MarketOpportunity } from '@/marketplace/models';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
jest.mock('@utils/planParticipant.util', () => ({ resolvePlanParticipant: jest.fn() }));
const buyerId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const grantId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ownerId = 'cccccccccccccccccccccccc';
const eventId = 'dddddddddddddddddddddddd';
const request = (section = 'events') => ({ method: 'GET', ticketsUser: { userType: 'buyer' }, query: {}, params: { grantId, section } } as any);
const response = () => ({ req: { originalUrl: '/' }, setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as any);
const chain = (rows: unknown[]) => { const q: any = {}; for (const key of ['select', 'populate', 'sort', 'skip', 'limit']) q[key] = jest.fn(() => q); q.lean = jest.fn(async () => rows); return q; };
const grant = () => ({ _id: grantId, ownerId, status: 'accepted', allEvents: false, eventIds: [eventId], sections: ['events', 'dashboard', 'applications', 'attendance', 'reports', 'ticket_sales', 'financial'] });

describe('shared dashboard live grant and data scope', () => {
  beforeEach(() => {
    jest.restoreAllMocks(); (resolvePlanParticipant as jest.Mock).mockResolvedValue({ _id: buyerId });
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue(grant() as any);
    jest.spyOn(Event, 'find').mockReturnValue(chain([{ _id: eventId, name: 'Granted event' }]));
    jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue({} as any);
  });
  it('resolves the accepted grant for this buyer and checks current event ownership', async () => {
    const res = response(); await Controller.section(request(), res, jest.fn());
    expect(OrganizerViewerGrant.findOne).toHaveBeenCalledWith(expect.objectContaining({ _id: grantId, buyerId, status: 'accepted' , $or: expect.any(Array) }));
    expect(Event.find).toHaveBeenCalledWith({ vendorId: ownerId, _id: { $in: [eventId] } });
    expect(OrganizerViewerGrantAudit.create).toHaveBeenCalledWith(expect.objectContaining({ grantId, ownerId, actorId: buyerId, action: 'view', section: 'events' }));
  });
  it('rejects a wrong recipient, unaccepted or revoked grant without reading data', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue(null);
    const res = response(); await Controller.section(request(), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404); expect(Event.find).not.toHaveBeenCalled();
  });
  it('rechecks revocation on the next request with the same identity', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValueOnce(grant() as any).mockResolvedValueOnce(null);
    await Controller.section(request(), response(), jest.fn());
    const res = response(); await Controller.section(request(), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404); expect(Event.find).toHaveBeenCalledTimes(1);
  });
  it('rejects a section that was not granted before any data query', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue({ ...grant(), sections: ['events'] } as any);
    const res = response(); await Controller.section(request('financial'), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403); expect(Event.find).not.toHaveBeenCalled();
  });
  it.each(['ticket_sales'])('scopes %s records to owner AND currently owned selected events', async section => {
    const q = chain([]); const find = jest.spyOn(TicketSale, 'find').mockReturnValue(q);
    jest.spyOn(TicketSale, 'countDocuments').mockResolvedValue(0 as never);
    await Controller.section(request(section), response(), jest.fn());
    expect(find).toHaveBeenCalledWith({ vendorId: ownerId, eventId: { $in: [eventId] }, ...(section === 'ticket_sales' ? { paymentStatus: 'completed' } : {}) });
    expect(q.select.mock.calls[0][0]).not.toMatch(/pdf|walletTransaction|Reference|registrations/);
  });
  it('does not read data for an event transferred to another owner', async () => {
    jest.spyOn(Event, 'find').mockReturnValue(chain([]));
    const find = jest.spyOn(TicketSale, 'find').mockReturnValue(chain([]));
    jest.spyOn(TicketSale, 'countDocuments').mockResolvedValue(0 as never);
    await Controller.section(request('ticket_sales'), response(), jest.fn());
    expect(find).toHaveBeenCalledWith({ vendorId: ownerId, eventId: { $in: [] }, paymentStatus: 'completed' });
  });
  it('requires a granted event and resolves financials under the owner identity', async () => {
    const fin = jest.spyOn(EventFinancialsService, 'getEventFinancials').mockResolvedValue({} as any);
    const req = request('financial'); req.query.eventId = eventId;
    await Controller.section(req, response(), jest.fn());
    expect(fin).toHaveBeenCalledWith(eventId, ownerId, false);
    const missing = response(); await Controller.section(request('financial'), missing, jest.fn());
    expect(missing.status).toHaveBeenCalledWith(400);
    const denied = request('financial'); denied.query.eventId = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const deniedRes = response(); await Controller.section(denied, deniedRes, jest.fn());
    expect(deniedRes.status).toHaveBeenCalledWith(403); expect(fin).toHaveBeenCalledTimes(1);
  });
  it('scopes attendance scans and ticket code lookup to the owner and shared events', async () => {
    const q = chain([]); const find = jest.spyOn(TicketScan, 'find').mockReturnValue(q);
    jest.spyOn(TicketScan, 'countDocuments').mockResolvedValue(0 as never);
    await Controller.section(request('attendance'), response(), jest.fn());
    expect(find).toHaveBeenCalledWith({ vendorId: ownerId, eventId: { $in: [eventId] } });
    expect(q.select.mock.calls[0][0]).not.toMatch(/pdf|registration/);
    expect(q.populate).toHaveBeenCalledWith({ path: 'ticketId', select: 'ticketId', match: { vendorId: ownerId, eventId: { $in: [eventId] } } });
  });
  it('scopes applications through owner-owned opportunities and omits proof/certificates', async () => {
    const opportunityId = 'eeeeeeeeeeeeeeeeeeeeeeee';
    const opportunities = jest.spyOn(MarketOpportunity, 'find').mockReturnValue(chain([{ _id: opportunityId }]));
    const q = chain([]); const applications = jest.spyOn(MarketApplication, 'find').mockReturnValue(q);
    jest.spyOn(MarketApplication, 'countDocuments').mockResolvedValue(0 as never);
    await Controller.section(request('applications'), response(), jest.fn());
    expect(opportunities).toHaveBeenCalledWith({ organiserId: ownerId, eventId: { $in: [eventId] } });
    expect(applications).toHaveBeenCalledWith({ organiserId: ownerId, opportunityId: { $in: [opportunityId] } });
    expect(q.select.mock.calls[0][0]).not.toMatch(/(?:^|\s)(?:paymentProof|certificates|terms|file)(?:[.\s]|$)/);
  });
  it('does not expose non-event opportunities even when all events are shared', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue({ ...grant(), allEvents: true, eventIds: [] } as any);
    const opportunities = jest.spyOn(MarketOpportunity, 'find').mockReturnValue(chain([]));
    jest.spyOn(MarketApplication, 'find').mockReturnValue(chain([]));
    jest.spyOn(MarketApplication, 'countDocuments').mockResolvedValue(0 as never);
    await Controller.section(request('applications'), response(), jest.fn());
    expect(opportunities).toHaveBeenCalledWith({ organiserId: ownerId, eventId: { $in: [eventId] } });
  });
  it.each(['dashboard', 'reports'])('requires a granted event for %s analytics', async section => {
    const revenue = jest.spyOn(AnalyticsService, 'getRevenueStats').mockResolvedValue({} as any);
    const stats = jest.spyOn(AnalyticsService, 'getDashboardStats').mockResolvedValue({ totalRevenue: 1, ticketsSold: 1, activeEvents: 1, todayScans: 1, recentActivity: { secret: true } } as any);
    const req = request(section); req.query.eventId = eventId; const res = response();
    await Controller.section(req, res, jest.fn());
    expect(revenue).toHaveBeenCalledWith({ vendorId: ownerId, eventId, isSuperAdmin: false });
    if (section === 'dashboard') {
      expect(stats).toHaveBeenCalledWith({ vendorId: ownerId, eventId, isSuperAdmin: false });
      expect(JSON.stringify(res.json.mock.calls)).not.toContain('secret');
    }
    const missing = response(); await Controller.section(request(section), missing, jest.fn()); expect(missing.status).toHaveBeenCalledWith(400);
    const wrong = request(section); wrong.query.eventId = 'eeeeeeeeeeeeeeeeeeeeeeee'; const denied = response(); await Controller.section(wrong, denied, jest.fn()); expect(denied.status).toHaveBeenCalledWith(403);
  });
  it('propagates audit failures without returning successful data', async () => {
    const error = new Error('audit failed'); jest.spyOn(OrganizerViewerGrantAudit, 'create').mockRejectedValue(error as never);
    const next = jest.fn(); const res = response(); await Controller.section(request(), res, next);
    expect(next).toHaveBeenCalledWith(error); expect(res.json).not.toHaveBeenCalled();
  });
  it.each(['downloads', 'settings', 'users', 'withdrawals'])('has no read capability for %s', async section => {
    const res = response(); await Controller.section(request(section), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400); expect(Event.find).not.toHaveBeenCalled();
  });
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])('rejects %s at the entire viewer namespace', method => {
    const res = response(); const next = jest.fn(); Controller.readOnly({ method } as any, res, next);
    expect(res.status).toHaveBeenCalledWith(403); expect(next).not.toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  });
});
