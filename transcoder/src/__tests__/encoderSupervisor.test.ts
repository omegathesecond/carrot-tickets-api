import { fork } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import ts from 'typescript';

it('terminates the encoder when its worker disconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'story-supervisor-test-'));
  const source = fs.readFileSync(path.join(__dirname, '../encoderSupervisor.ts'), 'utf8');
  const file = path.join(dir, 'supervisor.js');
  fs.writeFileSync(file, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText);
  const supervisor = fork(file, [String(Date.now() + 10000), process.execPath, '-e', 'setInterval(() => {}, 1000)'], { silent: true });
  const exited = new Promise<number | null>((resolve, reject) => {
    supervisor.on('error', reject);
    supervisor.on('exit', resolve);
  });
  await new Promise(resolve => setTimeout(resolve, 300));
  supervisor.disconnect();
  try { expect(await exited).not.toBe(0); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}, 10000);


it('stops a hung encoder at its deadline even while ownership pings continue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'encoder-deadline-'));
  const file = path.join(dir, 'supervisor.js');
  fs.writeFileSync(file, ts.transpileModule(fs.readFileSync(path.join(__dirname, '../encoderSupervisor.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText);
  const supervisor = fork(file, [String(Date.now() + 1000), process.execPath, '-e', 'setInterval(() => {}, 1000)'], { silent: true });
  const ping = setInterval(() => { if (supervisor.connected) supervisor.send('ping'); }, 50);
  try {
    const code = await new Promise<number | null>((resolve, reject) => { supervisor.on('exit', resolve); supervisor.on('error', reject); });
    expect(code).not.toBe(0);
  } finally { clearInterval(ping); if (supervisor.connected) supervisor.disconnect(); fs.rmSync(dir, { recursive: true, force: true }); }
}, 10000);
