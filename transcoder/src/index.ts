import express from 'express';
import { makeDownloadCopy } from './downloadCopy';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { getObject, putObject, publicUrl } from './r2';
import { buildRenditionArgs, buildPosterArgs, runFfmpeg, buildProbeArgs, runProbe, parseProbe } from './ffmpeg';
import { connect, Update, StoryTarget, EventPlanMessageTarget } from './db';
import { renditionKeyPrefix, readyUpdateOps, failedUpdateOps, type MediaCollection } from './mediaTarget';
import { applyResult } from './writeResult';
import { claimStoryAttempt } from './storyClaim';

const app = express();
app.use(express.json({ limit: '7mb' }));
app.get('/health', (_req, res) => res.status(200).json({ ok: true }));

let activeDownloads = 0;
app.post('/download-copy', async (req, res) => {
  const secret = process.env.TRANSCODER_SHARED_SECRET;
  if (!secret || req.header('x-transcoder-secret') !== secret) return res.status(401).json({ error: 'unauthorized' });
  const { key, kind, avatar } = req.body || {};
  const validAvatar = kind === 'image' && typeof key === 'string' && /^buyers\/[a-f0-9]{24}\/avatar\/\d{13}-avatar\.[a-zA-Z0-9_]+$/.test(key) && typeof avatar === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(avatar) && Buffer.byteLength(avatar, 'base64') <= 5 * 1024 * 1024;
  if (!validAvatar && (typeof key !== 'string' || !/^updates\/(raw\/[a-zA-Z0-9.-]+|ready\/[a-f0-9]{24}\/720\.mp4)$/.test(key) || !['image', 'video'].includes(kind) || avatar !== undefined)) {
    return res.status(400).json({ error: 'invalid media' });
  }
  if (activeDownloads >= 2) return res.status(503).json({ error: 'busy' });
  activeDownloads++;
  try {
    const copy = await makeDownloadCopy(key, kind, validAvatar ? Buffer.from(avatar, 'base64') : undefined);
    return res.type(copy.type).set('X-Media-Extension', copy.extension).send(copy.bytes);
  } catch (error) {
    console.error('Download copy failed:', error);
    return res.status(500).json({ error: 'processing failed' });
  } finally { activeDownloads--; }
});

app.post('/transcode', async (req, res) => {
  const secret = process.env.TRANSCODER_SHARED_SECRET;
  if (!secret || req.header('x-transcoder-secret') !== secret) return res.status(401).json({ error: 'unauthorized' });
  const { updateId, rawKey, collection, attempt } = req.body || {};
  if (!updateId || !rawKey) return res.status(400).json({ error: 'updateId and rawKey required' });
  // Defaults to 'updates' for backward compat with any in-flight caller that
  // predates this field — everything on the api side now sends it explicitly.
  const target: MediaCollection =
    collection === 'stories' ? 'stories' : collection === 'eventPlanMessages' ? 'eventPlanMessages' : 'updates';
  let storyAttempt: Date | undefined;
  if (target === 'stories') {
    storyAttempt = new Date(attempt);
    if (!attempt || Number.isNaN(storyAttempt.getTime())) return res.status(400).json({ error: 'valid story attempt required' });
    try {
      await connect();
      const claim = await claimStoryAttempt(StoryTarget, updateId, rawKey, storyAttempt);
      if (claim === 'existing') return res.status(202).json({ accepted: true });
      if (claim === 'stale') return res.status(409).json({ error: 'story attempt is no longer processing' });
    } catch (error) {
      console.error('Could not claim story transcode:', error);
      return res.status(503).json({ error: 'could not claim transcode' });
    }
  }
  res.status(202).json({ accepted: true });
  process.nextTick(() => transcode(updateId, rawKey, target, storyAttempt).catch((e) => console.error('transcode job failed:', e?.message)));
});

async function transcode(updateId: string, rawKey: string, collection: MediaCollection, attempt?: Date): Promise<void> {
  await connect();
  const Model = collection === 'stories' ? StoryTarget : collection === 'eventPlanMessages' ? EventPlanMessageTarget : Update;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-'));
  // A claim is never revoked on a heartbeat timeout. Heartbeats make live
  // long-running work visible; if the worker disappears its ownership remains
  // uncertain until it can report a terminal result.
  const heartbeat = attempt ? setInterval(() => {
    applyResult(Model, updateId, collection, { 'media.transcodeHeartbeatAt': new Date() }, attempt)
      .catch((e) => console.error('story transcode heartbeat failed:', e?.message));
  }, 30000) : undefined;
  heartbeat?.unref();
  const input = path.join(dir, 'in');
  const progress = async (step: number) => {
    if (collection === 'stories') await applyResult(Model, updateId, collection, { 'media.processingStep': step, 'media.transcodeHeartbeatAt': new Date(), 'media.transcodeProgressAt': new Date(), 'media.status': 'processing' }, attempt);
  };
  try {
    await fs.writeFile(input, await getObject(rawKey, Infinity));
    await progress(1);
    const p720 = path.join(dir, '720.mp4'); const p480 = path.join(dir, '480.mp4'); const pj = path.join(dir, 'poster.jpg');
    await runFfmpeg(buildRenditionArgs(input, p720, 1280));
    await progress(2);
    await runFfmpeg(buildRenditionArgs(input, p480, 854));
    await progress(3);
    await runFfmpeg(buildPosterArgs(input, pj));
    await progress(4);
    const { width, height, durationSec } = parseProbe(await runProbe(buildProbeArgs(p720)));
    const prefix = renditionKeyPrefix(collection, updateId) + (attempt ? `/${attempt.getTime()}` : '');
    const k720 = `${prefix}/720.mp4`, k480 = `${prefix}/480.mp4`, kp = `${prefix}/poster.jpg`;
    await putObject(k720, await fs.readFile(p720), 'video/mp4');
    await progress(5);
    await putObject(k480, await fs.readFile(p480), 'video/mp4');
    await progress(6);
    await putObject(kp, await fs.readFile(pj), 'image/jpeg');
    await progress(7);
    await applyResult(Model, updateId, collection, readyUpdateOps(collection, { url: publicUrl(k720), url480: publicUrl(k480), poster: publicUrl(kp), width, height, durationSec }), attempt);
  } catch (err: any) {
    // The failure write gets the same zero-match guard, but its own throw is
    // swallowed and logged: we are already unwinding a real error, and
    // replacing it with "couldn't record the error" would lose the cause.
    try {
      await applyResult(Model, updateId, collection, failedUpdateOps(collection, err?.message?.slice(0, 400) || 'transcode failed'), attempt);
    } catch (writeErr: any) {
      console.error('could not record transcode failure:', writeErr?.message);
    }
    throw err;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`transcoder on :${port}`));
