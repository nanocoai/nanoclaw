import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { runBun } from '../test-utils/run-bun.js';
import {
  INSTRUCTIONS_BUDGET_CHARS,
  INSTRUCTIONS_PREPEND_FILE,
  MEMORY_DEFINITION_FILE,
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_INDEX_FILE,
  MEMORY_SECTION_OVERHEAD_CHARS,
} from './context-files.js';
import { ensureMemoryScaffold } from './scaffold.js';
import { ContextSizeWatchdog, SOFT_NUDGE_RATIO, withContextSizeNudge, type WatchdogStore } from './size-watchdog.js';

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-size-watchdog-'));
  fs.mkdirSync(path.join(base, 'memory', 'system'), { recursive: true });
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

function write(file: string, chars: number, char = 'x'): void {
  fs.writeFileSync(path.join(base, file), char.repeat(chars));
}

const MEMORY_SOFT = Math.ceil(MEMORY_HOOK_BUDGET_CHARS * SOFT_NUDGE_RATIO);
const INSTRUCTIONS_SOFT = Math.ceil(INSTRUCTIONS_BUDGET_CHARS * SOFT_NUDGE_RATIO);

describe('ContextSizeWatchdog', () => {
  it('nudges once at 85% and on every check at 100%+ for combined startup memory', () => {
    write(MEMORY_DEFINITION_FILE, 5_000);
    write(MEMORY_INDEX_FILE, 1_000);
    const watchdog = new ContextSizeWatchdog(base);

    // 1 char under 85% stays silent.
    write(MEMORY_INDEX_FILE, MEMORY_SOFT - 5_000 - MEMORY_SECTION_OVERHEAD_CHARS - 1);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    // Crossing 85% nudges once with per-file breakdown.
    const indexAtSoft = MEMORY_SOFT - 5_000 - MEMORY_SECTION_OVERHEAD_CHARS;
    write(MEMORY_INDEX_FILE, indexAtSoft);
    const soft = watchdog.checkAfterActivity();
    expect(soft).toContain('Always-loaded memory is approaching its startup context limit');
    expect(soft).toContain(`${MEMORY_SOFT.toLocaleString('en-US')} / 9,800 chars`);
    expect(soft).toContain(`${MEMORY_INDEX_FILE}: ${indexAtSoft.toLocaleString('en-US')} chars`);
    expect(soft).toContain(`${MEMORY_DEFINITION_FILE}: 5,000 chars`);

    // Further growth below 100% does not repeat the 85% nudge.
    write(MEMORY_INDEX_FILE, indexAtSoft + 500);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    // At 100%+ every check nudges until brought back under 9,800.
    const indexAtLimit = MEMORY_HOOK_BUDGET_CHARS - 5_000 - MEMORY_SECTION_OVERHEAD_CHARS;
    write(MEMORY_INDEX_FILE, indexAtLimit);
    expect(watchdog.checkAfterActivity()).toContain('has reached its startup context limit');
    expect(watchdog.checkAfterActivity()).toContain('has reached its startup context limit');

    write(MEMORY_INDEX_FILE, indexAtLimit + 300);
    expect(watchdog.checkAfterActivity()).toContain('has exceeded its startup context limit');
    expect(watchdog.checkAfterActivity()).toContain('has exceeded its startup context limit');

    // Trimming back below 100% stops nudging immediately (does not re-fire 85%).
    write(MEMORY_INDEX_FILE, indexAtSoft + 200);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('sends only the limit nudge when growth jumps past both thresholds', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(MEMORY_INDEX_FILE, 10_000);

    const nudge = watchdog.checkAfterActivity();
    expect(nudge).toContain('has exceeded its startup context limit');
    expect(nudge).not.toContain('is approaching');
  });

  it('keeps nudging when starting at/over 100%, but stays quiet when starting in 85-99% without growth', () => {
    write(MEMORY_INDEX_FILE, 8_600);
    const softStart = new ContextSizeWatchdog(base);
    expect(softStart.checkAfterActivity()).toBeUndefined();
    write(MEMORY_INDEX_FILE, 8_800);
    expect(softStart.checkAfterActivity()).toContain('is approaching its startup context limit');

    write(MEMORY_INDEX_FILE, 10_500);
    const overStart = new ContextSizeWatchdog(base);
    expect(overStart.checkAfterActivity()).toContain('has exceeded its startup context limit');
    expect(overStart.checkAfterActivity()).toContain('has exceeded its startup context limit');
  });

  it('re-arms the 85% nudge after shrinking below 85%, but not after a smaller cut', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(MEMORY_INDEX_FILE, 10_000);
    expect(watchdog.checkAfterActivity()).toContain('has exceeded');

    // Cut to 90% (still >= 85%): silent, and growing to 95% stays silent.
    write(MEMORY_INDEX_FILE, 8_700);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(MEMORY_INDEX_FILE, 9_200);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    // Cut below 85%: re-arms the 85% nudge.
    write(MEMORY_INDEX_FILE, 5_000);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(MEMORY_INDEX_FILE, 8_500);
    expect(watchdog.checkAfterActivity()).toContain('is approaching its startup context limit');
  });

  it('reset takes current sizes as the baseline and re-arms the 85% nudge', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(MEMORY_INDEX_FILE, 8_600);
    expect(watchdog.checkAfterActivity()).toContain('is approaching');

    watchdog.reset();
    expect(watchdog.checkAfterActivity()).toBeUndefined();
    write(MEMORY_INDEX_FILE, 8_700);
    expect(watchdog.checkAfterActivity()).toContain('is approaching');
  });

  it('monitors instructions.prepend.md at 85% once and 100%+ every check, with user-sync guidance', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(INSTRUCTIONS_PREPEND_FILE, INSTRUCTIONS_SOFT - 1);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    write(INSTRUCTIONS_PREPEND_FILE, INSTRUCTIONS_SOFT);
    const soft = watchdog.checkAfterActivity();
    expect(soft).toContain(path.join(base, INSTRUCTIONS_PREPEND_FILE));
    expect(soft).toContain('is approaching its size budget: 10,200 / 12,000 chars');
    expect(soft).toContain('sync with the user and suggest specific edits');

    write(INSTRUCTIONS_PREPEND_FILE, INSTRUCTIONS_SOFT + 500);
    expect(watchdog.checkAfterActivity()).toBeUndefined();

    write(INSTRUCTIONS_PREPEND_FILE, 12_500);
    expect(watchdog.checkAfterActivity()).toContain('has exceeded its size budget: 12,500 / 12,000 chars');
    expect(watchdog.checkAfterActivity()).toContain('has exceeded its size budget: 12,500 / 12,000 chars');
    expect(fs.readFileSync(path.join(base, INSTRUCTIONS_PREPEND_FILE), 'utf-8')).toHaveLength(12_500);

    write(INSTRUCTIONS_PREPEND_FILE, 11_000);
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('counts characters, not bytes', () => {
    const watchdog = new ContextSizeWatchdog(base);
    // 5,000 Hebrew chars = 10,000 UTF-8 bytes, still well below 85% of 9,800 chars.
    write(MEMORY_INDEX_FILE, 5_000, '\u05d0');
    expect(watchdog.checkAfterActivity()).toBeUndefined();
  });

  it('ignores missing files and a missing workspace', () => {
    const nowhere = path.join(base, 'nowhere');
    expect(new ContextSizeWatchdog(nowhere).checkAfterActivity()).toBeUndefined();
  });

  it('never blocks on, follows or counts anything but a regular file', async () => {
    const outside = path.join(base, 'outside.md');
    fs.writeFileSync(outside, 'x'.repeat(20_000));
    fs.symlinkSync(outside, path.join(base, MEMORY_INDEX_FILE));
    fs.mkdirSync(path.join(base, MEMORY_DEFINITION_FILE));
    expect(await Bun.spawn(['mkfifo', path.join(base, INSTRUCTIONS_PREPEND_FILE)]).exited).toBe(0);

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
  });

  it('reads only the start of a runaway file, and still reports it', () => {
    const watchdog = new ContextSizeWatchdog(base);
    // Sparse: 8 GB on paper, more than one read call can return.
    fs.writeFileSync(path.join(base, MEMORY_INDEX_FILE), '');
    fs.truncateSync(path.join(base, MEMORY_INDEX_FILE), 8 * 1024 ** 3);

    expect(watchdog.checkAfterActivity()).toContain('8,589,934,592 chars');
  });

  it('stays quiet on a freshly scaffolded workspace', () => {
    ensureMemoryScaffold(base);
    expect(new ContextSizeWatchdog(base).checkAfterActivity()).toBeUndefined();
  });

  it('keeps working from memory when persisted state is corrupt, legacy, or unwritable', () => {
    for (const badState of ['{torn', JSON.stringify({ 'memory/index.md': { nudged: 'soft' } })]) {
      const store: WatchdogStore = {
        load: () => badState,
        save: () => {
          throw new Error('disk full');
        },
      };
      write(MEMORY_INDEX_FILE, 1_000);
      const watchdog = new ContextSizeWatchdog(base, store);
      write(MEMORY_INDEX_FILE, 8_600);
      expect(watchdog.checkAfterActivity()).toContain('is approaching');
      expect(watchdog.checkAfterActivity()).toBeUndefined();
    }
  });
});

describe('withContextSizeNudge', () => {
  it('leaves a slash command raw and holds the nudge for the next prompt', () => {
    const watchdog = new ContextSizeWatchdog(base);
    write(MEMORY_INDEX_FILE, 8_600);

    expect(withContextSizeNudge('/compact', watchdog)).toBe('/compact');
    expect(withContextSizeNudge('hello', watchdog)).toStartWith('hello\n\n<system>');
    expect(withContextSizeNudge('hello again', watchdog)).toBe('hello again');
  });
});
