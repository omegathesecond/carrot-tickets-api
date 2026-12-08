import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import ts from 'typescript';
import request from 'supertest';
import type { Express } from 'express';
import mongoose from 'mongoose';
import { connectTestDb, clearTestDb, disconnectTestDb } from '@/__tests__/helpers/mongo';
import { Story } from '@models/story.model';
import { finalizeStory } from '@services/story.service';
import type { ResultWritable } from '../../../transcoder/src/writeResult';

jest.setTimeout(30000);
let runtime: string;
let app: Express;
let applyResult: typeof import('../../../transcoder/src/writeResult').applyResult;
let timeoutMs = 800;
const controllers: AbortController[] = [];
const uploads = new Map<string, Buffer>();
const savedEnvironment = { ...process.env };
let input: Buffer;
let realFfmpeg: string;

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await read();
    if (ready(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for the real worker lifecycle');
}

beforeAll(async () => {
  await connectTestDb();
  runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'story-worker-integration-'));
  fs.symlinkSync(path.resolve(__dirname, '../../../node_modules'), path.join(runtime, 'node_modules'), 'dir');
  // Run the actual worker modules and independently forked supervisor, without
  // depending on a checked-in dist or on production storage/credentials.
  const sources = path.resolve(__dirname, '../../../transcoder/src');
  for (const file of fs.readdirSync(sources).filter(name => name.endsWith('.ts'))) {
    fs.writeFileSync(path.join(runtime, file.replace(/\.ts$/, '.js')), ts.transpileModule(fs.readFileSync(path.join(sources, file), 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText);
  }
  realFfmpeg = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
  const source = path.join(runtime, 'source.mp4');
  execFileSync(realFfmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x96:r=5:d=0.4', '-pix_fmt', 'yuv420p', '-y', source]);
  input = fs.readFileSync(source);
  const bin = path.join(runtime, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!${process.execPath}\nconst fs = require('fs');\nif (fs.existsSync(process.env.STORY_TEST_HANG_FLAG)) {\n fs.writeFileSync(process.env.STORY_TEST_PID_FILE, String(process.pid));\n process.on('SIGTERM', () => {});\n setInterval(() => {}, 1000);\n} else {\n const r = require('child_process').spawnSync(process.env.STORY_TEST_REAL_FFMPEG, process.argv.slice(2), {stdio:'inherit'});\n process.exit(r.status === null ? 1 : r.status);\n}\n`, { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.STORY_TEST_HANG_FLAG = path.join(runtime, 'hang');
  process.env.STORY_TEST_PID_FILE = path.join(runtime, 'encoder.pid');
  process.env.STORY_TEST_REAL_FFMPEG = realFfmpeg;
  process.env.TRANSCODER_URL = 'https://isolated-worker.invalid';
  process.env.TRANSCODER_SHARED_SECRET = 'isolated-story-worker-secret';
  // Jest owns a sandbox environment object; explicitly pass it to the real
  // supervisor fork so its real encoder child sees this fixture's PATH.
  const childProcess: typeof import('child_process') = require('child_process');
  const fork = childProcess.fork;
  jest.spyOn(childProcess, 'fork').mockImplementation(((modulePath: string, args: string[], options: import('child_process').ForkOptions) => fork(modulePath, args, { ...options, env: { ...process.env } })) as typeof childProcess.fork);
  jest.doMock(path.join(runtime, 'db.js'), () => ({ connect: async () => {}, StoryTarget: Story, Update: Story, EventPlanMessageTarget: Story }));
  jest.doMock(path.join(runtime, 'r2.js'), () => ({
    getObject: async () => input,
    putObject: async (key: string, bytes: Buffer) => { uploads.set(key, bytes); },
    publicUrl: (key: string) => `https://isolated-storage.invalid/${key}`,
  }));
  jest.doMock(path.join(runtime, 'progressDeadline.js'), () => {
    const actual = jest.requireActual(path.join(runtime, 'progressDeadline.js'));
    return { progressDeadline: (controller: AbortController) => {
      controllers.push(controller);
      return actual.progressDeadline(controller, timeoutMs);
    } };
  });
  app = require(path.join(runtime, 'index.js')).app;
  applyResult = require(path.join(runtime, 'writeResult.js')).applyResult;
}, 120000);

