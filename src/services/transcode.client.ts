import { R2Service } from '@utils/r2.service';
import { Update } from '@models/update.model';
import { Story } from '@models/story.model';

/**
 * Minimal shape triggerTranscode needs — an id, a raw R2 key, and which
 * collection to write the result back to. IUpdate and IStory both carry a
 * `media` shape that's structurally compatible once wrapped (Update.media is
 * already an array; Story.media is a single embedded doc, wrapped as a
 * one-item array — see finalizeStory in @services/story.service).
 *
 * `collection` is REQUIRED, not defaulted: the separate transcoder
 * microservice (transcoder/src/index.ts) uses it to pick which document
 * (and which field path — Update's `media.0.*` vs Story's `media.*`) to
 * write the ready/failed result back to. Before this field existed, every
 * call wrote to the hardcoded `updates` collection at `media.0.*`, which
 * silently wedged every video Story in 'processing' forever (see the git
 * history of finalizeStory's CAVEAT comment).
 */
export interface Transcodable {
  id?: unknown; // mongoose's Document.id is itself optional/`any` — matched here so real docs satisfy this structurally
  media: { rawKey: string }[]; // videos are always a single item — media[0]
  collection: 'updates' | 'stories' | 'eventPlanMessages';
  attempt?: Date;
}

/** A request the transcoder explicitly rejected before accepting work. */
export class TranscodeDispatchRejected extends Error {}

export async function triggerTranscode(target: Transcodable): Promise<void> {
  const url = process.env['TRANSCODER_URL'];
  const secret = process.env['TRANSCODER_SHARED_SECRET'];
  if (!url || !secret) throw new TranscodeDispatchRejected('TRANSCODER_URL / TRANSCODER_SHARED_SECRET not configured');
  const rawKey = target.media[0]?.rawKey;
  if (!rawKey) throw new TranscodeDispatchRejected('Transcodable has no media[0].rawKey');
  const res = await fetch(`${url}/transcode`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-transcoder-secret': secret },
    body: JSON.stringify({ updateId: String(target.id), rawKey, collection: target.collection, attempt: target.attempt }),
    signal: AbortSignal.timeout(15000),
  });
  if (res.status >= 400 && res.status < 500) throw new TranscodeDispatchRejected(`Transcoder responded ${res.status}`);
  if (!res.ok) throw new Error(`Transcoder responded ${res.status}`);
}

export async function reconcileStuckUpdates(): Promise<void> {
  const now = Date.now();
  const retryBefore = new Date(now - 10 * 60000);
  const failBefore = new Date(now - 30 * 60000);
  const stuck = await Update.find({ kind: 'video', status: 'active', 'media.status': 'processing' }).select('_id media createdAt').lean();
  for (const u of stuck) {
    const started = u.media?.[0]?.processingStartedAt ? new Date(u.media[0].processingStartedAt).getTime() : new Date(u.createdAt).getTime();
    if (!u.media?.[0]?.processingStartedAt && started < failBefore.getTime()) {
      await Update.updateOne({ _id: u._id, 'media.0.processingStartedAt': { $exists: false }, 'media.0.status': 'processing' }, { $set: { 'media.0.status': 'failed', 'media.0.error': 'upload timed out' } });
    } else if (u.media?.[0]?.processingStartedAt && started < failBefore.getTime()) {
      await Update.updateOne({ _id: u._id, status: 'active', 'media.0.status': 'processing', 'media.0.processingStartedAt': u.media[0].processingStartedAt }, { $set: { 'media.0.status': 'failed', 'media.0.error': 'transcode timed out' } });
    } else if (u.media?.[0]?.processingStartedAt && started < retryBefore.getTime()) {
      const full = await Update.findById(u._id);
      if (full) triggerTranscode({ id: full.id, media: full.media, collection: 'updates' }).catch((e) => console.error('re-trigger transcode failed:', e?.message));
    }
  }
}

/**
 * Same sweep as reconcileStuckUpdates, for Story's single embedded `media`
 * doc instead of Update's `media` array. Without this, a video Story whose
 * transcode job crashed (or never got dispatched — a transient
 * TRANSCODER_URL misconfig, a dropped request) stays 'processing' until its
 * 48h TTL quietly deletes it — the author never learns it failed. This flips
 * Unclaimed dispatches fail after ten minutes. A stale claim is redispatched
 * with the same attempt; the transcoder atomically transfers ownership and
 * fences writes and rendition keys from the old worker.
 */
