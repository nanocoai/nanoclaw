/**
 * Approval-card terminal rendering in the Chat SDK bridge.
 *
 * Drives the bridge's real onAction handler through the real Chat SDK
 * dispatch (`chat.processAction`): `bridge.setup()` registers the handler on
 * a real Chat instance, which the test captures from the webhook-server
 * registration (mocked so no HTTP server binds a port). After a button click,
 * the bridge must retain the approval body, remove the actions, and add a
 * muted resolution that identifies the actor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Adapter, AdapterPostableMessage, Chat } from 'chat';

const captured = vi.hoisted(() => ({ chat: null as unknown }));

vi.mock('../webhook-server.js', () => ({
  registerWebhookAdapter: vi.fn((chat: unknown) => {
    captured.chat = chat;
  }),
}));

import { closeDb, getDb, initTestDb, runMigrations } from '../db/index.js';
import { createPendingApproval } from '../db/sessions.js';
import type { ChannelSetup } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerQuestionRenderResolver } from './question-render-registry.js';

interface CapturedEdit {
  threadId: string;
  messageId: string;
  message: AdapterPostableMessage;
}

function makeAdapter(edits: CapturedEdit[]): Adapter {
  return {
    name: 'stub',
    initialize: async () => {},
    channelIdFromThreadId: (threadId: string) => `stub:${threadId}`,
    editMessage: async (threadId: string, messageId: string, message: AdapterPostableMessage) => {
      edits.push({ threadId, messageId, message });
    },
  } as unknown as Adapter;
}

function terminalText(edit: CapturedEdit): Array<{ type: string; content?: string; style?: string }> {
  const message = edit.message as {
    card: { children: Array<{ type: string; content?: string; style?: string }> };
  };
  return message.card.children;
}

async function fireAction(
  user: Record<string, unknown>,
  selectedOption = 'approve',
  actionId = `ncq:q-1:${selectedOption}`,
): Promise<{ edits: CapturedEdit[]; actions: string[] }> {
  const edits: CapturedEdit[] = [];
  const actions: string[] = [];
  const adapter = makeAdapter(edits);
  const bridge = createChatSdkBridge({ adapter, supportsThreads: false });

  await bridge.setup({
    onInbound: async () => {},
    onInboundEvent: async () => {},
    onMetadata: () => {},
    onAction: async (questionId: string, selectedOption: string, userId: string) => {
      actions.push(`${questionId}:${selectedOption}:${userId}`);
      return 'accepted' as const;
    },
  } as ChannelSetup);

  const chat = captured.chat as Chat;
  expect(chat).toBeTruthy();
  await chat.processAction(
    {
      actionId,
      adapter,
      messageId: 'msg-1',
      raw: {},
      threadId: 'T-1',
      user: user as never,
      value: selectedOption,
    },
    undefined,
  );
  // The handler returns once the host has the click; let the card edit that follows finish.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return { edits, actions };
}

beforeEach(async () => {
  captured.chat = null;
  const db = await initTestDb();
  await runMigrations(db);
  await createPendingApproval({
    approval_id: 'q-1',
    session_id: null,
    request_id: 'q-1',
    action: 'test_action',
    payload: '{}',
    created_at: new Date().toISOString(),
    title: 'Approval needed',
    question: 'Keep these full request details.',
    options_json: JSON.stringify([
      { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
      { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
    ]),
  });
});

afterEach(async () => {
  await closeDb();
});

describe('chat-sdk-bridge approval-card terminal state', () => {
  it('retains the body, removes actions, and shows the acting user', async () => {
    const { edits, actions } = await fireAction({ userId: 'U1', userName: 'alex', fullName: 'Alex C' });

    expect(edits).toHaveLength(1);
    expect(edits[0].threadId).toBe('T-1');
    expect(edits[0].messageId).toBe('msg-1');
    expect(terminalText(edits[0])).toEqual([
      { type: 'text', content: 'Keep these full request details.' },
      { type: 'text', content: '✅ Approved by alex', style: 'muted' },
    ]);
    expect(terminalText(edits[0]).some((child) => child.type === 'actions')).toBe(false);
    expect(actions).toEqual(['q-1:approve:U1']);
  });

  it('falls back to fullName when userName is missing', async () => {
    const { edits } = await fireAction({ userId: 'U2', fullName: 'Alex C' });

    expect(edits).toHaveLength(1);
    expect(terminalText(edits[0]).at(-1)?.content).toBe('✅ Approved by Alex C');
  });

  it('renders a rejected decision with the actor and original body', async () => {
    const { edits, actions } = await fireAction({ userId: 'U4', userName: 'reviewer' }, 'reject');

    expect(terminalText(edits[0])).toEqual([
      { type: 'text', content: 'Keep these full request details.' },
      { type: 'text', content: '❌ Rejected by reviewer', style: 'muted' },
    ]);
    expect(actions).toEqual(['q-1:reject:U4']);
  });

  it('omits the byline when the actor has no name', async () => {
    const { edits } = await fireAction({ userId: 'U3' });

    expect(edits).toHaveLength(1);
    expect(terminalText(edits[0]).at(-1)).toEqual({
      type: 'text',
      content: '✅ Approved',
      style: 'muted',
    });
  });

  it('resolves compact option indexes through a module resolver', async () => {
    registerQuestionRenderResolver((questionId) => {
      if (questionId !== 'module-compact-question') return undefined;
      return {
        title: 'Custom approval',
        options: [{ label: 'Approve', selectedLabel: 'Approved safely', value: 'approve-real-value' }],
      };
    });

    const { edits, actions } = await fireAction(
      { userId: 'U4', userName: 'reviewer' },
      '0',
      'ncq:module-compact-question:0',
    );

    const message = edits[0].message as { card: { title: string; children: Array<{ content?: string }> } };
    expect(message.card.title).toBe('Custom approval');
    expect(message.card.children.map((child) => child.content)).toEqual(['Approved safely by reviewer']);
    expect(actions).toEqual(['module-compact-question:approve-real-value:U4']);
  });

  it('decodes approval Reject index via pending_approvals even when a colliding pending_questions row exists', async () => {
    await getDb().run(
      `INSERT INTO agent_groups (id, name, folder, agent_provider, created_at) VALUES (?, ?, ?, ?, ?)`,
      'ag-collide',
      'Agent',
      'agent-collide',
      null,
      new Date().toISOString(),
    );
    await getDb().run(
      `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'sess-collide',
      'ag-collide',
      null,
      null,
      null,
      'active',
      'stopped',
      null,
      new Date().toISOString(),
    );
    await getDb().run(
      `INSERT INTO pending_questions (question_id, session_id, message_out_id, platform_id, channel_type, thread_id, title, question, options_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'q-1',
      'sess-collide',
      'out-fake',
      'T-1',
      'stub',
      null,
      'Quick check',
      'Continue?',
      JSON.stringify([
        { label: 'Yes', selectedLabel: 'Yes', value: 'approve' },
        { label: 'No', selectedLabel: 'No', value: 'approve' },
      ]),
      new Date().toISOString(),
    );

    const { edits, actions } = await fireAction({ userId: 'U4', userName: 'reviewer' }, '1', 'ncq:q-1:1');
    expect(actions).toEqual(['q-1:reject:U4']);
    expect(terminalText(edits[0])).toEqual([
      { type: 'text', content: 'Keep these full request details.' },
      { type: 'text', content: '❌ Rejected by reviewer', style: 'muted' },
    ]);
  });

  it('drops out-of-range indexes and raw non-option values on approval cards', async () => {
    for (const badValue of ['99', 'forged']) {
      const { edits, actions } = await fireAction(
        { userId: 'U4', userName: 'reviewer' },
        badValue,
        `ncq:q-1:${badValue}`,
      );
      expect(actions).toEqual([]);
      expect(edits).toEqual([]);
    }
  });

  it('preserves colons in approval question IDs for index-encoded actions', async () => {
    await createPendingApproval({
      approval_id: 'appr:with:colon',
      session_id: null,
      request_id: 'appr:with:colon',
      action: 'test_action',
      payload: '{}',
      created_at: new Date().toISOString(),
      title: 'Colon approval',
      question: 'Keep details.',
      options_json: JSON.stringify([
        { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
        { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
      ]),
    });

    const { actions } = await fireAction({ userId: 'U4', userName: 'reviewer' }, '1', 'ncq:appr:with:colon:1');
    expect(actions).toEqual(['appr:with:colon:reject:U4']);
  });
});
