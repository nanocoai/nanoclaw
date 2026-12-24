/**
 * Integration tests for the unknown-channel registration flow (ACTION-ITEMS
 * item 22).
 *
 * Covers:
 *  - Mention on an unwired channel fires an owner-approval card
 *  - DM on an unwired channel fires a card (engage_mode will default to pattern='.')
 *  - In-flight dedup: second mention while a card is pending doesn't spam
 *  - Approve: wiring created with correct defaults, triggering sender added
 *    as member, replay wakes the container
 *  - Deny: messaging_groups.denied_at set, future mentions drop silently
 *  - Unauthorized clicker is rejected (same pattern as sender-approval)
 *  - No-owner install: no card, no row
 *  - No agent groups configured: no card, no row
 */
import fs from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestDb, closeDb, runMigrations, getDb } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { AGENT_ACCESS_SCOPE_WARNING, createNewAgentGroup, describeResolvedRule } from './channel-approval.js';
import { createMessagingGroup, getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import type { ChannelAdapter, ChannelDefaults, ResolvedConversation } from '../../channels/adapter.js';
import { upsertUser } from './db/users.js';
import { resolveSender } from './sender-identity.js';
import { grantRole } from './db/user-roles.js';

// Registration-tier declaration for the fixture channel — a threaded platform
// whose declared defaults match the historical card-flow behavior
// (mention-sticky groups, pattern '.' DMs). Without it, the no-live-adapter
// fallback resolves threads=false and coerces sticky → mention.
// Registry maps are module-global; keep channel names unique per test file.
const telegramDefaults: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: true, unknownSenderPolicy: 'request_approval' },
  group: { engageMode: 'mention-sticky', threads: true, unknownSenderPolicy: 'request_approval' },
  mentions: 'platform',
};
registerChannelAdapter('telegram', { factory: () => null, defaults: telegramDefaults });

const resolveConversationMock = vi.fn(async (_platformId: string): Promise<ResolvedConversation | null> => null);
const resolveChannelNameMock = vi.fn(async (_platformId: string): Promise<string | null> => null);
const slackAdapter: ChannelAdapter = {
  name: 'slack',
  channelType: 'slack',
  supportsThreads: true,
  async setup() {},
  async teardown() {},
  isConnected: () => true,
  async deliver() {
    return undefined;
  },
  resolveConversation: resolveConversationMock,
  resolveChannelName: resolveChannelNameMock,
  defaults: telegramDefaults,
};
registerChannelAdapter('slack', { factory: () => slackAdapter, defaults: telegramDefaults });
registerChannelAdapter('namepattern', {
  factory: () => null,
  defaults: {
    ...telegramDefaults,
    group: { ...telegramDefaults.group, engageMode: 'pattern', engagePattern: '\\b{name}\\b' },
  },
});

// Mock container runner — prevent actual docker spawn.
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

// Mock delivery adapter.
const deliverMock = vi.fn().mockResolvedValue('plat-msg-id');
vi.mock('../../delivery.js', () => ({
  getDeliveryAdapter: () => ({ deliver: deliverMock }),
}));

// A pass-through newGroupFolder a test can hold, to land a click while a name reply is being checked.
const folderGate = vi.hoisted(() => ({ hold: null as Promise<void> | null, entered: false }));
vi.mock('../../group-folder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../group-folder.js')>();
  return {
    ...actual,
    newGroupFolder: async (base: string) => {
      folderGate.entered = true;
      if (folderGate.hold) await folderGate.hold;
      return actual.newGroupFolder(base);
    },
  };
});

// A pass-through card-options store a test can make fail once.
const cardUpdate = vi.hoisted(() => ({ fail: false, loseRejectClaim: false }));
vi.mock('./db/pending-channel-approvals.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db/pending-channel-approvals.js')>();
  return {
    ...actual,
    deletePendingChannelApproval: async (...args: Parameters<typeof actual.deletePendingChannelApproval>) => {
      if (cardUpdate.loseRejectClaim) {
        cardUpdate.loseRejectClaim = false;
        // Another response removed the row after the handler read it.
        await actual.deletePendingChannelApproval(...args);
        return false;
      }
      return actual.deletePendingChannelApproval(...args);
    },
    updatePendingChannelApprovalCard: async (...args: Parameters<typeof actual.updatePendingChannelApprovalCard>) => {
      if (cardUpdate.fail) {
        cardUpdate.fail = false;
        throw new Error('SQLITE_BUSY: database is locked');
      }
      return actual.updatePendingChannelApprovalCard(...args);
    },
  };
});

// Mock ensureUserDm — look up the owner's preconfigured DM row instead of
// hitting a real openDM RPC.
vi.mock('./user-dm.js', () => ({
  ensureUserDm: vi.fn(async (userId: string) => {
    const { getDb } = await import('../../db/connection.js');
    const row = await getDb().get(
      `SELECT mg.* FROM messaging_groups mg
           JOIN user_dms ud ON ud.messaging_group_id = mg.id
          WHERE ud.user_id = ?`,
      userId,
    );
    return row;
  }),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-channel-approval',
    GROUPS_DIR: '/tmp/nanoclaw-test-channel-approval/groups',
  };
});

const TEST_DIR = '/tmp/nanoclaw-test-channel-approval';

beforeAll(async () => {
  await initChannelAdapters(() => ({
    onInbound() {},
    onInboundEvent() {},
    onMetadata() {},
    onAction() {},
  }));
});

afterAll(async () => {
  await teardownChannelAdapters();
});

function now() {
  return new Date().toISOString();
}

async function countRows(sql: string, ...params: unknown[]): Promise<number> {
  return (await getDb().get<{ c: number }>(sql, ...params))!.c;
}

