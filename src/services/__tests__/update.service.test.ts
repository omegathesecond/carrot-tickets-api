import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { createUpdate, finalizeUpdate, getUpdate } from '@services/update.service';
import { Update } from '@models/update.model';
import mongoose from 'mongoose';
import { TranscodeDispatchRejected } from '@services/transcode.client';

jest.mock('@utils/updatesR2', () => ({
  updatesR2: {
    rawKey: (ext: string) => `updates/raw/1-abc.${ext}`,
    presignPut: jest.fn().mockResolvedValue('https://r2.example/put?sig=1'),
    publicUrl: (k: string) => `https://cdn.carrottickets.com/${k}`,
  },
}));
const mockTriggerTranscode = jest.fn().mockResolvedValue(undefined);
jest.mock('@services/transcode.client', () => ({ triggerTranscode: (...a: any[]) => mockTriggerTranscode(...a), reconcileStuckUpdates: jest.fn(), TranscodeDispatchRejected: class extends Error {} }));

describe('update.service', () => {
  beforeAll(connectTestDb);
  afterEach(async () => { await clearTestDb(); mockTriggerTranscode.mockClear(); });
  afterAll(disconnectTestDb);

  const buyerId = new mongoose.Types.ObjectId().toString();

  it('createUpdate persists a processing update and returns a presigned URL', async () => {
    const { update, uploads } = await createUpdate({
      authorType: 'buyer', authorId: buyerId, kind: 'video', caption: 'hi', items: [{ ext: 'mp4', contentType: 'video/mp4' }],
    });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.uploadUrl).toContain('https://r2.example/put');
    expect(update.media).toHaveLength(1);
    expect(update.media[0]!.status).toBe('processing');
    expect(update.media[0]!.rawKey).toBe('updates/raw/1-abc.mp4');
  });

  it('createUpdate extracts hashtags from the caption', async () => {
    const { update } = await createUpdate({
      authorType: 'buyer', authorId: buyerId, kind: 'image', caption: 'Live now #Music #Live', items: [{ ext: 'jpg', contentType: 'image/jpeg' }],
    });
    expect(update.hashtags).toEqual(['music', 'live']);
  });

  it('createUpdate defaults hashtags to [] when caption has none', async () => {
    const { update } = await createUpdate({
      authorType: 'buyer', authorId: buyerId, kind: 'image', caption: 'no tags here', items: [{ ext: 'jpg', contentType: 'image/jpeg' }],
    });
    expect(update.hashtags).toEqual([]);
  });

  it('createUpdate mints one upload per item and N processing items', async () => {
    const { update, uploads } = await createUpdate({
      authorType: 'buyer', authorId: '507f1f77bcf86cd799439011', kind: 'image', caption: '',
      items: [{ ext: 'jpg', contentType: 'image/jpeg' }, { ext: 'png', contentType: 'image/png' }],
    } as any);
    expect(uploads).toHaveLength(2);
    expect(uploads.map((u: any) => u.index)).toEqual([0, 1]);
    expect(update.media).toHaveLength(2);
    expect(update.media.every((m: any) => m.status === 'processing')).toBe(true);
  });

  it('finalizeUpdate(video) sets processingStartedAt and triggers transcode', async () => {
    const { update } = await createUpdate({ authorType: 'buyer', authorId: buyerId, kind: 'video', caption: '', items: [{ ext: 'mp4', contentType: 'video/mp4' }] });
    const out = await finalizeUpdate(update.id);
    expect(out.media[0]!.status).toBe('processing');
    expect(out.media[0]!.processingStartedAt).toBeInstanceOf(Date);
    expect(mockTriggerTranscode).toHaveBeenCalledTimes(1);
    // Regression: must tell the transcoder to target the `updates` collection
    // (explicit now that Transcodable.collection also serves Story — see
    // transcode.client#Transcodable), not fall through to some default.
    expect(mockTriggerTranscode).toHaveBeenCalledWith(expect.objectContaining({ id: update.id, collection: 'updates' }));
  });

  it('reuses a video draft and atomically dispatches only once', async () => {
    const draftId = new mongoose.Types.ObjectId().toString();
    const input = { draftId, authorType: 'buyer' as const, authorId: buyerId, kind: 'video' as const, caption: 'hello', items: [{ ext: 'mp4', contentType: 'video/mp4' }] };
    const first = await createUpdate(input);
    const oldLease = new Date(Date.now() - 31 * 60000);
    await Update.collection.updateOne({ _id: first.update._id }, { $set: { updatedAt: oldLease } });
    const retried = await createUpdate(input);
    expect(retried.update.updatedAt.getTime()).toBeGreaterThan(oldLease.getTime());
    expect(first.update.id).toBe(draftId);
    expect(retried.update.id).toBe(draftId);
    expect(await Update.countDocuments({ _id: draftId })).toBe(1);
    await Promise.all([finalizeUpdate(draftId), finalizeUpdate(draftId)]);
    expect(mockTriggerTranscode).toHaveBeenCalledTimes(1);
  });

  it('keeps an ambiguous dispatch on the same processing attempt', async () => {
    mockTriggerTranscode.mockRejectedValueOnce(new Error('network error'));
    const { update } = await createUpdate({ authorType: 'buyer', authorId: buyerId, kind: 'video', caption: '', items: [{ ext: 'mp4', contentType: 'video/mp4' }] });
    await finalizeUpdate(update.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await Update.findById(update.id))?.media[0]?.status).toBe('processing');
    await finalizeUpdate(update.id);
    expect(mockTriggerTranscode).toHaveBeenCalledTimes(1);
  });

  it('reports an explicitly rejected unclaimed dispatch', async () => {
    mockTriggerTranscode.mockRejectedValueOnce(new TranscodeDispatchRejected('rejected'));
    const { update } = await createUpdate({ authorType: 'buyer', authorId: buyerId, kind: 'video', caption: '', items: [{ ext: 'mp4', contentType: 'video/mp4' }] });
    await finalizeUpdate(update.id);
    let after = await Update.findById(update.id);
    for (let i = 0; i < 30 && after?.media[0]?.status !== 'failed'; i++) { await new Promise((resolve) => setTimeout(resolve, 10)); after = await Update.findById(update.id); }
    expect(after?.media[0]?.status).toBe('failed');
  });

  it('finalizeUpdate(image) marks ready immediately with an image url', async () => {
    const { update } = await createUpdate({ authorType: 'buyer', authorId: buyerId, kind: 'image', caption: '', items: [{ ext: 'jpg', contentType: 'image/jpeg' }] });
    const out = await finalizeUpdate(update.id);
    expect(out.media[0]!.status).toBe('ready');
    expect(out.media[0]!.image?.url).toContain('https://cdn.carrottickets.com/updates/raw/1-abc.jpg');
    expect(mockTriggerTranscode).not.toHaveBeenCalled();
  });

  it('finalize sets every photo item ready with a public url', async () => {
    const { update } = await createUpdate({
      authorType: 'buyer', authorId: buyerId,
      kind: 'image', caption: 'hi', items: [{ ext: 'jpg', contentType: 'image/jpeg' }],
    });
    const done = await finalizeUpdate(update.id);
    expect(done.media).toHaveLength(1);
    expect(done.media[0]!.status).toBe('ready');
    expect(done.media[0]!.image?.url).toContain(done.media[0]!.rawKey);
  });

  // Guards against a regression where the finalize loop only touches
  // media[0] and every subsequent item silently collapses to the FIRST
  // item's rawKey/url instead of its own. Two distinct extensions (jpg vs
  // png) mean the mocked rawKey differs per item, so we can assert each
  // media entry's url is derived from ITS OWN rawKey, not a shared one.
  it('finalize sets EACH photo item ready with a url derived from its own rawKey', async () => {
    const { update } = await createUpdate({
      authorType: 'buyer', authorId: buyerId, kind: 'image', caption: '',
      items: [{ ext: 'jpg', contentType: 'image/jpeg' }, { ext: 'png', contentType: 'image/png' }],
    });
    const done = await finalizeUpdate(update.id);
    expect(done.media).toHaveLength(2);
    expect(done.media[0]!.rawKey).not.toBe(done.media[1]!.rawKey);
    for (const item of done.media) {
      expect(item.status).toBe('ready');
      expect(item.image?.url).toContain(item.rawKey);
    }
  });
});
