import { HttpError } from '@utils/httpError.util';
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

async function reconcileAttempt(model: any, id: unknown, media: { rawKey: string; processingStartedAt?: Date; transcodeClaimedAt?: Date; transcodeHeartbeatAt?: Date; transcodeClaims?: number }, prefix: 'media' | 'media.0', collection: 'stories' | 'updates', now: number): Promise<void> {
  if (!media.processingStartedAt) return;
  const started = new Date(media.processingStartedAt).getTime();
  const identity = { _id: id, ...(collection === 'updates' ? { status: 'active' } : {}), [`${prefix}.status`]: { $in: ['processing', 'stalled'] }, [`${prefix}.processingStartedAt`]: media.processingStartedAt };
  const staleHeartbeat = new Date(now - 3 * 60000);
  if (started < now - 10 * 60000) {
    await model.updateOne({ ...identity, [`${prefix}.transcodeClaimedAt`]: { $exists: false } }, { $set: { [`${prefix}.status`]: 'failed', [`${prefix}.error`]: 'Video processing could not be started. Please retry.' } });
    await model.updateOne({ ...identity, [`${prefix}.transcodeHeartbeatAt`]: { $lt: staleHeartbeat }, $or: [{ [`${prefix}.transcodeClaims`]: { $gte: 3 } }, { [`${prefix}.processingStartedAt`]: { $lt: new Date(now - 30 * 60000) } }] }, { $set: { [`${prefix}.status`]: 'failed', [`${prefix}.error`]: 'Video processing stopped. Please retry.' } });
    await model.updateOne({ ...identity, [`${prefix}.transcodeClaimedAt`]: { $exists: true }, $or: [{ [`${prefix}.transcodeHeartbeatAt`]: { $lt: staleHeartbeat } }, { [`${prefix}.transcodeHeartbeatAt`]: { $exists: false }, [`${prefix}.transcodeClaimedAt`]: { $lt: staleHeartbeat } }, { [`${prefix}.transcodeProgressAt`]: { $lt: new Date(now - 10 * 60000) } }] }, { $set: { [`${prefix}.status`]: 'stalled', [`${prefix}.error`]: 'Processing status is unconfirmed. Retry to check again.' } });
  }
  const retryUnclaimed = !media.transcodeClaimedAt && started >= now - 10 * 60000 && started < now - 2 * 60000;
  const retryStale = media.transcodeClaimedAt && (media.transcodeClaims ?? 0) < 3 && started >= now - 30 * 60000 && media.transcodeHeartbeatAt && new Date(media.transcodeHeartbeatAt).getTime() < staleHeartbeat.getTime();
  if (retryUnclaimed || retryStale) {
    triggerTranscode({ id, media: [{ rawKey: media.rawKey }], collection, attempt: media.processingStartedAt }).catch((e) => console.error(`recover transcode (${collection}) failed:`, e?.message));
  }
}

export async function reconcileStuckUpdates(): Promise<void> {
  const now = Date.now();
  const stuck = await Update.find({ kind: 'video', status: 'active', 'media.status': { $in: ['processing', 'stalled'] } }).select('_id media').lean();
  for (const u of stuck) {
    const media = u.media?.[0];
    if (!media) continue;
    // A direct R2 upload can remain active while its browser's timers are
    // throttled. Neither document age nor a missing browser heartbeat proves
    // that transfer failed. Only reconcile an actual processing attempt;
    // upload errors/cancellation remain explicit outcomes of the uploader.
    await reconcileAttempt(Update, u._id, media, 'media.0', 'updates', now);
  }
}

export async function reconcileStuckStories(): Promise<void> {
  const now = Date.now();
  const stuck = await Story.find({ kind: 'video', 'media.status': { $in: ['processing', 'stalled'] } }).select('_id media').lean();
  for (const s of stuck) if (s.media) await reconcileAttempt(Story, s._id, s.media, 'media', 'stories', now);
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

/** Inspect a direct-uploaded video using the transcoder's actual media probe. */
export async function validateUploadedVideo(rawKey: string): Promise<void> {
  const url = process.env['TRANSCODER_URL'];
  const secret = process.env['TRANSCODER_SHARED_SECRET'];
  if (!url || !secret) throw new Error('TRANSCODER_URL / TRANSCODER_SHARED_SECRET not configured');
  const response = await fetch(`${url}/validate-video`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-transcoder-secret': secret },
    body: JSON.stringify({ key: rawKey }), signal: AbortSignal.timeout(65000),
  });
  if (response.status === 422) {
    const body = await response.json() as { error?: string };
    throw new HttpError(400, body.error || 'Could not read this video. Please choose another file.');
  }
  if (!response.ok) throw new Error(`Video validation failed (${response.status})`);
}
