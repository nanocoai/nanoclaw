import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { spawnOpencodeServer } from './opencode.js';

/**
 * A stand-in for `opencode serve`: an EventEmitter carrying the two output
 * streams the startup wait attaches to. Injected through the spawn seam, so
 * chunk boundaries are exact and no test needs an `opencode` binary or a real
 * `/workspace/agent` cwd.
 */
function fakeServer(): { proc: ChildProcess; stdout: EventEmitter; stderr: EventEmitter } {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const proc = Object.assign(new EventEmitter(), {
    // No pid: killProcessTree falls through to proc.kill(), so a timeout in a
    // test can never signal a real process group on the test host.
    pid: undefined,
    stdout,
    stderr,
    kill: () => true,
    exitCode: null,
    signalCode: null,
  });
  return { proc: proc as unknown as ChildProcess, stdout, stderr };
}

let dir: string;
let previousXdg: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'opencode-spawn-'));
  previousXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dir;
});

afterEach(() => {
  if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousXdg;
  rmSync(dir, { recursive: true, force: true });
});

describe('spawnOpencodeServer startup output', () => {
  it('waits for a whole listen line, split across chunks or not', async () => {
    const split = fakeServer();
    const startedSplit = spawnOpencodeServer({}, 1_000, () => split.proc);
    // The URL arrives in three pieces. A truncated prefix must never be taken
    // as the answer, so the waiter holds until the line is terminated.
    split.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:'));
    split.stdout.emit('data', Buffer.from('40'));
    expect(split.stdout.listenerCount('data')).toBe(1);
    split.stdout.emit('data', Buffer.from('96\n'));
    await expect(startedSplit).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc: split.proc });

    const whole = fakeServer();
    const startedWhole = spawnOpencodeServer({}, 1_000, () => whole.proc);
    whole.stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:4096\n'));
    await expect(startedWhole).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc: whole.proc });
  });

  it('stops reading output once the server is up', async () => {
    const { proc, stdout, stderr } = fakeServer();
    const started = spawnOpencodeServer({}, 1_000, () => proc);
    stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:4096\n'));
    await expect(started).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc });
    expect(stdout.listenerCount('data')).toBe(0);
    expect(stderr.listenerCount('data')).toBe(0);
    // Ongoing server logs reach nobody, and the exit that ends the container
    // cannot re-settle the promise that already resolved.
    stdout.emit('data', Buffer.from('a'.repeat(400_000)));
    proc.emit('exit', 0);
  });

  it('bounds the output kept for the startup failure message', async () => {
    const { proc, stdout } = fakeServer();
    const started = spawnOpencodeServer({}, 1_000, () => proc);
    stdout.emit('data', Buffer.from('a'.repeat(400_000)));
    stdout.emit('data', Buffer.from('\nTAIL-MARKER\n'));
    proc.emit('exit', 1);
    const message = (await started.catch((err: Error) => err.message)) as string;
    expect(message).toContain('TAIL-MARKER');
    expect(message.length).toBeLessThan(70_000);
  });

  it('gives up at the deadline and stops reading output', async () => {
    const { proc, stdout, stderr } = fakeServer();
    const started = spawnOpencodeServer({}, 20, () => proc);
    stdout.emit('data', Buffer.from('plugin install noise\n'));
    await expect(started).rejects.toThrow(/Timeout waiting for OpenCode server to start after 20ms/);
    expect(stdout.listenerCount('data')).toBe(0);
    expect(stderr.listenerCount('data')).toBe(0);
  });
});