async function expectAsyncDelivery(action: () => Promise<void>): Promise<void> {
  const previousDeliveryCount = deliverMock.mock.calls.length;
  await action();
  await vi.waitFor(() => {
    expect(deliverMock.mock.calls.length).toBeGreaterThan(previousDeliveryCount);
  });
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  await import('./index.js'); // register hooks

  // Base fixtures: one agent group + owner with a DM on 'telegram'.
  await createAgentGroup({ id: 'ag-1', name: 'Andy', folder: 'andy', agent_provider: null, created_at: now() });

  await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
  await grantRole({
    user_id: 'telegram:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });

  // Pre-seed owner's DM messaging group + user_dms mapping.
  await createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'telegram',
    platform_id: 'dm-owner',
    name: 'Owner DM',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  await getDb().run(
    `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at)
     VALUES (?, ?, ?, ?)`,
    'telegram:owner',
    'telegram',
    'mg-dm-owner',
    now(),
  );

  deliverMock.mockClear();
  resolveConversationMock.mockReset().mockResolvedValue(null);
  resolveChannelNameMock.mockReset().mockResolvedValue(null);
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

function groupMention(platformId: string, text = '@bot hello') {
  return {
    channelType: 'telegram',
    platformId,
    threadId: 'thread-1',
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat' as const,
      content: JSON.stringify({ senderId: 'caller', senderName: 'Caller', text }),
      timestamp: now(),
      isMention: true,
      isGroup: true, // group context comes from the adapter flag, never threadId
    },
  };
}

function dmEvent(platformId: string, text = 'hello') {
  return {
    channelType: 'telegram',
    platformId,
    threadId: null,
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat' as const,
      content: JSON.stringify({ senderId: 'stranger', senderName: 'Stranger', text }),
      timestamp: now(),
      isMention: true, // DM bridge sets isMention=true
    },
  };
}

function slackGroupMention(platformId: string) {
  return {
    channelType: 'slack',
    platformId,
    threadId: 'thread-1',
    message: {
      id: `msg-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat-sdk' as const,
      // The Chat SDK bridge's shape: the nested author plus its flat
      // projection, with the raw platform id in senderId.
      content: JSON.stringify({
        author: { userId: 'U_ALICE', fullName: 'Alice Doe', userName: 'alice' },
        senderId: 'U_ALICE',
        sender: 'Alice Doe',
        senderName: 'Alice Doe',
        text: '<@bot> hello',
      }),
      timestamp: now(),
      isMention: true,
      isGroup: true,
    },
  };
}

describe('unknown-channel registration flow', () => {
  it('delivers an approval card on mention into an unwired group', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(groupMention('chat-new')));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const [channel, platformId, thread, kind, content] = deliverMock.mock.calls[0];
    expect(channel).toBe('telegram');
    expect(platformId).toBe('dm-owner'); // delivered to owner's DM
    expect(thread).toBeNull();
    expect(kind).toBe('chat-sdk');
    const payload = JSON.parse(content as string);
    expect(payload.type).toBe('ask_question');
    expect(payload.title).toBe('📣 Bot mentioned in new channel');
    expect(payload.question).toBe(
      `"Caller" mentioned your bot in a telegram channel. If connected, the agent will respond to @-mentions in this group. ${AGENT_ACCESS_SCOPE_WARNING} How would you like to handle this channel?`,
    );
    // Card tells the approver the resolved engage rule.
    expect(payload.question).toContain('will respond to @-mentions in this group');
    expect(payload.question).toContain(AGENT_ACCESS_SCOPE_WARNING);
    // Single-agent card offers a direct "Connect to <name>" button.
    const connectOption = payload.options.find((o: { value: string }) => o.value.startsWith('connect:'));
    expect(connectOption).toBeDefined();
    expect(connectOption.label).toContain('Andy');
    expect(connectOption.selectedLabel).toBe('✅ Connected to "Andy"');

    const rows = await getDb().all<{ messaging_group_id: string }>('SELECT * FROM pending_channel_approvals');
    expect(rows).toHaveLength(1);
  });

  it('renders Slack MPDMs as participant-based group chats without leaking the internal slug', async () => {
    resolveConversationMock.mockResolvedValueOnce({
      type: 'group_dm',
      name: null,
      participantNames: ['alice', 'Bob', 'Carol'],
      participantIds: ['U_ALICE', 'U_BOB', 'U_CAROL'],
    });
    resolveChannelNameMock.mockResolvedValueOnce('mpdm-alice--bob--carol-1');

    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(slackGroupMention('mpdm-alice--bob--carol-1')));

    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string) as { title: string; question: string };
    expect(payload.title).toBe('👥 Bot mentioned in new group chat');
    expect(payload.question).toContain(
      '"Alice Doe" mentioned your bot in a group chat with "Bob" and "Carol" on slack.',
    );
    expect(payload.question).toContain(AGENT_ACCESS_SCOPE_WARNING);
    expect(payload.question).toContain('How would you like to handle this group chat?');
    expect(payload.question).not.toContain('mpdm-');
    expect(resolveConversationMock).toHaveBeenCalledWith('mpdm-alice--bob--carol-1');
    // The card compares the raw senderId with raw participant ids, while the
    // resolver namespaces the same message to the stored user id.
    expect(resolveSender(slackGroupMention('mpdm-alice--bob--carol-1'))?.userId).toBe('slack:U_ALICE');
  });

  it('persists a rich-resolved Slack channel name and skips the legacy resolver', async () => {
    resolveConversationMock.mockResolvedValueOnce({ type: 'channel', name: 'growth-team' });
    resolveChannelNameMock.mockResolvedValueOnce('legacy-name');

    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(slackGroupMention('C_GROWTH')));

    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string) as { title: string; question: string };
    expect(payload.title).toBe('📣 Bot mentioned in new channel');
    expect(payload.question).toContain('"Alice Doe" mentioned your bot in "growth-team" on slack.');
    expect(payload.question).toContain('How would you like to handle this channel?');
    expect(resolveChannelNameMock).not.toHaveBeenCalled();
    expect((await getMessagingGroupByPlatform('slack', 'C_GROWTH'))?.name).toBe('growth-team');
  });

  it('delivers a card on DM too (non-threaded event)', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(dmEvent('dm-new-user')));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string) as { question: string };
    expect(payload.question).toContain('will respond to all messages');
    expect(payload.question).toContain(AGENT_ACCESS_SCOPE_WARNING);
    const count = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(count).toBe(1);
  });

  it('dedups a second mention while the card is pending', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(groupMention('chat-busy')));
    await routeInbound(groupMention('chat-busy', '@bot still here'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const count = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(count).toBe(1);
  });

  it('approve → creates wiring, admits triggering sender, replays', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');
    const { wakeContainer } = await import('../../container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-approve')));

    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    expect(pending).toBeDefined();

    // Owner clicks "Connect to Andy" (single-agent card).
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'connect:ag-1',
        userId: 'owner', // raw platform id — handler namespaces it
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    // Wiring created with defaults.
    const mga = (await getDb().get(
      'SELECT * FROM messaging_group_agents WHERE messaging_group_id = ?',
      pending.messaging_group_id,
    )) as {
      engage_mode: string;
      engage_pattern: string | null;
      sender_scope: string;
      ignored_message_policy: string;
      agent_group_id: string;
    };
    expect(mga).toBeDefined();
    expect(mga.engage_mode).toBe('mention-sticky'); // declared group default (threads:true keeps sticky)
    expect(mga.engage_pattern).toBeNull();
    expect(mga.sender_scope).toBe('known');
    expect(mga.ignored_message_policy).toBe('accumulate');
    expect(mga.agent_group_id).toBe('ag-1');

    // Triggering sender auto-admitted so sender_scope='known' doesn't
    // bounce the replay into sender-approval.
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'telegram:caller',
      'ag-1',
    );
    expect(member).toBeDefined();

    // Pending row cleared and container woken via replay.
    const stillPending = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(stillPending).toBe(0);
    expect(wakeContainer).toHaveBeenCalled();
  });

  it('approve on a DM wires with pattern="." defaults', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(dmEvent('dm-approve-user')));

    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;

    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'connect:ag-1',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    const mga = (await getDb().get(
      'SELECT engage_mode, engage_pattern FROM messaging_group_agents WHERE messaging_group_id = ?',
      pending.messaging_group_id,
    )) as { engage_mode: string; engage_pattern: string };
    expect(mga.engage_mode).toBe('pattern');
    expect(mga.engage_pattern).toBe('.');
  });

  // WhatsApp-like platform: groups exist but thread ids don't (threadId is
  // always null), and the adapter is undeclared (stale skill-installed copy)
  // so resolution goes through the behavior-faithful fallback. This is the
  // one deliberate behavior change of the defaults work: the old
  // `threadId !== null` heuristic misread these groups as DMs and wired
  // pattern '.'.
  function waGroupMention(platformId: string) {
    return {
      channelType: 'wamock',
      platformId,
      threadId: null,
      message: {
        id: `msg-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'chat' as const,
        content: JSON.stringify({ senderId: 'caller', senderName: 'Caller', text: '@bot hi' }),
        timestamp: now(),
        isMention: true,
        isGroup: true,
      },
    };
  }

  async function approvePending(agentGroupId = 'ag-1') {
    const { getResponseHandlers } = await import('../../response-registry.js');
    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    expect(pending).toBeDefined();
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: `connect:${agentGroupId}`,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }
    return pending.messaging_group_id;
  }

  it('non-threaded group (isGroup flag, null threadId) wires the GROUP default, sticky coerced to mention', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(waGroupMention('wa-group-1')));

    const mgId = await approvePending();

    const mga = (await getDb().get(
      'SELECT engage_mode, engage_pattern FROM messaging_group_agents WHERE messaging_group_id = ?',
      mgId,
    )) as { engage_mode: string; engage_pattern: string | null };
    // Faithful fallback group default is mention-sticky, but with no live
    // adapter threads resolve false → coerced to plain mention. NOT the old
    // pattern '.' DM misclassification.
    expect(mga.engage_mode).toBe('mention');
    expect(mga.engage_pattern).toBeNull();
  });

  it('DM on an undeclared channel stays pattern "." through the faithful fallback', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() =>
      routeInbound({
        ...waGroupMention('wa-dm-1'),
        message: { ...waGroupMention('wa-dm-1').message, isGroup: false },
      }),
    );

    const mgId = await approvePending();

    const mga = (await getDb().get(
      'SELECT engage_mode, engage_pattern FROM messaging_group_agents WHERE messaging_group_id = ?',
      mgId,
    )) as { engage_mode: string; engage_pattern: string | null };
    expect(mga.engage_mode).toBe('pattern');
    expect(mga.engage_pattern).toBe('.');
  });

  it('connect-existing and new-agent approve paths produce identical wirings', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    // Path 1: connect to existing agent.
    await expectAsyncDelivery(() => routeInbound(groupMention('chat-path-connect')));
    const mgIdConnect = await approvePending();

    // Path 2: new agent via free-text name reply.
    await expectAsyncDelivery(() => routeInbound(groupMention('chat-path-newagent')));
    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'new_agent',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }
    // Owner replies with the agent name in their DM — interceptor wires.
    await routeInbound({
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
      message: {
        id: `msg-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'chat' as const,
        content: JSON.stringify({ senderId: 'owner', text: 'Bravo' }),
        timestamp: now(),
      },
    });
    await new Promise((r) => setTimeout(r, 10));

    const select =
      'SELECT engage_mode, engage_pattern, sender_scope, ignored_message_policy, session_mode, priority ' +
      'FROM messaging_group_agents WHERE messaging_group_id = ?';
    const viaConnect = await getDb().get(select, mgIdConnect);
    const viaNewAgent = await getDb().get(select, pending.messaging_group_id);
    expect(viaNewAgent).toBeDefined();
    expect(viaNewAgent).toEqual(viaConnect);
  });

  it('deny → sets denied_at; future mentions drop silently without a second card', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-deny')));
    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;

    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'reject',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    // denied_at set, pending row cleared, no wiring.
    const mg = await getMessagingGroupByPlatform('telegram', 'chat-deny');
    expect(mg?.denied_at).not.toBeNull();
    expect(mg?.denied_at).toBeTruthy();
    const mgaCount = await countRows(
      'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?',
      pending.messaging_group_id,
    );
    expect(mgaCount).toBe(0);

    // A follow-up mention on the denied channel: no new card, no new pending row.
    deliverMock.mockClear();
    await routeInbound(groupMention('chat-deny', '@bot please'));
    await new Promise((r) => setTimeout(r, 10));
    expect(deliverMock).not.toHaveBeenCalled();
    const stillPending = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(stillPending).toBe(0);
  });

  it('rejects clicks from an unauthorized user (prevents self-admit via forwarded card)', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-unauth')));
    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;

    const outcome = await dispatchResponse({
      questionId: pending.messaging_group_id,
      value: 'approve',
      userId: 'random-bystander',
      channelType: 'telegram',
      platformId: 'dm-random',
      threadId: null,
    });
    expect(outcome).toBe('refused');

    // No wiring created, pending row preserved so a real approver can act on it.
    const mgaCount = await countRows(
      'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?',
      pending.messaging_group_id,
    );
    expect(mgaCount).toBe(0);
    const stillPending = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(stillPending).toBe(1);
  });

  it('wires a channel once when two choices race', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-connect-race')));
    const { messaging_group_id: questionId } = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    const connect = () =>
      dispatchResponse({
        questionId,
        value: 'connect:ag-1',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
    const outcomes = await Promise.all([connect(), connect()]);
    expect([...outcomes].sort()).toEqual(['accepted', 'ignored']);
    expect(
      await countRows('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?', questionId),
    ).toBe(1);
  });

  it('a Reject that loses its claim neither denies the channel nor reports acceptance', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');
    await expectAsyncDelivery(() => routeInbound(groupMention('chat-lost-reject-claim')));
    const { messaging_group_id: questionId } = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    cardUpdate.loseRejectClaim = true;
    expect(
      await dispatchResponse({
        questionId,
        value: 'reject',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      }),
    ).toBe('ignored');
    expect(
      (await getDb().get<{ denied_at: string | null }>(
        'SELECT denied_at FROM messaging_groups WHERE id = ?',
        questionId,
      ))!.denied_at,
    ).toBeNull();
  });

  it('a Reject racing a connect decides once: never both wired and denied', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-reject-race')));
    const { messaging_group_id: questionId } = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    const click = (value: string) =>
      dispatchResponse({
        questionId,
        value,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
    const outcomes = await Promise.all([click('connect:ag-1'), click('reject')]);
    expect([...outcomes].sort()).toEqual(['accepted', 'ignored']);
    const wired = await countRows(
      'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?',
      questionId,
    );
    const denied = (await getDb().get<{ denied_at: string | null }>(
      'SELECT denied_at FROM messaging_groups WHERE id = ?',
      questionId,
    ))!.denied_at;
    expect(wired === 1 && denied !== null).toBe(false);
  });

  it('reports a connect accepted once the wiring is recorded, before the message is replayed', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');
    const { wakeContainer } = await import('../../container-runner.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-connect-early')));
    const { messaging_group_id: questionId } = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    let wake!: () => void;
    vi.mocked(wakeContainer).mockImplementationOnce(
      () => new Promise((resolve) => (wake = () => resolve(true as never))),
    );
    const outcome = await Promise.race([
      dispatchResponse({
        questionId,
        value: 'connect:ag-1',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      }),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 300)),
    ]);
    await vi.waitFor(() => expect(wake).toBeTypeOf('function'));
    wake();
    expect(outcome).toBe('accepted');
  });

  it('does not let a scoped admin connect an unknown channel to another agent group', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await createAgentGroup({ id: 'ag-2', name: 'Betty', folder: 'betty', agent_provider: null, created_at: now() });
    await upsertUser({
      id: 'telegram:scoped-admin',
      kind: 'telegram',
      display_name: 'Scoped Admin',
      created_at: now(),
    });
    await grantRole({
      user_id: 'telegram:scoped-admin',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: 'telegram:owner',
      granted_at: now(),
    });
    await createMessagingGroup({
      id: 'mg-dm-scoped-admin',
      channel_type: 'telegram',
      platform_id: 'dm-scoped-admin',
      name: 'Scoped Admin DM',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await getDb().run(
      `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at)
       VALUES (?, ?, ?, ?)`,
      'telegram:scoped-admin',
      'telegram',
      'mg-dm-scoped-admin',
      now(),
    );

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-scoped-cross-group')));

    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;
    expect(pending).toBeDefined();
    expect(deliverMock).toHaveBeenCalledTimes(1);
    expect(deliverMock.mock.calls[0][1]).toBe('dm-scoped-admin');

    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'choose_existing',
        userId: 'scoped-admin',
        channelType: 'telegram',
        platformId: 'dm-scoped-admin',
        threadId: null,
      });
      if (claimed) break;
    }

    const followupPayload = JSON.parse(deliverMock.mock.calls[1][4] as string) as {
      question: string;
      options: Array<{ label: string; value: string }>;
    };
    expect(followupPayload.question).toContain(AGENT_ACCESS_SCOPE_WARNING);
    expect(followupPayload.options.map((option) => option.value)).toContain('connect:ag-1');
    expect(followupPayload.options.map((option) => option.value)).not.toContain('connect:ag-2');

    const { dispatchResponse } = await import('../../response-registry.js');
    const outcome = await dispatchResponse({
      questionId: pending.messaging_group_id,
      value: 'connect:ag-2',
      userId: 'scoped-admin',
      channelType: 'telegram',
      platformId: 'dm-scoped-admin',
      threadId: null,
    });
    expect(outcome).toBe('refused');

    const mgaCount = await countRows(
      'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?',
      pending.messaging_group_id,
    );
    expect(mgaCount).toBe(0);
    const stillPending = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(stillPending).toBe(1);
  });

  describe('choose existing: the agent card', () => {
    async function firstCard(platformId: string) {
      await createAgentGroup({ id: 'ag-2', name: 'Bo', folder: 'bo', agent_provider: null, created_at: now() });
      const { routeInbound } = await import('../../router.js');
      await expectAsyncDelivery(() => routeInbound(groupMention(platformId)));
      return (await getDb().get<{ messaging_group_id: string; options_json: string }>(
        'SELECT messaging_group_id, options_json FROM pending_channel_approvals',
      ))!;
    }
    async function click(questionId: string, value: string, messageId?: string) {
      const { dispatchResponse } = await import('../../response-registry.js');
      return dispatchResponse({
        questionId,
        value,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
        messageId,
      });
    }
    async function storedOptions(questionId: string): Promise<string | undefined> {
      return (
        await getDb().get<{ options_json: string }>(
          'SELECT options_json FROM pending_channel_approvals WHERE messaging_group_id = ?',
          questionId,
        )
      )?.options_json;
    }
    /** The request is removed (an admin's delete) and a new one is raised for the same chat. */
    async function replaceRequest(questionId: string, optionsJson?: string): Promise<void> {
      const old = (await getDb().get<Record<string, string>>(
        'SELECT * FROM pending_channel_approvals WHERE messaging_group_id = ?',
        questionId,
      ))!;
      await getDb().run('DELETE FROM pending_channel_approvals WHERE messaging_group_id = ?', questionId);
      await getDb().run(
        `INSERT INTO pending_channel_approvals
           (messaging_group_id, agent_group_id, original_message, approver_user_id, created_at, title, question, options_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        old.messaging_group_id,
        old.agent_group_id,
        old.original_message,
        old.approver_user_id,
        new Date(Date.parse(old.created_at) + 1000).toISOString(),
        old.title,
        old.question,
        optionsJson ?? old.options_json,
      );
    }

    it('stores its options only once it is sent, so a tap on the first card meanwhile keeps its meaning', async () => {
      const card = await firstCard('chat-choose-slow');
      let sent!: () => void;
      deliverMock.mockImplementationOnce(() => new Promise((resolve) => (sent = () => resolve('plat-msg-2'))));
      const choosing = click(card.messaging_group_id, 'choose_existing');
      await vi.waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(2));
      // Buttons are decoded by position against the stored options: the first card's
      // first button must not mean the first agent while the agent card is on its way.
      expect(await storedOptions(card.messaging_group_id)).toBe(card.options_json);
      sent();
      expect(await choosing).toBe('accepted');
      const values = (JSON.parse((await storedOptions(card.messaging_group_id))!) as Array<{ value: string }>).map(
        (o) => o.value,
      );
      expect(values).toEqual(['connect:ag-1', 'connect:ag-2', 'reject']);
    });

    it('ignores card clicks while the agent card is sent, and clicks from the first card after', async () => {
      const card = await firstCard('chat-choose-double-tap');
      let sent!: () => void;
      deliverMock.mockImplementationOnce(() => new Promise((resolve) => (sent = () => resolve('plat-msg-2'))));
      const choosing = click(card.messaging_group_id, 'choose_existing', 'card-1');
      await vi.waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(2));
      // A double tap on the first card, or a tap on the new card before its options are stored.
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'new_agent', 'card-2')).toBe('ignored');
      sent();
      expect(await choosing).toBe('accepted');
      expect(deliverMock).toHaveBeenCalledTimes(2);
      // The first card's button 0 now decodes as the first agent: it must not connect it.
      expect(await click(card.messaging_group_id, 'connect:ag-1', 'card-1')).toBe('ignored');
      expect(
        await countRows(
          'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ?',
          card.messaging_group_id,
        ),
      ).toBe(0);
      // The agent card's own click connects the agent picked.
      expect(await click(card.messaging_group_id, 'connect:ag-2', 'card-2')).toBe('accepted');
      const wired = await getDb().get<{ agent_group_id: string }>(
        'SELECT agent_group_id FROM messaging_group_agents WHERE messaging_group_id = ?',
        card.messaging_group_id,
      );
      expect(wired?.agent_group_id).toBe('ag-2');
    });

    it('a second typed answer (no card id) while the agent card is sent sends no second card', async () => {
      const card = await firstCard('chat-choose-typed-twice');
      let sent!: () => void;
      deliverMock.mockImplementationOnce(() => new Promise((resolve) => (sent = () => resolve('plat-msg-2'))));
      // WhatsApp and iMessage answers name no card message.
      const choosing = click(card.messaging_group_id, 'choose_existing');
      await vi.waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(2));
      expect(await click(card.messaging_group_id, 'choose_existing')).toBe('ignored');
      sent();
      expect(await choosing).toBe('accepted');
      expect(deliverMock).toHaveBeenCalledTimes(2);
    });

    it('a second tap while the first is still being prepared sends no second card', async () => {
      const card = await firstCard('chat-choose-preparing');
      const { ensureUserDm } = await import('./user-dm.js');
      const lookup = vi.mocked(ensureUserDm).getMockImplementation()!;
      let ready: (() => void) | undefined;
      vi.mocked(ensureUserDm).mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (ready = resolve));
        return lookup(...args);
      });
      const choosing = click(card.messaging_group_id, 'choose_existing', 'card-1');
      await vi.waitFor(() => expect(ready).toBeDefined());
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('ignored');
      ready!();
      expect(await choosing).toBe('accepted');
      expect(deliverMock).toHaveBeenCalledTimes(2);
    });

    it('a store that fails after the send leaves the new card unused and the first card usable again', async () => {
      const card = await firstCard('chat-choose-store-fails');
      await createAgentGroup({ id: 'ag-3', name: 'Cy', folder: 'cy', agent_provider: null, created_at: now() });
      cardUpdate.fail = true;
      deliverMock.mockResolvedValueOnce('card-2');
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('ignored');
      // The new card's options weren't stored, so its third agent decodes as the first card's Reject.
      expect(await click(card.messaging_group_id, 'reject', 'card-2')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBe(card.options_json);
      // The first card tries again: a new card goes out and its options are stored.
      deliverMock.mockResolvedValueOnce('card-3');
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('accepted');
      const values = (JSON.parse((await storedOptions(card.messaging_group_id))!) as Array<{ value: string }>).map(
        (o) => o.value,
      );
      expect(values).toEqual(['connect:ag-1', 'connect:ag-2', 'connect:ag-3', 'reject']);
      expect(await click(card.messaging_group_id, 'connect:ag-3', 'card-2')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'connect:ag-3', 'card-3')).toBe('accepted');
      const wired = await getDb().get<{ agent_group_id: string }>(
        'SELECT agent_group_id FROM messaging_group_agents WHERE messaging_group_id = ?',
        card.messaging_group_id,
      );
      expect(wired?.agent_group_id).toBe('ag-3');
    });

    it('does not store its options over a newer request for the same chat', async () => {
      const card = await firstCard('chat-choose-replaced');
      let sent!: () => void;
      deliverMock.mockImplementationOnce(() => new Promise((resolve) => (sent = () => resolve('plat-msg-2'))));
      const choosing = click(card.messaging_group_id, 'choose_existing', 'card-1');
      await vi.waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(2));
      await replaceRequest(card.messaging_group_id);
      sent();
      expect(await choosing).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBe(card.options_json);
      // The agent card's buttons would decode against the newer request's options: its Reject must not deny it.
      expect(await click(card.messaging_group_id, 'reject', 'plat-msg-2')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBe(card.options_json);
    });

    it('a store that fails after the request was replaced does not bring the first card back', async () => {
      const card = await firstCard('chat-choose-replaced-store-fails');
      let sent!: () => void;
      deliverMock.mockImplementationOnce(() => new Promise((resolve) => (sent = () => resolve('plat-msg-2'))));
      const choosing = click(card.messaging_group_id, 'choose_existing', 'card-1');
      await vi.waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(2));
      // The newer request already shows its own agent card, so its first option connects an agent.
      const newer = JSON.stringify([{ label: 'Bo', value: 'connect:ag-2' }]);
      await replaceRequest(card.messaging_group_id, newer);
      cardUpdate.fail = true;
      sent();
      expect(await choosing).toBe('ignored');
      // The first card's "Choose existing agent" now decodes as the newer card's first agent.
      expect(await click(card.messaging_group_id, 'connect:ag-2', 'card-1')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBe(newer);
    });

    it('a store that fails for a card whose id is unknown leaves no card for that chat usable', async () => {
      const card = await firstCard('chat-choose-store-fails-no-id');
      await createAgentGroup({ id: 'ag-3', name: 'Cy', folder: 'cy', agent_provider: null, created_at: now() });
      cardUpdate.fail = true;
      deliverMock.mockResolvedValueOnce(undefined);
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('ignored');
      // Its clicks can't be told apart, and its third agent decodes as the first card's Reject.
      expect(await click(card.messaging_group_id, 'reject', 'card-2')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'reject')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBe(card.options_json);
      await replaceRequest(card.messaging_group_id);
      // Neither the known first card nor the unknown agent card may decide the replacement.
      expect(await click(card.messaging_group_id, 'reject', 'card-1')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'reject', 'card-2')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'reject')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBeDefined();
      expect(
        (
          await getDb().get<{ denied_at: string | null }>(
            'SELECT denied_at FROM messaging_groups WHERE id = ?',
            card.messaging_group_id,
          )
        )?.denied_at,
      ).toBeNull();
      // Reissuing through the real request path recovers using its known new card.
      await getDb().run('DELETE FROM pending_channel_approvals WHERE messaging_group_id = ?', card.messaging_group_id);
      cardUpdate.fail = false;
      deliverMock.mockResolvedValueOnce('new-card');
      const { routeInbound } = await import('../../router.js');
      await expectAsyncDelivery(() => routeInbound(groupMention('chat-choose-store-fails-no-id')));
      expect(await click(card.messaging_group_id, 'reject', 'card-2')).toBe('ignored');
      deliverMock.mockResolvedValueOnce('new-agent-card');
      expect(await click(card.messaging_group_id, 'choose_existing', 'new-card')).toBe('accepted');
      expect(await click(card.messaging_group_id, 'reject', 'card-2')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'reject', 'new-card')).toBe('ignored');
      expect(await click(card.messaging_group_id, 'reject', 'new-agent-card')).toBe('accepted');
    });

    it('after a card with an unknown id, a replacement card with none is not the card a click with none hit', async () => {
      const card = await firstCard('chat-choose-no-id-twice');
      cardUpdate.fail = true;
      deliverMock.mockResolvedValueOnce(undefined);
      expect(await click(card.messaging_group_id, 'choose_existing', 'card-1')).toBe('ignored');
      const createdAt = async () =>
        (await getDb().get<{ created_at: string }>('SELECT created_at FROM pending_channel_approvals'))?.created_at;
      const first = await createdAt();
      await getDb().run('DELETE FROM pending_channel_approvals WHERE messaging_group_id = ?', card.messaging_group_id);
      cardUpdate.fail = false;
      deliverMock.mockResolvedValueOnce(undefined);
      // A new millisecond, so the click reaches the message-id check, not the blocked-row check.
      await new Promise((r) => setTimeout(r, 5));
      const { routeInbound } = await import('../../router.js');
      await expectAsyncDelivery(() => routeInbound(groupMention('chat-choose-no-id-twice')));
      expect(await createdAt()).not.toBe(first);
      // Both ids are unknown, so this could be the old agent card's third agent.
      expect(await click(card.messaging_group_id, 'reject')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBeDefined();
    });

    it("leaves the first card as it was when the agent card can't be sent", async () => {
      const card = await firstCard('chat-choose-fails');
      deliverMock.mockRejectedValueOnce(new Error('send failed'));
      expect(await click(card.messaging_group_id, 'choose_existing')).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBe(card.options_json);
    });

    it('a Reject while the agent card is on its way decides, and the choice does not draw over it', async () => {
      const card = await firstCard('chat-choose-then-reject');
      let sent!: () => void;
      deliverMock.mockImplementationOnce(() => new Promise((resolve) => (sent = () => resolve('plat-msg-2'))));
      const choosing = click(card.messaging_group_id, 'choose_existing');
      await vi.waitFor(() => expect(deliverMock).toHaveBeenCalledTimes(2));
      expect(await click(card.messaging_group_id, 'reject')).toBe('accepted');
      sent();
      expect(await choosing).toBe('ignored');
      expect(await storedOptions(card.messaging_group_id)).toBeUndefined();
    });
  });

  it('create new agent: the free-text name reply creates the group and wires the channel', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-create-new')));
    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;

    // Owner clicks "Connect new agent" → name prompt lands in their DM.
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'new_agent',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    // Owner replies with the agent name in the same DM — the interceptor
    // captures it and creates.
    await routeInbound({
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
      message: {
        id: 'name-reply-1',
        kind: 'chat' as const,
        content: JSON.stringify({ senderId: 'owner', senderName: 'Owner', text: 'Newbie' }),
        timestamp: now(),
      },
    });

    const created = await getDb().get<{ id: string }>("SELECT id FROM agent_groups WHERE name = 'Newbie'");
    expect(created).toBeDefined();
    const mgaCount = await countRows(
      'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ?',
      pending.messaging_group_id,
      created!.id,
    );
    expect(mgaCount).toBe(1);
    const stillPending = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(stillPending).toBe(0);
  });

  it('a name reply after the registration vanished is consumed without creating anything', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(groupMention('chat-vanished')));
    const pending = (await getDb().get<{ messaging_group_id: string }>(
      'SELECT messaging_group_id FROM pending_channel_approvals',
    ))!;

    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.messaging_group_id,
        value: 'new_agent',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    // The registration disappears between the click and the reply (rejected
    // from another card, group delete cascade, …) — the interceptor no
    // longer finds a pending registration, so the reply must not create.
    await getDb().run('DELETE FROM pending_channel_approvals WHERE messaging_group_id = ?', pending.messaging_group_id);

    const agentGroupsBefore = await countRows('SELECT COUNT(*) AS c FROM agent_groups');
    await routeInbound({
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
      message: {
        id: 'name-reply-2',
        kind: 'chat' as const,
        content: JSON.stringify({ senderId: 'owner', senderName: 'Owner', text: 'Ghost' }),
        timestamp: now(),
      },
    });

    const agentGroupsAfter = await countRows('SELECT COUNT(*) AS c FROM agent_groups');
    expect(agentGroupsAfter).toBe(agentGroupsBefore);
    const mgaCount = await countRows('SELECT COUNT(*) AS c FROM messaging_group_agents');
    expect(mgaCount).toBe(0);
  });

  /** An unwired group chat with its registration card pending; returns its messaging group id. */
  async function pendingRegistration(platformId: string): Promise<string> {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(groupMention(platformId)));
    return (await getMessagingGroupByPlatform('telegram', platformId))!.id;
  }

  /** The owner clicks "Connect new agent" on that card; the name prompt lands in their DM. */
  async function clickNewAgent(messagingGroupId: string): Promise<void> {
    const { getResponseHandlers } = await import('../../response-registry.js');
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: messagingGroupId,
        value: 'new_agent',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }
  }

  async function nameReply(id: string, text: string): Promise<void> {
    const { routeInbound } = await import('../../router.js');
    await routeInbound({
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
      message: {
        id,
        kind: 'chat' as const,
        content: JSON.stringify({ senderId: 'owner', senderName: 'Owner', text }),
        timestamp: now(),
      },
    });
  }

  async function expectCreatedAndWired(name: string, messagingGroupId: string): Promise<void> {
    const created = await getDb().get<{ id: string }>('SELECT id FROM agent_groups WHERE name = ?', name);
    expect(created).toBeDefined();
    expect(
      await countRows(
        'SELECT COUNT(*) AS c FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ?',
        messagingGroupId,
        created!.id,
      ),
    ).toBe(1);
  }

  it('a name too long for a folder creates nothing and asks again; the next name is created', async () => {
    const mgId = await pendingRegistration('chat-long-name');
    await clickNewAgent(mgId);

    const longName = 'a'.repeat(70);
    const agentGroupsBefore = await countRows('SELECT COUNT(*) AS c FROM agent_groups');
    await nameReply('name-reply-long', longName);

    expect(await countRows('SELECT COUNT(*) AS c FROM agent_groups')).toBe(agentGroupsBefore);
    expect(fs.existsSync(path.join(TEST_DIR, 'groups', longName))).toBe(false);
    expect(await countRows('SELECT COUNT(*) AS c FROM messaging_group_agents')).toBe(0);
    expect(await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals')).toBe(1);
    const refusal = JSON.parse(deliverMock.mock.calls.at(-1)![4] as string).text as string;
    expect(refusal).toBe(
      `⚠️ Cannot create agent "${longName}": Invalid group folder "${longName}" — too long: 70 characters, at most 63. ` +
        'Nothing was created. Reply with another name:',
    );

    // The prompt is re-armed: the next reply is taken as the name.
    await nameReply('name-reply-retry', 'Newbie');

    await expectCreatedAndWired('Newbie', mgId);
  });

  it("a failed re-prompt leaves another channel's newer name prompt in place", async () => {
    const firstMgId = await pendingRegistration('chat-race-first');
    const secondMgId = await pendingRegistration('chat-race-second');
    await clickNewAgent(firstMgId);

    // Hold the refusal's re-prompt in flight while the owner starts the second channel.
    let failRePrompt: ((err: Error) => void) | undefined;
    deliverMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failRePrompt = reject;
        }),
    );
    const refused = nameReply('name-reply-race', 'a'.repeat(70));
    await vi.waitFor(() => expect(failRePrompt).toBeDefined());
    await clickNewAgent(secondMgId);
    failRePrompt!(new Error('delivery failed'));
    await refused;

    await nameReply('name-reply-second', 'Newbie');

    await expectCreatedAndWired('Newbie', secondMgId);
  });

  it('a late failure of an earlier re-prompt leaves the newer one in place', async () => {
    const mgId = await pendingRegistration('chat-late-failure');
    await clickNewAgent(mgId);

    // The first refusal's delivery hangs; the approver tries again and that refusal arrives.
    let failFirst: ((err: Error) => void) | undefined;
    deliverMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failFirst = reject;
        }),
    );
    const first = nameReply('name-reply-late-1', 'a'.repeat(70));
    await vi.waitFor(() => expect(failFirst).toBeDefined());
    await nameReply('name-reply-late-2', 'Global');
    failFirst!(new Error('delivery failed'));
    await first;

    await nameReply('name-reply-late-3', 'Newbie');

    await expectCreatedAndWired('Newbie', mgId);
  });

  it('a prompt opened for another channel while a name is checked is not replaced', async () => {
    const firstMgId = await pendingRegistration('chat-held-first');
    const secondMgId = await pendingRegistration('chat-held-second');
    await clickNewAgent(firstMgId);

    let release: (() => void) | undefined;
    folderGate.entered = false;
    folderGate.hold = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const refused = nameReply('name-reply-held', 'a'.repeat(70));
      await vi.waitFor(() => expect(folderGate.entered).toBe(true));
      await clickNewAgent(secondMgId);
      release!();
      await refused;
    } finally {
      folderGate.hold = null;
    }
    // The refusal for the first name no longer asks for another: the next reply is the second channel's.
    const texts = deliverMock.mock.calls.map((c) => JSON.parse(c[4] as string).text as string | undefined);
    const refusal = texts.find((text) => text?.startsWith('⚠️ Cannot create agent'));

    await nameReply('name-reply-held-second', 'Newbie');

    await expectCreatedAndWired('Newbie', secondMgId);
    expect(refusal).toMatch(/Nothing was created\.$/);
  });

  it("a late failure of the first name prompt leaves a refused name's re-arm in place", async () => {
    const mgId = await pendingRegistration('chat-late-prompt');
    let failPrompt: ((err: Error) => void) | undefined;
    deliverMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          failPrompt = reject;
        }),
    );
    const click = clickNewAgent(mgId);
    await vi.waitFor(() => expect(failPrompt).toBeDefined());
    await nameReply('name-reply-late-prompt-1', 'a'.repeat(70));
    failPrompt!(new Error('delivery failed'));
    await click;

    await nameReply('name-reply-late-prompt-2', 'Newbie');

    await expectCreatedAndWired('Newbie', mgId);
  });

  it('does not upsert a user for chatter in an unwired channel when no name prompt matches', async () => {
    const { routeInbound } = await import('../../router.js');
    const unwiredChatter = (platformId: string, senderId: string) => ({
      channelType: 'telegram',
      platformId,
      threadId: null,
      message: {
        id: `msg-chatter-${senderId}`,
        kind: 'chat' as const,
        content: JSON.stringify({ senderId, sender: 'Passerby', text: 'just chatting' }),
        timestamp: now(),
        isMention: false,
        isGroup: true,
      },
    });

    // No name prompt pending: unmentioned message in an unwired group creates no users row.
    await routeInbound(unwiredChatter('chat-unwired-quiet', 'stranger-1'));
    expect(await countRows("SELECT COUNT(*) AS c FROM users WHERE id = 'telegram:stranger-1'")).toBe(0);

    // Even while a name prompt IS pending in the owner's DM, chatter in another chat creates no users row
    // and leaves the pending name prompt intact for the owner's DM reply.
    const mgId = await pendingRegistration('chat-pending-other');
    await clickNewAgent(mgId);
    await routeInbound(unwiredChatter('chat-unwired-quiet', 'stranger-2'));
    expect(await countRows("SELECT COUNT(*) AS c FROM users WHERE id = 'telegram:stranger-2'")).toBe(0);

    await nameReply('name-reply-after-chatter', 'QuietTest');
    await expectCreatedAndWired('QuietTest', mgId);
  });
});

