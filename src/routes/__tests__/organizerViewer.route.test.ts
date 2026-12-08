import express from 'express';
import request from 'supertest';
import publicRoutes from '@routes/public.route';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { OrganizerViewerGrantAudit } from '@models/organizerViewerGrantAudit.model';
import { Event } from '@models/event.model';
import { resolvePlanParticipant } from '@utils/planParticipant.util';

jest.mock('@middleware/ticketsAuth.middleware', () => {
  const actual = jest.requireActual('@middleware/ticketsAuth.middleware');
  return { ...actual, authenticatePlanParticipant: (req: any, res: any, next: any) => { req.ticketsUser = { userType: 'buyer', buyerId: 'aaaaaaaaaaaaaaaaaaaaaaaa' }; return req.headers.authorization === 'Bearer buyer' ? next() : res.status(401).json({ message: 'Unauthorized' }); } };
});
jest.mock('@utils/planParticipant.util', () => ({ resolvePlanParticipant: jest.fn() }));
const app = express(); app.use(express.json()); app.use('/api/public', publicRoutes);
const buyer = 'aaaaaaaaaaaaaaaaaaaaaaaa'; const grantId = 'bbbbbbbbbbbbbbbbbbbbbbbb'; const owner = 'cccccccccccccccccccccccc'; const event = 'dddddddddddddddddddddddd';
const base = `/api/public/shared-dashboards/${grantId}`;
const token = { Authorization: 'Bearer buyer' };
const chain = (rows: unknown[]) => ({ select: () => ({ lean: async () => rows }) });
beforeEach(() => {
  jest.restoreAllMocks();
  (resolvePlanParticipant as jest.Mock).mockResolvedValue({ _id: buyer });
  jest.spyOn(OrganizerViewerGrantAudit, 'create').mockResolvedValue({} as any);
});
it('requires a buyer session and blocks all mutations and document paths', async () => {
  await request(app).get(`${base}/sections/events`).expect(401);
  await request(app).post(`${base}/sections/events`).set(token).expect(403);
  await request(app).delete(`${base}/sections/events`).set(token).expect(403);
  await request(app).get(`${base}/sections/downloads`).set(token).expect(400);
  await request(app).get(`${base}/documents/secret`).set(token).expect(404);
});
it('resolves a scoped accepted grant on each request and immediately denies revocation', async () => {
  const accepted = { _id: grantId, ownerId: owner, status: 'accepted', allEvents: false, eventIds: [event], sections: ['events'] };
  const find = jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValueOnce(accepted as any).mockResolvedValueOnce(null);
  const eventFind = jest.spyOn(Event, 'find').mockReturnValue(chain([{ _id: event, name: 'Owned event' }]) as any);
  const res = await request(app).get(`${base}/sections/events`).set(token).expect(200);
  expect(res.body.data.rows).toHaveLength(1);
  expect(find).toHaveBeenCalledWith({
    _id: grantId, buyerId: buyer, status: 'accepted',
    $or: [
      { expiresAt: { $exists: false } },
      { expiresAt: null },
      { expiresAt: { $gt: expect.any(Date) } },
    ],
  });
  expect(eventFind).toHaveBeenCalledWith({ vendorId: owner, _id: { $in: [event] } });
  await request(app).get(`${base}/sections/events`).set(token).expect(404);
});
it('denies a section absent from the accepted grant', async () => {
  jest.spyOn(OrganizerViewerGrant, 'findOne').mockResolvedValue({ sections: ['events'] } as any);
  const find = jest.spyOn(Event, 'find');
  await request(app).get(`${base}/sections/financial`).set(token).expect(403);
  expect(find).not.toHaveBeenCalled();
});
