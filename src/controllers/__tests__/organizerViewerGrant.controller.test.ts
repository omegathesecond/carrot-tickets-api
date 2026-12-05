import { OrganizerViewerGrantController as Controller } from '../organizerViewerGrant.controller';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { resolveOperatorEventScope } from '@services/operatorEventScope.service';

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
  it('scopes a restricted staff listing to wholly assigned grants', async () => {
    (resolveOperatorEventScope as jest.Mock).mockResolvedValue([event]);
    const sort = jest.fn().mockResolvedValue([]);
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
});
