import request from 'supertest';
import { seedBuyerFollows } from '../../__tests__/helpers/onboarding';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Block } from '@models/block.model';
import { BuyerPresence } from '@models/buyerPresence.model';
import { PRESENCE_STALE_MS } from '@utils/buyerOnline.util';

const PHONE = '+26878422613';

describe('POST /api/social/presence', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  async function seedBuyer(phone: string, extra: Record<string, unknown> = {}) {
    return Buyer.create({ phone, password: 'secret1', name: 'Test Buyer', ...extra });
  }

  it('returns only the online subset: fresh presence in, stale/absent excluded', async () => {
    const me = await seedBuyer(PHONE);
    const online = await seedBuyer('+26878000042');
    const stale = await seedBuyer('+26878000043');
    const absent = await seedBuyer('+26878000044');

    await BuyerPresence.create({
      buyerId: online._id,
      socketId: 'socket-online',
      instanceId: 'instance-1',
      lastSeenAt: new Date(),
    });
    await BuyerPresence.create({
      buyerId: stale._id,
      socketId: 'socket-stale',
      instanceId: 'instance-1',
      lastSeenAt: new Date(Date.now() - PRESENCE_STALE_MS - 1000),
    });
    // absent buyer has no BuyerPresence row at all

    const res = await request(app)
      .post('/api/social/presence')
      .set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`)
      .send({ buyerIds: [String(online._id), String(stale._id), String(absent._id)] })
      .expect(200);

    expect(res.body.data.online).toEqual([String(online._id)]);
  });

  it('lists distinct fresh online buyers while excluding self and blocks in either direction', async () => {
    const me = await seedBuyer(PHONE);
    await seedBuyerFollows('buyer', me.id);
    const online = await seedBuyer('+26878000045', { username: 'onlineperson' });
    const blocked = await seedBuyer('+26878000046');
    const blocker = await seedBuyer('+26878000047');
    const stale = await seedBuyer('+26878000048');
    await Block.create([{ blockerId: me._id, blockedId: blocked._id }, { blockerId: blocker._id, blockedId: me._id }]);
    await BuyerPresence.create([me, online, online, blocked, blocker, stale].map((buyer, i) => ({ buyerId: buyer._id, socketId: `rail-${i}`, instanceId: 'test', lastSeenAt: new Date(Date.now() - (buyer.id === stale.id ? PRESENCE_STALE_MS + 1000 : 0)) })));
    const res = await request(app).get('/api/social/stories/online').set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`).expect(200);
    expect(res.body.data.users).toEqual([expect.objectContaining({ id: online.id, username: 'onlineperson' })]);
  });

  it('lists today’s real buyers with navigable handles and excludes self and blocks', async () => {
    const me = await seedBuyer(PHONE);
    await seedBuyerFollows('buyer', me.id);
    const fresh = await seedBuyer('+26878000051', { name: 'New Person', avatarUrl: 'https://example.com/a.jpg' });
    const blocked = await seedBuyer('+26878000052');
    const blocker = await seedBuyer('+26878000053');
    const old = await seedBuyer('+26878000054');
    await Buyer.collection.updateOne({ _id: old._id }, { $set: { createdAt: new Date('2020-01-01') } });
    await Block.create([{ blockerId: me._id, blockedId: blocked._id }, { blockerId: blocker._id, blockedId: me._id }]);
    const res = await request(app).get('/api/social/stories/new-users').set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`).expect(200);
    expect(res.body.data.users).toContainEqual(expect.objectContaining({ id: fresh.id, name: 'New Person', avatarUrl: 'https://example.com/a.jpg', username: expect.any(String) }));
    expect(res.body.data.users.map((user: { id: string }) => user.id)).not.toEqual(expect.arrayContaining([me.id, blocked.id, blocker.id, old.id]));
  });

  it('shows all yesterday’s visible buyers when today has none, then prefers today', async () => {
    const me = await seedBuyer(PHONE);
    await seedBuyerFollows('buyer', me.id);
    await Buyer.collection.updateMany({ _id: { $ne: me._id } }, { $set: { createdAt: new Date('2020-01-01') } });
    const yesterday = await seedBuyer('+26878000055', { username: 'yesterday' });
    const start = new Date();
    start.setUTCHours(0, 0, 0, 0);
    await Buyer.collection.updateOne({ _id: yesterday._id }, { $set: { createdAt: new Date(start.getTime() - 1) } });
    const token = await signBuyerSessionToken(PHONE);
    const fallback = await request(app).get('/api/social/stories/new-users').set('Authorization', `Bearer ${token}`).expect(200);
    expect(fallback.body.data.users.map((user: { id: string }) => user.id)).toEqual([yesterday.id]);
    const today = await seedBuyer('+26878000056', { username: 'today' });
    const current = await request(app).get('/api/social/stories/new-users').set('Authorization', `Bearer ${token}`).expect(200);
    expect(current.body.data.users.map((user: { id: string }) => user.id)).toEqual([today.id]);
  });

  it('rejects more than 50 buyerIds', async () => {
    await seedBuyer(PHONE);
    const ids = Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(24, '0'));

    await request(app)
      .post('/api/social/presence')
      .set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`)
      .send({ buyerIds: ids })
      .expect(400);
  });

  it('rejects an empty buyerIds array', async () => {
    await seedBuyer(PHONE);

    await request(app)
      .post('/api/social/presence')
      .set('Authorization', `Bearer ${await signBuyerSessionToken(PHONE)}`)
      .send({ buyerIds: [] })
      .expect(400);
  });

  it('requires authentication', async () => {
    await request(app)
      .post('/api/social/presence')
      .send({ buyerIds: ['507f1f77bcf86cd799439011'] })
      .expect(401);
  });
});
