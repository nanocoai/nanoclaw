/**
 * The context-size nudge through the real poll loop: Claude delivers it from
 * PostToolUse, other providers get it on the next prompt, 85% goes out once,
 * and 100%+ repeats until brought back under the limit.
 */
import { afterEach, beforeEach, expect, it, mock } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import type { HookCallback, Options, PostToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';

type SdkQuery = (args: { prompt: AsyncIterable<{ message: { content: string } }>; options: Options }) => unknown;
let sdkQuery: SdkQuery;
mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query: ((args) => sdkQuery(args)) satisfies SdkQuery }));

await import('./providers/index.js');
await import('./provider-contracts/index.js');
const { createProvider } = await import('./providers/factory.js');
const { MEMORY_SESSION_HOOK } = await import('./memory/session-hook.js');
const { closeSessionDb, getInboundDb, initTestSessionDb } = await import('./mailbox/sqlite/connection.js');
const { runPollLoop } = await import('./poll-loop.js');
type AgentProvider = import('./providers/types.js').AgentProvider;
type ProviderExchange = import('./providers/types.js').ProviderExchange;

const SOFT_NUDGE = 'is approaching its startup context limit';
const LIMIT_NUDGE = 'has exceeded its startup context limit';
const REPLY = '<message to="main">ok</message>';

let base: string;
let prevHome: string | undefined;
let controller: AbortController;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-context-size-loop-'));
  prevHome = process.env.HOME;
  process.env.HOME = base;
  fs.mkdirSync(path.join(base, 'memory'));
  growIndex(1_000);
  controller = new AbortController();
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
});

afterEach(() => {
  closeSessionDb();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  fs.rmSync(base, { recursive: true, force: true });
});

function growIndex(chars: number): void {
  fs.writeFileSync(path.join(base, 'memory', 'index.md'), 'x'.repeat(chars));
}

function insertMessage(id: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', ?, 'pending', 1, 'channel-1', 'slack', NULL, ?)`,
    )
    .run(id, new Date().toISOString(), JSON.stringify({ sender: 'A', text: id }));
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function run(provider: AgentProvider, providerName: string): Promise<void> {
  return runPollLoop({
    provider,
    providerContract: { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } },
    providerName,
    cwd: base,
    signal: controller.signal,
  });
}

it('puts a pending nudge on the next prompt for a provider without a tool hook', async () => {
  const prompts: string[] = [];
  const exchanges: ProviderExchange[] = [];
  let queries = 0;
  insertMessage('one');
  await run(
    {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      onExchangeComplete: (exchange) => void exchanges.push(exchange),
      query: (input) => {
        prompts.push(input.prompt);
        const first = queries++ === 0;
        return {
          push: (prompt) => void prompts.push(prompt),
          end: () => {},
          abort: () => {},
          events: (async function* () {
            yield { type: 'init' as const, continuation: 'session-1' };
            if (first) {
              growIndex(8_500);
              yield { type: 'text' as const, text: REPLY };
              yield { type: 'result' as const, text: REPLY };
              // A follow-up into the open query carries the 85% nudge once...
              insertMessage('two');
              await waitFor(() => prompts.length === 2);
              yield { type: 'text' as const, text: REPLY };
              yield { type: 'result' as const, text: REPLY };
              growIndex(10_200);
              insertMessage('three');
              return;
            }
            // ...and crossing 100% carries the limit nudge on the next query.
            yield { type: 'text' as const, text: REPLY };
            yield { type: 'result' as const, text: REPLY };
            controller.abort();
          })(),
        };
      },
    },
    'mock',
  );

  expect(prompts.map((p) => [p.includes(SOFT_NUDGE), p.includes(LIMIT_NUDGE)])).toEqual([
    [false, false],
    [true, false],
    [false, true],
  ]);
  // The archive keeps what the user said, not the runner's note.
  expect(exchanges).toHaveLength(3);
  expect(exchanges.some((exchange) => exchange.prompt.includes('startup context limit'))).toBe(false);
}, 15_000);

