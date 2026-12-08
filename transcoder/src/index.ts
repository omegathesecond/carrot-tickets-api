import express from 'express';
import { randomUUID } from 'crypto';
import { makeDownloadCopy } from './downloadCopy';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { getObject, putObject, publicUrl } from './r2';
import { buildRenditionArgs, buildPosterArgs, runFfmpeg, buildProbeArgs, runProbe, parseProbe } from './ffmpeg';
import { connect, Update, StoryTarget, EventPlanMessageTarget } from './db';
import { renditionKeyPrefix, readyUpdateOps, failedUpdateOps, type MediaCollection } from './mediaTarget';
import { applyResult } from './writeResult';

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
  const { updateId, rawKey, collection } = req.body || {};
  if (!updateId || !rawKey) return res.status(400).json({ error: 'updateId and rawKey required' });
  // Defaults to 'updates' for backward compat with any in-flight caller that
  // predates this field — everything on the api side now sends it explicitly.
  const target: MediaCollection =
    collection === 'stories' ? 'stories' : collection === 'eventPlanMessages' ? 'eventPlanMessages' : 'updates';
  // Updates use a database claim before acknowledging. Repeated dispatches
  // cannot start a second worker, even after an ambiguous HTTP response.
  let leaseId: string | undefined;
  if (target === 'updates') {
    try {
      await connect();
      leaseId = randomUUID();
      const claimed = await Update.findOneAndUpdate(
        { _id: updateId, status: 'active', 'media.0.status': 'processing', 'media.0.rawKey': rawKey, 'media.0.processingStartedAt': { $exists: true }, 'media.0.transcodeLeaseId': { $exists: false } },
        { $set: { 'media.0.transcodeLeaseId': leaseId, 'media.0.transcodeLeaseUntil': new Date(Date.now() + 120000) } },
      );
      if (!claimed) {
        const existing = await Update.findById(updateId).lean();
        const media = (existing as any)?.media?.[0];
        if ((existing as any)?.status === 'active' && media?.rawKey === rawKey && (media?.status === 'ready' || (media?.status === 'processing' && media?.transcodeLeaseId))) {
          return res.status(202).json({ accepted: true });
        }
        return res.status(409).json({ error: 'Update cannot be claimed for processing' });
      }
    } catch (error) {
      console.error('Could not claim transcode:', error);
      return res.status(503).json({ error: 'Could not claim transcode' });
    }
  }
  res.status(202).json({ accepted: true });
  process.nextTick(() => transcode(updateId, rawKey, target, leaseId).catch((e) => console.error('transcode job failed:', e?.message)));
});

async function transcode(updateId: string, rawKey: string, collection: MediaCollection, leaseId?: string): Promise<void> {
  await connect();
  const Model = collection === 'stories' ? StoryTarget : collection === 'eventPlanMessages' ? EventPlanMessageTarget : Update;
  const heartbeat = leaseId ? setInterval(() => {
    void Update.updateOne({ _id: updateId, status: 'active', 'media.0.status': 'processing', 'media.0.transcodeLeaseId': leaseId, 'media.0.transcodeLeaseUntil': { $gt: new Date() } }, { $set: { 'media.0.transcodeLeaseUntil': new Date(Date.now() + 120000) } }).catch((e) => console.error('Transcode heartbeat failed:', e));
  }, 30000) : undefined;
  let dir: string | undefined;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-'));
    const input = path.join(dir, 'in');
    await fs.writeFile(input, await getObject(rawKey, Infinity));
    const p720 = path.join(dir, '720.mp4'); const p480 = path.join(dir, '480.mp4'); const pj = path.join(dir, 'poster.jpg');
    await runFfmpeg(buildRenditionArgs(input, p720, 1280));
    await runFfmpeg(buildRenditionArgs(input, p480, 854));
    await runFfmpeg(buildPosterArgs(input, pj));
    const { width, height, durationSec } = parseProbe(await runProbe(buildProbeArgs(p720)));
    const prefix = renditionKeyPrefix(collection, updateId);
    const k720 = `${prefix}/720.mp4`, k480 = `${prefix}/480.mp4`, kp = `${prefix}/poster.jpg`;
    await putObject(k720, await fs.readFile(p720), 'video/mp4');
    await putObject(k480, await fs.readFile(p480), 'video/mp4');
    await putObject(kp, await fs.readFile(pj), 'image/jpeg');
    await applyResult(Model, updateId, collection, readyUpdateOps(collection, { url: publicUrl(k720), url480: publicUrl(k480), poster: publicUrl(kp), width, height, durationSec }), leaseId);
  } catch (err: any) {
    // The failure write gets the same zero-match guard, but its own throw is
    // swallowed and logged: we are already unwinding a real error, and
    // replacing it with "couldn't record the error" would lose the cause.
    try {
      await applyResult(Model, updateId, collection, failedUpdateOps(collection, err?.message?.slice(0, 400) || 'transcode failed'), leaseId);
    } catch (writeErr: any) {
      console.error('could not record transcode failure:', writeErr?.message);
    }
    throw err;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
}

const port = process.env.PORT || 8080;
app.listen(port, () => console.log(`transcoder on :${port}`));
