import { seedBuyerFollows } from '../../__tests__/helpers/onboarding';
import { seedVendorSessionToken } from '@/__tests__/helpers/auth';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { TicketsPermission } from '@interfaces/ticketsPermission.interface';
import { Update } from '@models/update.model';


const sessionToken = (vendorId: string, permissions: string[] = [], isSuperAdmin = false) => seedVendorSessionToken(vendorId, { permissions, isSuperAdmin });

async function seedReadyUpdate() {
  return Update.create({
    authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'image', caption: 'ugly pic',
    media: [{ rawKey: 'k', status: 'ready', image: { url: 'u', width: 1, height: 1 } }],
  });
}

const inForYou = (body: any, id: string): boolean =>
  (body.data.items || []).some((i: any) => i.id === id);

// Real ObjectId vendor ids: a vendor actor on the for-you feed triggers
// getViewerReactions, which casts the actor id to ObjectId (a non-hex string
// would CastError → 500). A production super-admin always has a real id.
const superId = new mongoose.Types.ObjectId().toString();
const modId = new mongoose.Types.ObjectId().toString();
const superAdmin = async () => `Bearer ${await sessionToken(superId, [], true)}`;
const moderator = async () => `Bearer ${await sessionToken(modId, [TicketsPermission.HIDE_FEED_POSTS])}`;

describe('Discover moderation — /api/tickets/updates/:id/feed-visibility', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('403s a vendor lacking hide_feed_posts', async () => {
    const u = await seedReadyUpdate();
    const noPerm = `Bearer ${await sessionToken('v', [TicketsPermission.EDIT_EVENT])}`;
    await request(app).post(`/api/tickets/updates/${u.id}/feed-visibility`).set('Authorization', noPerm).send({home: true, discover: true}).expect(403);
    const reportsOnly = `Bearer ${await sessionToken('reporter', [TicketsPermission.MODERATE_SOCIAL])}`;
    await request(app).post(`/api/tickets/updates/${u.id}/feed-visibility`).set('Authorization', reportsOnly).send({home: true, discover: true}).expect(403);
  });

  it('hides independently and preserves the post', async () => {
    const u = await seedReadyUpdate();
    const before = await request(app).get('/api/public/feed?tab=for-you').expect(200);
    expect(inForYou(before.body, u.id)).toBe(true);

    await request(app).post(`/api/tickets/updates/${u.id}/feed-visibility`).set('Authorization', await superAdmin()).send({home: false, discover: true}).expect(200);
    const hidden = await Update.findById(u.id);
    expect(hidden!.hiddenFromDiscoverAt).toBeTruthy();
    expect(hidden!.hiddenFromDiscoverBy).toBe(superId);

    const homeBefore = await request(app).get('/api/public/feed?tab=for-you&surface=home').expect(200);
    expect(inForYou(homeBefore.body, u.id)).toBe(true);
    const after = await request(app).get('/api/public/feed?tab=for-you').expect(200);
    expect(inForYou(after.body, u.id)).toBe(false);

    await request(app).post(`/api/tickets/updates/${u.id}/feed-visibility`).set('Authorization', await moderator()).send({ home: true, discover: false }).expect(200);
    const both = await Update.findById(u.id);
    expect(both!.hiddenFromHomeAt).toBeTruthy();
    expect(both!.status).toBe('active');
    const homeAfter = await request(app).get('/api/public/feed?tab=for-you&surface=home').expect(200);
    expect(inForYou(homeAfter.body, u.id)).toBe(false);
    await request(app).post(`/api/tickets/updates/${u.id}/feed-visibility`).set('Authorization', await moderator()).send({ home: false, discover: false }).expect(400);

  });

  it('404s an unknown id and 400s a malformed one', async () => {
    await request(app)
      .post(`/api/tickets/updates/${new mongoose.Types.ObjectId()}/feed-visibility`)
      .set('Authorization', await superAdmin()).send({home: true, discover: false})
      .expect(404);
    await request(app)
      .post('/api/tickets/updates/not-an-id/feed-visibility')
      .set('Authorization', await superAdmin())
      .expect(400);
  });

  it('restores Discover without changing Home and rejects unauthorized unhide', async () => {
    const u = await seedReadyUpdate();
    await request(app).post(`/api/tickets/updates/${u.id}/feed-visibility`).set('Authorization', await superAdmin()).send({ home: true, discover: true }).expect(200);
    await request(app).delete(`/api/tickets/updates/${u.id}/hide-from-discover`).set('Authorization', `Bearer ${await sessionToken('ordinary')}`).expect(403);
    await request(app).delete(`/api/tickets/updates/${u.id}/hide-from-discover`).set('Authorization', await superAdmin()).expect(200);
    await request(app).delete(`/api/tickets/updates/${u.id}/hide-from-discover`).set('Authorization', await superAdmin()).expect(200);
    const restored = await Update.findById(u.id);
    expect(restored!.hiddenFromDiscoverAt).toBeNull();
    expect(restored!.hiddenFromDiscoverBy).toBeNull();
    expect(restored!.hiddenFromHomeAt).toBeTruthy();
    expect(inForYou((await request(app).get('/api/public/feed?tab=for-you').expect(200)).body, u.id)).toBe(true);
    expect(inForYou((await request(app).get('/api/public/feed?tab=for-you&surface=home').expect(200)).body, u.id)).toBe(false);
  });

  it('marks feed update slides viewerCanModerate for a moderator only', async () => {
    await seedReadyUpdate();
    const anon = await request(app).get('/api/public/feed?tab=for-you').expect(200);
    expect(anon.body.data.items.find((i: any) => i.type === 'update').viewerCanModerate).toBeFalsy();

    await seedBuyerFollows('vendor', superId);
    const mod = await request(app).get('/api/public/feed?tab=for-you').set('Authorization', await superAdmin()).send({home: false, discover: true}).expect(200);
    expect(mod.body.data.items.find((i: any) => i.type === 'update').viewerCanModerate).toBe(true);
  });
});

