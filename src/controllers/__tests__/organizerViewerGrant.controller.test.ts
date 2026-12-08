import mongoose from 'mongoose';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { emitToRoom } from '@/realtime/emitter';
import { OrganizerViewerGrantController as Controller } from '../organizerViewerGrant.controller';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { resolveOperatorEventScope } from '@services/operatorEventScope.service';

jest.mock('@/realtime/emitter', () => ({ emitToRoom: jest.fn() }));
jest.mock('@services/operatorEventScope.service', () => ({ resolveOperatorEventScope: jest.fn() }));
const owner = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const other = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const event = 'cccccccccccccccccccccccc';
function request(overrides: any = {}) {
  return { params: { ownerId: owner }, body: {}, ticketsUser: { vendorId: owner, userType: 'vendor' }, ...overrides } as any;
}
function response() {
  const res: any = { req: { originalUrl: '/viewers' }, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  return res;
}
describe('organizer viewer grant owner routes', () => {
  beforeEach(() => { jest.resetAllMocks(); (resolveOperatorEventScope as jest.Mock).mockResolvedValue(null); });
  it('refuses another organizer before reading grants', async () => {
    const find = jest.spyOn(OrganizerViewerGrant, 'find');
    const res = response();
    await Controller.list(request({ ticketsUser: { vendorId: other, userType: 'vendor' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403); expect(find).not.toHaveBeenCalled();
  });
  it('scopes the event picker to the owner and staff assignments', async () => {
    (resolveOperatorEventScope as jest.Mock).mockResolvedValue([event]);
    const lean = jest.fn().mockResolvedValue([]);
    const sort = jest.fn().mockReturnValue({ lean });
    const select = jest.fn().mockReturnValue({ sort });
    const find = jest.spyOn(Event, 'find').mockReturnValue({ select } as any);
    const res = response();
    await Controller.events(request(), res, jest.fn());
    expect(find).toHaveBeenCalledWith({ vendorId: owner, _id: { $in: [event] } });
    expect(res.status).toHaveBeenCalledWith(200);
  });
  it('rejects a different owner before reading the event picker', async () => {
    const find = jest.spyOn(Event, 'find');
    const res = response();
    await Controller.events(request({ ticketsUser: { vendorId: other, userType: 'vendor' } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
    expect(find).not.toHaveBeenCalled();
  });
  it('scopes a restricted staff listing to wholly assigned grants', async () => {
    (resolveOperatorEventScope as jest.Mock).mockResolvedValue([event]);
    const sort = jest.fn().mockResolvedValue([]);
    jest.spyOn(Buyer, 'find').mockReturnValue({ select: () => ({ lean: jest.fn().mockResolvedValue([]) }) } as any);
    const find = jest.spyOn(OrganizerViewerGrant, 'find').mockReturnValue({ sort } as any);
    await Controller.list(request(), response(), jest.fn());
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ ownerId: owner, allEvents: false, eventIds: expect.any(Object) }));
  });
  it('denies a restricted actor an all-events invitation', async () => {
    (resolveOperatorEventScope as jest.Mock).mockResolvedValue([event]);
    const res = response();
    await Controller.invite(request({ body: { buyerId: other, allEvents: true, eventIds: [], sections: ['events'] } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
  });
  it('rejects invalid sections before database writes', async () => {
    const res = response();
    await Controller.invite(request({ body: { buyerId: other, allEvents: true, eventIds: [], sections: ['settings'] } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(400);
  });
  it.each([{ sourceVendorId: null, type: 'buyer', id: other }, { sourceVendorId: event, type: 'vendor', id: event }])('notifies only the revoked recipient actor', async ({ sourceVendorId, type, id }) => {
    const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    jest.spyOn(OrganizerViewerGrant, 'findOneAndUpdate').mockResolvedValue({ _id: event, buyerId: other } as any);
    jest.spyOn(Buyer, 'findById').mockReturnValue({ select: () => ({ session: () => ({ lean: async () => ({ sourceVendorId }) }) }) } as any);
    jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue([] as any);
    const res = response(); await Controller.revoke(request({ params: { ownerId: owner, grantId: event } }), res, jest.fn());
    expect(emitToRoom).toHaveBeenCalledWith(`actor:${type}:${id}`, 'dashboard:access-revoked', { grantId: event });
    expect(res.status).toHaveBeenCalledWith(200);
  });
  it('surfaces a live delivery failure after the grant is revoked', async () => {
    const session = { withTransaction: async (fn: () => Promise<void>) => fn(), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    jest.spyOn(OrganizerViewerGrant, 'findOneAndUpdate').mockResolvedValue({ _id: event, buyerId: other } as any);
    jest.spyOn(Buyer, 'findById').mockReturnValue({ select: () => ({ session: () => ({ lean: async () => ({ sourceVendorId: null }) }) }) } as any);
    jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue([] as any);
    jest.mocked(emitToRoom).mockImplementation(() => { throw new Error('Emitter unavailable'); });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = response(); await Controller.revoke(request({ params: { ownerId: owner, grantId: event } }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(503); expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Access was revoked') }));
  });

});
