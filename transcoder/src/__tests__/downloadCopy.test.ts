import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import crypto from 'crypto';
import { downloadArgs } from '../downloadCopy';

jest.setTimeout(30000);
const ff = (args: string[]) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
const sha = (file: string) => crypto.createHash('sha256').update(readFileSync(file)).digest('hex');

test.each(['360x640', '640x360', '360x360'])('watermarks copies of %s media outside the content while preserving aspect, duration and source', size => {
  const dir = mkdtempSync(path.join(tmpdir(), 'watermark-test-'));
  try {
    const source = path.join(dir, 'source.mp4'), video = path.join(dir, 'copy.mp4'), image = path.join(dir, 'copy.png');
    const logo = path.resolve(__dirname, '../../assets/carrot-tickets.png');
    ff(['-f', 'lavfi', '-i', `color=c=blue:s=${size}:d=9:r=10`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', source]);
    const before = sha(source);
    ff(downloadArgs(source, logo, video, 'video'));
    ff(downloadArgs(source, logo, image, 'image'));
    expect(sha(source)).toBe(before);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', video], { encoding: 'utf8' });
    const data = JSON.parse(probe.stdout); const [width, height] = size.split('x').map(Number);
    const outWidth = Math.ceil(width * 1.24 / 2) * 2, outHeight = Math.ceil(height * 1.24 / 2) * 2;
    expect(data.streams[0]).toMatchObject({ width: outWidth, height: outHeight });
    expect(Number(data.format.duration)).toBeCloseTo(9, 1);
    const frame = (time: number) => {
      const p = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(time), '-i', video, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: outWidth * outHeight * 4 });
      if (p.status !== 0) throw new Error(String(p.stderr));
      return p.stdout;
    };
    const first = frame(1), later = frame(5);
    const redCentroid = (pixels: Buffer) => {
      let sum = 0, count = 0;
      for (let i = 0; i < pixels.length; i += 3) if (pixels[i] > 100 && pixels[i] > pixels[i + 2] * 1.5) { const x = (i / 3) % outWidth, y = Math.floor(i / 3 / outWidth); expect(y < (outHeight - height) / 2 || y >= (outHeight + height) / 2).toBe(true); sum += x; count++; }
      expect(count).toBeGreaterThan(5); return sum / count;
    };
    expect(redCentroid(first)).toBeLessThan(outWidth / 2);
    expect(redCentroid(later)).toBeGreaterThan(outWidth / 2);
    expect(readFileSync(image).length).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
