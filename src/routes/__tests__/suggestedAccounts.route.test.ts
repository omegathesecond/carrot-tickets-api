import request from 'supertest';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { Follow } from '@models/follow.model';
import { BuyerPresence } from '@models/buyerPresence.model';
import { VendorPresence } from '@models/vendorPresence.model';
import { Block } from '@models/block.model';

describe('suggested accounts', () => {
  beforeAll(connectTestDb); afterEach(clearTestDb); afterAll(disconnectTestDb);
  it('filters pictures, separates categories, marks follows and presence, and paginates without duplicates', async () => {
    const me = await Buyer.create({ phone: '+26878422613', password: 'secret1', username: 'viewer', avatarUrl: 'me' });
    const person = await Buyer.create({ phone: '+26878000001', password: 'secret1', username: 'person', avatarUrl: 'photo' });
    await Buyer.create({ phone: '+26878000002', password: 'secret1', username: 'no_photo' });
    await Follow.create({ followerType: 'buyer', followerId: me._id, targetType: 'buyer', targetId: person._id });
    await BuyerPresence.create({ buyerId: person._id, socketId: 'socket', instanceId: 'test', lastSeenAt: new Date() });
    const vendor = (slug: string, extra = {}) => Vendor.create({ businessName: slug, slug, password: 'secret1', isActive: true, verificationStatus: 'verified', operatorType: 'events', logoUrl: 'logo', ...extra });
    const organizer = await vendor('organizer');
    const venue = await vendor('venue', { businessType: 'venue' });
    const provider = await vendor('provider', { operatorType: 'services', serviceCategories: ['furniture_decor'] });
    await vendor('no-logo', { logoUrl: null });
    await VendorPresence.create([organizer, venue, provider].map((v, i) => ({ vendorId: v._id, socketId: `vendor-${i}`, instanceId: 'test', lastSeenAt: new Date(Date.now() - (i === 2 ? 600_000 : 0)) })));
    const token = await signBuyerSessionToken('+26878422613');
    const get = async (category: string, page = 1) => (await request(app).get(`/api/social/suggestions/accounts?category=${category}&seed=42&limit=1&page=${page}`).set('Authorization', `Bearer ${token}`).expect(200)).body.data;
    const people = await get('users');
    expect(people.people).toMatchObject([{ id: String(person._id), isFollowing: true, online: true, isNew: true }]);
    expect(people.hasMore).toBe(false);
    expect((await get('organizers')).people[0]).toMatchObject({ id: String(organizer._id), online: true });
    expect((await get('venues')).people[0]).toMatchObject({ id: String(venue._id), online: true });
    expect((await get('providers')).people[0]).toMatchObject({ id: String(provider._id), online: false });
    await VendorPresence.updateMany({ vendorId: provider._id }, { lastSeenAt: new Date() });
    expect((await get('providers')).people[0].online).toBe(true);
    await vendor('organizer-two');
    const first = await get('organizers'); const second = await get('organizers', 2);
    expect(first.hasMore).toBe(true); expect(first.people[0].id).not.toBe(second.people[0].id);
  });
  it('serves photo-only categories and stable pages without a session', async () => {
    await Buyer.create({ phone: '+26878000001', password: 'secret1', username: 'pictured', avatarUrl: 'photo' });
    await Buyer.create({ phone: '+26878000002', password: 'secret1', username: 'no_photo' });
    await Vendor.create({ businessName: 'Venue', slug: 'venue', password: 'secret1', isActive: true, verificationStatus: 'verified', operatorType: 'events', businessType: 'venue', logoUrl: 'logo' });
    const people = await request(app).get('/api/public/suggestions/accounts?category=users&seed=42').expect(200);
    expect(people.body.data.people).toMatchObject([{ username: 'pictured', isFollowing: false }]);
    const venues = await request(app).get('/api/public/suggestions/accounts?category=venues&seed=42').expect(200);
    expect(venues.body.data.people).toMatchObject([{ username: 'venue' }]);
    await request(app).get('/api/public/suggestions/accounts?category=users').expect(400);
  });
  it('hides blocks in both directions from every category and presence', async () => {
    const me = await Buyer.create({ phone: '+26878422613', password: 'secret1', username: 'viewer' });
    const buyer = async (phone: string, username: string) => Buyer.create({ phone, password: 'secret1', username, avatarUrl: 'photo' });
    const blocked = await buyer('+26878000001', 'blocked');
    const blocker = await buyer('+26878000002', 'blocker');
    const visible = await buyer('+26878000003', 'visible');
    const vendor = await Vendor.create({ businessName: 'Blocked organizer', slug: 'blocked-organizer', password: 'secret1', isActive: true, verificationStatus: 'verified', operatorType: 'events', logoUrl: 'logo' });
    await Block.create([{ blockerId: me._id, blockedId: blocked._id }, { blockerId: blocker._id, blockedId: me._id }, { blockerId: vendor._id, blockedId: me._id }]);
    await BuyerPresence.create([blocked, blocker, visible].map(person => ({ buyerId: person._id, socketId: String(person._id), instanceId: 'test', lastSeenAt: new Date() })));
    const token = await signBuyerSessionToken('+26878422613');
    const auth = `Bearer ${token}`;
    const people = await request(app).get('/api/social/suggestions/accounts?category=users&seed=42&limit=1').set('Authorization', auth).expect(200);
    expect(people.body.data.people.map((person: any) => person.id)).toEqual([String(visible._id)]);
    expect(people.body.data.hasMore).toBe(false);
    const organizers = await request(app).get('/api/social/suggestions/accounts?category=organizers&seed=42').set('Authorization', auth).expect(200);
    expect(organizers.body.data.people).toEqual([]);
    const presence = await request(app).post('/api/social/presence').set('Authorization', auth).send({ buyerIds: [blocked, blocker, visible].map(person => String(person._id)) }).expect(200);
    expect(presence.body.data.online).toEqual([String(visible._id)]);
  });

  it('returns only visible followed accounts that follow each suggested target', async () => {
    const me = await Buyer.create({ phone: '+26878422613', password: 'secret1', username: 'viewer' });
    const friend = await Buyer.create({ phone: '+26878000001', password: 'secret1', name: 'Nomsa', username: 'nomsa', avatarUrl: 'photo' });
    const hidden = await Buyer.create({ phone: '+26878000002', password: 'secret1', username: 'hidden', avatarUrl: 'photo' });
    const target = await Buyer.create({ phone: '+26878000003', password: 'secret1', username: 'target', avatarUrl: 'photo' });
    const vendor = await Vendor.create({ businessName: 'Venue', slug: 'venue', password: 'secret1', isActive: true, verificationStatus: 'verified', operatorType: 'events', businessType: 'venue', logoUrl: 'logo' });
    await Follow.create([friend, hidden].flatMap(f => [
      { followerType: 'buyer', followerId: me._id, targetType: 'buyer', targetId: f._id },
      { followerType: 'buyer', followerId: f._id, targetType: 'buyer', targetId: target._id },
      { followerType: 'buyer', followerId: f._id, targetType: 'organizer', targetId: vendor._id },
    ]));
    const provider = await Vendor.create({ businessName: 'Provider', slug: 'provider', password: 'secret1', isActive: true, verificationStatus: 'verified', operatorType: 'services', serviceCategories: ['furniture_decor'], logoUrl: 'logo' });
    await Follow.create([{ followerType: 'buyer', followerId: me._id, targetType: 'organizer', targetId: provider._id }, { followerType: 'vendor', followerId: provider._id, targetType: 'buyer', targetId: target._id }]);
    await Block.create({ blockerId: hidden._id, blockedId: me._id });
    const token = await signBuyerSessionToken('+26878422613');
    for (const [category, id] of [['users', target._id], ['venues', vendor._id]] as const) {
      const res = await request(app).get(`/api/social/suggestions/accounts?category=${category}&seed=42`).set('Authorization', `Bearer ${token}`).expect(200);
      expect(res.body.data.people.find((p: any) => p.id === String(id)).mutualConnections).toContainEqual(expect.objectContaining({ id: String(friend._id), name: 'Nomsa' }));
    }
    const withProvider = await request(app).get('/api/social/suggestions/accounts?category=users&seed=42').set('Authorization', `Bearer ${token}`).expect(200);
    expect(withProvider.body.data.people.find((p: any) => p.id === String(target._id)).mutualConnections).toContainEqual(expect.objectContaining({ id: String(provider._id), type: 'organizer', operatorType: 'services' }));
    await Block.create({ blockerId: me._id, blockedId: provider._id });
    await Block.create({ blockerId: target._id, blockedId: friend._id });
    const res = await request(app).get('/api/social/suggestions/accounts?category=users&seed=42').set('Authorization', `Bearer ${token}`).expect(200);
    expect(res.body.data.people.find((p: any) => p.id === String(target._id)).mutualConnections).toEqual([]);
  });

});
