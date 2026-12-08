import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { runFfmpeg } from '../ffmpeg';
import { fork } from 'child_process';

jest.mock('child_process', () => ({ spawn: jest.fn(), fork: jest.fn() }));

it('waits for the terminated encoder to exit before reporting a lost claim', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn(), connected: true, send: jest.fn() });
  (fork as jest.Mock).mockReturnValue(child);
  const abort = new AbortController();
  let settled = false;
  const result = runFfmpeg([], abort.signal).finally(() => { settled = true; });
  abort.abort();
  expect(child.send).toHaveBeenCalledWith('stop');
  await Promise.resolve();
  expect(settled).toBe(false);
  child.emit('close', null);
  await expect(result).rejects.toThrow('stopped after losing ownership');
});
