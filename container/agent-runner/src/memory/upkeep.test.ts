import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { closeSessionDb, getInboundDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
import { runPollLoop } from '../poll-loop.js';
import { runBun } from '../test-utils/run-bun.js';
import {
  INSTRUCTIONS_BUDGET_CHARS,
  INSTRUCTIONS_PREPEND_FILE,
  MEMORY_DEFINITION_FILE,
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_INDEX_FILE,
  MEMORY_SECTION_OVERHEAD_CHARS,
} from './context-files.js';
import { MEMORY_TRUNCATION_MARKER, renderMemorySection } from './context.js';
import { ensureMemoryScaffold } from './scaffold.js';
import { requestUpkeep } from './upkeep.js';

const PATH = process.env.PATH;
let base: string;
let calls: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-upkeep-'));
  fs.mkdirSync(path.join(base, 'memory', 'system'), { recursive: true });
  // Stand in for the ncl the agent image puts on PATH: one file per call, one argument per NUL.
  const bin = path.join(base, 'bin');
  calls = path.join(base, 'calls');
  fs.mkdirSync(bin);
  fs.mkdirSync(calls);
  fs.writeFileSync(
    path.join(bin, 'ncl'),
    `#!/bin/sh\npwd > "${base}/cwd"\nprintf '%s\\0' "$@" > "${calls}/$$.tmp" && mv "${calls}/$$.tmp" "${calls}/$$"\nexit $(cat "${base}/exit-code" 2>/dev/null || echo 0)\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}:${PATH}`;
});

afterEach(() => {
  process.env.PATH = PATH;
  fs.rmSync(base, { recursive: true, force: true });
});

function write(file: string, chars: number, char = 'x'): void {
  fs.writeFileSync(path.join(base, file), char.repeat(chars));
}

function requestedAgo(name: string, hours: number): void {
  const at = new Date(Date.now() - hours * 60 * 60_000);
  fs.utimesSync(path.join(base, '.upkeep', name), at, at);
}

function hoursUntilNextRequest(): number {
  const { mtimeMs } = fs.statSync(path.join(base, '.upkeep', 'tidy-memory'));
  return 24 - (Date.now() - mtimeMs) / 3_600_000;
}

interface Task {
  name: string;
  at: string;
  prompt: string;
}

/** The tasks asked for since the last look, once the ones expected have arrived. */
async function tasks(expected: number): Promise<Task[]> {
  const ready = (): string[] => fs.readdirSync(calls).filter((file) => !file.endsWith('.tmp'));
  const deadline = performance.now() + 4_000;
  while (ready().length < expected && performance.now() < deadline) await Bun.sleep(10);
  // Time for one too many to show up.
  await Bun.sleep(150);
  return ready().map((file) => {
    const args = fs.readFileSync(path.join(calls, file), 'utf-8').split('\0');
    fs.rmSync(path.join(calls, file));
    expect(args.slice(0, 2)).toEqual(['tasks', 'create']);
    expect(args).toContain('--top-level');
    const flag = (name: string): string => args[args.indexOf(name) + 1];
    return { name: flag('--name'), at: flag('--process-after'), prompt: flag('--prompt') };
  });
}

