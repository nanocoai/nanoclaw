/**
 * The context-size nudge through the real poll loop: Claude delivers it from
 * PostToolUse, other providers get it on the next prompt, nobody gets it twice.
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

const NUDGE = 'is nearing its target size';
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

it('puts a pending nudge on the next prompt, once, for a provider without a tool hook', async () => {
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
              growIndex(3_200);
              yield { type: 'text' as const, text: REPLY };
              yield { type: 'result' as const, text: REPLY };
              // A follow-up into the open query carries it...
              insertMessage('two');
              await waitFor(() => prompts.length === 2);
              yield { type: 'text' as const, text: REPLY };
              yield { type: 'result' as const, text: REPLY };
              growIndex(4_100);
              insertMessage('three');
              return;
            }
            // ...and so does the prompt that opens the next query.
            yield { type: 'text' as const, text: REPLY };
            yield { type: 'result' as const, text: REPLY };
            controller.abort();
          })(),
        };
      },
    },
    'mock',
  );

  expect(prompts.map((p) => [p.includes(NUDGE), p.includes('has reached its target size')])).toEqual([
    [false, false],
    [true, false],
    [false, true],
  ]);
  // The archive keeps what the user said, not the runner's note.
  expect(exchanges).toHaveLength(3);
  expect(exchanges.some((exchange) => exchange.prompt.includes('target size'))).toBe(false);
}, 15_000);

it('carries a pending nudge into a restarted container, and does not repeat it in the next one', async () => {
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

  await runContainer('one', 3_200);
  await runContainer('two', 3_400);
  await runContainer('three', 3_400);

  expect(prompts.map((p) => p.includes(NUDGE))).toEqual([false, true, false]);
}, 15_000);

it("delivers from Claude's PostToolUse to the main agent, and not again on the next prompt", async () => {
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
      growIndex(3_200);
      await callTool('subagent-1');
      await callTool();
      await callTool();
      yield assistant;
      yield result;

      insertMessage('two');
      await nextPrompt();
      // A compacted context lost the nudge, so further growth earns a new one.
      yield { type: 'system', subtype: 'compact_boundary', compact_metadata: {} };
      growIndex(3_300);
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

  expect(hookContexts.map((context) => context?.includes(NUDGE) ?? false)).toEqual([false, false, true, false, true]);
  expect(prompts).toHaveLength(2);
  expect(prompts.some((p) => p.includes('target size'))).toBe(false);
}, 15_000);