afterAll(async () => {
  for (const controller of controllers) controller.abort();
  jest.restoreAllMocks();
  for (const key of ['PATH', 'STORY_TEST_HANG_FLAG', 'STORY_TEST_PID_FILE', 'STORY_TEST_REAL_FFMPEG', 'TRANSCODER_URL', 'TRANSCODER_SHARED_SECRET']) {
    if (savedEnvironment[key] === undefined) delete process.env[key]; else process.env[key] = savedEnvironment[key];
  }
  await clearTestDb(); await disconnectTestDb();
  if (runtime) fs.rmSync(runtime, { recursive: true, force: true });
});

it('kills a heartbeating hung encoder before retry recovers the same Story through the real worker route', async () => {
  fs.writeFileSync(process.env.STORY_TEST_HANG_FLAG!, 'hang first attempt');
  const story = await Story.create({ authorType: 'buyer', authorId: new mongoose.Types.ObjectId(), kind: 'video', media: { rawKey: 'stories/raw/isolated.mp4', status: 'processing' }, expiresAt: new Date(Date.now() + 3600000) });
  const dispatch = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init!.body));
    expect(body.collection).toBe('stories');
    const result = await request(app).post('/transcode').set('x-transcoder-secret', process.env.TRANSCODER_SHARED_SECRET!).send(body);
    return new Response(JSON.stringify(result.body), { status: result.status });
  });
  await finalizeStory(story.id);
  await until(async () => fs.existsSync(process.env.STORY_TEST_PID_FILE!), Boolean);
  const pid = Number(fs.readFileSync(process.env.STORY_TEST_PID_FILE!, 'utf8'));
  const claimed = (await Story.findById(story.id))!;
  const attempt = claimed.media!.processingStartedAt!;
  const owner = claimed.media!.transcodeOwner!;
  const controller = controllers[0]!;
  let heartbeatCount = 0;
  let pending = Promise.resolve();
  const heartbeat = setInterval(() => {
    pending = pending.then(async () => {
      if (controller.signal.aborted) return;
      await applyResult(Story as unknown as ResultWritable, story.id, 'stories', { 'media.transcodeHeartbeatAt': new Date() }, attempt, owner);
      heartbeatCount++;
    });
  }, 30);
  controller.signal.addEventListener('abort', () => clearInterval(heartbeat), { once: true });
  try {
    const failed = await until(() => Story.findById(story.id), value => value?.media?.status === 'failed');
    clearInterval(heartbeat); await pending;
    expect(controller.signal.aborted).toBe(true);
    expect(heartbeatCount).toBeGreaterThanOrEqual(3);
    expect(Date.now() - failed!.media!.transcodeHeartbeatAt!.getTime()).toBeLessThan(10000);
    expect(() => process.kill(pid, 0)).toThrow(); // SIGTERM-resistant process really exited.
    expect(uploads.size).toBe(0);
    expect(failed!.media!.error).toBeTruthy();

    fs.unlinkSync(process.env.STORY_TEST_HANG_FLAG!);
    timeoutMs = 20000;
    await finalizeStory(story.id);
    const ready = (await until(() => Story.findById(story.id), value => value?.media?.status === 'ready'))!;
    expect(ready.id).toBe(story.id);
    expect(ready.media!.processingStartedAt!.getTime()).toBeGreaterThan(attempt.getTime());
    expect(ready.media!.transcodeOwner).not.toBe(owner);
    expect(ready.media!.video?.width).toBeGreaterThan(0);
    expect(ready.media!.video?.height).toBeGreaterThan(0);
    expect(uploads.size).toBe(3);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(await Story.countDocuments()).toBe(1);
    await expect(applyResult(Story as unknown as ResultWritable, story.id, 'stories', { 'media.status': 'failed' }, attempt, owner)).rejects.toThrow(/discarded/);
    expect((await Story.findById(story.id))!.media!.status).toBe('ready');
  } finally {
    clearInterval(heartbeat);
    for (const active of controllers) active.abort();
  }
});