describe('requestUpkeep', () => {
  it('asks exactly when the startup section starts being cut', async () => {
    write(MEMORY_DEFINITION_FILE, 5_000);
    const fits = MEMORY_HOOK_BUDGET_CHARS - MEMORY_SECTION_OVERHEAD_CHARS - 5_000;

    // A trailing newline is not shown to the agent, so it does not count.
    fs.writeFileSync(path.join(base, MEMORY_INDEX_FILE), 'x'.repeat(fits) + '\n');
    expect(renderMemorySection(base)).not.toContain(MEMORY_TRUNCATION_MARKER);
    requestUpkeep(base);
    expect(await tasks(0)).toEqual([]);

    write(MEMORY_INDEX_FILE, fits + 1);
    expect(renderMemorySection(base)).toContain(MEMORY_TRUNCATION_MARKER);
    requestUpkeep(base);
    const [task] = await tasks(1);
    expect(task.name).toBe('tidy-memory');
    expect(Math.abs(Date.now() - Date.parse(task.at))).toBeLessThan(10_000);
    expect(task.prompt).toContain(`${MEMORY_INDEX_FILE} (4,733 characters)`);
    expect(task.prompt).toContain(`${MEMORY_DEFINITION_FILE} (5,000)`);
    expect(task.prompt).toContain('over the 9,800 that fit');
  });

  it('asks once across all sessions, and again a day later while memory is still cut', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    for (let session = 0; session < 8; session++) requestUpkeep(base);
    expect(await tasks(1)).toHaveLength(1);

    requestedAgo('tidy-memory', 23);
    for (let session = 0; session < 8; session++) requestUpkeep(base);
    expect(await tasks(0)).toEqual([]);

    requestedAgo('tidy-memory', 24);
    for (let session = 0; session < 8; session++) requestUpkeep(base);
    expect(await tasks(1)).toHaveLength(1);
  });

  it('asks again within the hour when the task was refused', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    fs.writeFileSync(path.join(base, 'exit-code'), '1');
    requestUpkeep(base);
    requestUpkeep(base);
    expect(await tasks(1)).toHaveLength(1);
    requestUpkeep(base);
    expect(await tasks(0)).toEqual([]);
    expect(hoursUntilNextRequest()).toBeCloseTo(1, 1);
  });

  it('asks again within the hour when the request could not be started', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    process.env.PATH = base;
    requestUpkeep(base);
    await Bun.sleep(300);
    expect(hoursUntilNextRequest()).toBeCloseTo(1, 1);
  });

  it('waits the full day after a timeout, because the task may exist', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    fs.writeFileSync(path.join(base, 'exit-code'), '2');
    requestUpkeep(base);
    await tasks(1);
    await Bun.sleep(300);
    expect(hoursUntilNextRequest()).toBeCloseTo(24, 1);
  });

  it('starts the request outside the workspace, where a conversation could leave settings for bun', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    requestUpkeep(base);
    await tasks(1);
    expect(fs.readFileSync(path.join(base, 'cwd'), 'utf-8').trim()).toBe('/');
  });

  it('asks again at once when memory fit in between', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    requestUpkeep(base);
    write(MEMORY_INDEX_FILE, 3_000);
    requestUpkeep(base);
    write(MEMORY_INDEX_FILE, 12_000);
    requestUpkeep(base);

    expect(await tasks(2)).toHaveLength(2);
  });

  it('turns to the instructions weekly, and only while memory fits', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    write(INSTRUCTIONS_PREPEND_FILE, INSTRUCTIONS_BUDGET_CHARS + 500);
    requestUpkeep(base);
    expect((await tasks(1)).map((task) => task.name)).toEqual(['tidy-memory']);

    write(MEMORY_INDEX_FILE, 3_000);
    for (let session = 0; session < 8; session++) requestUpkeep(base);
    const [task, ...rest] = await tasks(1);
    expect(rest).toEqual([]);
    expect(task.name).toBe('review-instructions');
    expect(task.prompt).toContain(`${INSTRUCTIONS_PREPEND_FILE} is 12,500 characters`);

    requestedAgo('review-instructions', 6 * 24);
    requestUpkeep(base);
    expect(await tasks(0)).toEqual([]);
    requestedAgo('review-instructions', 7 * 24);
    requestUpkeep(base);
    expect(await tasks(1)).toHaveLength(1);
  });

  it('measures characters against the budget of the CLI in use', async () => {
    write(MEMORY_INDEX_FILE, 12_000);
    write(MEMORY_DEFINITION_FILE, 7_500);
    requestUpkeep(base, 32_000);
    expect(renderMemorySection(base, { budgetChars: 32_000 })).not.toContain(MEMORY_TRUNCATION_MARKER);

    // 6,000 Hebrew letters are 12,000 bytes.
    write(MEMORY_INDEX_FILE, 6_000, '\u05d0');
    write(MEMORY_DEFINITION_FILE, 1_000);
    requestUpkeep(base);

    expect(await tasks(0)).toEqual([]);
  });

  it('stays quiet on a new workspace, a missing one, and one that cannot keep the record', async () => {
    ensureMemoryScaffold(base);
    requestUpkeep(base);
    requestUpkeep(path.join(base, 'nowhere'));

    // Without a record the request would repeat after every answer.
    write(MEMORY_INDEX_FILE, 12_000);
    fs.writeFileSync(path.join(base, '.upkeep'), 'not a directory');
    requestUpkeep(base);

    expect(await tasks(0)).toEqual([]);
  });

  it('never blocks on or counts anything but a regular file, and follows a link to one', async () => {
    const outside = path.join(base, 'outside.md');
    fs.writeFileSync(outside, 'linked memory');
    fs.symlinkSync(outside, path.join(base, MEMORY_INDEX_FILE));
    fs.mkdirSync(path.join(base, MEMORY_DEFINITION_FILE));
    expect(await Bun.spawn(['mkfifo', path.join(base, INSTRUCTIONS_PREPEND_FILE)]).exited).toBe(0);

    // A blocking open would freeze this process past any test timeout, so the
    // look happens in a child that can be killed.
    const script = `
      const { requestUpkeep } = await import(${JSON.stringify(path.join(import.meta.dir, 'upkeep.ts'))});
      const { renderMemorySection } = await import(${JSON.stringify(path.join(import.meta.dir, 'context.ts'))});
      requestUpkeep(${JSON.stringify(base)});
      console.log(renderMemorySection(${JSON.stringify(base)}));`;
    const proc = await runBun(['-e', script], '');

    expect(proc.exitCode).toBe(0);
    expect(proc.stdout).toContain('linked memory');
    expect(proc.stdout.match(/unavailable during this hook invocation/g)).toHaveLength(1);
    expect(await tasks(0)).toEqual([]);
  });

  it('reads only the start of a runaway file, and still reports it', async () => {
    // Sparse: 8 GB on paper, more than one read call can return.
    fs.writeFileSync(path.join(base, MEMORY_INDEX_FILE), '');
    fs.truncateSync(path.join(base, MEMORY_INDEX_FILE), 8 * 1024 ** 3);
    requestUpkeep(base);

    expect((await tasks(1))[0].prompt).toContain('8,589,934,592 characters');
  });
});

