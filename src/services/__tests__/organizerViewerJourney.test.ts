import { migrateViewerGrantIndex } from '@/scripts/migrate-viewer-grant-index';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { connectLedgerTestDb, clearTestDb, disconnectTestDb } from '@/__tests__/helpers/mongo';
import { Vendor } from '@models/vendor.model';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { OrganizerViewerGrant } from '@models/organizerViewerGrant.model';
import { Notification } from '@models/notification.model';
import { OrganizerViewerGrantController } from '@controllers/organizerViewerGrant.controller';
import { TicketsAuthService } from '@services/ticketsAuth.service';
import { OrganizerViewerSessionService } from '@services/organizerViewerSession.service';
import { resolvePlanParticipant } from '@utils/planParticipant.util';
import { JWT_SECRET } from '@config/jwt.config';
import publicRoutes from '@routes/public.route';

const ids = Object.fromEntries(['owner', 'organizer', 'otherOwner', 'buyer', 'event', 'otherEvent'].map(key => [key, new mongoose.Types.ObjectId()]));
const claims = (type: 'buyer' | 'vendor', id: mongoose.Types.ObjectId) => ({ app: 'tickets', userType: type, authVersion: 1, ...(type === 'buyer' ? { buyerId: String(id) } : { vendorId: String(id) }) });
const token = (type: 'buyer' | 'vendor', id: mongoose.Types.ObjectId) => jwt.sign(claims(type, id), JWT_SECRET, { expiresIn: '15m' });
const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });
const app = express(); app.use(express.json()); app.use('/api/public', publicRoutes);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.statusCode || 500).json({ success: false, message: error.message }));
async function grantFor(type: 'buyer' | 'vendor') {
  const user = await TicketsAuthService.validateSession(claims(type, ids[type === 'buyer' ? 'buyer' : 'organizer']!));
  const req: any = { ticketsUser: user };
  const participant = await resolvePlanParticipant(req);
  const grant = await OrganizerViewerGrant.create({ ownerId: ids.owner, buyerId: participant!._id, status: 'accepted', allEvents: false, eventIds: [ids.event], sections: ['events', 'reports'], invitedAt: new Date(), acceptedAt: new Date() });
  return { req, grant, participant };
}
async function viewerFor(type: 'buyer' | 'vendor') {
  const setup = await grantFor(type);
  const handoff = await OrganizerViewerSessionService.mint(setup.req, String(setup.grant._id));
  return { ...setup, handoff, ...await OrganizerViewerSessionService.exchange(handoff) };
}

beforeAll(async () => { await connectLedgerTestDb(); }, 120000);
afterEach(clearTestDb);
afterAll(disconnectTestDb);
beforeEach(async () => {
  await Vendor.collection.insertMany(['owner', 'organizer', 'otherOwner'].map(key => ({ _id: ids[key], businessName: key, slug: key, operatorType: 'events', isActive: true, authVersion: 1, apps: { tickets: { enabled: true } } })));
  await Buyer.collection.insertOne({ _id: ids.buyer, name: 'Buyer', email: 'viewer@example.test', authVersion: 1 });
  await Event.collection.insertMany([{ _id: ids.event, eventId: 'shared-concert', vendorId: ids.owner, name: 'Shared concert', posterUrl: 'https://example.test/poster.jpg' }, { _id: ids.otherEvent, eventId: 'private-concert', vendorId: ids.otherOwner, name: 'Private concert' }]);
});

