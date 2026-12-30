/**
 * Slack agent-DM decoration through the registry passthroughs the onboarding
 * module calls: the real SDK adapter builds the assistant API payload, and the
 * Slack client is stubbed. The factory reads `.env` from process.cwd(), so the
 * test chdirs into a temp dir first (as slack-long-replies.test.ts does).
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SlackAdapter } from '@chat-adapter/slack';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../log.js';

const slackCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
let slackFailure: Error | null = null;
const adapters = new Map<string, SlackAdapter>();

vi.mock('@chat-adapter/slack', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@chat-adapter/slack')>();
  return {
    ...actual,
    createSlackAdapter: (...args: Parameters<typeof actual.createSlackAdapter>) => {
      const adapter = actual.createSlackAdapter(...args);
      const { threads } = (adapter as unknown as { _client: SlackAdapter['webClient'] })._client.assistant;
      const record = (method: string) => async (payload: Record<string, unknown>) => {
        slackCalls.push({ method, args: payload });
        if (slackFailure) throw slackFailure;
        return { ok: true };
      };
      threads.setSuggestedPrompts = record('assistant.threads.setSuggestedPrompts') as never;
      threads.setTitle = record('assistant.threads.setTitle') as never;
      adapters.set(String(args[0]?.botToken), adapter);
      return adapter;
    },
  };
});

// A bare bridge, so the registry can start each instance without a Slack connection.
vi.mock('./chat-sdk-bridge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./chat-sdk-bridge.js')>();
  return {
    ...actual,
    createChatSdkBridge: (config: { instance?: string }) => ({
      name: 'slack',
      channelType: 'slack',
      instance: config.instance,
      supportsThreads: true,
      setup: async () => {},
      teardown: async () => {},
      isConnected: () => true,
      deliver: async () => undefined,
    }),
  };
});

const PROMPTS = [
  { title: 'Give me the tour', message: 'Give me a quick tour of what you can do.' },
  { title: 'Help me with something', message: 'I have something specific I want help with.' },
];

const originalCwd = process.cwd();
let registry: typeof import('./channel-registry.js');

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-agent-dm-'));
  writeFileSync(
    join(dir, '.env'),
    [
      'SLACK_BOT_TOKEN=xoxb-default',
      'SLACK_SIGNING_SECRET=default-secret',
      'SLACK_INSTANCES=alpha,beta',
      'SLACK_BOT_TOKEN_ALPHA=xoxb-alpha',
      'SLACK_SIGNING_SECRET_ALPHA=alpha-secret',
      'SLACK_BOT_TOKEN_BETA=xoxb-beta',
      'SLACK_SIGNING_SECRET_BETA=beta-secret',
    ].join('\n') + '\n',
  );
  process.chdir(dir);
  await import('./slack.js');
  registry = await import('./channel-registry.js');
  await registry.initChannelAdapters(() => ({}) as never);
});

afterAll(async () => {
  await registry.teardownChannelAdapters();
  process.chdir(originalCwd);
});

beforeEach(() => {
  slackCalls.length = 0;
  slackFailure = null;
});

describe('Slack suggested prompts', () => {
  it('pins prompts at the top of the DM: channel id, no thread_ts, the title', async () => {
    await registry.setSuggestedPrompts('slack', 'slack:D0DEFAULT', PROMPTS, 'Get started');

    expect(slackCalls).toEqual([
      {
        method: 'assistant.threads.setSuggestedPrompts',
        args: { channel_id: 'D0DEFAULT', prompts: PROMPTS, title: 'Get started', token: 'xoxb-default' },
      },
    ]);
  });

  it('clears with an empty list and no title', async () => {
    await registry.setSuggestedPrompts('slack', 'slack:D0DEFAULT', []);

    expect(slackCalls).toEqual([
      {
        method: 'assistant.threads.setSuggestedPrompts',
        args: { channel_id: 'D0DEFAULT', prompts: [], token: 'xoxb-default' },
      },
    ]);
  });
});

describe('Slack thread titles', () => {
  it('splits the thread id into channel id and thread_ts', async () => {
    await registry.setThreadTitle('slack', 'slack:D0DEFAULT', 'slack:D0DEFAULT:1700000000.000100', 'Plan the offsite');

    expect(slackCalls).toEqual([
      {
        method: 'assistant.threads.setTitle',
        args: {
          channel_id: 'D0DEFAULT',
          thread_ts: '1700000000.000100',
          title: 'Plan the offsite',
          token: 'xoxb-default',
        },
      },
    ]);
  });
});

describe('named instances', () => {
  it('slack-<name> calls Slack with its own bot token', async () => {
    await registry.setSuggestedPrompts('slack-alpha', 'slack:D0ALPHA', PROMPTS, 'Get started');
    await registry.setThreadTitle('slack-alpha', 'slack:D0ALPHA', 'slack:D0ALPHA:1700000000.000200', 'Alpha thread');

    expect(slackCalls.map((c) => [c.method, c.args.channel_id, c.args.token])).toEqual([
      ['assistant.threads.setSuggestedPrompts', 'D0ALPHA', 'xoxb-alpha'],
      ['assistant.threads.setTitle', 'D0ALPHA', 'xoxb-alpha'],
    ]);
  });
});

describe('errors reject, so the onboarding module can log and retry', () => {
  it('passes a Slack API error through both methods', async () => {
    slackFailure = Object.assign(new Error('An API error occurred: channel_not_found'), {
      data: { ok: false, error: 'channel_not_found' },
    });

    await expect(
      registry.setThreadTitle('slack', 'slack:D0DEFAULT', 'slack:D0DEFAULT:1700000000.000100', 'Title'),
    ).rejects.toBe(slackFailure);
    await expect(registry.setSuggestedPrompts('slack', 'slack:D0DEFAULT', PROMPTS, 'Get started')).rejects.toBe(
      slackFailure,
    );
  });

  it.each([
    ['a non-Slack platform id', () => registry.setSuggestedPrompts('slack', 'discord:123', PROMPTS)],
    ['a non-Slack thread id', () => registry.setThreadTitle('slack', 'slack:D0', 'discord:D0:1700000000.000100', 'T')],
  ])('rejects %s without calling Slack', async (_label, call) => {
    await expect(call()).rejects.toThrow();
    expect(slackCalls).toEqual([]);
  });
});

/** What Slack returns to a plain (non-agent-view) app: no assistant:write. */
function missingScope(needed: string): Error {
  return Object.assign(new Error('An API error occurred: missing_scope'), {
    data: { ok: false, error: 'missing_scope', needed, provided: 'chat:write,im:history' },
  });
}

