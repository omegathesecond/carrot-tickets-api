import { connectTestDb, clearTestDb, disconnectTestDb } from '../../__tests__/helpers/mongo';
import { Update } from '@models/update.model';
import { Story } from '@models/story.model';
import { reconcileStuckUpdates, reconcileStuckStories } from '@services/transcode.client';
import mongoose from 'mongoose';

describe('reconcileStuckUpdates', () => {
  beforeAll(connectTestDb);
  afterEach(clearTestDb);
  afterAll(disconnectTestDb);

  it('keeps a long-running accepted worker with a live lease processing', async () => {
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000), transcodeLeaseId: 'live', transcodeLeaseUntil: new Date(Date.now() + 60000) }] });
    await reconcileStuckUpdates();
    expect((await Update.findById(u.id))!.media[0]!.status).toBe('processing');
  });

  it('fails a dead worker only after its lease expires', async () => {
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000), transcodeLeaseId: 'dead', transcodeLeaseUntil: new Date(Date.now() - 1000) }] });
    await reconcileStuckUpdates();
    expect((await Update.findById(u.id))!.media[0]!.status).toBe('failed');
  });

  it('preserves a slow active upload beyond 30 minutes and expires it after renewal stops', async () => {
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing', uploadLeaseUntil: new Date(Date.now() + 60000) }] });
    await Update.collection.updateOne({ _id: u._id }, { $set: { createdAt: new Date(Date.now() - 31 * 60000) } });
    await reconcileStuckUpdates();
    expect((await Update.findById(u.id))!.media[0]!.status).toBe('processing');
    await Update.collection.updateOne({ _id: u._id }, { $set: { 'media.0.uploadLeaseUntil': new Date(Date.now() - 1000) } });
    await reconcileStuckUpdates();
    expect((await Update.findById(u.id))!.media[0]!.status).toBe('failed');
  });

  it('does not expire an upload renewed after the sweep reads it', async () => {
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing', uploadLeaseUntil: new Date(Date.now() - 1000) }] });
    await Update.collection.updateOne({ _id: u._id }, { $set: { createdAt: new Date(Date.now() - 31 * 60000) } });
    const original = Update.updateOne.bind(Update);
    const write = jest.spyOn(Update, 'updateOne').mockImplementationOnce((async (...args: any[]) => {
      await Update.collection.updateOne({ _id: u._id }, { $set: { 'media.0.uploadLeaseUntil': new Date(Date.now() + 60000) } });
      return original(...args as Parameters<typeof Update.updateOne>);
    }) as any);
    try { await reconcileStuckUpdates(); expect((await Update.findById(u.id))!.media[0]!.status).toBe('processing'); }
    finally { write.mockRestore(); }
  });

  it('marks an abandoned upload as failed without dispatching it', async () => {
    const u = await Update.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '', media: [{ rawKey: 'k', status: 'processing' }] });
    await Update.collection.updateOne({ _id: u._id }, { $set: { createdAt: new Date(Date.now() - 31 * 60000) } });
    await reconcileStuckUpdates();
    const after = await Update.findById(u.id);
    expect(after!.media[0]!.status).toBe('failed');
    expect(after!.media[0]!.error).toBe('upload timed out');
  });

  it('does not overwrite a video completed after the sweep reads it', async () => {
    const u = await Update.create({
      authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', caption: '',
      media: [{ rawKey: 'k', status: 'processing', processingStartedAt: new Date(Date.now() - 31 * 60000), transcodeLeaseId: 'dead', transcodeLeaseUntil: new Date(Date.now() - 1000) }],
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
