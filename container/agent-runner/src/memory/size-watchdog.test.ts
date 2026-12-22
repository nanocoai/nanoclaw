import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { runBun } from '../test-utils/run-bun.js';
import { formatOverBudgetNotice, inspectContextFiles } from './context-files.js';
import { ensureMemoryScaffold } from './scaffold.js';
import { ContextSizeWatchdog, withContextSizeNudge, type WatchdogStore } from './size-watchdog.js';

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-size-watchdog-'));
  fs.mkdirSync(path.join(base, 'memory', 'system'), { recursive: true });
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const INDEX = 'memory/index.md';
const PERSONA = 'instructions.prepend.md';

function write(file: string, chars: number, char = 'x'): void {
  fs.writeFileSync(path.join(base, file), char.repeat(chars));
}

function startupNotice(dir = base): string | undefined {
  return formatOverBudgetNotice(inspectContextFiles(dir));
}

describe('ContextSizeWatchdog', () => {
  it('nudges once at 75% and once at 100% as a file grows', () => {
    write(INDEX, 1_000);
    const watchdog = new ContextSizeWatchdog(base);

    write(INDEX, 2_999);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    write(INDEX, 3_000);
    const soft = watchdog.checkAfterActivity();
    expect(soft).toContain(path.join(base, INDEX));
    expect(soft).toContain('3,000 of 4,000');
    write(INDEX, 3_500);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    write(INDEX, 4_000);
    expect(watchdog.checkAfterActivity()).toContain('4,000 of 4,000');
    write(INDEX, 9_000);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('sends one nudge, not two, when a new file lands past both thresholds', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(INDEX, 5_000);
    expect(watchdog.checkAfterActivity()).toContain('has reached its target size');
    write(INDEX, 5_100);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('reports a file that starts oversized only through the startup notice', () => {
    write(INDEX, 6_000);
    write(PERSONA, 100);
    const watchdog = new ContextSizeWatchdog(base);

    expect(startupNotice()).toContain(INDEX);
    expect(startupNotice()).not.toContain(PERSONA);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    // Slimming it down is not growth, even while it is still over target.
    write(INDEX, 5_000);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('re-arms after the file shrinks below 75%, but not after a smaller cut', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(INDEX, 4_500);
    expect(watchdog.checkAfterActivity()).toBeDefined();
    write(INDEX, 3_200);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(INDEX, 4_600);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    write(INDEX, 1_000);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(INDEX, 3_100);
    expect(watchdog.checkAfterActivity()).toBeDefined();
  });

  it('reset takes current sizes as the baseline and re-arms', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(INDEX, 4_500);
    watchdog.checkAfterActivity();

    watchdog.reset();
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(INDEX, 4_600);
    expect(watchdog.checkAfterActivity()).toBeDefined();
  });

  it('monitors instructions.prepend.md against its own target and leaves it intact', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(PERSONA, 8_999);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(PERSONA, 12_500);
    expect(watchdog.checkAfterActivity()).toContain('12,500 of 12,000');
    expect(fs.readFileSync(path.join(base, PERSONA), 'utf-8')).toHaveLength(12_500);
  });

  it('counts characters, not bytes', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(INDEX, 2_000, '\u05d0');
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('ignores missing files and a missing workspace', () => {
    const nowhere = path.join(base, 'nowhere');
    expect(startupNotice(nowhere)).toBeUndefined();
    expect(new ContextSizeWatchdog(nowhere).checkAfterActivity()).toBeUndefined();
  });

  it('never blocks on, follows or counts anything but a regular file', async () => {
    const outside = path.join(base, 'outside.md');
    fs.writeFileSync(outside, 'x'.repeat(20_000));
    fs.symlinkSync(outside, path.join(base, INDEX));
    fs.mkdirSync(path.join(base, 'memory/system/definition.md'));
    expect(await Bun.spawn(['mkfifo', path.join(base, PERSONA)]).exited).toBe(0);

    // A blocking open would freeze this process past any test timeout, so the
    // look happens in a child that can be killed.
    const script = `
      const { ContextSizeWatchdog } = await import(${JSON.stringify(path.join(import.meta.dir, 'size-watchdog.ts'))});
      const { renderMemorySection } = await import(${JSON.stringify(path.join(import.meta.dir, 'context.ts'))});
      const base = ${JSON.stringify(base)};
      const nudge = new ContextSizeWatchdog(base).checkAfterActivity() ?? null;
      console.log(JSON.stringify({ nudge, section: renderMemorySection(base) }));`;
    const proc = await runBun(['-e', script], '');

    expect(proc.exitCode).toBe(0);
    const { nudge, section } = JSON.parse(proc.stdout);
    expect(nudge).toBeNull();
    expect(section.match(/unavailable during this hook invocation/g)).toHaveLength(2);
    expect(section).not.toContain('Over target size');
  });

  it('reads only the start of a runaway file, and still reports it', () => {
    const watchdog = new ContextSizeWatchdog(base);
    // Sparse: 8 GB on paper, more than one read call can return.
    fs.writeFileSync(path.join(base, INDEX), '');
    fs.truncateSync(path.join(base, INDEX), 8 * 1024 ** 3);

    expect(watchdog.checkAfterActivity()).toContain('8,589,934,592 of 4,000');
    expect(startupNotice()).toContain(INDEX);
  });

  it('stays quiet on a freshly scaffolded workspace', () => {
    ensureMemoryScaffold(base);
    expect(startupNotice()).toBeUndefined();
    expect(new ContextSizeWatchdog(base).checkAfterActivity()).toBeUndefined();
  });

  it('keeps nudging from memory when its state cannot be saved or read back', () => {
    const store: WatchdogStore = {
      load: () => '{torn',
      save: () => {
        throw new Error('disk full');
      },
    };
    const watchdog = new ContextSizeWatchdog(base, store);
    write(INDEX, 3_500);
    expect(watchdog.checkAfterActivity()).toBeDefined();
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });
});

describe('withContextSizeNudge', () => {
  it('leaves a slash command raw and holds the nudge for the next prompt', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(INDEX, 3_500);

    expect(withContextSizeNudge('/compact', watchdog)).toBe('/compact');
    expect(withContextSizeNudge('hello', watchdog)).toStartWith('hello\n\n<system>');
    expect(withContextSizeNudge('hello again', watchdog)).toBe('hello again');
  });
});
