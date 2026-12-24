import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const SHORT_CHILD = ['-c', 'echo first line; echo last line'];
const UTF8_CHILD = 'split-utf8';
vi.mock('child_process', async (importOriginal) => {
  const cp = await importOriginal<typeof import('child_process')>();
  const spawn = ((cmd: string, args: string[], opts: object) => {
    if (cmd === UTF8_CHILD || (cmd === 'pnpm' && args.includes(UTF8_CHILD))) return childWithSplitUtf8();
    // spawnStep runs `pnpm exec tsx setup/index.ts`; a short shell stands in.
    return cp.spawn(cmd === 'pnpm' ? 'sh' : cmd, cmd === 'pnpm' ? SHORT_CHILD : args, opts);
  }) as typeof cp.spawn;
  return { ...cp, default: { ...cp, spawn }, spawn };
});

function childWithSplitUtf8() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  let open = 2;
  for (const pipe of [stdout, stderr]) {
    pipe.on('end', () => {
      if (--open === 0) child.emit('close', 0);
    });
  }
  // PassThrough emits one chunk per write to a flowing reader, unlike an OS
  // pipe, which can coalesce the writes and hide the regression.
  queueMicrotask(() => {
    const writeSplit = (pipe: PassThrough, text: string) => {
      const bytes = Buffer.from(text);
      pipe.write(bytes.subarray(0, 1));
      pipe.write(bytes.subarray(1));
    };
    writeSplit(stdout, '进度\n');
    writeSplit(stderr, '诊断\n');
    stdout.write('=== NANOCLAW SETUP: PROBE ===\nSTATUS: success\nFIELD: ');
    writeSplit(stdout, '中文\n');
    stdout.end('=== END ===\n');
    stderr.end();
  });
  return child;
}
vi.mock('./claude-handoff.js', () => ({ offerClaudeOnFailure: vi.fn() }));
vi.mock('../logs.js', () => ({}));
vi.mock('./diagnostics.js', () => ({ emit: vi.fn() }));
import { spawnQuiet, spawnStep } from './runner.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-raw-log-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

it('keeps the step result instead of crashing when its raw log cannot be opened', async () => {
  const res = await spawnQuiet(process.execPath, ['-e', 'console.log("hi")'], path.join(dir, 'missing', 'raw.log'));
  expect(res).toMatchObject({ ok: true, exitCode: 0 });
  expect(res.transcript.trim()).toBe('hi');
});

it.each([
  ['spawnQuiet', (rawLog: string) => spawnQuiet('sh', SHORT_CHILD, rawLog)],
  ['spawnStep', (rawLog: string) => spawnStep('test-step', [], () => undefined, rawLog)],
])('%s resolves only once the raw log is written, even with the threadpool busy', async (_name, run) => {
  // Hold every threadpool thread, as a loaded CI runner can, so the log's
  // writes queue behind this work while a short child ends. One CPU budget
  // split across the threads keeps a large UV_THREADPOOL_SIZE fast.
  const jobs = Number(process.env.UV_THREADPOOL_SIZE) || 4;
  const iterations = Math.ceil(1_600_000 / jobs);
  const busy = Array.from(
    { length: jobs },
    () => new Promise((done) => crypto.pbkdf2('x', 'y', iterations, 64, 'sha512', done)),
  );
  const rawLog = path.join(dir, 'raw.log');
  const res = await run(rawLog);

  expect(res.exitCode).toBe(0);
  expect(fs.readFileSync(rawLog, 'utf-8')).toContain('last line\n');
  await Promise.all(busy);
});

it.each([
  [
    'spawnQuiet',
    (rawLog: string, onLine: (line: string) => void) => spawnQuiet(UTF8_CHILD, [], rawLog, {}, { onLine }),
  ],
  [
    'spawnStep',
    (rawLog: string, onLine: (line: string) => void) => spawnStep(UTF8_CHILD, [], () => {}, rawLog, onLine),
  ],
])('%s preserves UTF-8 split across pipe chunks', async (_name, run) => {
  const rawLog = path.join(dir, 'utf8.log');
  const lines: string[] = [];
  const res = await run(rawLog, (line) => lines.push(line));

  expect(res.ok).toBe(true);
  expect(res.terminal?.fields.FIELD).toBe('中文');
  expect(lines).toEqual(['进度', '诊断', 'STATUS: success', 'FIELD: 中文']);
  for (const line of lines) expect(res.transcript).toContain(line);
  const log = fs.readFileSync(rawLog, 'utf8');
  for (const line of lines) expect(log).toContain(`${line}\n`);
});
