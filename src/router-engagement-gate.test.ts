/**
 * Router per-wiring engagement gate: registered gates run in registration order
 * after core evaluates engagement, access, and sender scope, and before
 * deliverToAgent creates a session or writes a message. Gates can only narrow
 * ('wake' -> 'accumulate' -> 'drop'), respect ignored_message_policy, observe
 * unaddressed messages, and fail closed on throw.
 *
 * Exercised through the real routeInbound path with the permissions module
 * loaded.
 */
import fs from 'fs';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(true),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-engagement-gate' };
});

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  getDb,
  initTestDb,
  runMigrations,
} from './db/index.js';
import { initChannelAdapters, registerChannelAdapter, teardownChannelAdapters } from './channels/channel-registry.js';
import type { ChannelAdapter, ChannelDefaults } from './channels/adapter.js';
import { inboundDbPath } from './mailbox/sqlite/paths.js';
import './modules/permissions/index.js';
import { registerEngagementGate, routeInbound, type EngagementGateInput, type EngagementOutcome } from './router.js';
import { wakeContainer } from './container-runner.js';

const TEST_DIR = '/tmp/nanoclaw-test-engagement-gate';

const channelDefaults: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: true, unknownSenderPolicy: 'public' },
  group: { engageMode: 'mention-sticky', threads: true, unknownSenderPolicy: 'public' },
  mentions: 'platform',
};

function makeAdapter(): ChannelAdapter {
  return {
    name: 'testchat',
    channelType: 'testchat',
    supportsThreads: true,
    defaults: channelDefaults,
    setup: async () => {},
    teardown: async () => {},
    isConnected: () => true,
    deliver: async () => undefined,
  };
}

function now(): string {
  return new Date().toISOString();
}

const cleanups: Array<() => void> = [];

function addGate(fn: (input: EngagementGateInput) => EngagementOutcome | Promise<EngagementOutcome>): void {
  cleanups.push(registerEngagementGate(fn));
}

async function seed(
  opts: {
    scope?: 'all' | 'known';
    policy?: 'drop' | 'accumulate';
    mode?: 'pattern' | 'mention';
    threads?: 0 | 1;
  } = {},
): Promise<void> {
  const created_at = now();
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'testchat',
    platform_id: 'testchat:C1',
    instance: 'testchat',
    name: 'General',
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at,
  });
  await createMessagingGroupAgent({
    id: 'mga-1',
    messaging_group_id: 'mg-1',
    agent_group_id: 'ag-1',
    engage_mode: opts.mode ?? 'pattern',
    engage_pattern: opts.mode === 'mention' ? null : '.',
    sender_scope: opts.scope ?? 'all',
    ignored_message_policy: opts.policy ?? 'drop',
    session_mode: 'shared',
    priority: 0,
    threads: opts.threads ?? 1,
    created_at,
  });
}

function send(opts: { text?: string; threadId?: string | null; isMention?: boolean } = {}): Promise<void> {
  return routeInbound({
    channelType: 'testchat',
    platformId: 'testchat:C1',
    threadId: opts.threadId ?? null,
    message: {
      id: 'm1',
      kind: 'chat-sdk',
      timestamp: now(),
      isGroup: true,
      isMention: opts.isMention ?? false,
      content: JSON.stringify({ sender: 'Alex', senderId: 'U1', text: opts.text ?? 'hello' }),
    },
  });
}

async function sessionRows(): Promise<Array<{ id: string }>> {
  return getDb().all<{ id: string }>('SELECT id FROM sessions');
}

