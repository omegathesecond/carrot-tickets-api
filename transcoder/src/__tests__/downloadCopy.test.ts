import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import crypto from 'crypto';
import { downloadArgs, makeDownloadCopy } from '../downloadCopy';

jest.setTimeout(30000);
const ff = (args: string[]) => { const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
const sha = (file: string) => crypto.createHash('sha256').update(readFileSync(file)).digest('hex');

test.each(['360x640', '640x360', '360x360'])('watermarks copies of %s media while preserving dimensions, duration and source', size => {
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
    const outWidth = width, outHeight = height;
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
      for (let i = 0; i < pixels.length; i += 3) if (pixels[i] > 100 && pixels[i] > pixels[i + 2] * 1.5) { const x = (i / 3) % outWidth; sum += x; count++; }
      expect(count).toBeGreaterThan(5); return sum / count;
    };
    expect(redCentroid(first)).toBeLessThan(outWidth / 2);
    expect(redCentroid(later)).toBeGreaterThan(outWidth / 2);
    expect(readFileSync(image).length).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('image overlay preserves transparent background and dimensions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'watermark-alpha-'));
  try {
    const source = path.join(dir, 'source.png'), output = path.join(dir, 'copy.png');
    const logo = path.resolve(__dirname, '../../assets/carrot-tickets.png');
    ff(['-f', 'lavfi', '-i', 'color=c=red@0.0:s=360x640,format=rgba', '-frames:v', '1', '-threads', '1', '-y', source]);
    const before = sha(source);
    ff(downloadArgs(source, logo, output, 'image'));
    expect(sha(source)).toBe(before);
    const pixels = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', output, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 360 * 640 * 4 + 1024 });
    expect(pixels.status).toBe(0);
    expect(pixels.stdout.length).toBe(360 * 640 * 4);
    expect(pixels.stdout[3]).toBe(0);
    let opaque = 0;
    for (let i = 3; i < pixels.stdout.length; i += 4) if (pixels.stdout[i] > 0) opaque++;
    expect(opaque).toBeGreaterThan(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('encodes a WebM copy without changing its container or dimensions', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'watermark-webm-'));
  try {
    const source = path.join(dir, 'source.webm'), output = path.join(dir, 'copy.webm');
    const logo = path.resolve(__dirname, '../../assets/carrot-tickets.png');
    ff(['-f', 'lavfi', '-i', 'color=c=blue:s=360x640:d=1:r=5', '-c:v', 'libvpx-vp9', '-y', source]);
    ff(downloadArgs(source, logo, output, 'video'));
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height:format=format_name', '-of', 'json', output], { encoding: 'utf8' });
    const data = JSON.parse(probe.stdout);
    expect(data.format.format_name).toContain('webm');
    expect(data.streams[0]).toMatchObject({ width: 360, height: 640 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test.each(['mp4', 'mov'])('prepares an odd-dimension %s video without resizing the original', async extension => {
  const dir = mkdtempSync(path.join(tmpdir(), 'watermark-odd-'));
  try {
    const source = path.join(dir, `source.${extension}`), output = path.join(dir, `copy.${extension}`);
    ff(['-f', 'lavfi', '-i', 'testsrc=size=321x241:rate=5:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-y', source]);
    const before = sha(source);
    const copy = await makeDownloadCopy('synthetic', 'video', readFileSync(source));
    expect(copy.extension).toBe(extension);
    writeFileSync(output, copy.bytes);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,pix_fmt', '-of', 'json', output], { encoding: 'utf8' });
    expect(probe.status).toBe(0);
    expect(JSON.parse(probe.stdout).streams[0]).toMatchObject({ width: 321, height: 241, pix_fmt: 'yuv444p' });
    expect(sha(source)).toBe(before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
