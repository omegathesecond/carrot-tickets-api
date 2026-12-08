import request from 'supertest';
import app from '@/app';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { seedVendorSessionToken, signBuyerSessionToken } from '../../__tests__/helpers/auth';
import { Buyer } from '@models/buyer.model';
import { Vendor } from '@models/vendor.model';
import { ProfileOpening, ProfileVisit } from '@models/profileVisit.model';
import { profileBaseline } from '@services/profileVisit.service';
import { randomUUID } from 'crypto';

describe('profile openings', () => {
  beforeAll(connectTestDb); afterEach(clearTestDb); afterAll(disconnectTestDb);
  const path = (type: string, id: unknown) => `/api/public/profiles/${type}/${id}/views`;
  it('counts repeated buyer visits and makes retries idempotent', async () => {
    const owner = await Vendor.create({ businessName: 'Venue', email: 'venue@example.com', password: 'secret123' });
    const viewer = await Buyer.create({ phone: '+26878422613', password: 'secret123' });
    const token = await signBuyerSessionToken(viewer.phone!);
    const url = path('vendor', owner._id); const baseline = (await request(app).get(url).expect(200)).body.data.profileViewCount;
    const visitId = randomUUID();
    const send = (id: string) => request(app).post(url).set('Authorization', `Bearer ${token}`).send({ visitId: id });
    expect((await send(visitId).expect(200)).body.data.profileViewCount).toBe(baseline + 1);
    expect((await send(visitId).expect(200)).body.data.profileViewCount).toBe(baseline + 1);
    expect((await send(randomUUID()).expect(200)).body.data.profileViewCount).toBe(baseline + 2);
    expect(await ProfileOpening.countDocuments()).toBe(2);
  });
  it('excludes owner and counts vendor visitors to buyer profiles', async () => {
    const owner = await Buyer.create({ phone: '+26878422613', password: 'secret123' });
    const vendor = await Vendor.create({ businessName: 'Organizer', email: 'organizer@example.com', password: 'secret123' });
    const url = path('buyer', owner._id); const baseline = (await request(app).get(url)).body.data.profileViewCount;
    await request(app).post(url).set('Authorization', `Bearer ${await signBuyerSessionToken(owner.phone!)}`).send({ visitId: randomUUID() }).expect(200);
    expect(await ProfileOpening.countDocuments()).toBe(0);
    expect((await request(app).post(url).set('Authorization', `Bearer ${await seedVendorSessionToken(String(vendor._id))}`).send({ visitId: randomUUID() }).expect(200)).body.data.profileViewCount).toBe(baseline + 1);
    const vendorUrl = path('vendor', vendor._id);
    await request(app).post(vendorUrl).set('Authorization', `Bearer ${await seedVendorSessionToken(String(vendor._id))}`).send({ visitId: randomUUID() }).expect(200);
    expect(await ProfileOpening.countDocuments()).toBe(1);
  });
  it('preserves previously recorded views and keeps the seed stable and separate', async () => {
    const owner = await Buyer.create({ phone: '+26878422613', password: 'secret123' });
    const id = String(owner._id);
    await ProfileVisit.create({ targetType: 'buyer', targetId: owner._id, visitorKey: 'guest:old' });
    const baseline = profileBaseline('buyer', id, owner.createdAt);
    const result = await request(app).get(path('buyer', id)).expect(200);
    expect(result.body.data.profileViewCount).toBe(baseline + 1);
    expect(await ProfileOpening.countDocuments()).toBe(0);
    expect(profileBaseline('buyer', id, new Date('2026-12-01'))).toBeGreaterThanOrEqual(10);
    expect(profileBaseline('buyer', id, new Date('2026-12-01'))).toBeLessThanOrEqual(150);
    expect(profileBaseline('buyer', id, new Date('2026-12-09'))).toBeLessThanOrEqual(3);
  });
  it('does not record anonymous, malformed or missing profiles', async () => {
    const owner = await Buyer.create({ phone: '+26878422613', password: 'secret123' });
    await request(app).post(path('buyer', owner._id)).send({ visitId: randomUUID() }).expect(401);
    await request(app).get(path('buyer', 'aaaaaaaaaaaaaaaaaaaaaaaa')).expect(404);
    expect(await ProfileOpening.countDocuments()).toBe(0);
  });
});
