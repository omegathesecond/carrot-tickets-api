import { OrganizerViewerDashboardController as Controller } from '../organizerViewerDashboard.controller';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { Event } from '@models/event.model';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
jest.mock('@utils/buyerRequest.util', () => ({ resolveBuyerFromRequest: jest.fn() }));
const buyerId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const grantId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ownerId = 'cccccccccccccccccccccccc';
const eventId = 'dddddddddddddddddddddddd';
const request = () => ({ params: { grantId } } as any);
const response = () => ({ req: { originalUrl: '/' }, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as any);

describe('shared dashboard events', () => {
  beforeEach(() => { jest.restoreAllMocks(); (resolveBuyerFromRequest as jest.Mock).mockResolvedValue({ _id: buyerId }); });
  it('resolves an accepted grant for the buyer and filters by owner and selected events', async () => {
    const grant = { _id: grantId, ownerId, status: 'accepted', allEvents: false, eventIds: [eventId], sections: ['events'] };
    const findGrant = jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue(grant as any);
    const findEvents = jest.spyOn(Event, 'find').mockReturnValue({ select: () => ({ lean: async () => [{ _id: eventId }] }) } as any);
    const audit = jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue({} as any);
    await Controller.events(request(), response(), jest.fn());
    expect(findGrant).toHaveBeenCalledWith({ _id: grantId, buyerId, status: 'accepted' });
    expect(findEvents).toHaveBeenCalledWith({ vendorId: ownerId, _id: { $in: [eventId] } });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ grantId, ownerId, actorId: buyerId, action: 'view', section: 'events' }));
  });
  it('rejects a missing, unaccepted, revoked or another buyer’s grant', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue(null);
    const findEvents = jest.spyOn(Event, 'find');
    const res = response(); await Controller.events(request(), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(404); expect(findEvents).not.toHaveBeenCalled();
  });
  it('denies a section absent from the grant', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue({ sections: ['reports'], eventIds: [] } as any);
    const findEvents = jest.spyOn(Event, 'find');
    const res = response(); await Controller.events(request(), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403); expect(findEvents).not.toHaveBeenCalled();
  });
  it('propagates audit failure instead of returning data', async () => {
    jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue({ _id: grantId, ownerId, status: 'accepted', allEvents: true, eventIds: [], sections: ['events'] } as any);
    jest.spyOn(Event, 'find').mockReturnValue({ select: () => ({ lean: async () => [] }) } as any);
    const error = new Error('audit failed'); jest.spyOn(OrganizerViewerGrantAudit, 'create').mockRejectedValue(error as never);
    const next = jest.fn(); const res = response(); await Controller.events(request(), res, next);
    expect(next).toHaveBeenCalledWith(error); expect(res.json).not.toHaveBeenCalled();
  });
});