it('carries a pending 85% nudge into a restarted container, and does not repeat it in the next one', async () => {
  const prompts: string[] = [];
  // One container: answers one message, grows the index after its last check, idles out.
  const runContainer = (id: string, growTo: number) => {
    controller = new AbortController();
    insertMessage(id);
    return run(
      {
        registerMemorySessionHook: () => {},
        isSessionInvalid: () => false,
        query: (input) => {
          prompts.push(input.prompt);
          return {
            push: () => {},
            end: () => {},
            abort: () => {},
            events: (async function* () {
              yield { type: 'init' as const, continuation: 'session-1' };
              yield { type: 'text' as const, text: REPLY };
              yield { type: 'result' as const, text: REPLY };
              growIndex(growTo);
              controller.abort();
            })(),
          };
        },
      },
      'mock',
    );
  };

  await runContainer('one', 8_500);
  await runContainer('two', 8_700);
  await runContainer('three', 8_700);

  expect(prompts.map((p) => p.includes(SOFT_NUDGE))).toEqual([false, true, false]);
}, 15_000);

it("delivers from Claude's PostToolUse to the main agent: once at 85%, every tool call at 100%+", async () => {
  const prompts: string[] = [];
  const hookContexts: Array<string | undefined> = [];

  sdkQuery = ({ prompt, options }) => {
    const input = prompt[Symbol.asyncIterator]();
    const callTool = async (agentId?: string) => {
      const hookInput: PostToolUseHookInput = {
        hook_event_name: 'PostToolUse',
        session_id: 'session-1',
        transcript_path: '',
        cwd: base,
        tool_name: 'Write',
        tool_input: {},
        tool_response: {},
        tool_use_id: 'tool-1',
        ...(agentId ? { agent_id: agentId } : {}),
      };
      const hooks: HookCallback[] = (options.hooks?.PostToolUse ?? []).flatMap((matcher) => matcher.hooks);
      const outputs = await Promise.all(hooks.map((h) => h(hookInput, 'tool-1', { signal: controller.signal })));
      expect(outputs.every((output) => 'continue' in output && output.continue)).toBe(true);
      const contexts = outputs.flatMap((output) =>
        'hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PostToolUse'
          ? [output.hookSpecificOutput.additionalContext]
          : [],
      );
      hookContexts.push(contexts[0]);
    };
    const nextPrompt = async () => prompts.push((await input.next()).value!.message.content);
    const assistant = { type: 'assistant', message: { content: [{ type: 'text', text: REPLY }] } };
    const result = { type: 'result', subtype: 'success', result: REPLY };

    return (async function* () {
      await nextPrompt();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      await callTool();
      growIndex(8_500);
      await callTool('subagent-1');
      await callTool();
      await callTool();
      yield assistant;
      yield result;

      insertMessage('two');
      await nextPrompt();
      // A compacted context lost the 85% nudge, so further growth earns a new one.
      yield { type: 'system', subtype: 'compact_boundary', compact_metadata: {} };
      growIndex(8_700);
      await callTool();
      // Past 100%, every main-thread tool call nudges until shrunk back below 100%.
      growIndex(10_200);
      await callTool();
      await callTool();
      growIndex(9_000);
      await callTool();
      yield assistant;
      yield result;
      controller.abort();
    })();
  };

  const provider = createProvider('claude');
  provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
  insertMessage('one');
  await run(provider, 'claude');

  expect(
    hookContexts.map((context) =>
      context?.includes(LIMIT_NUDGE) ? 'limit' : context?.includes(SOFT_NUDGE) ? 'soft' : 'none',
    ),
  ).toEqual(['none', 'none', 'soft', 'none', 'soft', 'limit', 'limit', 'none']);
  expect(prompts).toHaveLength(2);
  expect(prompts.some((p) => p.includes('startup context limit'))).toBe(false);
}, 15_000);