function readInboundRows(sessionId: string): Array<{ trigger: number; content: string }> {
  const db = new Database(inboundDbPath('ag-1', sessionId), { readonly: true });
  try {
    return db.prepare('SELECT trigger, content FROM messages_in').all() as Array<{ trigger: number; content: string }>;
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  vi.mocked(wakeContainer).mockClear();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  registerChannelAdapter('testchat', { factory: () => makeAdapter(), defaults: channelDefaults });
  await initChannelAdapters(() => ({
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));
});

afterEach(async () => {
  while (cleanups.length > 0) cleanups.pop()!();
  await teardownChannelAdapters();
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('registerEngagementGate', () => {
  it('leaves routing unchanged when no gate changes the outcome', async () => {
    await seed();
    addGate((input) => input.outcome);
    await send();
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect(await sessionRows()).toHaveLength(1);
  });

  it('lowering wake to drop creates no session and wakes nothing', async () => {
    await seed({ policy: 'accumulate' });
    addGate(() => 'drop');
    await send();
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('lowering wake to accumulate on an accumulate wiring stores trigger=0 without waking', async () => {
    await seed({ policy: 'accumulate' });
    addGate(() => 'accumulate');
    await send();
    expect(wakeContainer).not.toHaveBeenCalled();
    const sessions = await sessionRows();
    expect(sessions).toHaveLength(1);
    const rows = readInboundRows(sessions[0].id);
    expect(rows).toHaveLength(1);
    expect(rows[0].trigger).toBe(0);
  });

  it('lowering wake to accumulate on a drop wiring clamps immediately to drop for later gates', async () => {
    await seed({ policy: 'drop' });
    const laterSeen: EngagementOutcome[] = [];
    addGate(() => 'accumulate');
    addGate((input) => {
      laterSeen.push(input.outcome);
      return input.outcome;
    });
    await send();
    expect(laterSeen).toEqual(['drop']);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('cannot widen a sender-scope refusal back to wake or accumulate', async () => {
    await seed({ scope: 'known', policy: 'accumulate' });
    const seen: EngagementOutcome[] = [];
    addGate((input) => {
      seen.push(input.outcome);
      return 'wake';
    });
    await send();
    expect(seen).toEqual(['drop']);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('invokes gates on unaddressed messages and passes the wiring-resolved threadId', async () => {
    await seed({ mode: 'mention', policy: 'drop', threads: 0 });
    const observed: Array<{ outcome: EngagementOutcome; threadId: string | null }> = [];
    addGate((input) => {
      observed.push({ outcome: input.outcome, threadId: input.threadId });
      return input.outcome;
    });
    await send({ threadId: 't-123', isMention: false });
    expect(observed).toEqual([{ outcome: 'drop', threadId: null }]);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('composes multiple gates in registration order with the narrowest outcome winning', async () => {
    await seed({ policy: 'accumulate' });
    const trace: Array<[string, EngagementOutcome]> = [];
    addGate((input) => {
      trace.push(['first', input.outcome]);
      return 'accumulate';
    });
    addGate((input) => {
      trace.push(['second', input.outcome]);
      return 'wake'; // attempted widening is ignored
    });
    await send();
    expect(trace).toEqual([
      ['first', 'wake'],
      ['second', 'accumulate'],
    ]);
    expect(wakeContainer).not.toHaveBeenCalled();
    const sessions = await sessionRows();
    expect(sessions).toHaveLength(1);
    expect(readInboundRows(sessions[0].id)[0].trigger).toBe(0);
  });

  it('fails closed per wiring when a gate throws or rejects: drops that wiring, lets later gates observe drop, and delivers to other wirings', async () => {
    await seed({ policy: 'accumulate' });
    const created_at = now();
    await createAgentGroup({ id: 'ag-2', name: 'Dropped', folder: 'dropped', agent_provider: null, created_at });
    await createAgentGroup({ id: 'ag-3', name: 'Later', folder: 'later', agent_provider: null, created_at });
    // Priority order: ag-1 (2, wakes) -> ag-2 (1, already drop) -> ag-3 (0, wakes).
    await getDb().run("UPDATE messaging_group_agents SET priority = 2 WHERE id = 'mga-1'");
    await createMessagingGroupAgent({
      id: 'mga-2',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-2',
      engage_mode: 'mention',
      engage_pattern: null,
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 1,
      threads: 1,
      created_at,
    });
    await createMessagingGroupAgent({
      id: 'mga-3',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-3',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'accumulate',
      session_mode: 'shared',
      priority: 0,
      threads: 1,
      created_at,
    });

    const secondGateSeen: Array<[string, EngagementOutcome]> = [];
    addGate(async (input) => {
      await Promise.resolve();
      if (input.wiring.agent_group_id === 'ag-2') throw new Error('gate failed on dropped wiring');
      return input.outcome;
    });
    addGate((input) => {
      secondGateSeen.push([input.wiring.agent_group_id, input.outcome]);
      return 'wake'; // attempted widening after throw stays drop
    });

    await send({ isMention: false });
    expect(secondGateSeen).toEqual([
      ['ag-1', 'wake'],
      ['ag-2', 'drop'],
      ['ag-3', 'wake'],
    ]);
    const wokenGroups = vi
      .mocked(wakeContainer)
      .mock.calls.map(([session]) => (session as { agent_group_id: string }).agent_group_id);
    expect(wokenGroups).toEqual(['ag-1', 'ag-3']);
    const sessions = await getDb().all<{ agent_group_id: string }>(
      'SELECT agent_group_id FROM sessions ORDER BY agent_group_id',
    );
    expect(sessions.map((s) => s.agent_group_id)).toEqual(['ag-1', 'ag-3']);
  });

  it('fails closed when a gate throws on a waking wiring: drops that wiring without letting later gates widen it', async () => {
    await seed({ policy: 'accumulate' });
    const laterSeen: EngagementOutcome[] = [];
    addGate(async () => {
      await Promise.resolve();
      throw new Error('gate failed');
    });
    addGate((input) => {
      laterSeen.push(input.outcome);
      return 'wake';
    });
    await send();
    expect(laterSeen).toEqual(['drop']);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('awaits async gates before deciding whether to wake', async () => {
    await seed({ policy: 'accumulate' });
    addGate(async (): Promise<EngagementOutcome> => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 'drop';
    });
    await send();
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('unregistering mid-evaluation never skips the next gate and is idempotent per registration', async () => {
    await seed();
    const calls: string[] = [];
    const duplicateFn = (input: EngagementGateInput): EngagementOutcome => {
      calls.push('dup');
      return input.outcome;
    };

    const unregisterFirst = registerEngagementGate(async (input) => {
      calls.push('first');
      unregisterFirst();
      return input.outcome;
    });
    cleanups.push(unregisterFirst);
    addGate(() => {
      calls.push('second');
      return 'drop';
    });

    await send();
    expect(calls).toEqual(['first', 'second']);
    expect(wakeContainer).not.toHaveBeenCalled();

    // Registering the same function twice produces two independent handles:
    // calling the first handle twice must leave the second registration active.
    calls.length = 0;
    const unregA = registerEngagementGate(duplicateFn);
    const unregB = registerEngagementGate(duplicateFn);
    cleanups.push(unregA, unregB);
    unregA();
    unregA();
    await send();
    expect(calls).toEqual(['second', 'dup']);
  });

  it('cannot widen an access-gate refusal on a request_approval group', async () => {
    await seed({ scope: 'all', policy: 'accumulate' });
    await getDb().run("UPDATE messaging_groups SET unknown_sender_policy = 'request_approval' WHERE id = 'mg-1'");
    const seen: EngagementOutcome[] = [];
    addGate((input) => {
      seen.push(input.outcome);
      return 'wake';
    });
    await send();
    expect(seen).toEqual(['drop']);
    expect(wakeContainer).not.toHaveBeenCalled();
    expect(await sessionRows()).toHaveLength(0);
  });

  it('evaluates multiple wirings independently and isolates mutated gate inputs', async () => {
    await seed({ policy: 'drop' });
    const created_at = now();
    await createAgentGroup({ id: 'ag-2', name: 'Second', folder: 'second', agent_provider: null, created_at });
    await createMessagingGroupAgent({
      id: 'mga-2',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-2',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 1,
      threads: 1,
      created_at,
    });
    await getDb().run("UPDATE messaging_groups SET unknown_sender_policy = 'request_approval' WHERE id = 'mg-1'");
    await getDb().run(
      "INSERT INTO users (id, kind, display_name, created_at) VALUES ('testchat:U1', 'human', 'Alex', ?)",
      created_at,
    );
    await getDb().run(
      "INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES ('testchat:U1', 'ag-2', 'testchat:U1', ?)",
      created_at,
    );

    const observedPolicies: string[] = [];
    addGate((input) => {
      observedPolicies.push(`${input.wiring.agent_group_id}:${input.mg.unknown_sender_policy}:${input.outcome}`);
      // Attempt to mutate snapshots — must not leak to core or the next wiring.
      (input.mg as { unknown_sender_policy: string }).unknown_sender_policy = 'public';
      (input.wiring as { ignored_message_policy: string }).ignored_message_policy = 'accumulate';
      return input.wiring.agent_group_id === 'ag-2' ? 'wake' : 'drop';
    });

    await send();
    // ag-2 (priority 1, member) wakes; ag-1 (priority 0, non-member) still sees request_approval and stays drop.
    expect(observedPolicies).toEqual(['ag-2:request_approval:wake', 'ag-1:request_approval:drop']);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect((vi.mocked(wakeContainer).mock.calls[0][0] as { agent_group_id: string }).agent_group_id).toBe('ag-2');
  });

  it('fails closed per wiring when a gate returns an invalid outcome at runtime', async () => {
    await seed({ policy: 'accumulate' });
    const created_at = now();
    await createAgentGroup({ id: 'ag-2', name: 'Healthy', folder: 'healthy', agent_provider: null, created_at });
    await getDb().run("UPDATE messaging_group_agents SET priority = 1 WHERE id = 'mga-1'");
    await createMessagingGroupAgent({
      id: 'mga-2',
      messaging_group_id: 'mg-1',
      agent_group_id: 'ag-2',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      threads: 1,
      created_at,
    });

    const laterSeen: Array<[string, EngagementOutcome]> = [];
    addGate((input) =>
      input.wiring.agent_group_id === 'ag-1' ? (undefined as unknown as EngagementOutcome) : input.outcome,
    );
    addGate((input) => {
      laterSeen.push([input.wiring.agent_group_id, input.outcome]);
      return 'wake';
    });

    await send();
    expect(laterSeen).toEqual([
      ['ag-1', 'drop'],
      ['ag-2', 'wake'],
    ]);
    expect(wakeContainer).toHaveBeenCalledTimes(1);
    expect((vi.mocked(wakeContainer).mock.calls[0][0] as { agent_group_id: string }).agent_group_id).toBe('ag-2');
    const sessions = await getDb().all<{ agent_group_id: string }>('SELECT agent_group_id FROM sessions');
    expect(sessions.map((s) => s.agent_group_id)).toEqual(['ag-2']);
  });
});
