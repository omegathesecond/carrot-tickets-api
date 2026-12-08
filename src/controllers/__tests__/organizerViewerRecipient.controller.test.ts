import mongoose from 'mongoose';
import { OrganizerViewerRecipientController as Controller } from '../organizerViewerRecipient.controller';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
import { Notification } from '@models/notification.model';
import { NotificationService } from '@services/notification.service';
import { Event } from '@models/event.model';
import { Vendor } from '@models/vendor.model';

jest.mock('@utils/planParticipant.util', () => ({ resolvePlanParticipant: jest.fn() }));
const buyerId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const grantId = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ownerId = 'cccccccccccccccccccccccc';
const req = () => ({ params: { grantId }, ticketsUser: { buyerId, userType: 'buyer' } } as any);
const res = () => ({ req: { originalUrl: '/' }, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as any);

describe('viewer invitation recipient', () => {
  beforeEach(() => { jest.restoreAllMocks(); jest.spyOn(Notification, 'updateMany').mockResolvedValue({ modifiedCount: 1 } as any); jest.spyOn(Vendor, 'findById').mockReturnValue({ select: () => ({ lean: async () => ({ businessName: 'Example organizer' }) }) } as any); (resolvePlanParticipant as jest.Mock).mockResolvedValue({ _id: buyerId }); });
  it('lists only invitations for the authenticated buyer', async () => {
    const find = jest.spyOn(OrganizerViewerGrant, 'find').mockReturnValue({ sort: jest.fn().mockResolvedValue([]) } as any);
    await Controller.invitations(req(), res(), jest.fn());
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ buyerId, status: 'invited' , $or: expect.any(Array) }));
  });
  it('lists only accepted shared dashboards for the authenticated buyer', async () => {
    const find = jest.spyOn(OrganizerViewerGrant, 'find').mockReturnValue({ sort: jest.fn().mockResolvedValue([]) } as any);
    await Controller.dashboards(req(), res(), jest.fn());
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ buyerId, status: 'accepted' , $or: expect.any(Array) }));
  });
  it('includes only the owner’s granted event names and posters in an invitation', async () => {
    const eventId = 'dddddddddddddddddddddddd';
    jest.spyOn(OrganizerViewerGrant, 'find').mockReturnValue({ sort: jest.fn().mockResolvedValue([{ ownerId, allEvents: false, eventIds: [eventId], toObject: () => ({ _id: grantId }) }]) } as any);
    const lean = jest.fn().mockResolvedValue([{ _id: eventId, name: 'Concert', posterUrl: 'https://example.com/poster.jpg' }]);
    const find = jest.spyOn(Event, 'find').mockReturnValue({ select: () => ({ sort: () => ({ lean }) }) } as any);
    const response = res();
    await Controller.invitations(req(), response, jest.fn());
    expect(find).toHaveBeenCalledWith({ vendorId: ownerId, _id: { $in: [eventId] } });
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ events: [expect.objectContaining({ name: 'Concert', posterUrl: 'https://example.com/poster.jpg' })] })] }));
  });
  it('accepts only the buyer’s currently invited grant and records the actor atomically', async () => {
    const session = { withTransaction: jest.fn(async fn => fn()), endSession: jest.fn() };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(session as any);
    const update = jest.spyOn(OrganizerViewerGrant, 'findOneAndUpdate').mockResolvedValue({ _id: grantId, ownerId } as any);
    const audit = jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue([] as any);
    const notification = jest.spyOn(NotificationService, 'create').mockResolvedValue(null);
    await Controller.accept(req(), res(), jest.fn());
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ _id: grantId, buyerId, status: 'invited' , $or: expect.any(Array) }), expect.anything(), expect.objectContaining({ session }));
    expect(audit).toHaveBeenCalledWith([expect.objectContaining({ grantId, ownerId, actorId: buyerId, action: 'accept' })], { session });
    expect(Notification.updateMany).toHaveBeenCalledWith({ recipientType: 'buyer', recipientId: buyerId, type: 'dashboard_viewer_invite', 'data.grantId': grantId }, { $set: { 'data.invitationDecision': 'accepted', readAt: expect.any(Date) } }, { session });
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
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ _id: grantId, buyerId, status: 'invited' , $or: expect.any(Array) }), { $set: { status: 'rejected' } }, expect.objectContaining({ session }));
    expect(audit).toHaveBeenCalledWith([expect.objectContaining({ action: 'reject', actorId: buyerId })], { session });
  });

});
