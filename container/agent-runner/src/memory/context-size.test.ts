import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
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
import { takeContextSizeNote } from './context-size.js';
import { MEMORY_TRUNCATION_MARKER, renderMemorySection } from './context.js';
import { ensureMemoryScaffold } from './scaffold.js';

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-context-size-'));
  fs.mkdirSync(path.join(base, 'memory', 'system'), { recursive: true });
});

afterEach(() => {
  setSystemTime();
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file: string, chars: number, char = 'x'): void {
  fs.writeFileSync(path.join(base, file), char.repeat(chars));
}

const tomorrow = (): void => void setSystemTime(new Date(Date.now() + 24 * 60 * 60_000));

describe('takeContextSizeNote', () => {
  it('speaks up exactly when the startup section starts being cut', () => {
    write(MEMORY_DEFINITION_FILE, 5_000);
    const fits = MEMORY_HOOK_BUDGET_CHARS - MEMORY_SECTION_OVERHEAD_CHARS - 5_000;

    // A trailing newline is not shown to the agent, so it does not count.
    fs.writeFileSync(path.join(base, MEMORY_INDEX_FILE), 'x'.repeat(fits) + '\n');
    expect(renderMemorySection(base)).not.toContain(MEMORY_TRUNCATION_MARKER);
    expect(takeContextSizeNote(base)).toBeUndefined();

    write(MEMORY_INDEX_FILE, fits + 1);
    expect(renderMemorySection(base)).toContain(MEMORY_TRUNCATION_MARKER);
    const note = takeContextSizeNote(base);
    expect(note).toContain(`${MEMORY_INDEX_FILE} (4,733 characters)`);
    expect(note).toContain(`${MEMORY_DEFINITION_FILE} (5,000)`);
    expect(note).toContain('over the 9,800 that fit');
  });

  it('goes to one session of the agent a day while the files stay too big', () => {
    write(MEMORY_INDEX_FILE, 12_000);

    const sessions = Array.from({ length: 8 }, () => takeContextSizeNote(base));
    expect(sessions.filter(Boolean)).toHaveLength(1);

    tomorrow();
    expect(takeContextSizeNote(base)).toBeDefined();
    expect(takeContextSizeNote(base)).toBeUndefined();
    expect(fs.readdirSync(path.join(base, '.context-size'))).toHaveLength(1);
  });

  it('starts over once the files fit, so outgrowing the budget again is raised the same day', () => {
    write(MEMORY_INDEX_FILE, 12_000);
    expect(takeContextSizeNote(base)).toBeDefined();
    write(MEMORY_INDEX_FILE, 3_000);
    expect(takeContextSizeNote(base)).toBeUndefined();
    write(MEMORY_INDEX_FILE, 12_000);
    expect(takeContextSizeNote(base)).toBeDefined();
  });

  it('raises memory first, then the standing instructions, and never edits them itself', () => {
    write(MEMORY_INDEX_FILE, 12_000);
    write(INSTRUCTIONS_PREPEND_FILE, INSTRUCTIONS_BUDGET_CHARS + 500);

    expect(takeContextSizeNote(base)).toContain('your own memory');
    expect(takeContextSizeNote(base)).toContain(`${INSTRUCTIONS_PREPEND_FILE} is 12,500 characters`);
    expect(takeContextSizeNote(base)).toBeUndefined();
    expect(fs.statSync(path.join(base, INSTRUCTIONS_PREPEND_FILE)).size).toBe(12_500);
  });

  it('measures against the budget of the CLI in use', () => {
    write(MEMORY_INDEX_FILE, 12_000);
    write(MEMORY_DEFINITION_FILE, 7_500);

    expect(takeContextSizeNote(base, 32_000)).toBeUndefined();
    expect(renderMemorySection(base, { budgetChars: 32_000 })).not.toContain(MEMORY_TRUNCATION_MARKER);
    expect(takeContextSizeNote(base)).toBeDefined();
  });

  it('counts characters, not bytes', () => {
    write(MEMORY_INDEX_FILE, 6_000, '\u05d0');
    expect(takeContextSizeNote(base)).toBeUndefined();
  });

  it('stays quiet on a new workspace, a missing one, and one that cannot keep the record', () => {
    ensureMemoryScaffold(base);
    expect(takeContextSizeNote(base)).toBeUndefined();
    expect(takeContextSizeNote(path.join(base, 'nowhere'))).toBeUndefined();

    // Without a record the note would repeat after every chat.
    write(MEMORY_INDEX_FILE, 12_000);
    fs.writeFileSync(path.join(base, '.context-size'), 'not a directory');
    expect(takeContextSizeNote(base)).toBeUndefined();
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
      const { takeContextSizeNote } = await import(${JSON.stringify(path.join(import.meta.dir, 'context-size.ts'))});
      const { renderMemorySection } = await import(${JSON.stringify(path.join(import.meta.dir, 'context.ts'))});
      const base = ${JSON.stringify(base)};
      console.log(JSON.stringify({ note: takeContextSizeNote(base) ?? null, section: renderMemorySection(base) }));`;
    const proc = await runBun(['-e', script], '');

    expect(proc.exitCode).toBe(0);
    const { note, section } = JSON.parse(proc.stdout);
    expect(note).toBeNull();
    expect(section.match(/unavailable during this hook invocation/g)).toHaveLength(2);
  });

  it('reads only the start of a runaway file, and still reports it', () => {
    // Sparse: 8 GB on paper, more than one read call can return.
    fs.writeFileSync(path.join(base, MEMORY_INDEX_FILE), '');
    fs.truncateSync(path.join(base, MEMORY_INDEX_FILE), 8 * 1024 ** 3);

    expect(takeContextSizeNote(base)).toContain('8,589,934,592 characters');
  });
});