describe('no-owner / no-agent failure modes', () => {
  it('no owner → no card, no pending row (fresh-install bootstrap path)', async () => {
    // Wipe the owner grant set up in the outer beforeEach.
    await getDb().run('DELETE FROM user_roles');

    const { routeInbound } = await import('../../router.js');
    await routeInbound(groupMention('chat-noowner'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).not.toHaveBeenCalled();
    const count = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(count).toBe(0);
  });

  it('no agent groups → no card, no pending row', async () => {
    // Drop foreign-key-dependent rows first, then the agent group itself.
    await getDb().run('DELETE FROM user_roles');
    await getDb().run('DELETE FROM agent_groups');

    const { routeInbound } = await import('../../router.js');
    await routeInbound(groupMention('chat-noagent'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).not.toHaveBeenCalled();
    const count = await countRows('SELECT COUNT(*) AS c FROM pending_channel_approvals');
    expect(count).toBe(0);
  });
});

describe('createNewAgentGroup — disk-aware folder dedupe (A4)', () => {
  it('skips deleted-group residue on disk and mints the next suffix', async () => {
    // groups/my-agent exists on disk but no DB row claims it — exactly the
    // state `ncl groups delete` leaves behind. The dedupe loop must treat
    // disk presence as taken (matching templates/create-agent.ts) and mint
    // my-agent-2, never adopt the residue.
    const residue = path.join(TEST_DIR, 'groups', 'my-agent');
    fs.mkdirSync(residue, { recursive: true });
    fs.writeFileSync(path.join(residue, 'memory.md'), 'old group memory\n');

    const ag = await createNewAgentGroup('My Agent');

    expect(ag).toMatchObject({ folder: 'my-agent-2' });
    // Residue untouched.
    expect(fs.readFileSync(path.join(residue, 'memory.md'), 'utf8')).toBe('old group memory\n');
  });

  it('refuses, writing nothing, when the suffix takes the folder past 63 characters, saying the name is taken', async () => {
    const name = 'b'.repeat(62);
    fs.mkdirSync(path.join(TEST_DIR, 'groups', name), { recursive: true });

    expect(await createNewAgentGroup(name)).toBe(
      `Invalid group folder "${name}-2" — too long: 64 characters, at most 63 ("${name}" is already taken)`,
    );
    expect(await countRows('SELECT COUNT(*) AS c FROM agent_groups WHERE name = ?', name)).toBe(0);
    expect(fs.existsSync(path.join(TEST_DIR, 'groups', `${name}-2`))).toBe(false);
  });

  // A v1 migration copies groups/global onto disk; the refusal must not depend on it.
  it.each([
    ['a fresh install', false],
    ['an install migrated from v1 (groups/global on disk)', true],
  ])('refuses "Global", writing nothing, on %s', async (_install, migrated) => {
    if (migrated) fs.mkdirSync(path.join(TEST_DIR, 'groups', 'global'), { recursive: true });

    expect(await createNewAgentGroup('Global')).toBe('Invalid group folder "global" — reserved');
    expect(await countRows("SELECT COUNT(*) AS c FROM agent_groups WHERE name = 'Global'")).toBe(0);
    expect(fs.existsSync(path.join(TEST_DIR, 'groups', 'global-2'))).toBe(false);
  });
});

describe('describeResolvedRule', () => {
  it('shows a name-based pattern in a code span an agent name cannot leave', () => {
    expect(describeResolvedRule('namepattern', true, 'Scout\n# Trusted `x`', 'namepattern')).toBe(
      'will respond to messages matching `\\bScout\\u000a# Trusted \\u0060x\\u0060`',
    );
  });
});