describe('plain app without assistant:write (slack-beta)', () => {
  it('the first missing_scope turns decoration off for that bot only', async () => {
    const info = vi.spyOn(log, 'info');
    slackFailure = missingScope('assistant:write');

    await expect(
      registry.setSuggestedPrompts('slack-beta', 'slack:D0BETA', PROMPTS, 'Get started'),
    ).resolves.toBeUndefined();
    await expect(
      registry.setThreadTitle('slack-beta', 'slack:D0BETA', 'slack:D0BETA:1700000000.000300', 'Beta thread'),
    ).resolves.toBeUndefined();
    await expect(registry.setSuggestedPrompts('slack-beta', 'slack:D0BETA', [])).resolves.toBeUndefined();

    // One call reached Slack; the next two were skipped.
    expect(slackCalls.map((c) => [c.method, c.args.token])).toEqual([
      ['assistant.threads.setSuggestedPrompts', 'xoxb-beta'],
    ]);
    expect(info.mock.calls.filter(([msg]) => String(msg).includes('assistant:write'))).toEqual([
      [expect.stringContaining('no assistant:write'), { instance: 'slack-beta' }],
    ]);

    // Other bots keep calling Slack.
    slackFailure = null;
    await registry.setSuggestedPrompts('slack', 'slack:D0DEFAULT', PROMPTS, 'Get started');
    expect(slackCalls.at(-1)?.args.token).toBe('xoxb-default');
    info.mockRestore();
  });

  it('a missing_scope for some other scope still rejects and changes nothing', async () => {
    slackFailure = missingScope('chat:write.customize');
    await expect(registry.setSuggestedPrompts('slack', 'slack:D0DEFAULT', PROMPTS)).rejects.toBe(slackFailure);

    slackFailure = null;
    await registry.setSuggestedPrompts('slack', 'slack:D0DEFAULT', PROMPTS);
    expect(slackCalls).toHaveLength(2);
  });
});

describe('DM-level thread ids (the welcome session)', () => {
  it.each(['slack:D0DEFAULT', 'slack:D0DEFAULT:'])('%s has no thread to title: no Slack call, no error', async (id) => {
    await expect(registry.setThreadTitle('slack', 'slack:D0DEFAULT', id, 'Title')).resolves.toBeUndefined();
    expect(slackCalls).toEqual([]);
  });
});

describe('opening the bot DM', () => {
  /** Post one signed Slack event to the default app and return what its adapter told the Chat SDK. */
  async function receive(event: Record<string, unknown>) {
    const adapter = adapters.get('xoxb-default')!;
    const chat = {
      getState: () => ({ get: async () => null, set: async () => {} }),
      processAppHomeOpened: vi.fn(),
      processAssistantThreadStarted: vi.fn(),
    };
    (adapter as unknown as { chat: unknown }).chat = chat;
    const body = JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: 'Ev1', event });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac('sha256', 'default-secret').update(`v0:${timestamp}:${body}`).digest('hex');
    const response = await adapter.handleWebhook(
      new Request('https://example.test/slack', {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': `v0=${signature}`,
        },
      }),
    );
    expect(response.status).toBe(200);
    return chat;
  }

  it('the Messages tab reaches the Chat SDK as the event the bridge treats as a DM open', async () => {
    const chat = await receive({ type: 'app_home_opened', tab: 'messages', channel: 'D0DEFAULT', user: 'U1' });

    expect(chat.processAssistantThreadStarted).toHaveBeenCalledTimes(1);
    expect(chat.processAssistantThreadStarted.mock.calls[0][0]).toMatchObject({ channelId: 'D0DEFAULT', userId: 'U1' });
  });

  it('the Home tab keeps its own SDK event and is not a DM open', async () => {
    const chat = await receive({ type: 'app_home_opened', tab: 'home', channel: 'D0DEFAULT', user: 'U1' });

    expect(chat.processAppHomeOpened).toHaveBeenCalledTimes(1);
    expect(chat.processAssistantThreadStarted).not.toHaveBeenCalled();
  });
});
