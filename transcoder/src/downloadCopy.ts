import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { getObject } from './r2';
import { runFfmpeg } from './ffmpeg';

/** Work only in a private temporary directory; no output is written to R2. */
export async function makeDownloadCopy(key: string, kind: 'image' | 'video', source?: Buffer): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'carrot-download-'));
  try {
    const input = path.join(dir, 'input');
    const output = path.join(dir, kind === 'video' ? 'output.mp4' : 'output.png');
    await fs.writeFile(input, source ?? await getObject(key, 250 * 1024 * 1024));
    const logo = path.join(__dirname, '..', 'assets', 'carrot-tickets.png');
    await runFfmpeg(downloadArgs(input, logo, output, kind));
    if ((await fs.stat(output)).size > 300 * 1024 * 1024) throw new Error('Generated media exceeds size limit');
    return await fs.readFile(output);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export function downloadArgs(input: string, logo: string, output: string, kind: 'image' | 'video'): string[] {
  // The mark fits within 18% of the shorter dimension. Its position cycles every
  // four seconds for video; spacing scales with the source in either orientation.
  // Padding leaves the original pixels untouched and gives the mark a safe
  // margin outside the picture, so it cannot cover a face or other content.
  const x = kind === 'video' ? "if(lt(mod(t,8),4),W*0.008,W-w-W*0.008)" : 'W-w-W*0.008';
  const y = kind === 'video' ? "if(lt(mod(t,16),8),H-h-H*0.008,H*0.008)" : 'H-h-H*0.008';
  const filter = `[0:v]pad=w='ceil(iw*1.24/2)*2':h='ceil(ih*1.24/2)*2':x='(ow-iw)/2':y='(oh-ih)/2':color=black[canvas];[1:v][canvas]scale2ref=w='min(main_w,main_h)*0.18':h='ow*427/1137'[scaled][base];[scaled]setsar=1[mark];[base][mark]overlay=x='${x}':y='${y}':format=auto`;
  return ['-y', '-i', input, '-i', logo, '-filter_complex', filter,
    ...(kind === 'video' ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac', '-movflags', '+faststart'] : ['-frames:v', '1']), output];
}