it('invites an organizer once, notifies their existing account, accepts atomically and opens their scoped dashboard', async () => {
  const user = await TicketsAuthService.validateSession(claims('vendor', ids.owner!));
  const req: any = { params: { ownerId: String(ids.owner) }, ticketsUser: user, body: { recipientVendorId: String(ids.organizer), allEvents: false, eventIds: [String(ids.event)], sections: ['events'] } };
  let status = 0; let body: any;
  const response: any = { req: { originalUrl: '/' }, status: (value: number) => { status = value; return response; }, json: (value: any) => { body = value; return response; } };
  const next = jest.fn();
  await OrganizerViewerGrantController.invite(req, response, next);
  expect(next).not.toHaveBeenCalled(); expect(status).toBe(201);
  const grantId = String(body.data._id);
  const inbox = await Notification.findOne({ recipientType: 'vendor', recipientId: String(ids.organizer) }).lean();
  expect(inbox?.type).toBe('dashboard_viewer_invite'); expect(inbox?.data).toMatchObject({ actorId: String(ids.owner), posterUrl: 'https://example.test/poster.jpg' });
  await OrganizerViewerGrantController.invite(req, response, next);
  expect(status).toBe(409); expect(await OrganizerViewerGrant.countDocuments()).toBe(1);
  const auth = bearer(token('vendor', ids.organizer!));
  const invites = await request(app).get('/api/public/dashboard-invitations').set(auth).expect(200);
  expect(invites.body.data[0]).toMatchObject({ owner: { name: 'owner' }, events: [{ name: 'Shared concert' }] });
  await request(app).post(`/api/public/dashboard-invitations/${grantId}/accept`).set(auth).expect(200);
  expect(await Notification.countDocuments({ recipientType: 'vendor', recipientId: String(ids.owner), type: 'dashboard_viewer_accepted' })).toBe(1);
  expect((await Notification.findById(inbox!._id).lean())?.data).toMatchObject({ invitationDecision: 'accepted' });
  const dashboards = await request(app).get('/api/public/shared-dashboards').set(auth).expect(200);
  expect(dashboards.body.data[0].events).toHaveLength(1);
  const minted = await request(app).post(`/api/public/shared-dashboards/${grantId}/handoff`).set(auth).expect(200);
  const opened = await request(app).post('/api/public/viewer-session/exchange').send({ handoff: minted.body.data.handoff }).expect(200);
  await request(app).get('/api/public/viewer-session/sections/events').set(bearer(opened.body.data.token)).expect(200);
  expect(await Buyer.countDocuments({ sourceVendorId: ids.organizer })).toBe(1);
  expect(await Vendor.countDocuments()).toBe(3);
});

it('lets a buyer reject without gaining access or notifying the owner of acceptance', async () => {
  const { grant } = await grantFor('buyer');
  await OrganizerViewerGrant.updateOne({ _id: grant._id }, { status: 'invited' });
  const notice = await Notification.create({ recipientType: 'buyer', recipientId: String(ids.buyer), type: 'dashboard_viewer_invite', title: 'Viewer invite', body: 'Event invitation', data: { grantId: String(grant._id) } });
  await request(app).post(`/api/public/dashboard-invitations/${grant._id}/reject`).set(bearer(token('buyer', ids.buyer!))).expect(200);
  await request(app).post(`/api/public/shared-dashboards/${grant._id}/handoff`).set(bearer(token('buyer', ids.buyer!))).expect(403);
  expect(await Notification.countDocuments({ type: 'dashboard_viewer_accepted' })).toBe(0);
  expect((await Notification.findById(notice._id).lean())?.data).toMatchObject({ invitationDecision: 'rejected' });
});

it.each(['buyer', 'vendor'] as const)('does not mint owner credentials for a %s viewer and blocks writes, ungranted sections and other-owner events', async type => {
  const { token: scoped } = await viewerFor(type);
  await expect(TicketsAuthService.verifyAndResolveSession(scoped)).rejects.toThrow();
  const auth = bearer(scoped);
  const read = await request(app).get('/api/public/viewer-session/sections/events').set(auth).expect(200);
  expect(read.body.data.rows.map((row: any) => row.name)).toEqual(['Shared concert']);
  for (const method of ['post', 'put', 'patch', 'delete'] as const) await request(app)[method]('/api/public/viewer-session/sections/events').set(auth).expect(403);
  await request(app).get('/api/public/viewer-session/sections/financial').set(auth).expect(403);
  await request(app).get(`/api/public/viewer-session/sections/events?eventId=${ids.otherEvent}`).set(auth).expect(403);
});

it('rejects replay, wrong purpose, expiration, forgery and an unaccepted invitation', async () => {
  const { req, grant, handoff, token: scoped } = await viewerFor('buyer');
  await expect(OrganizerViewerSessionService.exchange(handoff)).rejects.toThrow('already used');
  await expect(OrganizerViewerSessionService.exchange(scoped)).rejects.toThrow('expired');
  const expired = jwt.sign({ purpose: 'viewer-handoff', grantId: String(grant._id), actor: claims('buyer', ids.buyer!) }, JWT_SECRET, { audience: 'carrot-organizer-viewer', jwtid: 'expired', expiresIn: -1 });
  await expect(OrganizerViewerSessionService.exchange(expired)).rejects.toThrow('expired');
  await expect(OrganizerViewerSessionService.exchange(handoff + 'x')).rejects.toThrow('expired');
  await OrganizerViewerGrant.updateOne({ _id: grant._id }, { status: 'invited' });
  await expect(OrganizerViewerSessionService.mint(req, String(grant._id))).rejects.toThrow('removed');
});