export async function reconcileStuckStories(): Promise<void> {
  const now = Date.now();
  const retryBefore = new Date(now - 2 * 60000);
  const failBefore = new Date(now - 10 * 60000);
  const recoveryDeadline = new Date(now - 30 * 60000);
  const stuck = await Story.find({ kind: 'video', 'media.status': { $in: ['processing', 'stalled'] } }).select('_id media').lean();
  for (const s of stuck) {
    const started = s.media?.processingStartedAt ? new Date(s.media.processingStartedAt).getTime() : now;
    if (started < failBefore.getTime()) {
      const identity = { _id: s._id, 'media.status': { $in: ['processing', 'stalled'] }, 'media.processingStartedAt': s.media?.processingStartedAt };
      await Story.updateOne({ ...identity, 'media.transcodeClaimedAt': { $exists: false } }, { $set: { 'media.status': 'failed', 'media.error': 'Video processing could not be started. Please retry.' } });
      const staleHeartbeat = new Date(now - 3 * 60000);
      await Story.updateOne({ ...identity, 'media.transcodeHeartbeatAt': { $lt: staleHeartbeat }, $or: [{ 'media.transcodeClaims': { $gte: 3 } }, { 'media.processingStartedAt': { $lt: recoveryDeadline } }] }, { $set: { 'media.status': 'failed', 'media.error': 'Video processing stopped. Please retry.' } });
      await Story.updateOne({ ...identity, 'media.transcodeClaimedAt': { $exists: true }, $or: [{ 'media.transcodeHeartbeatAt': { $lt: staleHeartbeat } }, { 'media.transcodeHeartbeatAt': { $exists: false }, 'media.transcodeClaimedAt': { $lt: staleHeartbeat } }, { 'media.transcodeProgressAt': { $lt: failBefore } }] }, { $set: { 'media.status': 'stalled', 'media.error': 'Processing status is unconfirmed. Retry to check again.' } });
      if (s.media?.transcodeClaimedAt && (s.media.transcodeClaims ?? 0) < 3 && started >= recoveryDeadline.getTime() && s.media?.transcodeHeartbeatAt && new Date(s.media.transcodeHeartbeatAt).getTime() < staleHeartbeat.getTime() && s.media.processingStartedAt) {
        triggerTranscode({ id: s._id, media: [{ rawKey: s.media.rawKey }], collection: 'stories', attempt: s.media.processingStartedAt }).catch((e) => console.error('recover transcode (story) failed:', e?.message));
      }
    } else if (started < retryBefore.getTime()) {
      const full = await Story.findById(s._id);
      // kind:'video' in the query above guarantees media is present — only
      // 'if_i_go' Stories can ever have no media (see @models/story.model).
      if (full?.media?.processingStartedAt) triggerTranscode({ id: full.id, media: [{ rawKey: full.media.rawKey }], collection: 'stories', attempt: full.media.processingStartedAt }).catch((e) => console.error('re-trigger transcode (story) failed:', e?.message));
    }
  }
}

/** Generate a transient watermarked copy; the transcoder never writes the source. */
export async function createDownloadCopy(key: string, kind: 'image' | 'video', source: 'updates' | 'avatar'): Promise<{ bytes: Buffer; type: string; extension: string }> {
  const url = process.env['TRANSCODER_URL'];
  const secret = process.env['TRANSCODER_SHARED_SECRET'];
  if (!url || !secret) throw new Error('TRANSCODER_URL / TRANSCODER_SHARED_SECRET not configured');
  const avatar = source === 'avatar' ? (await R2Service.getBuffer(key, 5 * 1024 * 1024)).toString('base64') : undefined;
  const response = await fetch(`${url}/download-copy`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-transcoder-secret': secret },
    body: JSON.stringify({ key, kind, avatar }), signal: AbortSignal.timeout(240000),
  });
  if (!response.ok) throw new Error(`Transcoder download responded ${response.status}`);
  const type = response.headers.get('content-type')?.split(';')[0];
  const extension = response.headers.get('x-media-extension');
  if (!type || !extension || !['png', 'mp4', 'mov', 'webm'].includes(extension)) throw new Error('Invalid transcoder media response');
  return { bytes: Buffer.from(await response.arrayBuffer()), type, extension };
}