describe('feed moderation assignment', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);
  it('lets only an admin grant and revoke the narrow permission on existing staff', async () => {
    const { TicketsUserAccess } = await import('@models/ticketsUserAccess.model');
    const staffToken = await moderator();
    const access = await TicketsUserAccess.findOne({ permissions: TicketsPermission.HIDE_FEED_POSTS });
    expect(access).toBeTruthy();
    const endpoint = `/api/tickets/admin/feed-moderators/${access!.id}`;
    await request(app).patch(endpoint).set('Authorization', staffToken).send({ enabled: false }).expect(403);
    await request(app).patch(endpoint).set('Authorization', await superAdmin()).send({ enabled: false }).expect(200);
    expect((await TicketsUserAccess.findById(access!.id))!.permissions).not.toContain(TicketsPermission.HIDE_FEED_POSTS);
    const post = await seedReadyUpdate();
    await request(app).post(`/api/tickets/updates/${post.id}/feed-visibility`).set('Authorization', staffToken).send({ home: true, discover: false }).expect(403);
    await request(app).delete(`/api/tickets/updates/${post.id}/hide-from-discover`).set('Authorization', staffToken).expect(403);
    await request(app).patch(endpoint).set('Authorization', await superAdmin()).send({ enabled: true }).expect(200);
    expect((await TicketsUserAccess.findById(access!.id))!.permissions).toContain(TicketsPermission.HIDE_FEED_POSTS);
    await request(app).post(`/api/tickets/updates/${post.id}/feed-visibility`).set('Authorization', staffToken).send({ home: true, discover: false }).expect(200);
    await request(app).patch(endpoint).set('Authorization', await superAdmin()).send({ enabled: 'true' }).expect(400);
  });
});

describe('registered user feed moderator candidates', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);
  it('treats email punctuation and invalid regex syntax as literal search text', async () => {
    const { Buyer } = await import('@models/buyer.model');
    const buyer = await Buyer.create({ name: 'Literal a[ Person', email: 'person+events@example.com', phone: '+26870000002', password: 'secret123' });
    const admin = await superAdmin();
    const base = '/api/tickets/admin/feed-moderators/candidates';
    for (const q of ['person+events@example.com', 'a[']) {
      const result = await request(app).get(base).query({ q }).set('Authorization', admin).expect(200);
      expect(result.body.data.map((user: any) => user.id)).toContain(buyer.id);
    }
    const unmatched = await request(app).get(base).query({ q: 'person.events@example.com' }).set('Authorization', admin).expect(200);
    expect(unmatched.body.data).toHaveLength(0);
  });
  it('searches registered buyers and grants and revokes only feed hiding', async () => {
    const { Buyer } = await import('@models/buyer.model');
    const { signBuyerSessionToken } = await import('@/__tests__/helpers/auth');
    const buyer = await Buyer.create({ name: 'Search Person', username: 'find_person', phone: '+26870000001', password: 'secret123' });
    const token = `Bearer ${await signBuyerSessionToken('+26870000001')}`;
    const admin = await superAdmin();
    const base = '/api/tickets/admin/feed-moderators/candidates';
    await request(app).get(`${base}?q=find_person`).set('Authorization', token).expect(403);
    for (const q of ['Search', 'find_person', '70000001']) {
      const result = await request(app).get(base).query({ q }).set('Authorization', admin).expect(200);
      expect(result.body.data.map((x: any) => x.id)).toContain(buyer.id);
    }
    const none = await request(app).get(base).query({ q: '.*' }).set('Authorization', admin).expect(200);
    expect(none.body.data).toHaveLength(0);
    await request(app).get(base).query({ q: 'x' }).set('Authorization', admin).expect(400);
    await request(app).patch(`${base}/${buyer.id}`).set('Authorization', token).send({ enabled: true }).expect(403);
    const post = await seedReadyUpdate();
    await request(app).post(`/api/tickets/updates/${post.id}/feed-visibility`).set('Authorization', token).send({ home: true, discover: false }).expect(403);
    await request(app).patch(`${base}/${buyer.id}`).set('Authorization', admin).send({ enabled: true }).expect(200);
    const grants = await request(app).get('/api/tickets/admin/feed-moderators').set('Authorization', admin).expect(200);
    expect(grants.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'buyer', id: buyer.id, enabled: true })]));
    await request(app).post(`/api/tickets/updates/${post.id}/feed-visibility`).set('Authorization', token).send({ home: true, discover: false }).expect(200);
    await request(app).get('/api/tickets/admin/users').set('Authorization', token).expect(403);
    await request(app).patch(`${base}/${buyer.id}`).set('Authorization', admin).send({ enabled: false }).expect(200);
    const afterRevoke = await request(app).get('/api/tickets/admin/feed-moderators').set('Authorization', admin).expect(200);
    expect(afterRevoke.body.data).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'buyer', id: buyer.id })]));
    await request(app).post(`/api/tickets/updates/${post.id}/feed-visibility`).set('Authorization', token).send({ home: false, discover: true }).expect(403);
  });
});
