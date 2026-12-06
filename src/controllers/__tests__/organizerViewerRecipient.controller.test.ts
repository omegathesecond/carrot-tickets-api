import mongoose from 'mongoose';
import { OrganizerViewerRecipientController as Controller } from '../organizerViewerRecipient.controller';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { resolveBuyerFromRequest } from '@utils/buyerRequest.util';
import { NotificationService } from '@services/notification.service';

jest.mock('@utils/buyerRequest.util', () => ({ resolveBuyerFromRequest: jest.fn() }));
const buyerId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const grantId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ownerId = 'cccccccccccccccccccccccc';
const req = () => ({ params: { grantId }, ticketsUser: { buyerId } } as any);
const res = () => ({ req: { originalUrl: '/' }, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as any);

describe('viewer invitation recipient', () => {
  beforeEach(() => { jest.restoreAllMocks(); (resolveBuyerFromRequest as jest.Mock).mockResolvedValue({ _id: buyerId }); });
  it('lists only invitations for the authenticated buyer', async () => {
    const find = jest.spyOn(OrganizerViewerGrant, 'find').mockReturnValue({ sort: jest.fn().mockResolvedValue([]) } as any);
    await Controller.invitations(req(), res(), jest.fn());
    expect(find).toHaveBeenCalledWith({ buyerId, status: 'invited' });
  });
  it('lists only accepted shared dashboards for the authenticated buyer', async () => {
    const find = jest.spyOn(OrganizerViewerGrant, 'find').mockReturnValue({ sort: jest.fn().mockResolvedValue([]) } as any);
    await Controller.dashboards(req(), res(), jest.fn());
    expect(find).toHaveBeenCalledWith({ buyerId, status: 'accepted' });
  });
  it('accepts only the buyer’s currently invited grant and records the actor atomically', async () => {
    const session = { withTransaction: jest.fn(async fn => fn()), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    const update = jest.spyOn(OrganizerViewerGrant, 'findOneAndUpdate').mockResolvedValue({ _id: grantId, ownerId } as any);
    const audit = jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue([] as any);
    const notification = jest.spyOn(NotificationService, 'create').mockResolvedValue(null);
    await Controller.accept(req(), res(), jest.fn());
    expect(update).toHaveBeenCalledWith({ _id: grantId, buyerId, status: 'invited' }, expect.anything(), expect.objectContaining({ session }));
    expect(audit).toHaveBeenCalledWith([expect.objectContaining({ grantId, ownerId, actorId: buyerId, action: 'accept' })], { session });
    expect(notification).toHaveBeenCalledWith('vendor', ownerId, 'dashboard_viewer_accepted', expect.any(String), expect.any(String), expect.objectContaining({ grantId, actorId: buyerId }), session);
  });
  it('does not accept another buyer’s or a revoked invitation', async () => {
    const session = { withTransaction: jest.fn(async fn => fn()), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    jest.spyOn(OrganizerViewerGrant, 'findOneAndUpdate').mockResolvedValue(null);
    const audit = jest.spyOn(OrganizerViewerGrantAudit, 'create');
    const response = res();
    await Controller.accept(req(), response, jest.fn());
    expect(response.status).toHaveBeenCalledWith(404);
    expect(audit).not.toHaveBeenCalled();
  });
  it('rejects only a pending invitation belonging to the buyer without activating access', async () => {
    const session = { withTransaction: jest.fn(async fn => fn()), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    const update = jest.spyOn(OrganizerViewerGrant, 'findOneAndUpdate').mockResolvedValue({ _id: grantId, ownerId } as any);
    const audit = jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue([] as any);
    await Controller.reject(req(), res(), jest.fn());
    expect(update).toHaveBeenCalledWith({ _id: grantId, buyerId, status: 'invited' }, { $set: { status: 'rejected' } }, expect.objectContaining({ session }));
    expect(audit).toHaveBeenCalledWith([expect.objectContaining({ action: 'reject', actorId: buyerId })], { session });
  });

});
