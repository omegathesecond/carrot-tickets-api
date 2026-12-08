import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Update } from '@models/update.model';
import { Story } from '@models/story.model';
import { reconcileStuckUpdates, reconcileStuckStories } from '@services/transcode.client';
import mongoose from 'mongoose';
import { claimMediaAttempt } from '../../../transcoder/src/storyClaim';
import { applyResult } from '../../../transcoder/src/writeResult';
import { finalizeUpdate } from '@services/update.service';
import { finalizeStory } from '@services/story.service';

describe('reconcileStuckUpdates', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('keeps an active long-running post and recovers a dead worker without accepting a stale result', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing', processingStartedAt: started }] });
    expect(await claimMediaAttempt(Update, u.id, 'k', started, 'old', 'media.0')).toBe('claimed');
    await reconcileStuckUpdates();
    expect((await Update.findById(u.id))!.media[0]!.status).toBe('processing');
    await Update.updateOne({ _id: u._id }, { $set: { 'media.0.transcodeHeartbeatAt': new Date(Date.now() - 5 * 60000) } });
    expect(await claimMediaAttempt(Update, u.id, 'k', started, 'new', 'media.0')).toBe('claimed');
    await expect(applyResult(Update as any, u.id, 'updates', { 'media.0.status': 'ready' }, started, 'old')).rejects.toThrow();
    await applyResult(Update as any, u.id, 'updates', { 'media.0.status': 'ready' }, started, 'new');
    expect((await Update.findById(u.id))!.media[0]!.status).toBe('ready');
  });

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

  it.each([31, 120, 48 * 60])('does not infer upload failure from %i minutes without a browser heartbeat', async minutes => {
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing' }] });
    const old = new Date(Date.now() - minutes * 60000);
    await Update.collection.updateOne({ _id: u._id }, { $set: { createdAt: old, updatedAt: old } });
    await reconcileStuckUpdates();
    const after = await Update.findById(u.id);
    expect(after!.media[0]!.status).toBe('processing');
    expect(after!.media[0]!.processingStartedAt).toBeUndefined();
    expect(after!.media[0]!.error).toBeUndefined();
  });

  it('finishes a slow background upload on the same draft and dispatches one fenced transcode', async () => {
    const oldUrl = process.env.TRANSCODER_URL; const oldSecret = process.env.TRANSCODER_SHARED_SECRET;
    process.env.TRANSCODER_URL = 'https://transcoder.example.test'; process.env.TRANSCODER_SHARED_SECRET = 'isolated-test-secret';
    const dispatch = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 202 } as Response);
    try {
      const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: 'Slow upload', media: [{ rawKey: 'slow.mp4', status: 'processing' }] });
      const old = new Date(Date.now() - 2 * 60 * 60000);
      await Update.collection.updateOne({ _id: u._id }, { $set: { createdAt: old, updatedAt: old } });
      await reconcileStuckUpdates();
      expect(dispatch).not.toHaveBeenCalled();
      await Promise.all([finalizeUpdate(u.id), finalizeUpdate(u.id)]);
      await new Promise(resolve => setImmediate(resolve));
      expect(dispatch).toHaveBeenCalledTimes(1);
      const current = (await Update.findById(u.id))!;
      const attempt = current.media[0]!.processingStartedAt!;
      expect(attempt.getTime()).toBeGreaterThan(old.getTime());
      expect(await Update.countDocuments({ _id: u._id })).toBe(1);
      expect(await claimMediaAttempt(Update, u.id, 'slow.mp4', attempt, 'upload-worker', 'media.0')).toBe('claimed');
      await applyResult(Update, u.id, 'updates', { 'media.0.status': 'ready' }, attempt, 'upload-worker');
      expect((await Update.findById(u.id))!.media[0]!.status).toBe('ready');
    } finally {
      dispatch.mockRestore();
      if (oldUrl === undefined) delete process.env.TRANSCODER_URL; else process.env.TRANSCODER_URL = oldUrl;
      if (oldSecret === undefined) delete process.env.TRANSCODER_SHARED_SECRET; else process.env.TRANSCODER_SHARED_SECRET = oldSecret;
    }
  });

  it('does not overwrite a video completed after the sweep reads it', async () => {
    const u = await Update.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '',
      media: [{ rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000) }],
    });
    const original = Update.updateOne.bind(Update);
    const write = jest.spyOn(Update, 'updateOne').mockImplementationOnce((async (...args: any[]) => {
      await Update.collection.updateOne({ _id: u._id }, { $set: { 'media.0.status': 'ready' } });
      return original(...args as Parameters<typeof Update.updateOne>);
    }) as any);
    try {
      await reconcileStuckUpdates();
      expect((await Update.findById(u.id))!.media[0]!.status).toBe('ready');
    } finally { write.mockRestore(); }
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
    const results = await Promise.all(Array.from({ length: 8 }, () => claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media')));
    expect(results.filter((r) => r === 'claimed')).toHaveLength(1);
    expect(results.filter((r) => r === 'existing')).toHaveLength(7);
    expect(await claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media')).toBe('existing');
  });

  it('allows the claimed attempt to complete and fences a late worker after retry', async () => {
    const first = new Date(Date.now() - 60000), next = new Date();
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: first }, expiresAt: new Date(Date.now() + 3600000) });
    expect(await claimMediaAttempt(Story, s.id, 'k', first, 'owner', 'media')).toBe('claimed');
    await Story.updateOne({ _id: s._id }, { $set: { 'media.processingStartedAt': next }, $unset: { 'media.transcodeClaimedAt': 1 } });
    expect(await claimMediaAttempt(Story, s.id, 'k', next, 'owner', 'media')).toBe('claimed');
    await expect(applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, first, 'owner')).rejects.toThrow(/no document matched/);
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, next, 'owner');
    expect((await Story.findById(s.id))!.media!.status).toBe('ready');
  });

  it('keeps a long-running accepted job claimed across repeated sweeps and retries', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    expect(await claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media')).toBe('claimed');
    for (let step = 1; step <= 3; step++) {
      await applyResult(Story as any, s.id, 'stories', { 'media.processingStep': step, 'media.transcodeHeartbeatAt': new Date() }, started, 'owner');
      await reconcileStuckStories();
      const retry = await finalizeStory(s.id);
      expect(retry.media!.status).toBe('processing');
      expect(retry.media!.processingStartedAt!.getTime()).toBe(started.getTime());
      expect(await claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media')).toBe('existing');
    }
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started, 'owner');
    expect((await Story.findById(s.id))!.media!.status).toBe('ready');
  });

  it('recovers a dead claimed worker once and fences its late result', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    await claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media');
    await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeHeartbeatAt': new Date(Date.now() - 5 * 60000) } });
    await reconcileStuckStories();
    expect((await finalizeStory(s.id)).media!.status).toBe('stalled');
    const results = await Promise.all(['replacement-a', 'replacement-b'].map(owner => claimMediaAttempt(Story, s.id, 'k', started, owner, 'media')));
    expect(results.filter(result => result === 'claimed')).toHaveLength(1);
    const replacement = (await Story.findById(s.id))!.media!.transcodeOwner!;
    await expect(applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started, 'owner')).rejects.toThrow(/no document matched/);
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started, replacement);
    expect((await Story.findById(s.id))!.media!.status).toBe('ready');
  });

  it('redispatches a dead worker using the same attempt and makes recovery terminal after three dead claims', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    await claimMediaAttempt(Story, s.id, 'k', started, 'dead', 'media');
    await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeHeartbeatAt': new Date(Date.now() - 5 * 60000) } });
    const previousUrl = process.env.TRANSCODER_URL, previousSecret = process.env.TRANSCODER_SHARED_SECRET;
    process.env.TRANSCODER_URL = 'https://transcoder.invalid'; process.env.TRANSCODER_SHARED_SECRET = 'test-secret';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      expect(JSON.parse(String(init!.body)).attempt).toBe(started.toISOString());
      expect(await claimMediaAttempt(Story, s.id, 'k', started, 'replacement', 'media')).toBe('claimed');
      return { status: 202, ok: true } as Response;
    });
    try {
      await reconcileStuckStories();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await Story.findById(s.id))!.media!.transcodeOwner).toBe('replacement');
      await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeClaims': 3, 'media.transcodeHeartbeatAt': new Date(Date.now() - 5 * 60000) } });
      await reconcileStuckStories();
      expect((await Story.findById(s.id))!.media!.status).toBe('failed');
      await expect(applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started, 'replacement')).rejects.toThrow();
    } finally {
      fetchMock.mockRestore();
      if (previousUrl === undefined) delete process.env.TRANSCODER_URL; else process.env.TRANSCODER_URL = previousUrl;
      if (previousSecret === undefined) delete process.env.TRANSCODER_SHARED_SECRET; else process.env.TRANSCODER_SHARED_SECRET = previousSecret;
    }
  });

  it('ends a stale claim after the recovery deadline when redispatch cannot reach the transcoder', async () => {
    const started = new Date(Date.now() - 31 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    await claimMediaAttempt(Story, s.id, 'k', started, 'unreachable', 'media');
    await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeHeartbeatAt': new Date(Date.now() - 5 * 60000) } });
    await reconcileStuckStories();
    expect((await Story.findById(s.id))!.media!.status).toBe('failed');
    await expect(applyResult(Story as any, s.id, 'stories', { 'media.status': 'ready' }, started, 'unreachable')).rejects.toThrow();
  });

  it('surfaces a worker with no progress even when its heartbeat remains alive', async () => {
    const started = new Date(Date.now() - 20 * 60000);
    const s = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'k', status: 'processing', processingStartedAt: started }, expiresAt: new Date(Date.now() + 3600000) });
    await claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media');
    await Story.updateOne({ _id: s._id }, { $set: { 'media.transcodeProgressAt': new Date(Date.now() - 11 * 60000) } });
    await reconcileStuckStories();
    expect((await finalizeStory(s.id)).media!.status).toBe('stalled');
    expect(await claimMediaAttempt(Story, s.id, 'k', started, 'owner', 'media')).toBe('existing');
    await applyResult(Story as any, s.id, 'stories', { 'media.status': 'processing', 'media.processingStep': 2, 'media.transcodeProgressAt': new Date() }, started, 'owner');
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
