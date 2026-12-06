import request from 'supertest';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { Follow } from '@models/follow.model';
import { Block } from '@models/block.model';
import { AccountActivityEvent } from '@models/accountActivityEvent.model';
import { Update } from '@models/update.model';
import { OnboardingService } from '@services/onboarding.service';
import { VerificationStatus, OperatorType } from '@interfaces/vendor.interface';

describe('What’s Hot rankings', () => {
  beforeAll(async () => { await connectTestDb(); jest.spyOn(OnboardingService, 'status').mockResolvedValue({ canBrowse: true } as any); }); afterEach(clearTestDb); afterAll(disconnectTestDb);
  it('orders real counts, excludes suspended accounts, and reflects follow changes', async () => {
    const me = await Buyer.create({ phone: '+26878422613', password: 'secret1', name: 'Viewer' });
    const popular = await Buyer.create({ phone: '+26870000001', password: 'secret1', name: 'Popular' });
    const hidden = await Buyer.create({ phone: '+26870000002', password: 'secret1', name: 'Suspended', socialSuspendedAt: new Date() });
    await Follow.create({ followerType: 'buyer', followerId: me._id, targetType: 'buyer', targetId: popular._id });
    await AccountActivityEvent.create([{ ownerId: popular._id, actorId: me._id, actorType: 'buyer', kind: 'profile_view' }, { ownerId: popular._id, actorId: me._id, actorType: 'buyer', kind: 'profile_view' }, { ownerId: hidden._id, actorId: me._id, actorType: 'buyer', kind: 'profile_view' }]);
    const token = await signBuyerSessionToken('+26878422613');
    const views = await request(app).get('/api/public/whats-hot-rankings/views').set('Authorization', `Bearer ${token}`).expect(200);
    expect(views.body.data[0]).toMatchObject({ id: String(popular._id), count: 2, isFollowing: true });
    expect(views.body.data.some((row: any) => row.id === String(hidden._id))).toBe(false);
    const followers = await request(app).get('/api/public/whats-hot-rankings/followers').expect(200);
    expect(followers.body.data[0]).toMatchObject({ id: String(popular._id), count: 1 });
    await Follow.deleteMany({ targetId: popular._id });
    const after = await request(app).get('/api/public/whats-hot-rankings/followers').expect(200);
    expect(after.body.data.find((row: any) => row.id === String(popular._id)).count).toBe(0);
  });
  it('ranks eligible organizers and excludes suspended and hidden posts', async () => {
    const buyer = await Buyer.create({ phone: '+26870000003', password: 'secret1', name: 'Poster' });
    const vendor = await Vendor.create({ businessName: 'Organizer', password: 'secret1', isActive: true, verificationStatus: VerificationStatus.VERIFIED, operatorType: OperatorType.EVENTS });
    await Follow.create({ followerType: 'buyer', followerId: buyer._id, targetType: 'organizer', targetId: vendor._id });
    const organizers = await request(app).get('/api/public/whats-hot-rankings/organizers').expect(200);
    expect(organizers.body.data[0]).toMatchObject({ id: String(vendor._id), count: 1 });
    const fields = { authorType: 'buyer', authorId: buyer._id, kind: 'image', media: [{ status: 'ready', rawKey: 'image.jpg', url: 'https://example.com/image.jpg' }], caption: 'Post', feature: 'whats-hot' };
    const visible = await Update.create({ ...fields, viewCount: 3, likeCount: 2 });
    await Update.create({ ...fields, viewCount: 100, hiddenFromDiscoverAt: new Date() });
    await Update.create({ ...fields, feature: undefined, viewCount: 9999 });
    await Update.create({ ...fields, activityDate: new Date('2020-01-01'), viewCount: 9999 });
    const upcoming = await Update.create({ ...fields, activityDate: new Date(Date.now() + 86400000), viewCount: 0 });
    const posts = await request(app).get('/api/public/whats-hot-rankings/posts').expect(200);
    expect(posts.body.data.map((row: any) => row.id)).toEqual([String(upcoming._id), String(visible._id)]);
  });
  it('limits results to 20 and removes accounts blocked in either direction', async () => {
    const me = await Buyer.create({ phone: '+26878422613', password: 'secret1', name: 'Viewer' });
    const people = await Buyer.insertMany(Array.from({ length: 22 }, (_, i) => ({ phone: `+26871${String(i).padStart(6, '0')}`, password: 'unused', name: `Person ${i}` })));
    await Block.create({ blockerId: people[0]!._id, blockedId: me._id });
    const token = await signBuyerSessionToken('+26878422613');
    const response = await request(app).get('/api/public/whats-hot-rankings/followers').set('Authorization', `Bearer ${token}`).expect(200);
    expect(response.body.data).toHaveLength(20);
    expect(response.body.data.some((row: any) => row.id === String(people[0]!._id))).toBe(false);
  });

});
