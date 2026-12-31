import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { spawnOpencodeServer } from './opencode.js';

/**
 * A stand-in for `opencode serve`: an EventEmitter carrying the two output
 * streams the startup wait attaches to. Injected through the spawn seam, so
 * chunk boundaries are exact and no test needs an `opencode` binary or a real
 * `/workspace/agent` cwd.
 */
function fakeServer(): { proc: ChildProcess; stdout: EventEmitter; stderr: EventEmitter; kills: () => number } {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  let kills = 0;
  const proc = Object.assign(new EventEmitter(), {
    // No pid: killProcessTree falls through to proc.kill(), so a timeout in a
    // test can never signal a real process group on the test host.
    pid: undefined,
    stdout,
    stderr,
    kill: () => {
      kills += 1;
      return true;
    },
    exitCode: null,
    signalCode: null,
  });
  return { proc: proc as unknown as ChildProcess, stdout, stderr, kills: () => kills };
}

// `spawnOpencodeServer` writes under these: auth under the data home, and a
// read-only `opencode` folder under the config home (HOME/.config when
// XDG_CONFIG_HOME is unset). All three point at a temp folder so a test run
// never touches the real home.
const ISOLATED_ENV = ['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'] as const;

let dir: string;
let previousEnv: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'opencode-spawn-'));
  previousEnv = Object.fromEntries(ISOLATED_ENV.map((name) => [name, process.env[name]]));
  process.env.HOME = dir;
  process.env.XDG_DATA_HOME = path.join(dir, 'data');
  process.env.XDG_CONFIG_HOME = path.join(dir, 'config');
});

afterEach(() => {
  for (const name of ISOLATED_ENV) {
    if (previousEnv[name] === undefined) delete process.env[name];
    else process.env[name] = previousEnv[name];
  }
  // The config folder is created read-only; make it writable so it can go.
  const configFolder = path.join(dir, 'config', 'opencode');
  if (existsSync(configFolder)) chmodSync(configFolder, 0o755);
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

  it('keeps the two streams apart while a listen line is still arriving', async () => {
    const { proc, stdout, stderr } = fakeServer();
    const started = spawnOpencodeServer({}, 1_000, () => proc);
    stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:40'));
    // A newline on stderr must not end the half-written stdout line at port 40.
    stderr.emit('data', Buffer.from('a warning\n'));
    expect(stdout.listenerCount('data')).toBe(1);
    stdout.emit('data', Buffer.from('96\n'));
    await expect(started).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc });
  });

  it('takes only a whole listen line, not text that mentions one', async () => {
    const { proc, stdout, stderr } = fakeServer();
    const started = spawnOpencodeServer({}, 1_000, () => proc);
    stdout.emit('data', Buffer.from('warn: previous opencode server listening on http://127.0.0.1:9999\n'));
    stdout.emit('data', Buffer.from('opencode server listening on\nhttp://127.0.0.1:9999\n'));
    expect(stdout.listenerCount('data')).toBe(1);
    // A whole listen line on stderr is not the answer either: only stdout is.
    stderr.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:9999\n'));
    expect(stderr.listenerCount('data')).toBe(1);
    // A Windows-style line ending still counts as the end of the line.
    stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:4096\r\n'));
    await expect(started).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc });
  });

  it('finds a listen line that is followed by more output than it keeps', async () => {
    const { proc, stdout } = fakeServer();
    const started = spawnOpencodeServer({}, 1_000, () => proc);
    stdout.emit('data', Buffer.from(`opencode server listening on http://127.0.0.1:4096\n${'a'.repeat(100_000)}`));
    await expect(started).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc });
  });

  it('stops reading output and cancels the deadline once the server is up', async () => {
    const { proc, stdout, stderr, kills } = fakeServer();
    const started = spawnOpencodeServer({}, 20, () => proc);
    stdout.emit('data', Buffer.from('opencode server listening on http://127.0.0.1:4096\n'));
    await expect(started).resolves.toEqual({ url: 'http://127.0.0.1:4096', proc });
    expect(stdout.listenerCount('data')).toBe(0);
    expect(stderr.listenerCount('data')).toBe(0);
    // Past the deadline, a healthy server must still be alive.
    await Bun.sleep(60);
    expect(kills()).toBe(0);
    // The start path still locks the config folder, so the server cannot
    // install its plugin package there. Only the write bits are checked: the
    // other bits depend on the umask of the machine running the test.
    expect(statSync(path.join(dir, 'config', 'opencode')).mode & 0o222).toBe(0);
    // Ongoing server logs reach nobody, and the exit that ends the container
    // cannot re-settle the promise that already resolved.
    stdout.emit('data', Buffer.from('a'.repeat(400_000)));
    proc.emit('exit', 0);
  });

  it('bounds the output kept for the startup failure message', async () => {
    const { proc, stdout, stderr } = fakeServer();
    const started = spawnOpencodeServer({}, 1_000, () => proc);
    stdout.emit('data', Buffer.from('a'.repeat(400_000)));
    stdout.emit('data', Buffer.from('\nTAIL-MARKER\n'));
    stderr.emit('data', Buffer.from('b'.repeat(400_000)));
    stderr.emit('data', Buffer.from('\nERR-MARKER\n'));
    proc.emit('exit', 1);
    const message = (await started.catch((err: Error) => err.message)) as string;
    // Each stream keeps its own tail, so a flood on one cannot push out the other.
    expect(message).toContain('TAIL-MARKER');
    expect(message).toContain('ERR-MARKER');
    expect(message.length).toBeLessThan(70_000);
  });

  it('gives up at the deadline and stops reading output', async () => {
    const { proc, stdout, stderr, kills } = fakeServer();
    const started = spawnOpencodeServer({}, 20, () => proc);
    stdout.emit('data', Buffer.from('plugin install noise\n'));
    await expect(started).rejects.toThrow(/Timeout waiting for OpenCode server to start after 20ms/);
    expect(kills()).toBe(1);
    expect(stdout.listenerCount('data')).toBe(0);
    expect(stderr.listenerCount('data')).toBe(0);
  });
});
