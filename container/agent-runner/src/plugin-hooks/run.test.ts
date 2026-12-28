import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { HookEvent } from '../plugin-hooks-config.generated.js';
import type { LoadedHook } from './load.js';
import { MAX_TEXT_CHARS, readAnswer, runHook } from './run.js';

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hook-run-')));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function hook(event: HookEvent, body: string, args: string[] = [], interpreter = '#!/bin/sh'): LoadedHook {
  const file = path.join(root, 'run');
  fs.writeFileSync(file, `${interpreter}\n${body}\n`, { mode: 0o755 });
  return { plugin: 'p', event, command: './run', file, args, pluginRoot: root, pluginData: path.join(root, 'data') };
}
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('runHook', () => {
  it('gives the script its input, folder, arguments and plugin paths', async () => {
    const script = hook(
      'UserPromptSubmit',
      `input=$(cat); printf '{"additional_context":"%s"}' "$(printf '%s|%s|%s|%s|%s' "$1" "$PWD" "$PLUGIN_ROOT" "$PLUGIN_DATA" "$input" | base64 | tr -d '\\n')"`,
      ['one arg'],
    );
    const outcome = await runHook(script, { prompt: 'hi "there"' });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(Buffer.from(outcome.answer.context!, 'base64').toString()).toBe(
      `one arg|${root}|${root}|${root}/data|{"prompt":"hi \\"there\\""}`,
    );
  });

  it('accepts a script that never reads its input', async () => {
    expect(await runHook(hook('Stop', 'exit 0'), { prompt: 'x'.repeat(500_000) })).toEqual({ ok: true, answer: {} });
  });

  it.each([
    ['a nonzero exit', `echo '{"decision":"deny","reason":"r"}'; echo 'line 1\nline 2' >&2; exit 3`, /^exit code 3$/],
    ['a missing program', 'no-such-program-xyz', /^exit code 127, a program it needs is not installed/],
    ['bad JSON', 'echo nope', /not valid JSON/],
    ['an empty object', 'echo "{}"', /not a valid UserPromptSubmit answer/],
    ['too much output', 'yes | head -c 400000', /too much output/],
  ])('fails on %s', async (_name, body, error) => {
    const outcome = await runHook(hook('UserPromptSubmit', body), {});
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toMatch(error);
  });

  it('says what is missing when the script cannot start', async () => {
    const base = hook('Stop', 'exit 0');
    const error = async (over: Partial<LoadedHook>) => {
      const outcome = await runHook({ ...base, ...over }, {});
      return outcome.ok ? 'ok' : outcome.error;
    };
    expect(await error({ command: 'no-such-program', file: 'no-such-program' })).toBe(
      "no-such-program is not installed in the agent's container",
    );
    expect(await error({ command: './gone', file: path.join(root, 'gone') })).toBe('./gone is not in the plugin');
    hook('Stop', 'print()', [], '#!/no/such/python3');
    expect(await error({})).toBe(
      "the program named on the first line of ./run is not installed in the agent's container",
    );
    fs.chmodSync(base.file, 0o644);
    expect(await error({})).toBe('./run is not executable');
    fs.writeFileSync(path.join(root, 'file'), '');
    expect(await error({ pluginData: path.join(root, 'file', 'data') })).toBe(
      "its data folder can't be created (ENOTDIR)",
    );
  });

  it('takes the answer of a script that leaves something running', async () => {
    const started = Date.now();
    const body = `sleep 8 & printf '{"decision":"deny","reason":"r"}'`;
    expect(await runHook(hook('PreToolUse', body), {})).toEqual({ ok: true, answer: { deny: 'r' } });
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 20_000);

  it('ends a script that runs too long, with everything it started', async () => {
    const pidFile = path.join(root, 'pid');
    const started = Date.now();
    const outcome = await runHook(hook('Stop', `sleep 60 & echo $! > ${pidFile}; wait`), {}, 2_000);
    expect(outcome).toEqual({ ok: false, error: 'timed out after 2 seconds' });
    expect(Date.now() - started).toBeLessThan(10_000);
    // The system may take a moment to clear a killed process away.
    const child = Number(fs.readFileSync(pidFile, 'utf8'));
    while (alive(child) && Date.now() - started < 15_000) await Bun.sleep(20);
    expect(alive(child)).toBe(false);
  }, 20_000);

  it('gives up on a script that ignores the request to stop', async () => {
    const outcome = await runHook(hook('Stop', "trap '' TERM; while :; do sleep 0.1; done"), {}, 2_000);
    expect(outcome).toEqual({ ok: false, error: 'timed out after 2 seconds' });
  }, 20_000);
});

describe('readAnswer', () => {
  const read = (event: HookEvent, stdout: string) => readAnswer(event, Buffer.from(stdout));
  const context = { additional_context: 'c' };
  const deny = { decision: 'deny', reason: 'r' };
  const more = { decision: 'continue', reason: 'r' };
  const allow = { decision: 'allow' };
  const accepted: Record<HookEvent, Array<[unknown, object]>> = {
    SessionStart: [[context, { context: 'c' }]],
    UserPromptSubmit: [
      [context, { context: 'c' }],
      [deny, { deny: 'r' }],
    ],
    PreToolUse: [
      [deny, { deny: 'r' }],
      [allow, {}],
    ],
    PostToolUse: [[context, { context: 'c' }]],
    Stop: [[more, { continue: 'r' }]],
  };

  for (const event of Object.keys(accepted) as HookEvent[]) {
    it(`takes only the answers of ${event}`, () => {
      const valid = accepted[event].map(([value]) => value);
      for (const [value, answer] of accepted[event]) {
        expect(read(event, ` ${JSON.stringify(value)}\n`)).toEqual({ ok: true, answer });
      }
      const others = [context, deny, more, allow].filter((value) => !valid.includes(value));
      const broken = [{}, [], null, 'x', { ...context, ...deny }, { ...deny, x: 1 }, { decision: 'deny' }];
      const empty = [{ additional_context: '' }, { decision: 'deny', reason: '' }, { ...allow, reason: 'r' }];
      for (const value of [...others, ...broken, ...empty]) {
        expect([value, read(event, JSON.stringify(value)).ok]).toEqual([value, false]);
      }
      expect(read(event, ' \n')).toEqual({ ok: true, answer: {} });
    });
  }

  it('refuses text that is not UTF-8 instead of repairing it', () => {
    expect(readAnswer('Stop', Buffer.from(JSON.stringify({ ...more, reason: 'é' }), 'latin1')).ok).toBe(false);
  });

  it('takes a text of the longest length whole, and nothing longer', () => {
    const answer = (length: number) => read('Stop', JSON.stringify({ ...more, reason: 'é'.repeat(length) }));
    expect(answer(MAX_TEXT_CHARS)).toEqual({ ok: true, answer: { continue: 'é'.repeat(MAX_TEXT_CHARS) } });
    expect(answer(MAX_TEXT_CHARS + 1).ok).toBe(false);
  });
});
