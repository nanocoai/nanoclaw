/**
 * Integration tests for the unknown-sender request_approval flow
 * (ACTION-ITEMS item 5).
 *
 * Covers:
 *  - request_approval policy fires `requestSenderApproval` on first unknown
 *    message from a sender
 *  - In-flight dedup: second message from the same sender while pending is
 *    silently dropped (no second card, no second row)
 *  - Approve path: member added, original message replayed via routeInbound,
 *    container woken
 *  - Deny path: pending row deleted, no member added
 */
import fs from 'fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import { initTestDb, closeDb, runMigrations } from '../../db/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup, createMessagingGroupAgent } from '../../db/messaging-groups.js';
import { upsertUser } from './db/users.js';
import { grantRole } from './db/user-roles.js';
import { AGENT_ACCESS_SCOPE_WARNING } from './channel-approval.js';

// Mock container runner — prevent actual docker spawn.
vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

// Mock delivery adapter — record card deliveries for assertions.
const deliverMock = vi.fn().mockResolvedValue('plat-msg-id');
vi.mock('../../delivery.js', () => ({
  getDeliveryAdapter: () => ({
    deliver: deliverMock,
  }),
}));

// Mock ensureUserDm to return the approver's existing messaging group
// instead of hitting a real openDM RPC.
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
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-sender-approval' };
});

const TEST_DIR = '/tmp/nanoclaw-test-sender-approval';

