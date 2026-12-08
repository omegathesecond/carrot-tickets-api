import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Update } from '@models/update.model';
import { Story } from '@models/story.model';
import { reconcileStuckUpdates, reconcileStuckStories } from '@services/transcode.client';
import mongoose from 'mongoose';
import { claimStoryAttempt } from '../../../transcoder/src/storyClaim';
import { applyResult } from '../../../transcoder/src/writeResult';
import { finalizeStory } from '@services/story.service';

describe('reconcileStuckUpdates', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('marks a >30min-stuck processing video as failed (fail-loud)', async () => {
    const u = await Update.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '',
      media: [{ rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000) }],
    });
    await reconcileStuckUpdates();
    const after = await Update.findById(u.id);
    expect(after!.media[0]!.status).toBe('failed');
    expect(after!.media[0]!.error).toBeTruthy();
  });

  it('leaves a fresh processing update alone', async () => {
    const u = await Update.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '',
      media: [{ rawKey: 'k', status: 'processing', processingStartedAt: new Date() }],
    });
    await reconcileStuckUpdates();
    const after = await Update.findById(u.id);
    expect(after!.media[0]!.status).toBe('processing');
  });
});

describe('reconcileStuckStories', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('durably claims a lost-response attempt only once under concurrent retries', async () => {
    const started = new Date(Date.now() - 3 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    const results = await Promise.all(Array.from({ length: 8 }, () => claimStoryAttempt(Story, s.id, 'k', started)));
    expect(results.filter((r) => r === 'claimed')).toHaveLength(1);
    expect(results.filter((r) => r === 'existing')).toHaveLength(7);
    expect(await claimStoryAttempt(Story, s.id, 'k', started)).toBe('existing');
  });

  it('allows the claimed attempt to complete and fences a late worker after retry', async () => {
    const first = new Date(Date.now() - 60000), next = new Date();
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: first }, expiresAt: new Date(Date.now() + 3600000) });
    expect(await claimStoryAttempt(Story, s.id, 'k', first)).toBe('claimed');
    await Story.updateOne({ _id: s._id }, { $set: { 'media.processingStartedAt': next }, $unset: { 'media.transcodeClaimedAt': 1 } });
    expect(await claimStoryAttempt(Story, s.id, 'k', next)).toBe('claimed');
    await expect(applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, first)).rejects.toThrow(/no document matched/);
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, next);
    expect((await Story.findById(s.id))!.media!.status).toBe('ready');
  });

  it('keeps a long-running accepted job claimed across repeated sweeps and retries', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    expect(await claimStoryAttempt(Story, s.id, 'k', started)).toBe('claimed');
    for (let step = 1; step <= 3; step++) {
      await applyResult(Story as any, s.id, 'stories', { 'media.processingStep': step, 'media.transcodeHeartbeatAt': new Date() }, started);
      await reconcileStuckStories();
      const retry = await finalizeStory(s.id);
      expect(retry.media!.status).toBe('processing');
      expect(retry.media!.processingStartedAt!.getTime()).toBe(started.getTime());
      expect(await claimStoryAttempt(Story, s.id, 'k', started)).toBe('existing');
    }
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started);
    expect((await Story.findById(s.id))!.media!.status).toBe('ready');
  });

  it('shows an unconfirmed claim without releasing it and accepts its later result', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    await claimStoryAttempt(Story, s.id, 'k', started);
    await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeHeartbeatAt': new Date(Date.now() - 5 * 60000) } });
    await reconcileStuckStories();
    expect((await finalizeStory(s.id)).media!.status).toBe('stalled');
    expect(await claimStoryAttempt(Story, s.id, 'k', started)).toBe('existing');
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started);
    expect((await Story.findById(s.id))!.media!.status).toBe('ready');
  });

  it('surfaces a worker with no progress even when its heartbeat remains alive', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    await claimStoryAttempt(Story, s.id, 'k', started);
    await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeProgressAt': new Date(Date.now() - 11 * 60000) } });
    await reconcileStuckStories();
    expect((await finalizeStory(s.id)).media!.status).toBe('stalled');
    expect(await claimStoryAttempt(Story, s.id, 'k', started)).toBe('existing');
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'processing', 'media.processingStep': 2, 'media.transcodeProgressAt': new Date() }, started);
    expect((await Story.findById(s.id))!.media!.status).toBe('processing');
  });

  it.each(['transport failure', 'server error'])('retries %s with the same attempt and eventually reports failure', async (failure) => {
    const started = new Date(Date.now() - 3 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    const previousUrl = process.env.TRANSCODER_URL, previousSecret = process.env.TRANSCODER_SHARED_SECRET;
    process.env.TRANSCODER_URL = 'https://transcoder.invalid'; process.env.TRANSCODER_SHARED_SECRET = 'test-secret';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(failure === 'transport failure' ? async () => { throw new Error('connection lost'); } : async () => ({ status: 503, ok: false } as Response));
    try {
      await reconcileStuckStories();
      await new Promise((resolve) => setImmediate(resolve));
      expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).attempt).toBe(started.toISOString());
      await Story.updateOne({ _id: s._id }, { $set: { 'media.processingStartedAt': new Date(Date.now() - 11 * 60000) } });
      await reconcileStuckStories();
      expect((await Story.findById(s.id))!.media!.status).toBe('failed');
    } finally {
      fetchMock.mockRestore();
      if (previousUrl === undefined) delete process.env.TRANSCODER_URL; else process.env.TRANSCODER_URL = previousUrl;
      if (previousSecret === undefined) delete process.env.TRANSCODER_SHARED_SECRET; else process.env.TRANSCODER_SHARED_SECRET = previousSecret;
    }
  });

  it('marks a >30min-stuck processing video Story as failed (fail-loud, not a silent TTL-expiry)', async () => {
    const s = await Story.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video',
      media: { rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000) },
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
    await reconcileStuckStories();
    const after = await Story.findById(s.id);
    expect(after!.media!.status).toBe('failed');
    expect(after!.media!.error).toBeTruthy();
  });

  it('leaves a fresh processing video Story alone', async () => {
    const s = await Story.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video',
      media: { rawKey: 'k', status: 'processing', processingStartedAt: new Date() },
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
    await reconcileStuckStories();
    const after = await Story.findById(s.id);
    expect(after!.media!.status).toBe('processing');
  });

  it('never touches a processing image Story (images finalize synchronously, never go through the transcoder)', async () => {
    const s = await Story.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'image',
      media: { rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000) },
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
    });
    await reconcileStuckStories();
    const after = await Story.findById(s.id);
    expect(after!.media!.status).toBe('processing');
  });
});
