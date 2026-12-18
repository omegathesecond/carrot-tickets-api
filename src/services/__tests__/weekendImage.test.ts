import mongoose from 'mongoose';
import sharp from 'sharp';
import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { WeekendService } from '../weekend.service';
import { WeekendStatus } from '@models/weekendStatus.model';
import { WeekendUpload } from '@models/weekendUpload.model';
import { updatesR2 } from '@utils/updatesR2';
import type { IBuyer } from '@models/buyer.model';

const buyer = { _id: new mongoose.Types.ObjectId() } as IBuyer;
const other = { _id: new mongoose.Types.ObjectId() } as IBuyer;
let source: Buffer;
let objects: Map<string, Buffer>;
beforeAll(async () => { await connectTestDb(); source = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } }).png().toBuffer(); });
beforeEach(() => {
  process.env.UPDATES_R2_PUBLIC_URL = 'https://cdn.example.test'; objects = new Map();
  jest.spyOn(updatesR2, 'presignPut').mockResolvedValue('signed');
  jest.spyOn(updatesR2, 'getObjectBuffer').mockImplementation(async key => { const data = objects.get(key); if (!data) throw new Error('missing source'); return data; });
  jest.spyOn(updatesR2, 'putImmutableBuffer').mockImplementation(async (key, data) => { if (objects.has(key)) throw new Error('duplicate'); objects.set(key, data); });
});
afterEach(async () => { jest.restoreAllMocks(); await clearTestDb(); });
afterAll(disconnectTestDb);

test('owner crop is processed once, source preserved privately and variants sanitized', async () => {
  const crop = { left: 2, top: 1, width: 20, height: 10 };
  const { publicUrl } = await WeekendService.presignMediaUpload('image/png', buyer, crop);
  const pending = (await WeekendUpload.findOne({ rawUrl: publicUrl }))!;
  objects.set(pending.media.rawKey, source);
  await expect(WeekendService.upsertStatus(other, { statusType: 'bored', media: { url: publicUrl } })).rejects.toMatchObject({ statusCode: 400 });
  const result = await WeekendService.upsertStatus(buyer, { statusType: 'bored', media: { url: publicUrl } });
  expect(result.media).toMatchObject({ width: 20, height: 10, image: { high: { width: 20 }, display: { width: 20 }, thumbnail: { width: 20 } } });
  expect(JSON.stringify(result)).not.toContain('original');
  const saved = (await WeekendUpload.findById(pending._id))!.toObject();
  expect(objects.get(saved.media.image!.original!.key!)).toEqual(source);
  const count = objects.size;
  await WeekendService.upsertStatus(buyer, { statusType: 'bored', media: { url: result.media!.url } });
  expect(objects.size).toBe(count);
});

test('failed replacement preserves old image and retry succeeds for plan and status', async () => {
  const old = 'https://cdn.example.test/old.jpg';
  await WeekendStatus.create({ buyerId: buyer._id, source: 'profile_widget', statusType: 'bored', audience: 'public', media: { url: old }, weekendStart: new Date(), weekendEnd: new Date(), activeUntil: new Date() });
  const { publicUrl } = await WeekendService.presignPlanMediaUpload('image/png', buyer);
  await expect(WeekendService.upsertStatus(buyer, { statusType: 'bored', media: { url: publicUrl } })).rejects.toThrow('missing source');
  expect((await WeekendStatus.findOne({ buyerId: buyer._id }))!.media!.url).toBe(old);
  const upload = (await WeekendUpload.findOne({ rawUrl: publicUrl }))!;
  objects.set(upload.media.rawKey, source);
  const plan = await WeekendService.createPlan(buyer, { statusType: 'bored', media: [{ url: publicUrl, type: 'image' }] });
  expect(plan.media[0]).toMatchObject({ width: 40, height: 20, image: { display: { width: 40 } } });
  const updated = await WeekendService.updatePlan(buyer, plan.id, { statusType: 'bored', media: [{ url: plan.media[0]!.url, type: 'image' }] });
  expect(updated.media[0]!.url).toBe(plan.media[0]!.url);
});

test('rejects invalid crop before recording an upload', async () => {
  await expect(WeekendService.presignMediaUpload('image/png', buyer, { left: -1, top: 0, width: 5, height: 5 })).rejects.toMatchObject({ statusCode: 400 });
  expect(await WeekendUpload.countDocuments()).toBe(0);
});
