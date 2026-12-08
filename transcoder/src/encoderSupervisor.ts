// Runs independently of the HTTP worker so an event-loop stall or worker
// death cannot leave ffmpeg running beyond its ownership lease.
import { spawn } from 'child_process';

const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('encoder command required');
const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
let deadline: ReturnType<typeof setTimeout>;
let killTimer: ReturnType<typeof setTimeout> | undefined;
let stopping = false;
let finished = false;
function stop() {
  if (stopping || finished) return;
  stopping = true;
  child.kill('SIGTERM');
  killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
}
function renew() { clearTimeout(deadline); deadline = setTimeout(stop, 90000); }
process.on('message', (message) => { if (message === 'ping') renew(); else if (message === 'stop') stop(); });
process.on('disconnect', stop);
process.on('SIGTERM', stop);
child.on('error', (error) => { console.error(error); process.exitCode = 1; });
child.on('close', (code) => { finished = true; clearTimeout(deadline); if (killTimer) clearTimeout(killTimer); process.exitCode = stopping ? 1 : (code ?? 1); if (process.connected) process.disconnect(); });
renew();
