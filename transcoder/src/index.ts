import { progressDeadline } from './progressDeadline';
import express from 'express';
import { makeDownloadCopy } from './downloadCopy';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { getObject, putObject, publicUrl } from './r2';
import { buildRenditionArgs, buildPosterArgs, runFfmpeg, buildProbeArgs, runProbe, parseProbe, validateVideoDuration } from './ffmpeg';
import { connect, Update, StoryTarget, EventPlanMessageTarget } from './db';
import { isDownloadableUpdateKey, renditionKeyPrefix, readyUpdateOps, failedUpdateOps, type MediaCollection } from './mediaTarget';
import { applyResult } from './writeResult';
import { claimMediaAttempt } from './storyClaim';
import { randomUUID } from 'crypto';

export const app = express();
app.use(express.json({ limit: '7mb' }));
app.get('/health', (_req, res) => res.status(200).json({ ok: true }));

let activeDownloads = 0;
app.post('/download-copy', async (req, res) => {
  const secret = process.env.TRANSCODER_SHARED_SECRET;
  if (!secret || req.header('x-transcoder-secret') !== secret) return res.status(401).json({ error: 'unauthorized' });
  const { key, kind, avatar } = req.body || {};
  const validAvatar = kind === 'image' && typeof key === 'string' && /^buyers\/[a-f0-9]{24}\/avatar\/(?:\d{13}-avatar\.[a-zA-Z0-9_]+|[a-f0-9-]{36}\/high\.webp)$/.test(key) && typeof avatar === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(avatar) && Buffer.byteLength(avatar, 'base64') <= 5 * 1024 * 1024;
  if (!validAvatar && (!isDownloadableUpdateKey(key) || !['image', 'video'].includes(kind) || avatar !== undefined)) {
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

let activeVideoChecks = 0;
app.post('/validate-video', async (req, res) => {
  const secret = process.env.TRANSCODER_SHARED_SECRET;
  if (!secret || req.header('x-transcoder-secret') !== secret) return res.status(401).json({ error: 'unauthorized' });
  const { key } = req.body || {};
  if (typeof key !== 'string' || !/^updates\/raw\/\d{13}-[a-f0-9]{12}\.(mp4|mov|webm)$/.test(key)) return res.status(400).json({ error: 'invalid media key' });
  if (activeVideoChecks >= 2) return res.status(503).json({ error: 'Video validation is busy. Please retry.' });
  activeVideoChecks++;
  let dir: string | undefined;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-check-'));
    const input = path.join(dir, 'input');
    await fs.writeFile(input, await getObject(key, 100 * 1024 * 1024, AbortSignal.timeout(30000)));
    const result = await runProbe(buildProbeArgs(input), AbortSignal.timeout(30000));
    try { validateVideoDuration(result); } catch (error: any) { return res.status(422).json({ error: error.message }); }
    return res.json({ success: true });
  } catch (error) {
    console.error('Video validation failed:', error);
    return res.status(503).json({ error: 'Video validation failed. Please retry.' });
  } finally {
    activeVideoChecks--;
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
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
  let owner: string | undefined;
  if (target === 'stories' || target === 'updates') {
    storyAttempt = new Date(attempt);
    if (!attempt || Number.isNaN(storyAttempt.getTime())) return res.status(400).json({ error: 'valid story attempt required' });
    try {
      await connect();
      owner = randomUUID();
      const claim = await claimMediaAttempt(target === 'stories' ? StoryTarget : Update, updateId, rawKey, storyAttempt, owner, target === 'stories' ? 'media' : 'media.0');
      if (claim === 'existing') return res.status(202).json({ accepted: true });
      if (claim === 'stale') return res.status(409).json({ error: 'story attempt is no longer processing' });
    } catch (error) {
      console.error('Could not claim story transcode:', error);
      return res.status(503).json({ error: 'could not claim transcode' });
    }
  }
  res.status(202).json({ accepted: true });
  process.nextTick(() => transcode(updateId, rawKey, target, storyAttempt, owner).catch((e) => console.error('transcode job failed:', e?.message)));
});

async function transcode(updateId: string, rawKey: string, collection: MediaCollection, attempt?: Date, owner?: string): Promise<void> {
  await connect();
  const Model = collection === 'stories' ? StoryTarget : collection === 'eventPlanMessages' ? EventPlanMessageTarget : Update;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-'));
  const controller = new AbortController();
  const deadline = attempt ? progressDeadline(controller) : undefined;
  const mediaPrefix = collection === 'stories' ? 'media' : 'media.0';
  let heartbeatPending = false;
  const heartbeat = attempt ? setInterval(() => {
    if (heartbeatPending) return;
    heartbeatPending = true;
    let deadline: ReturnType<typeof setTimeout>;
    Promise.race([
      applyResult(Model, updateId, collection, { [`${mediaPrefix}.transcodeHeartbeatAt`]: new Date() }, attempt, owner),
      new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('heartbeat timed out')), 30000); }),
    ]).catch((e) => { console.error('story transcode heartbeat failed:', e?.message); controller.abort(); })
      .finally(() => { clearTimeout(deadline); heartbeatPending = false; });
  }, 30000) : undefined;
  heartbeat?.unref();
  const input = path.join(dir, 'in');
  const progress = async (step: number) => {
    controller.signal.throwIfAborted();
    if (attempt) {
      await applyResult(Model, updateId, collection, { [`${mediaPrefix}.processingStep`]: step, [`${mediaPrefix}.transcodeHeartbeatAt`]: new Date(), [`${mediaPrefix}.transcodeProgressAt`]: new Date(), [`${mediaPrefix}.status`]: 'processing' }, attempt, owner);
      deadline?.reset();
    }
  };
  try {
    await fs.writeFile(input, await getObject(rawKey, Infinity, attempt ? controller.signal : undefined));
    await progress(1);
    validateVideoDuration(await runProbe(buildProbeArgs(input), attempt ? controller.signal : undefined));
    const p720 = path.join(dir, '720.mp4'); const p480 = path.join(dir, '480.mp4'); const pj = path.join(dir, 'poster.jpg');
    await runFfmpeg(buildRenditionArgs(input, p720, 1280), attempt ? controller.signal : undefined);
    await progress(2);
    await runFfmpeg(buildRenditionArgs(input, p480, 854), attempt ? controller.signal : undefined);
    await progress(3);
    await runFfmpeg(buildPosterArgs(input, pj), attempt ? controller.signal : undefined);
    await progress(4);
    const { width, height, durationSec } = parseProbe(await runProbe(buildProbeArgs(p720), attempt ? controller.signal : undefined));
    const prefix = renditionKeyPrefix(collection, updateId) + (attempt ? `/${attempt.getTime()}/${owner}` : '');
    const k720 = `${prefix}/720.mp4`, k480 = `${prefix}/480.mp4`, kp = `${prefix}/poster.jpg`;
    await putObject(k720, await fs.readFile(p720), 'video/mp4', attempt ? controller.signal : undefined);
    await progress(5);
    await putObject(k480, await fs.readFile(p480), 'video/mp4', attempt ? controller.signal : undefined);
    await progress(6);
    await putObject(kp, await fs.readFile(pj), 'image/jpeg', attempt ? controller.signal : undefined);
    await progress(7);
    controller.signal.throwIfAborted();
    await applyResult(Model, updateId, collection, readyUpdateOps(collection, { url: publicUrl(k720), url480: publicUrl(k480), poster: publicUrl(kp), width, height, durationSec }), attempt, owner);
  } catch (err: any) {
    // The failure write gets the same zero-match guard, but its own throw is
    // swallowed and logged: we are already unwinding a real error, and
    // replacing it with "couldn't record the error" would lose the cause.
    try {
      await applyResult(Model, updateId, collection, failedUpdateOps(collection, err?.message?.slice(0, 400) || 'transcode failed'), attempt, owner);
    } catch (writeErr: any) {
      console.error('could not record transcode failure:', writeErr?.message);
    }
    throw err;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    deadline?.clear();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const port = process.env.PORT || 8080;
if (require.main === module) app.listen(port, () => console.log(`transcoder on :${port}`));