it.each(['revoke', 'expiry', 'credentials', 'ownership'] as const)('rechecks %s on an already issued viewer session', async change => {
  const { token: scoped, grant } = await viewerFor('buyer');
  if (change === 'revoke') await OrganizerViewerGrant.updateOne({ _id: grant._id }, { status: 'revoked' });
  if (change === 'expiry') await OrganizerViewerGrant.updateOne({ _id: grant._id }, { expiresAt: new Date(Date.now() - 1000) });
  if (change === 'credentials') await Buyer.updateOne({ _id: ids.buyer }, { $inc: { authVersion: 1 } });
  if (change === 'ownership') await Event.collection.updateOne({ _id: ids.event }, { $set: { vendorId: ids.otherOwner } });
  const read = await request(app).get('/api/public/viewer-session/sections/events').set(bearer(scoped));
  if (change === 'ownership') { expect(read.status).toBe(200); expect(read.body.data.rows).toEqual([]); }
  else expect([401, 403]).toContain(read.status);
});

it('does not allow another buyer to accept, mint or read the recipient’s grant', async () => {
  const { grant } = await grantFor('vendor');
  await OrganizerViewerGrant.updateOne({ _id: grant._id }, { status: 'invited' });
  const auth = bearer(token('buyer', ids.buyer!));
  await request(app).post(`/api/public/dashboard-invitations/${grant._id}/accept`).set(auth).expect(404);
  await request(app).post(`/api/public/shared-dashboards/${grant._id}/handoff`).set(auth).expect(403);
});

it('allows exactly one concurrent exchange of a one-time dashboard handoff', async () => {
  const { req, grant } = await grantFor('buyer');
  const handoff = await OrganizerViewerSessionService.mint(req, String(grant._id));
  const results = await Promise.allSettled([OrganizerViewerSessionService.exchange(handoff), OrganizerViewerSessionService.exchange(handoff)]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
});

it('rejects an organizer viewer after their existing account is disabled', async () => {
  const { token: scoped } = await viewerFor('vendor');
  await Vendor.updateOne({ _id: ids.organizer }, { isActive: false });
  await request(app).get('/api/public/viewer-session/sections/events').set(bearer(scoped)).expect(401);
});


async function inviteEvents(eventIds: string[], allEvents = false) {
  const user = await TicketsAuthService.validateSession(claims('vendor', ids.owner!));
  let status = 0;
  const res: any = { req: { originalUrl: '/' }, status: (value: number) => { status = value; return res; }, json: () => res };
  const next = jest.fn();
  await OrganizerViewerGrantController.invite({ params: { ownerId: String(ids.owner) }, ticketsUser: user, body: { buyerId: String(ids.buyer), allEvents, eventIds, sections: ['events'] } } as any, res, next);
  expect(next).not.toHaveBeenCalled(); return status;
}
it('allows separate event grants, rejects concurrent overlap and permits reinvitation after expiry', async () => {
  const second = new mongoose.Types.ObjectId();
  await Event.collection.insertOne({ _id: second, vendorId: ids.owner, eventId: 'second-shared', name: 'Second concert' });
  expect(await inviteEvents([String(ids.event)])).toBe(201);
  expect(await inviteEvents([String(second)])).toBe(201);
  expect(await inviteEvents([], true)).toBe(409);
  await OrganizerViewerGrant.updateMany({}, { expiresAt: new Date(Date.now() - 1000) });
  const result = await Promise.all([inviteEvents([String(ids.event)]), inviteEvents([String(ids.event)])]);
  expect(result.sort()).toEqual([201, 409]);
  expect(await OrganizerViewerGrant.countDocuments({ expiresAt: { $exists: false } })).toBe(1);
});

it('removes only the obsolete viewer uniqueness index before accepting separate events', async () => {
  await OrganizerViewerGrant.collection.createIndex({ ownerId: 1, buyerId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['invited', 'accepted'] } } });
  await migrateViewerGrantIndex(); await migrateViewerGrantIndex();
  const indexes = await OrganizerViewerGrant.collection.indexes();
  expect(indexes.some(index => index.name === 'ownerId_1_buyerId_1')).toBe(false);
  expect(indexes.some(index => index.name === 'ownerId_1_buyerId_1_status_1')).toBe(true);
  expect(await inviteEvents([], true)).toBe(201);
  expect(await inviteEvents([String(ids.event)])).toBe(409);
});