it('the poll loop asks after an answer, with the budget the provider declares, and leaves the chat alone', async () => {
  write(MEMORY_INDEX_FILE, 12_000);
  for (const memoryBudgetChars of [32_000, undefined]) {
    initTestSessionDb();
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, content)
         VALUES ('one', 'chat', ?, 'pending', 1, 'channel-1', 'slack', '{"sender":"A","text":"hi"}')`,
      )
      .run(new Date().toISOString());
    const controller = new AbortController();
    const pushes: string[] = [];
    await runPollLoop({
      provider: {
        registerMemorySessionHook: () => {},
        isSessionInvalid: () => false,
        query: () => ({
          events: (async function* () {
            expect(await tasks(0)).toEqual([]);
            // Nothing left to say: the answer may have gone out through a tool.
            yield { type: 'result' as const, text: '' };
            controller.abort();
          })(),
          push: (prompt) => void pushes.push(prompt),
          end: () => {},
          abort: () => {},
        }),
      },
      providerContract: { textDelivery: 'result', commands: { formatting: 'xml' }, memoryBudgetChars },
      providerName: 'mock',
      cwd: base,
      signal: controller.signal,
    });
    closeSessionDb();

    expect((await tasks(memoryBudgetChars ? 0 : 1)).map((task) => task.name)).toEqual(
      memoryBudgetChars ? [] : ['tidy-memory'],
    );
    expect(pushes.filter((prompt) => prompt.includes('look after'))).toEqual([]);
  }
});
