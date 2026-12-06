import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getUndeliveredMessages } from './db/messages-out.js';
import { getContinuation, setContinuation } from './db/session-state.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const FORKED_SESSION_ID = '66666666-7777-4888-9999-000000000000';
const SAFEGUARD_NOTICE =
  "That request was blocked by the model provider's safety filter, so I couldn't answer it. You can keep chatting normally.";

interface SdkCall {
  options: Record<string, unknown>;
}

const sdkCalls: SdkCall[] = [];
let tmp: string;

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: Record<string, unknown> }) => {
    const call: SdkCall = { options };
    sdkCalls.push(call);
    return (async function* () {
      if (sdkCalls.length === 1) {
        yield { type: 'system', subtype: 'init', session_id: SESSION_ID };
        yield {
          type: 'system',
          subtype: 'model_refusal_fallback',
          trigger: 'refusal',
          direction: 'retry',
          scope: 'session',
          original_model: 'claude-opus-5-5',
          fallback_model: 'claude-opus-4-8',
          request_id: null,
          api_refusal_category: 'cyber',
          refused_user_message_uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          content: "Opus 5.5's safeguards stopped the response above · continuing once with that noted",
          uuid: 'refusal-event',
          session_id: SESSION_ID,
        };
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: [
            "API Error: Opus 4.8's safeguards flagged this message. Details: `[cyber]`",
          ],
          session_id: SESSION_ID,
        };
        await new Promise(() => {});
      }

      const reply = '<message to="discord-test">fresh reply</message>';
      yield { type: 'system', subtype: 'init', session_id: FORKED_SESSION_ID };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } };
      yield { type: 'result', subtype: 'success', is_error: false, result: reply, session_id: FORKED_SESSION_ID };
    })();
  },
}));

await import('./providers/index.js');
await import('./provider-contracts/index.js');
const { createProvider } = await import('./providers/factory.js');
const { getProviderRuntimeContract } = await import('./providers/provider-registry.js');
const { MEMORY_SESSION_HOOK } = await import('./memory/session-hook.js');
const { runPollLoop } = await import('./poll-loop.js');

const savedEnv: Record<string, string | undefined> = {};

function insertChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'discord', ?)`,
    )
    .run(id, JSON.stringify({ sender: 'Alice', text }));
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'safeguard-recovery-'));
  for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'NANOCLAW_CONVERSATIONS_DIR']) savedEnv[key] = process.env[key];
  process.env.HOME = tmp;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.NANOCLAW_CONVERSATIONS_DIR = path.join(tmp, 'conversations');
  sdkCalls.length = 0;

  const projectDir = path.join(tmp, '.claude', 'projects', '-workspace-agent');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, `${SESSION_ID}.jsonl`),
    [
      JSON.stringify({ type: 'user', uuid: 'good-user', parentUuid: null, message: { content: 'hello' } }),
      JSON.stringify({ type: 'assistant', uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', parentUuid: 'good-user', message: { content: [] } }),
      JSON.stringify({ type: 'user', uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', parentUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', message: { content: 'blocked' } }),
    ].join('\n'),
  );

  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('discord-test', 'Discord Test', 'channel', 'discord', 'chan-1', NULL)`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('poll loop — Claude safeguard refusal recovery', () => {
  it('rewinds the poisoned continuation before answering the next chat message', async () => {
    setContinuation('claude', SESSION_ID);
    insertChat('m1', 'security-adjacent request');

    const provider = createProvider('claude', { model: 'claude-opus-5-5' });
    provider.registerMemorySessionHook(MEMORY_SESSION_HOOK);
    const controller = new AbortController();
    const loop = runPollLoop({
      provider,
      providerContract: getProviderRuntimeContract('claude'),
      providerName: 'claude',
      cwd: '/workspace/agent',
      signal: controller.signal,
    }).catch(() => {});

    try {
      await waitFor(() => getUndeliveredMessages().length === 1, 3000);
      insertChat('m2', 'Test');
      await waitFor(() => getUndeliveredMessages().length === 2, 3000);
    } finally {
      controller.abort();
      await loop;
    }

    const texts = getUndeliveredMessages().map((row) => (JSON.parse(row.content) as { text: string }).text);
    expect(texts).toEqual([SAFEGUARD_NOTICE, 'fresh reply']);
    expect(sdkCalls.length).toBe(2);
    expect(sdkCalls[0]?.options.resume).toBe(SESSION_ID);
    expect(sdkCalls[1]?.options.resume).toBe(SESSION_ID);
    expect(sdkCalls[1]?.options.resumeSessionAt).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(sdkCalls[1]?.options.resumeDropsTurn).toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    expect(sdkCalls[1]?.options.forkSession).toBe(true);
    expect(sdkCalls[1]?.options.model).toBe('claude-opus-5-5');
    expect(getContinuation('claude')).toBe(FORKED_SESSION_ID);
  });
});
