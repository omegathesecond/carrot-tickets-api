import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { getObject } from './r2';
import { runFfmpeg, runProbe } from './ffmpeg';

/** Work only in a private temporary directory; no output is written to R2. */
export async function makeDownloadCopy(key: string, kind: 'image' | 'video', source?: Buffer): Promise<{ bytes: Buffer; type: string; extension: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'carrot-download-'));
  try {
    const input = path.join(dir, 'input');
    await fs.writeFile(input, source ?? await getObject(key, 250 * 1024 * 1024));
    let extension = 'png';
    let type = 'image/png';
    let oddDimensions = false;
    if (kind === 'video') {
      const probe = JSON.parse(await runProbe(['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=format_name:format_tags=major_brand', '-of', 'json', input]));
      const { width, height } = probe.streams?.[0] ?? {};
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error('Invalid video dimensions');
      oddDimensions = width % 2 !== 0 || height % 2 !== 0;
      const names = String(probe.format?.format_name || '').split(',');
      const brand = String(probe.format?.tags?.major_brand || '');
      if (names.includes('webm')) { extension = 'webm'; type = 'video/webm'; }
      else if (names.includes('mov')) { extension = brand === 'qt  ' ? 'mov' : 'mp4'; type = extension === 'mov' ? 'video/quicktime' : 'video/mp4'; }
      else throw new Error('Unsupported source video format');
    }
    const output = path.join(dir, `output.${extension}`);
    const logo = path.join(__dirname, '..', 'assets', 'carrot-tickets.png');
    await runFfmpeg(downloadArgs(input, logo, output, kind, oddDimensions));
    if ((await fs.stat(output)).size > 300 * 1024 * 1024) throw new Error('Generated media exceeds size limit');
    return { bytes: await fs.readFile(output), type, extension };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function downloadArgs(input: string, logo: string, output: string, kind: 'image' | 'video', oddDimensions = false): string[] {
  // The mark fits within 18% of the shorter dimension. Its position cycles every
  // four seconds for video; spacing scales with the source in either orientation.
  // Overlay the mark on the original frame without changing its dimensions.
  const x = kind === 'video' ? "if(lt(mod(t,8),4),W*0.008,W-w-W*0.008)" : 'W-w-W*0.008';
  const y = kind === 'video' ? "if(lt(mod(t,16),8),H-h-H*0.008,H*0.008)" : '(H-h)/2';
  const filter = `[1:v][0:v]scale2ref=w='min(main_w,main_h)*0.18':h='ow*427/1137'[scaled][base];[scaled]setsar=1[mark];[base][mark]overlay=x='${x}':y='${y}':format=auto`;
  return ['-y', '-i', input, '-i', logo, '-filter_complex', filter,
    ...(kind === 'video' ? (output.endsWith('.webm') ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-crf', '18', '-b:v', '0', '-c:a', 'libopus'] : ['-c:v', 'libx264', '-pix_fmt', oddDimensions ? 'yuv444p' : 'yuv420p', '-preset', 'veryfast', '-crf', '18', '-c:a', 'aac', '-movflags', '+faststart']) : ['-frames:v', '1']), output];
}
