import { spawn, spawnSync, ChildProcess } from 'child_process';
import path from 'path';
import { Update } from '@models/update.model';
import { BlockService } from '@services/block.service';
import { R2Service } from '@utils/r2.service';
import { UpdateController } from '@controllers/update.controller';
import { resetBuckets } from '@utils/rateLimit.util';

jest.mock('@models/update.model', () => ({ Update: { findById: jest.fn() } }));
jest.mock('@services/block.service', () => ({ BlockService: { isBlockedEitherWay: jest.fn() } }));
jest.mock('@utils/socialActor.util', () => ({ resolveActorFromRequest: jest.fn().mockResolvedValue(null), isActorAuthorOf: jest.fn() }));

jest.setTimeout(30000);
const id = '123456789012345678901234';
const author = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const key = `buyers/${author}/avatar/1700000000000-avatar.jpg`;
let server: ChildProcess;
beforeAll(async () => {
  process.env.TRANSCODER_URL = 'http://127.0.0.1:19183';
  process.env.TRANSCODER_SHARED_SECRET = 'synthetic-test-secret';
  server = spawn('node', [path.resolve('transcoder/dist/index.js')], { env: { ...process.env, PORT: '19183' }, stdio: 'pipe' });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('transcoder did not start')), 10000);
    server.once('error', reject);
    server.stdout!.on('data', data => { if (String(data).includes('transcoder on')) { clearTimeout(timer); resolve(); } });
    server.once('exit', code => reject(new Error(`transcoder exited ${code}`)));
  });
});
afterAll(() => { server?.kill(); delete process.env.TRANSCODER_URL; delete process.env.TRANSCODER_SHARED_SECRET; });
test('downloads a watermarked copy of an authorized profile-picture post and refuses it after removal', async () => {
  const generated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=360x640', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'], { maxBuffer: 5 * 1024 * 1024 });
  if (generated.status !== 0) throw new Error(String(generated.stderr));
  const original = generated.stdout;
  const read = jest.spyOn(R2Service, 'getBuffer').mockResolvedValue(original);
  let status = 'active';
  (Update.findById as jest.Mock).mockImplementation(() => ({ lean: async () => ({ status, authorId: author, authorType: 'buyer', kind: 'image', media: [{ status: 'ready', rawKey: key, image: { url: 'https://example.test/avatar' } }] }) }));
  (BlockService.isBlockedEitherWay as jest.Mock).mockResolvedValue(false);
  const req: any = { params: { id, index: '0' }, query: { surface: 'home' }, headers: {}, ip: 'synthetic-avatar' };
  const response = () => { const r: any = { req: { originalUrl: '/test' }, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), setHeader: jest.fn(), send: jest.fn() }; return r; };
  resetBuckets(); const res = response(); await UpdateController.download(req, res);
  expect(read).toHaveBeenCalledWith(key, 5 * 1024 * 1024);
  const copy = res.send.mock.calls[0][0] as Buffer;
  expect(copy.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))).toBe(true);
  expect(copy.equals(original)).toBe(false);
  status = 'removed'; const removed = response(); await UpdateController.download(req, removed);
  expect(removed.status).toHaveBeenCalledWith(404); expect(removed.send).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1); read.mockRestore();
});
