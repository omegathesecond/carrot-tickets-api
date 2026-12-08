import { spawn, fork } from 'child_process';
import path from 'path';

/**
 * Orientation: no explicit `transpose`/rotate filter here, and none needed.
 * A phone-recorded portrait video carries its rotation as stream metadata
 * (the `rotate`/`displaymatrix` side data), not baked into the pixels — the
 * decoder/filter pipeline auto-applies that metadata before `-vf` runs
 * (ffmpeg's `autorotate`, on by default since 4.3; this image's ffmpeg, from
 * Alpine, is well past that). The encode then bakes the now-correctly-
 * oriented frames into the output with no rotation tag left to interpret, so
 * the width/height `parseProbe` reads back off THIS function's own output
 * (never the raw upload) are already the final display dimensions — that's
 * what index.ts stores as `video.width`/`video.height`.
 */
export function buildRenditionArgs(input: string, output: string, targetHeight: number): string[] {
  return [
    '-y', '-i', input,
    '-vf', `scale=-2:${targetHeight}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24',
    '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart',
    output,
  ];
}

export function buildPosterArgs(input: string, output: string): string[] {
  return ['-y', '-ss', '0', '-i', input, '-frames:v', '1', '-q:v', '3', output];
}

export function runFfmpeg(args: string[], signal?: AbortSignal): Promise<void> {
  return runProcess('ffmpeg', args, signal).then(() => undefined);
}

export function buildProbeArgs(input: string): string[] {
  return ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-show_entries', 'format=duration', '-of', 'json', input];
}

export function runProbe(args: string[], signal?: AbortSignal): Promise<string> {
  return runProcess('ffprobe', args, signal);
}

function runProcess(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const supervised = !!signal;
    const p = supervised ? fork(path.join(__dirname, 'encoderSupervisor.js'), [String(Date.now() + 10 * 60000), command, ...args], { silent: true, detached: true }) : spawn(command, args);
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => { aborted = true; if ('send' in p && p.connected) p.send('stop'); else p.kill('SIGTERM'); killTimer = setTimeout(() => { if (supervised && p.pid) { try { process.kill(-p.pid, 'SIGKILL'); } catch { p.kill('SIGKILL'); } } else p.kill('SIGKILL'); }, 10000); };
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
    const ping = supervised ? setInterval(() => { if ('send' in p && p.connected) p.send('ping'); }, 20000) : undefined;
    let stdout = '';
    let stderr = '';
    let processError: Error | undefined;
    p.stdout!.on('data', (d) => { stdout += d.toString(); });
    p.stderr!.on('data', (d) => { stderr += d.toString(); });
    p.on('close', (code) => {
      signal?.removeEventListener('abort', abort); if (killTimer) clearTimeout(killTimer); if (ping) clearInterval(ping);
      if (code === 0 && !aborted && !processError) return resolve(stdout);
      if (supervised && p.pid) { try { process.kill(-p.pid, 'SIGKILL'); } catch (error: any) { if (error?.code !== 'ESRCH') return reject(error); } }
      return reject(processError || new Error(aborted ? `${command} stopped after losing ownership` : `${command} exited ${code}: ${stderr.slice(-500)}`));
    });
    p.on('error', (error) => { processError = error; });
  });
}

export function parseProbe(json: string): { width: number; height: number; durationSec: number } {
  const parsed = JSON.parse(json);
  const stream = (parsed.streams && parsed.streams[0]) || {};
  const duration = parsed.format && parsed.format.duration ? Number(parsed.format.duration) : 0;
  return {
    width: stream.width,
    height: stream.height,
    durationSec: Math.round(duration || 0),
  };
}

/** Validate the actual uploaded file before spending resources on renditions. */
export function validateVideoDuration(json: string): void {
  const duration = Number(JSON.parse(json).format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not read this video. Please choose another file.');
  if (duration > 60) throw new Error('Video must be 1 minute or shorter.');
}
