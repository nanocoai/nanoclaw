import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

// A turn whose result stopped on a refusal must end as a failure with a
// fixed notice. Passed through as a plain result, its empty or partial text
// reads as an undelivered reply, and the wrap-nudge re-prompts the same
// request into the same refusal. The gate is the result's own stop_reason,
// not the refusal events, whose ordering and scope (subagent vs main) vary.

const sdkMessages: unknown[] = [];

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: () =>
    (async function* () {
      for (const m of sdkMessages) yield m;
    })(),
}));

await import('./index.js');
await import('../provider-contracts/index.js');
const { createProvider } = await import('./factory.js');
const { MEMORY_SESSION_HOOK } = await import('../memory/session-hook.js');

let tmp: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refusal-'));
  prevHome = process.env.HOME;
  process.env.HOME = tmp;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

type Ev = { type: string; text?: string | null; isError?: boolean; error?: string };

async function collect(): Promise<Ev[]> {
  const provider = createProvider('claude');
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  const q = provider.query({ prompt: 'hi', cwd: tmp });
  const events: Ev[] = [];
  for await (const e of q.events) events.push(e as Ev);
  return events;
}

describe('refusal translation', () => {
  it('turns a result that stopped on refusal into a failed result with a fixed notice', async () => {
    sdkMessages.length = 0;
    sdkMessages.push(
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      {
        type: 'system',
        subtype: 'model_refusal_no_fallback',
        original_model: 'claude-opus-5-5',
        api_refusal_category: 'cyber',
        content: 'refused',
      },
      { type: 'result', subtype: 'success', result: '', is_error: false, stop_reason: 'refusal' },
      // The next turn is unaffected.
      { type: 'result', subtype: 'success', result: '<message to="user">ok</message>', stop_reason: 'end_turn' },
    );

    const results = (await collect()).filter((e) => e.type === 'result');
    expect(results).toHaveLength(2);
    expect(results[0]!.isError).toBe(true);
    expect(results[0]!.text).toBeNull();
    expect(results[0]!.error).toContain("can't help with that request");
    expect(results[1]!.isError).toBe(false);
    expect(results[1]!.text).toBe('<message to="user">ok</message>');
  });

  it('gates on the result itself, so a refusal event arriving after a good result changes nothing', async () => {
    sdkMessages.length = 0;
    sdkMessages.push(
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      { type: 'result', subtype: 'success', result: '<message to="user">fine</message>', stop_reason: 'end_turn' },
      {
        type: 'system',
        subtype: 'model_refusal_no_fallback',
        original_model: 'claude-opus-5-5',
        api_refusal_category: null,
        content: 'refused (subagent)',
      },
      { type: 'result', subtype: 'success', result: '<message to="user">next</message>', stop_reason: 'end_turn' },
    );

    const results = (await collect()).filter((e) => e.type === 'result');
    expect(results.map((r) => r.isError)).toEqual([false, false]);
    expect(results[1]!.text).toBe('<message to="user">next</message>');
  });

  it('leaves the result alone when the refusal was retried on a fallback model', async () => {
    sdkMessages.length = 0;
    sdkMessages.push(
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      {
        type: 'system',
        subtype: 'model_refusal_fallback',
        trigger: 'refusal',
        direction: 'retry',
        original_model: 'claude-opus-5-5',
        fallback_model: 'claude-opus-5',
        content: 'retried',
      },
      { type: 'result', subtype: 'success', result: '<message to="user">answer</message>', stop_reason: 'end_turn' },
    );

    const results = (await collect()).filter((e) => e.type === 'result');
    expect(results).toHaveLength(1);
    expect(results[0]!.isError).toBe(false);
    expect(results[0]!.text).toBe('<message to="user">answer</message>');
  });
});