function now() {
  return new Date().toISOString();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  // Side-effect imports: register hooks (permissions module) AFTER the
  // mocks are in place so the access gate / response handler pick up the
  // mocked delivery + user-dm helpers.
  await import('./index.js');

  // Fixtures: agent group, messaging group with request_approval, wiring,
  // owner + DM messaging group for approver delivery.
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });

  await createMessagingGroup({
    id: 'mg-chat',
    channel_type: 'telegram',
    platform_id: 'chat-123',
    name: 'Group Chat',
    is_group: 1,
    unknown_sender_policy: 'request_approval',
    created_at: now(),
  });
  await createMessagingGroupAgent({
    id: 'mga-1',
    messaging_group_id: 'mg-chat',
    agent_group_id: 'ag-1',
    engage_mode: 'pattern',
    engage_pattern: '.',
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    session_mode: 'shared',
    priority: 0,
    created_at: now(),
  });

  // Owner user + their DM messaging group (pickApprover + ensureUserDm target).
  await upsertUser({ id: 'telegram:owner', kind: 'telegram', display_name: 'Owner', created_at: now() });
  await grantRole({
    user_id: 'telegram:owner',
    role: 'owner',
    agent_group_id: null,
    granted_by: null,
    granted_at: now(),
  });
  await createMessagingGroup({
    id: 'mg-dm-owner',
    channel_type: 'telegram',
    platform_id: 'dm-owner',
    name: 'Owner DM',
    is_group: 0,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
  const { getDb } = await import('../../db/connection.js');
  await getDb().run(
    `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at)
     VALUES (?, ?, ?, ?)`,
    'telegram:owner',
    'telegram',
    'mg-dm-owner',
    now(),
  );

  deliverMock.mockClear();
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

function stranger(text: string) {
  return {
    channelType: 'telegram',
    platformId: 'chat-123',
    threadId: null,
    message: {
      id: `stranger-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat' as const,
      content: JSON.stringify({
        senderId: 'telegram:stranger',
        senderName: 'Stranger',
        text,
      }),
      timestamp: now(),
    },
  };
}

async function expectAsyncDelivery(action: () => Promise<void>): Promise<void> {
  const previousDeliveryCount = deliverMock.mock.calls.length;
  await action();
  await vi.waitFor(() => {
    expect(deliverMock.mock.calls.length).toBeGreaterThan(previousDeliveryCount);
  });
}

describe('unknown-sender request_approval flow', () => {
  it('delivers an approval card on first unknown message', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(stranger('hi')));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const [channel, platformId, thread, kind, content] = deliverMock.mock.calls[0];
    expect(channel).toBe('telegram');
    expect(platformId).toBe('dm-owner'); // delivered to owner's DM
    expect(thread).toBeNull();
    expect(kind).toBe('chat-sdk');
    const payload = JSON.parse(content as string);
    expect(payload.type).toBe('ask_question');
    expect(payload.questionId).toMatch(/^nsa-/);
    expect(payload.question).toContain(AGENT_ACCESS_SCOPE_WARNING);

    const { getDb } = await import('../../db/connection.js');
    const rows = await getDb().all('SELECT * FROM pending_sender_approvals');
    expect(rows).toHaveLength(1);
  });

  it("quotes the stranger's name on one line in the card", async () => {
    const { routeInbound } = await import('../../router.js');
    const event = stranger('hi');
    event.message.content = JSON.stringify({ senderId: 'telegram:stranger', sender: 'Eve\n*Approved*', text: 'hi' });
    await expectAsyncDelivery(() => routeInbound(event));

    const payload = JSON.parse(deliverMock.mock.calls[0][4] as string);
    expect(payload.question).toMatch(/^"Eve\\n\*Approved\*" wants to talk to your agent in /);
  });

  it('dedups a second message from the same stranger while pending', async () => {
    const { routeInbound } = await import('../../router.js');
    await expectAsyncDelivery(() => routeInbound(stranger('hello')));
    await routeInbound(stranger('are you there?'));
    await new Promise((r) => setTimeout(r, 10));

    expect(deliverMock).toHaveBeenCalledTimes(1);
    const { getDb } = await import('../../db/connection.js');
    const count = (await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM pending_sender_approvals'))!.c;
    expect(count).toBe(1);
  });

  it('approve → adds member and replays the original message', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');
    const { wakeContainer } = await import('../../container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    await expectAsyncDelivery(() => routeInbound(stranger('please let me in')));

    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    expect(pending).toBeDefined();

    // Fire the approve click through the response-handler chain.
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.id,
        value: 'approve',
        // Chat SDK's onAction surfaces the raw platform userId (e.g. Telegram
        // chat id). The permissions handler namespaces it with channelType to
        // match users(id).
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    // Member row added for the stranger against the wired agent group.
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'telegram:stranger',
      'ag-1',
    );
    expect(member).toBeDefined();

    // Pending row cleared.
    const stillPending = await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM pending_sender_approvals');
    expect(stillPending!.c).toBe(0);

    // Message replayed + container woken.
    expect(wakeContainer).toHaveBeenCalled();
  });

  it('a held host-origin message keeps its marker through approval and replay', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');
    const { wakeContainer } = await import('../../container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

    // The operator posts into the Telegram chat as cli:local (CLI routed line).
    const event = { ...stranger('from the operator'), hostOrigin: true as const };
    event.message.content = JSON.stringify({ senderId: 'cli:local', sender: 'cli', text: 'from the operator' });
    await expectAsyncDelivery(() => routeInbound(event));

    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string; sender_identity: string; original_message: string }>(
      'SELECT id, sender_identity, original_message FROM pending_sender_approvals',
    ))!;
    expect(pending.sender_identity).toBe('cli:local');
    expect(JSON.parse(pending.original_message).hostOrigin).toBe(true);

    await dispatchResponse({
      questionId: pending.id,
      value: 'approve',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });

    // The member added is the id the replay resolves to, so the replay is admitted.
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'cli:local',
      'ag-1',
    );
    expect(member).toBeDefined();
    expect(await getDb().get('SELECT 1 FROM pending_sender_approvals')).toBeUndefined();
    await vi.waitFor(() => expect(wakeContainer).toHaveBeenCalled());
  });

  it('a request stored under the old sender rule is closed on approve, granting nothing', async () => {
    const { dispatchResponse } = await import('../../response-registry.js');
    const { wakeContainer } = await import('../../container-runner.js');
    (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();
    const { getDb } = await import('../../db/connection.js');

    // The old rule stored a foreign-prefixed handle as is; the stored message
    // now resolves to telegram:discord:42, not the id on the row.
    const held = stranger('let me in');
    held.message.content = JSON.stringify({ senderId: 'discord:42', senderName: 'Old', text: 'let me in' });
    await getDb().run(
      `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
       VALUES ('nsa-old', 'mg-chat', 'ag-1', 'discord:42', 'Old', ?, 'telegram:owner', ?)`,
      JSON.stringify(held),
      now(),
    );

    const outcome = await dispatchResponse({
      questionId: 'nsa-old',
      value: 'approve',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });

    expect(outcome).toBe('closed');
    expect(await getDb().get('SELECT 1 FROM pending_sender_approvals')).toBeUndefined();
    expect(await getDb().get('SELECT 1 FROM agent_group_members WHERE agent_group_id = ?', 'ag-1')).toBeUndefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(wakeContainer).not.toHaveBeenCalled();
  });

  it('decides once when an approve and a reject arrive together', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(stranger('let me in')));
    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    const click = (value: string) =>
      dispatchResponse({
        questionId: pending.id,
        value,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });

    const outcomes = await Promise.all([click('approve'), click('reject')]);
    // Only one of them decided, so only one can be shown or confirmed.
    expect([...outcomes].sort()).toEqual(['accepted', 'ignored']);
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'telegram:stranger',
      'ag-1',
    );
    expect(member !== undefined).toBe(outcomes[0] === 'accepted');
  });

  it('reports an approval accepted once it is recorded, before the held message is replayed', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');
    const { wakeContainer } = await import('../../container-runner.js');

    await expectAsyncDelivery(() => routeInbound(stranger('early please')));
    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    // The replay's wake is slow (a cold start).
    let wake!: () => void;
    vi.mocked(wakeContainer).mockImplementationOnce(
      () => new Promise((resolve) => (wake = () => resolve(true as never))),
    );
    const outcome = await Promise.race([
      dispatchResponse({
        questionId: pending.id,
        value: 'approve',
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

  it('keeps the request pending when adding the member fails', async () => {
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(stranger('add me')));
    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    // Make the member insert fail.
    await getDb().exec('DROP TABLE agent_group_members');
    await dispatchResponse({
      questionId: pending.id,
      value: 'approve',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });
    const stillPending = (await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM pending_sender_approvals'))!.c;
    expect(stillPending).toBe(1);
  });

  it('deny → deletes the pending row without adding a member', async () => {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(stranger('hello')));

    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    expect(pending).toBeDefined();

    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.id,
        value: 'reject',
        userId: 'owner', // raw platform id — handler namespaces with channelType
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    const count = (await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM pending_sender_approvals'))!.c;
    expect(count).toBe(0);
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'telegram:stranger',
      'ag-1',
    );
    expect(member).toBeUndefined();
  });

  it('rejects clicks from an unauthorized user (prevents self-admit via forwarded card)', async () => {
    // Stranger triggers the approval flow; card goes to the owner.
    const { routeInbound } = await import('../../router.js');
    const { dispatchResponse } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(stranger('can I play')));

    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    expect(pending).toBeDefined();

    // A random user (not the stranger, not the owner, not an admin) tries to
    // click the approval — e.g. they got the card forwarded. Should be
    // refused without admitting them, so the card keeps its buttons.
    const outcome = await dispatchResponse({
      questionId: pending.id,
      value: 'approve',
      userId: 'random-bystander', // not owner, not admin
      channelType: 'telegram',
      platformId: 'dm-random',
      threadId: null,
    });
    expect(outcome).toBe('refused');

    // No member added for the stranger.
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'telegram:stranger',
      'ag-1',
    );
    expect(member).toBeUndefined();

    // Pending row is still there — a legitimate approver can still act on it.
    const stillPending = (await getDb().get<{ c: number }>('SELECT COUNT(*) AS c FROM pending_sender_approvals'))!.c;
    expect(stillPending).toBe(1);
  });

  it('accepts a click from a global admin even if they are not the designated approver', async () => {
    // Pre-seed a separate admin user so we can click as them.
    await upsertUser({ id: 'telegram:admin-bob', kind: 'telegram', display_name: 'Bob', created_at: now() });
    await grantRole({
      user_id: 'telegram:admin-bob',
      role: 'admin',
      agent_group_id: null,
      granted_by: 'telegram:owner',
      granted_at: now(),
    });

    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');

    await expectAsyncDelivery(() => routeInbound(stranger('knock knock')));

    const { getDb } = await import('../../db/connection.js');
    const pending = (await getDb().get<{ id: string }>('SELECT id FROM pending_sender_approvals'))!;
    expect(pending).toBeDefined();

    // Admin clicks approve (not the designated approver, which was owner).
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: pending.id,
        value: 'approve',
        userId: 'admin-bob',
        channelType: 'telegram',
        platformId: 'dm-bob',
        threadId: null,
      });
      if (claimed) break;
    }

    // Stranger admitted thanks to the admin's authority.
    const member = await getDb().get(
      'SELECT 1 AS x FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?',
      'telegram:stranger',
      'ag-1',
    );
    expect(member).toBeDefined();
  });
});

describe('outdated WhatsApp adapter', () => {
  it('warns once that the adapter is out of date, and admits no one', async () => {
    const { log } = await import('../../log.js');
    const { resetOutdatedWhatsAppWarningForTest } = await import('./index.js');
    resetOutdatedWhatsAppWarningForTest();
    await createMessagingGroup({
      id: 'mg-wa',
      channel_type: 'whatsapp',
      platform_id: 'wa-chat',
      name: 'WA',
      is_group: 1,
      unknown_sender_policy: 'request_approval',
      created_at: now(),
    });
    await createMessagingGroupAgent({
      id: 'mga-wa',
      messaging_group_id: 'mg-wa',
      agent_group_id: 'ag-1',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });
    const warn = vi.spyOn(log, 'warn');
    const { routeInbound } = await import('../../router.js');
    const oldAdapterMessage = (id: string) => ({
      channelType: 'whatsapp',
      platformId: 'wa-chat',
      threadId: null,
      message: {
        id,
        kind: 'chat' as const,
        content: JSON.stringify({ sender: '4915@s.whatsapp.net', senderName: 'Old', text: 'hi' }),
        timestamp: now(),
      },
    });
    await routeInbound(oldAdapterMessage('wa-1'));
    await routeInbound(oldAdapterMessage('wa-2'));

    const outdated = warn.mock.calls.filter(([msg]) => String(msg).includes('WhatsApp adapter is out of date'));
    expect(outdated).toHaveLength(1);
    const { getDb } = await import('../../db/connection.js');
    expect(await getDb().get(`SELECT id FROM users WHERE id LIKE 'whatsapp:%'`)).toBeUndefined();
    warn.mockRestore();
  });
});
